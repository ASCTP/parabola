import type { Hex } from "viem";
import type { IndexerCursor, IndexerCursorStore } from "../indexer/cursor.js";
import { validateIndexerCursor } from "../indexer/cursor-validation.js";
import {
  type DynamoClient,
  type DynamoItem,
  type DynamoStoreOptions,
  resolveDynamoOptions,
} from "./contracts.js";

const CURSOR_PREFIX = "CURSOR#";

/**
 * `IndexerCursorStore` in the same table as `DynamoTransferStore`, under its
 * own key prefix. Block numbers are decimal strings, so values above the safe
 * integer range round trip exactly, and validation is shared with the memory
 * and file stores. A `put` may rewind a cursor (reorg handling); each write
 * keeps the block number it replaced, returned by `previousBlockNumber`.
 */
export class DynamoIndexerCursorStore implements IndexerCursorStore {
  private readonly client: DynamoClient;
  private readonly tableName: string;

  constructor(client: DynamoClient, options: DynamoStoreOptions) {
    this.client = client;
    this.tableName = resolveDynamoOptions(options).tableName;
  }

  async get(stream: string): Promise<IndexerCursor | undefined> {
    const item = await this.item(stream);
    if (!item) {
      return undefined;
    }
    const cursor: IndexerCursor = {
      stream: String(item.stream),
      blockNumber: BigInt(String(item.blockNumber)),
      blockHash: String(item.blockHash) as Hex,
      updatedAt: Number(item.updatedAt),
    };
    if (typeof item.schemaVersion === "number") {
      cursor.schemaVersion = item.schemaVersion;
    }
    return cursor;
  }

  /** The block number the latest `put` replaced, if the stream was written more than once. */
  async previousBlockNumber(stream: string): Promise<bigint | undefined> {
    const previous = (await this.item(stream))?.previousBlockNumber;
    return typeof previous === "string" ? BigInt(previous) : undefined;
  }

  async put(cursor: IndexerCursor): Promise<void> {
    validateIndexerCursor(cursor);
    const hasVersion = cursor.schemaVersion !== undefined;
    // Operands read the item as it was before this update, so the previous
    // block number is the one being replaced.
    await this.client.update({
      TableName: this.tableName,
      Key: this.key(cursor.stream),
      UpdateExpression: [
        "SET #stream = :stream, #previous = if_not_exists(#blockNumber, :none), #blockNumber = :blockNumber, #blockHash = :blockHash, #updatedAt = :updatedAt",
        hasVersion
          ? ", #schemaVersion = :schemaVersion"
          : " REMOVE #schemaVersion",
      ].join(""),
      ExpressionAttributeNames: {
        "#stream": "stream",
        "#previous": "previousBlockNumber",
        "#blockNumber": "blockNumber",
        "#blockHash": "blockHash",
        "#updatedAt": "updatedAt",
        "#schemaVersion": "schemaVersion",
      },
      ExpressionAttributeValues: {
        ":stream": cursor.stream,
        ":none": null,
        ":blockNumber": cursor.blockNumber.toString(),
        ":blockHash": cursor.blockHash,
        ":updatedAt": cursor.updatedAt,
        ...(hasVersion ? { ":schemaVersion": cursor.schemaVersion } : {}),
      },
    });
  }

  async delete(stream: string): Promise<void> {
    await this.client.delete({
      TableName: this.tableName,
      Key: this.key(stream),
    });
  }

  private key(stream: string): DynamoItem {
    return { pk: `${CURSOR_PREFIX}${stream}`, sk: "CURSOR" };
  }

  private async item(stream: string): Promise<DynamoItem | undefined> {
    const res = await this.client.get({
      TableName: this.tableName,
      Key: this.key(stream),
      ConsistentRead: true,
    });
    return res.Item;
  }
}
