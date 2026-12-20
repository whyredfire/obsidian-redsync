import type { ApiErrorBody } from "./protocol/ApiErrorBody";

export class ServerError extends Error {
  readonly status: number;
  readonly code: string;

  // oxlint-disable-next-line unicorn/custom-error-definition -- a `name` of its own would change how these errors read in logs and notices
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** The error the server described in a response of status 400 or more. */
export const errorOf = (status: number, response: { json: unknown }) => {
  let body: ApiErrorBody | undefined;

  try {
    // SAFETY: the server answers every failed request with an ApiErrorBody; the optional reads below tolerate anything else
    body = response.json as ApiErrorBody;
  } catch {
    body = undefined;
  }

  return new ServerError(
    status,
    body?.error ?? "http",
    body?.message ?? `HTTP ${status}`
  );
};
