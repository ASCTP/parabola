import type { Hex } from "viem";
import type {
  TransferClaim,
  TransferRecord,
  TransferStore,
} from "../execution/contracts.js";
import type { IndexerCursor, IndexerCursorStore } from "../indexer/cursor.js";
import { InvalidIndexerCursorError } from "../indexer/errors.js";

export type DynamoItem = Record<string, unknown>;

export interface DynamoClient {
  get(params: {
    TableName: string;
    Key: DynamoItem;
  }): Promise<{ Item?: DynamoItem }>;
  put(params: {
    TableName: string;
    Item: DynamoItem;
    ConditionExpression?: string;
    ExpressionAttributeNames?: Record<string, string>;
    ExpressionAttributeValues?: DynamoItem;
  }): Promise<void>;
  update(params: {
    TableName: string;
    Key: DynamoItem;
    UpdateExpression: string;
    ConditionExpression?: string;
    ExpressionAttributeNames?: Record<string, string>;
    ExpressionAttributeValues?: DynamoItem;
    ReturnValues?: "ALL_NEW" | "NONE";
  }): Promise<{ Attributes?: DynamoItem }>;
  delete(params: { TableName: string; Key: DynamoItem }): Promise<void>;
  query(params: {
    TableName: string;
    IndexName?: string;
    KeyConditionExpression: string;
    ExpressionAttributeNames?: Record<string, string>;
    ExpressionAttributeValues?: DynamoItem;
    ExclusiveStartKey?: DynamoItem;
    ScanIndexForward?: boolean;
    Limit?: number;
  }): Promise<{ Items?: DynamoItem[]; LastEvaluatedKey?: DynamoItem }>;
}

export class DynamoVersionConflictError extends Error {
  readonly idempotencyKey: string;

  constructor(idempotencyKey: string) {
    super(
      `Concurrent update conflict on transfer "${idempotencyKey}" in DynamoDB.`,
    );
    this.name = "DynamoVersionConflictError";
    this.idempotencyKey = idempotencyKey;
  }
}

export interface DynamoStoreOptions {
  tableName: string;
  gsiName?: string;
  now?: () => number;
}

const DEFAULT_GSI_NAME = "GSI1";
const TRANSFER_PK_PREFIX = "TRANSFER#";
const CURSOR_PK_PREFIX = "CURSOR#";
const TRANSFER_ENTITY = "TRANSFER";
const BLOCK_HASH = /^0x[0-9a-fA-F]{64}$/;

function isConditionalCheckFailed(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === "ConditionalCheckFailedException" ||
    /ConditionalCheckFailed/i.test(err.message)
  );
}

function validateCursor(cursor: IndexerCursor): void {
  if (cursor.stream.trim() === "") {
    throw new InvalidIndexerCursorError("stream must be a non-empty string");
  }
  if (cursor.blockNumber < 0n) {
    throw new InvalidIndexerCursorError("blockNumber must not be negative");
  }
  if (!BLOCK_HASH.test(cursor.blockHash)) {
    throw new InvalidIndexerCursorError(
      "blockHash must be a 32-byte hex string",
    );
  }
  if (!Number.isFinite(cursor.updatedAt) || cursor.updatedAt < 0) {
    throw new InvalidIndexerCursorError(
      "updatedAt must be a non-negative finite number",
    );
  }
}

function itemToRecord(item: DynamoItem): TransferRecord {
  return JSON.parse(String(item.recordJson)) as TransferRecord;
}

/**
 * DynamoDB implementation of `TransferStore` using conditional writes for
 * atomic create, lease claim/renew/release, and versioned `put` updates.
 */
export class DynamoTransferStore implements TransferStore {
  private readonly client: DynamoClient;
  private readonly tableName: string;
  private readonly gsiName: string;
  private readonly now: () => number;

