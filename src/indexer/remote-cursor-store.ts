import type { Hex } from "viem";
import { cursorSchemaRegistry } from "../execution/schema-version.js";
import {
  ensureOk,
  RemoteStoreClient,
  type RemoteStoreOptions,
} from "../store-http.js";
import type { IndexerCursor, IndexerCursorStore } from "./cursor.js";

interface SerializedCursor {
  schemaVersion?: number;
  stream: string;
  blockNumber: string;
  blockHash: Hex;
  updatedAt: number;
}

function pathFor(stream: string): string {
  return `/cursors/${encodeURIComponent(stream)}`;
}

export class RemoteIndexerCursorStore implements IndexerCursorStore {
  private readonly client: RemoteStoreClient;

  constructor(options: RemoteStoreOptions) {
    this.client = new RemoteStoreClient(options);
  }

  async get(stream: string): Promise<IndexerCursor | undefined> {
    const response = await this.client.request("GET", pathFor(stream));
    if (response.status === 404) {
      return undefined;
    }
    const body = ensureOk(response) as { cursor: SerializedCursor };
    const upgraded = cursorSchemaRegistry.upgrade(
      body.cursor as unknown as Record<string, unknown>,
    ).record as SerializedCursor;
    return {
      schemaVersion: upgraded.schemaVersion,
      stream: upgraded.stream,
      blockNumber: BigInt(upgraded.blockNumber),
      blockHash: upgraded.blockHash,
      updatedAt: upgraded.updatedAt,
    };
  }

  async put(cursor: IndexerCursor): Promise<void> {
    const stamped = cursorSchemaRegistry.stamp(
      cursor as unknown as { schemaVersion?: number },
    );
    const response = await this.client.request(
      "PUT",
      pathFor(cursor.stream),
      stamped,
    );
    ensureOk(response);
  }

  async delete(stream: string): Promise<void> {
    const response = await this.client.request("DELETE", pathFor(stream));
    ensureOk(response);
  }
}
