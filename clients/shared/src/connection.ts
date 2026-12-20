import { requestUrl } from "obsidian";

import { errorOf, ServerError } from "./server-error";

export { PROTOCOL_VERSION } from "./account";

export type { Account } from "./account";

export { Server } from "./server";

export { ServerError } from "./server-error";

export { Socket } from "./socket";

export type { SocketHandlers } from "./socket";

/** One HTTP call to the server's API, with JSON in and out. Uses Obsidian's requestUrl, which is not subject to CORS. */
export const call = async <T>(
  serverUrl: string,
  method: string,
  path: string,
  options: { token?: string; json?: unknown } = {}
) => {
  let response;

  try {
    response = await requestUrl({
      url: `${serverUrl.replace(/\/+$/u, "")}/v1${path}`,
      method,
      headers: options.token
        ? { Authorization: `Bearer ${options.token}` }
        : {},
      body:
        options.json === undefined ? undefined : JSON.stringify(options.json),
      contentType: "application/json",
      throw: false,
    });
  } catch (error) {
    throw new ServerError(
      0,
      "unreachable",
      `The server cannot be reached (${String(error)}).`
    );
  }

  if (response.status >= 400) {
    throw errorOf(response.status, response);
  }

  // SAFETY: the caller names the type the server's route answers with (server/src/protocol.rs); an empty body is undefined
  return (response.text ? response.json : undefined) as T;
};