  constructor(client: DynamoClient, options: DynamoStoreOptions) {
    this.client = client;
    this.tableName = options.tableName;
    this.gsiName = options.gsiName ?? DEFAULT_GSI_NAME;
    this.now = options.now ?? (() => Date.now());
  }

  private keyFor(idempotencyKey: string): DynamoItem {
    return { pk: `${TRANSFER_PK_PREFIX}${idempotencyKey}`, sk: "META" };
  }

  async get(idempotencyKey: string): Promise<TransferRecord | undefined> {
    const res = await this.client.get({
      TableName: this.tableName,
      Key: this.keyFor(idempotencyKey),
    });
    return res.Item ? itemToRecord(res.Item) : undefined;
  }

  async list(): Promise<TransferRecord[]> {
    const records: TransferRecord[] = [];
    let lastKey: DynamoItem | undefined;
    do {
      const page = await this.client.query({
        TableName: this.tableName,
        IndexName: this.gsiName,
        KeyConditionExpression: "gsi1pk = :entity",
        ExpressionAttributeValues: { ":entity": TRANSFER_ENTITY },
        ScanIndexForward: false,
        ...(lastKey ? { ExclusiveStartKey: lastKey } : {}),
      });
      for (const item of page.Items ?? []) {
        records.push(itemToRecord(item));
      }
      lastKey = page.LastEvaluatedKey;
    } while (lastKey !== undefined);
    return records;
  }

  async create(record: TransferRecord): Promise<boolean> {
    try {
      await this.client.put({
        TableName: this.tableName,
        Item: {
          ...this.keyFor(record.idempotencyKey),
          gsi1pk: TRANSFER_ENTITY,
          gsi1sk: `${String(record.updatedAt).padStart(16, "0")}#${record.phase}#${record.idempotencyKey}`,
          phase: record.phase,
          updatedAt: record.updatedAt,
          version: 1,
          recordJson: JSON.stringify(record),
        },
        ConditionExpression: "attribute_not_exists(pk)",
      });
      return true;
    } catch (err) {
      if (isConditionalCheckFailed(err)) return false;
      throw err;
    }
  }

  async put(record: TransferRecord): Promise<void> {
    const existing = await this.client.get({
      TableName: this.tableName,
      Key: this.keyFor(record.idempotencyKey),
    });
    const currentVersion =
      typeof existing.Item?.version === "number" ? existing.Item.version : 0;
    const nextVersion = currentVersion + 1;

    try {
      await this.client.put({
        TableName: this.tableName,
        Item: {
          ...this.keyFor(record.idempotencyKey),
          gsi1pk: TRANSFER_ENTITY,
          gsi1sk: `${String(record.updatedAt).padStart(16, "0")}#${record.phase}#${record.idempotencyKey}`,
          phase: record.phase,
          updatedAt: record.updatedAt,
          version: nextVersion,
          recordJson: JSON.stringify(record),
          ...(existing.Item?.leaseOwner !== undefined
            ? { leaseOwner: existing.Item.leaseOwner }
            : {}),
          ...(existing.Item?.leaseExpiresAt !== undefined
            ? { leaseExpiresAt: existing.Item.leaseExpiresAt }
            : {}),
        },
        ConditionExpression:
          currentVersion === 0
            ? "attribute_not_exists(pk)"
            : "version = :expectedVersion",
        ...(currentVersion > 0
          ? {
              ExpressionAttributeValues: { ":expectedVersion": currentVersion },
            }
          : {}),
      });
    } catch (err) {
      if (isConditionalCheckFailed(err)) {
        throw new DynamoVersionConflictError(record.idempotencyKey);
      }
      throw err;
    }
  }

  async delete(idempotencyKey: string): Promise<void> {
    await this.client.delete({
      TableName: this.tableName,
      Key: this.keyFor(idempotencyKey),
    });
  }

