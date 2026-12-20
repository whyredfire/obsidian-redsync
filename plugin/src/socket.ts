import { PROTOCOL_VERSION } from "./account";
import type { Account } from "./account";
import type { ClientMessage } from "./protocol/ClientMessage";
import type { CommitOp } from "./protocol/CommitOp";
import type { CommitResult } from "./protocol/CommitResult";
import type { ServerMessage } from "./protocol/ServerMessage";
import { ServerError } from "./server-error";
import type { Cursor } from "./state";

const COMMIT_TIMEOUT_MS = 30_000;
const PING_EVERY_MS = 20_000;
const PONG_WITHIN_MS = 10_000;
const FIRST_RETRY_MS = 1000;
const LAST_RETRY_MS = 30_000;
const OTHER_PROTOCOL = 4000;
const UNAUTHORISED = 4001;
const REVOKED = 4003;

export interface SocketHandlers {
  message: (
    message: Exclude<ServerMessage, { type: "result" } | { type: "pong" }>
  ) => void;
  /** Close codes 4001 (unauthorized) and 4003 (revoked) stop reconnecting. */
  closed: (code: number) => void;
  /** Recorded only with 'Detailed log' on. */
  debug: (message: string) => void;
}

const send = (ws: WebSocket, message: ClientMessage) => {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(message));
  }
};

/** The WebSocket to the server: hello, commits, and reconnecting with back-off. */
export class Socket {
  connected = false;
  private ws?: WebSocket;
  private listening?: AbortController;
  private stopped = true;
  private retryMs = FIRST_RETRY_MS;
  private retryTimer?: number;
  private pingTimer?: number;
  private pongTimer?: number;
  private pending = new Map<
    string,
    {
      resolve: (results: CommitResult[]) => void;
      reject: (error: Error) => void;
    }
  >();

  private readonly account: Account;
  private readonly cursor: () => Cursor;
  private readonly handlers: SocketHandlers;

  constructor(
    account: Account,
    cursor: () => Cursor,
    handlers: SocketHandlers
  ) {
    this.account = account;
    this.cursor = cursor;
    this.handlers = handlers;
  }

  start() {
    this.stopped = false;
    this.open();
  }

  stop() {
    this.stopped = true;
    window.clearTimeout(this.retryTimer);
    this.drop();
  }

  /**
   * The app came back or the network returned. A connection that slept with the phone can be dead without having
   * closed: ping it now rather than at the next interval. Already connecting: nothing to do (both events often fire).
   */
  wake() {
    if (this.stopped || this.ws?.readyState === WebSocket.CONNECTING) {
      return;
    }

    this.handlers.debug(
      this.connected ? "Back: checking the connection." : "Back: reconnecting."
    );

    if (this.connected && this.ws) {
      this.ping(this.ws);
    } else {
      this.restart();
    }
  }

  /** Closes and reconnects after the back-off, e.g. when changes failed to apply: a failure that repeats must not loop. */
  retry() {
    if (this.stopped) {
      return;
    }

    window.clearTimeout(this.retryTimer);
    this.drop();
    this.handlers.debug(`Trying again in ${this.retryMs / 1000} s.`);
    this.later();
  }

  /** Tells the server which changes this device has applied now, rather than at the next ping. */
  reportApplied() {
    if (this.connected && this.ws) {
      this.ping(this.ws);
    }
  }

  /** Closes and reconnects at once, e.g. after a reconciliation. */
  restart() {
    if (this.stopped) {
      return;
    }

    window.clearTimeout(this.retryTimer);
    this.drop();
    this.open();
  }

