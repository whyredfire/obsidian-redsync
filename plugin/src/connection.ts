import { requestUrl } from "obsidian";
import type { ApiErrorBody } from "./protocol/ApiErrorBody";
import type { ClientMessage } from "./protocol/ClientMessage";
import type { CommitOp } from "./protocol/CommitOp";
import type { CommitResult } from "./protocol/CommitResult";
import type { Listing } from "./protocol/Listing";
import type { ServerMessage } from "./protocol/ServerMessage";
import type { VersionEntry } from "./protocol/VersionEntry";
import type { Cursor } from "./state";

export const PROTOCOL_VERSION = 3;
const COMMIT_TIMEOUT_MS = 30_000;
const PING_EVERY_MS = 20_000;
const PONG_WITHIN_MS = 10_000;

export interface Account {
    serverUrl: string;
    vaultId: string;
    deviceId: string;
    token: string;
    /** This plug-in's version, which the server checks against the versions it supports. */
    plugin: string;
    /** This device keeps shared folders out of the vault's synchronisation (docs/shared-folders.md). */
    shares?: boolean;
}

export class ServerError extends Error {
    constructor(
        readonly status: number,
        readonly code: string,
        message: string,
    ) {
        super(message);
    }
}

/** One HTTP call to the server's API, with JSON in and out. Uses Obsidian's requestUrl, which is not subject to CORS. */
export async function call<T>(serverUrl: string, method: string, path: string, options: { token?: string; json?: unknown } = {}): Promise<T> {
    let response;
    try {
        response = await requestUrl({
            url: `${serverUrl.replace(/\/+$/, "")}/v1${path}`,
            method,
            headers: options.token ? { Authorization: `Bearer ${options.token}` } : {},
            body: options.json === undefined ? undefined : JSON.stringify(options.json),
            contentType: "application/json",
            throw: false,
        });
    } catch (error) {
        throw new ServerError(0, "unreachable", `The server cannot be reached (${String(error)}).`);
    }
    if (response.status >= 400) throw errorOf(response.status, response);
    return (response.text ? response.json : undefined) as T;
}

function errorOf(status: number, response: { json: unknown }): ServerError {
    let body: ApiErrorBody | undefined;
    try {
        body = response.json as ApiErrorBody;
    } catch {
        // Not a JSON error body.
    }
    return new ServerError(status, body?.error ?? "http", body?.message ?? `HTTP ${status}`);
}

/** The vault's blob and listing routes for a connected device. */
export class Server {
    constructor(private readonly account: Account) {}

    async putBlob(id: string, data: ArrayBuffer): Promise<void> {
        await this.request("PUT", `/blobs/${id}`, data);
    }

    async getBlob(id: string): Promise<ArrayBuffer> {
        return (await this.request("GET", `/blobs/${id}`)).arrayBuffer;
    }

    async listing(): Promise<Listing> {
        return (await this.request("GET", "/files")).json as Listing;
    }

    async versions(pathId: string): Promise<VersionEntry[]> {
        return (await this.request("GET", `/versions?path=${encodeURIComponent(pathId)}`)).json as VersionEntry[];
    }

    private async request(method: string, path: string, body?: ArrayBuffer) {
        let response;
        try {
            response = await requestUrl({
                url: `${this.account.serverUrl.replace(/\/+$/, "")}/v1/vaults/${this.account.vaultId}${path}`,
                method,
                headers: { Authorization: `Bearer ${this.account.token}` },
                body,
                contentType: body ? "application/octet-stream" : undefined,
                throw: false,
            });
        } catch (error) {
            throw new ServerError(0, "unreachable", `The server cannot be reached (${String(error)}).`);
        }
        if (response.status >= 400) throw errorOf(response.status, response);
        return response;
    }
}

export interface SocketHandlers {
    message(message: Exclude<ServerMessage, { type: "result" } | { type: "pong" }>): void;
    /** Close codes 4001 (unauthorized) and 4003 (revoked) stop reconnecting. */
    closed(code: number): void;
    /** Recorded only with 'Detailed log' on. */
    debug(message: string): void;
}

/** The WebSocket to the server: hello, commits, and reconnecting with back-off. */
export class Socket {
    connected = false;
    private ws?: WebSocket;
    private stopped = true;
    private retryMs = 1000;
    private retryTimer?: number;
    private pingTimer?: number;
    private pongTimer?: number;
    private pending = new Map<string, { resolve: (results: CommitResult[]) => void; reject: (error: Error) => void }>();

    constructor(
        private readonly account: Account,
        private readonly cursor: () => Cursor,
        private readonly handlers: SocketHandlers,
    ) {}

    start(): void {
        this.stopped = false;
        this.open();
    }

    stop(): void {
        this.stopped = true;
        window.clearTimeout(this.retryTimer);
        this.drop();
    }