  async claim(
    idempotencyKey: string,
    owner: string,
    leaseMs: number,
  ): Promise<TransferClaim> {
    const now = this.now();
    const expiresAt = now + leaseMs;
    try {
      const res = await this.client.update({
        TableName: this.tableName,
        Key: this.keyFor(idempotencyKey),
        UpdateExpression:
          "SET leaseOwner = :owner, leaseExpiresAt = :expiresAt",
        ConditionExpression:
          "attribute_exists(pk) AND (attribute_not_exists(leaseOwner) OR leaseOwner = :owner OR leaseExpiresAt <= :now)",
        ExpressionAttributeValues: {
          ":owner": owner,
          ":expiresAt": expiresAt,
          ":now": now,
        },
        ReturnValues: "ALL_NEW",
      });
      const record = res.Attributes ? itemToRecord(res.Attributes) : undefined;
      return { status: "claimed", ...(record ? { record } : {}) };
    } catch (err) {
      if (isConditionalCheckFailed(err)) {
        const record = await this.get(idempotencyKey);
        return { status: "busy", ...(record ? { record } : {}) };
      }
      throw err;
    }
  }

  async renew(
    idempotencyKey: string,
    owner: string,
    leaseMs: number,
  ): Promise<boolean> {
    const now = this.now();
    const expiresAt = now + leaseMs;
    try {
      await this.client.update({
        TableName: this.tableName,
        Key: this.keyFor(idempotencyKey),
        UpdateExpression: "SET leaseExpiresAt = :expiresAt",
        ConditionExpression:
          "attribute_exists(pk) AND leaseOwner = :owner AND leaseExpiresAt > :now",
        ExpressionAttributeValues: {
          ":owner": owner,
          ":expiresAt": expiresAt,
          ":now": now,
        },
        ReturnValues: "NONE",
      });
      return true;
    } catch (err) {
      if (isConditionalCheckFailed(err)) return false;
      throw err;
    }
  }

  async release(idempotencyKey: string, owner: string): Promise<void> {
    try {
      await this.client.update({
        TableName: this.tableName,
        Key: this.keyFor(idempotencyKey),
        UpdateExpression: "REMOVE leaseOwner, leaseExpiresAt",
        ConditionExpression: "attribute_exists(pk) AND leaseOwner = :owner",
        ExpressionAttributeValues: { ":owner": owner },
        ReturnValues: "NONE",
      });
    } catch (err) {
      if (!isConditionalCheckFailed(err)) throw err;
    }
  }
}

/**
 * DynamoDB implementation of `IndexerCursorStore`, sharing the same table
 * under the `CURSOR#` partition-key prefix.
 */
export class DynamoIndexerCursorStore implements IndexerCursorStore {
  private readonly client: DynamoClient;
  private readonly tableName: string;

  constructor(client: DynamoClient, options: { tableName: string }) {
    this.client = client;
    this.tableName = options.tableName;
  }

  private keyFor(stream: string): DynamoItem {
    return { pk: `${CURSOR_PK_PREFIX}${stream}`, sk: "CURSOR" };
  }

  async get(stream: string): Promise<IndexerCursor | undefined> {
    const res = await this.client.get({
      TableName: this.tableName,
      Key: this.keyFor(stream),
    });
    if (!res.Item) return undefined;
    return {
      stream: String(res.Item.stream),
      blockNumber: BigInt(String(res.Item.blockNumber)),
      blockHash: String(res.Item.blockHash) as Hex,
      updatedAt: Number(res.Item.updatedAt),
    };
  }

  async put(cursor: IndexerCursor): Promise<void> {
    validateCursor(cursor);
    await this.client.put({
      TableName: this.tableName,
      Item: {
        ...this.keyFor(cursor.stream),
        stream: cursor.stream,
        blockNumber: cursor.blockNumber.toString(),
        blockHash: cursor.blockHash,
        updatedAt: cursor.updatedAt,
      },
    });
  }

  async delete(stream: string): Promise<void> {
    await this.client.delete({
      TableName: this.tableName,
      Key: this.keyFor(stream),
    });
  }
}
