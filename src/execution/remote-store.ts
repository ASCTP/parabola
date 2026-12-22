import {
  ensureOk,
  RemoteStoreClient,
  type RemoteStoreOptions,
} from "../store-http.js";
import type {
  TransferClaim,
  TransferDurationQuery,
  TransferListQuery,
  TransferRecord,
  TransferStore,
} from "./contracts.js";
import {
  serializeTransferQueryParams,
  type TransferPage,
  type TransferPageOptions,
  type TransferQuery,
} from "./query.js";

function pathFor(idempotencyKey: string): string {
  return `/transfers/${encodeURIComponent(idempotencyKey)}`;
}

export class RemoteTransferStore implements TransferStore {
  private readonly client: RemoteStoreClient;

  constructor(options: RemoteStoreOptions) {
    this.client = new RemoteStoreClient(options);
  }

  async get(idempotencyKey: string): Promise<TransferRecord | undefined> {
    const response = await this.client.request("GET", pathFor(idempotencyKey));
    if (response.status === 404) {
      return undefined;
    }
    const body = ensureOk(response) as { transfer: TransferRecord };
    return body.transfer;
  }

  async list(query: TransferListQuery = {}): Promise<TransferRecord[]> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query.metadata ?? {})) {
      params.append(`metadata.${key}`, value);
    }
    for (const tag of query.tags ?? []) {
      params.append("tag", tag);
    }
    if (query.search !== undefined && query.search.trim() !== "") {
      params.append("q", query.search);
    }
    const queryString = params.toString();
    const path =
      queryString === "" ? "/transfers" : `/transfers?${queryString}`;
    const response = await this.client.request("GET", path);
    const body = ensureOk(response) as {
      transfers: TransferRecord[];
    };
    return body.transfers;
  }

  async query(
    filter: TransferQuery = {},
    page: TransferPageOptions = {},
  ): Promise<TransferPage> {
    const params = serializeTransferQueryParams(filter, page);
    if (params.size === 0) {
      params.set("order", "asc");
    }
    const response = await this.client.request(
      "GET",
      `/transfers?${params.toString()}`,
    );
    return ensureOk(response) as TransferPage;
  }

  async listRecentDurations(query: TransferDurationQuery): Promise<number[]> {
    const params = new URLSearchParams({
      from: query.from,
      to: query.to,
      network: query.network,
      speed: query.speed,
    });
    if (query.limit !== undefined) {
      params.set("limit", String(query.limit));
    }
    const response = await this.client.request(
      "GET",
      `/transfers/durations?${params.toString()}`,
    );
    const body = ensureOk(response) as { durationsMs: number[] };
    return body.durationsMs;
  }

  async create(record: TransferRecord): Promise<boolean> {
    const response = await this.client.request("POST", "/transfers", record);
    const body = ensureOk(response) as { created: boolean };
    return body.created;
  }

  async put(record: TransferRecord): Promise<void> {
    const response = await this.client.request(
      "PUT",
      pathFor(record.idempotencyKey),
      record,
    );
    ensureOk(response);
  }

  async delete(idempotencyKey: string): Promise<void> {
    const response = await this.client.request(
      "DELETE",
      pathFor(idempotencyKey),
    );
    ensureOk(response);
  }

  async claim(
    idempotencyKey: string,
    owner: string,
    leaseMs: number,
  ): Promise<TransferClaim> {
    const response = await this.client.request(
      "POST",
      `${pathFor(idempotencyKey)}/claim`,
      { owner, leaseMs },
    );
    return ensureOk(response) as TransferClaim;
  }

  async renew(
    idempotencyKey: string,
    owner: string,
    leaseMs: number,
  ): Promise<boolean> {
    const response = await this.client.request(
      "POST",
      `${pathFor(idempotencyKey)}/renew`,
      { owner, leaseMs },
    );
    const body = ensureOk(response) as { renewed: boolean };
    return body.renewed;
  }

  async release(idempotencyKey: string, owner: string): Promise<void> {
    const response = await this.client.request(
      "POST",
      `${pathFor(idempotencyKey)}/release`,
      { owner },
    );
    ensureOk(response);
  }
}