    /**
     * The app came back or the network returned. A connection that slept with the phone can be dead without having
     * closed: ping it now rather than at the next interval. Already connecting: nothing to do (both events often fire).
     */
    wake(): void {
        if (this.stopped || this.ws?.readyState === WebSocket.CONNECTING) return;
        this.handlers.debug(this.connected ? "Back: checking the connection." : "Back: reconnecting.");
        if (this.connected && this.ws) this.ping(this.ws);
        else this.restart();
    }

    /** Closes and reconnects after the back-off, e.g. when changes failed to apply: a failure that repeats must not loop. */
    retry(): void {
        if (this.stopped) return;
        window.clearTimeout(this.retryTimer);
        this.drop();
        this.handlers.debug(`Trying again in ${this.retryMs / 1000} s.`);
        this.later();
    }

    /** Tells the server which changes this device has applied now, rather than at the next ping. */
    reportApplied(): void {
        if (this.connected && this.ws) this.ping(this.ws);
    }

    /** Closes and reconnects at once, e.g. after a reconciliation. */
    restart(): void {
        if (this.stopped) return;
        window.clearTimeout(this.retryTimer);
        this.drop();
        this.open();
    }

    commit(ops: CommitOp[]): Promise<CommitResult[]> {
        const ws = this.ws;
        if (!this.connected || !ws) return Promise.reject(new ServerError(0, "unreachable", "not connected"));
        const req = crypto.randomUUID();
        return new Promise((resolve, reject) => {
            const timer = window.setTimeout(() => {
                this.pending.delete(req);
                this.handlers.debug(`No answer to a commit within ${COMMIT_TIMEOUT_MS / 1000} s: reconnecting.`);
                reject(new ServerError(0, "unreachable", "no answer to a commit"));
                this.restart();
            }, COMMIT_TIMEOUT_MS);
            this.pending.set(req, {
                resolve: (results) => (window.clearTimeout(timer), resolve(results)),
                reject: (error) => (window.clearTimeout(timer), reject(error)),
            });
            this.send(ws, { type: "commit", req, ops });
        });
    }

    private open(): void {
        this.handlers.debug("Connecting.");
        const ws = new WebSocket(`${this.account.serverUrl.replace(/\/+$/, "").replace(/^http/, "ws")}/v1/ws`);
        this.ws = ws;
        ws.onopen = () => {
            const cursor = this.cursor();
            this.send(ws, {
                type: "hello",
                vault: this.account.vaultId,
                token: this.account.token,
                epoch: cursor.epoch,
                since: cursor.seq,
                protocol: PROTOCOL_VERSION,
                plugin: this.account.plugin,
                shares: this.account.shares ?? false,
            });
        };
        ws.onmessage = (event) => {
            const message = JSON.parse(String(event.data)) as ServerMessage;
            window.clearTimeout(this.pongTimer);
            if (message.type === "result") {
                this.pending.get(message.req)?.resolve(message.results);
                this.pending.delete(message.req);
                return;
            }
            if (message.type === "pong") {
                // Only a connection that lasted resets the back-off: one that fails just after connecting keeps backing off.
                this.retryMs = 1000;
                return;
            }
            if (message.type === "welcome") {
                this.connected = true;
                this.startPinging(ws);
            }
            this.handlers.message(message);
        };
        ws.onclose = (event) => {
            if (this.ws !== ws) return;
            this.drop();
            this.handlers.closed(event.code);
            // 4000: another protocol version; 4001: unauthorised; 4003: revoked.
            if (event.code === 4000 || event.code === 4001 || event.code === 4003) this.stopped = true;
            this.handlers.debug(`Connection closed (code ${event.code})${this.stopped ? "." : `: trying again in ${this.retryMs / 1000} s.`}`);
            if (this.stopped) return;
            this.later();
        };
    }

    private later(): void {
        this.retryTimer = window.setTimeout(() => this.open(), this.retryMs);
        this.retryMs = Math.min(this.retryMs * 2, 30_000);
    }

    /** Browsers cannot see WebSocket pings, so a silently dead connection is found with our own. */
    private startPinging(ws: WebSocket): void {
        window.clearInterval(this.pingTimer);
        this.pingTimer = window.setInterval(() => this.ping(ws), PING_EVERY_MS);
    }

    private ping(ws: WebSocket): void {
        window.clearTimeout(this.pongTimer);
        this.send(ws, { type: "ping", seq: this.cursor().seq });
        this.pongTimer = window.setTimeout(() => {
            this.handlers.debug(`No answer to a ping within ${PONG_WITHIN_MS / 1000} s: reconnecting.`);
            this.restart();
        }, PONG_WITHIN_MS);
    }

    private drop(): void {
        window.clearInterval(this.pingTimer);
        window.clearTimeout(this.pongTimer);
        const ws = this.ws;
        this.ws = undefined;
        this.connected = false;
        for (const { reject } of this.pending.values()) reject(new ServerError(0, "unreachable", "disconnected"));
        this.pending.clear();
        if (ws) {
            ws.onclose = null;
            ws.onmessage = null;
            ws.onopen = null;
            ws.close();
        }
    }

    private send(ws: WebSocket, message: ClientMessage): void {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
    }
}