  commit(ops: CommitOp[]) {
    const { ws } = this;

    if (!this.connected || !ws) {
      return Promise.reject(new ServerError(0, "unreachable", "not connected"));
    }

    const req = crypto.randomUUID();

    // oxlint-disable-next-line promise/avoid-new -- the answer arrives later as a WebSocket message; Promise.withResolvers is not in the ES2022 library this builds against
    return new Promise<CommitResult[]>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(req);
        this.handlers.debug(
          `No answer to a commit within ${COMMIT_TIMEOUT_MS / 1000} s: reconnecting.`
        );
        reject(new ServerError(0, "unreachable", "no answer to a commit"));
        this.restart();
      }, COMMIT_TIMEOUT_MS);

      this.pending.set(req, {
        resolve: (results) => {
          window.clearTimeout(timer);
          resolve(results);
        },
        reject: (error) => {
          window.clearTimeout(timer);
          reject(error);
        },
      });
      send(ws, { type: "commit", req, ops });
    });
  }

  private open() {
    this.handlers.debug("Connecting.");

    const ws = new WebSocket(
      `${this.account.serverUrl.replace(/\/+$/u, "").replace(/^http/u, "ws")}/v1/ws`
    );

    const listening = new AbortController();
    const { signal } = listening;
    this.ws = ws;
    this.listening = listening;
    ws.addEventListener(
      "open",
      () => {
        const cursor = this.cursor();
        send(ws, {
          type: "hello",
          vault: this.account.vaultId,
          token: this.account.token,
          epoch: cursor.epoch,
          since: cursor.seq,
          protocol: PROTOCOL_VERSION,
          plugin: this.account.plugin,
          shares: this.account.shares ?? false,
        });
      },
      { signal }
    );

    ws.addEventListener(
      "message",
      (event) => {
        // SAFETY: the server sends only ServerMessage JSON on this socket (server/src/protocol.rs)
        const message = JSON.parse(String(event.data)) as ServerMessage;
        window.clearTimeout(this.pongTimer);

        if (message.type === "result") {
          this.pending.get(message.req)?.resolve(message.results);
          this.pending.delete(message.req);

          return;
        }

        if (message.type === "pong") {
          // WARNING: only a pong resets the back-off, so a connection that fails just after connecting keeps backing off
          this.retryMs = FIRST_RETRY_MS;

          return;
        }

        if (message.type === "welcome") {
          this.connected = true;
          this.startPinging(ws);
        }

        this.handlers.message(message);
      },
      { signal }
    );

    ws.addEventListener(
      "close",
      (event) => {
        if (this.ws !== ws) {
          return;
        }

        this.drop();
        this.handlers.closed(event.code);

        if (
          event.code === OTHER_PROTOCOL ||
          event.code === UNAUTHORISED ||
          event.code === REVOKED
        ) {
          this.stopped = true;
        }

        this.handlers.debug(
          `Connection closed (code ${event.code})${this.stopped ? "." : `: trying again in ${this.retryMs / 1000} s.`}`
        );

        if (this.stopped) {
          return;
        }

        this.later();
      },
      { signal }
    );
  }

  private later() {
    this.retryTimer = window.setTimeout(() => this.open(), this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, LAST_RETRY_MS);
  }

  private startPinging(ws: WebSocket) {
    window.clearInterval(this.pingTimer);
    this.pingTimer = window.setInterval(() => this.ping(ws), PING_EVERY_MS);
  }

  private ping(ws: WebSocket) {
    window.clearTimeout(this.pongTimer);
    send(ws, { type: "ping", seq: this.cursor().seq });
    this.pongTimer = window.setTimeout(() => {
      this.handlers.debug(
        `No answer to a ping within ${PONG_WITHIN_MS / 1000} s: reconnecting.`
      );
      this.restart();
    }, PONG_WITHIN_MS);
  }

  private drop() {
    window.clearInterval(this.pingTimer);
    window.clearTimeout(this.pongTimer);
    const { ws, listening } = this;
    this.ws = undefined;
    this.listening = undefined;
    this.connected = false;

    for (const { reject } of this.pending.values()) {
      reject(new ServerError(0, "unreachable", "disconnected"));
    }

    this.pending.clear();
    listening?.abort();
    ws?.close();
  }
}
