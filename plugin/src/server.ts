import { requestUrl } from "obsidian";

import type { Account } from "./account";
import type { Listing } from "./protocol/Listing";
import type { VersionEntry } from "./protocol/VersionEntry";
import { errorOf, ServerError } from "./server-error";

/** The vault's blob and listing routes for a connected device. */
export class Server {
  private readonly account: Account;

  constructor(account: Account) {
    this.account = account;
  }

  async putBlob(id: string, data: ArrayBuffer) {
    await this.request("PUT", `/blobs/${id}`, data);
  }

  async getBlob(id: string) {
    const response = await this.request("GET", `/blobs/${id}`);

    return response.arrayBuffer;
  }

  async listing() {
    const response = await this.request("GET", "/files");

    // SAFETY: the server's GET /files route answers with a Listing
    return response.json as Listing;
  }

  async versions(pathId: string) {
    const response = await this.request(
      "GET",
      `/versions?path=${encodeURIComponent(pathId)}`
    );

    // SAFETY: the server's GET /versions route answers with a list of VersionEntry
    return response.json as VersionEntry[];
  }

  private async request(method: string, path: string, body?: ArrayBuffer) {
    let response;

    try {
      response = await requestUrl({
        url: `${this.account.serverUrl.replace(/\/+$/u, "")}/v1/vaults/${this.account.vaultId}${path}`,
        method,
        headers: { Authorization: `Bearer ${this.account.token}` },
        body,
        contentType: body ? "application/octet-stream" : undefined,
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

    return response;
  }
}
