import type {
  TransferClaim,
  TransferListQuery,
  TransferRecord,
  TransferStore,
} from "../execution/contracts.js";
import { matchesTransferQuery } from "../execution/record.js";
import type { TransferPhase } from "../kernel/state.js";
import {
  type DynamoClient,
  type DynamoItem,
  type DynamoStoreOptions,
  DynamoVersionConflictError,
  isConditionalCheckFailed,
  resolveDynamoOptions,
} from "./contracts.js";

const TRANSFER_PREFIX = "TRANSFER#";
const LEASE_PREFIX = "LEASE#";
const TRANSFER_INDEX_KEY = "TRANSFER";

function assertOwner(owner: string): void {
  if (typeof owner !== "string" || owner.trim() === "") {
    throw new RangeError("owner must not be empty");
  }
}

function assertLeaseMs(leaseMs: number): void {
  if (!Number.isInteger(leaseMs) || leaseMs <= 0) {
    throw new RangeError("leaseMs must be a positive integer");
  }
}

function serialize(record: TransferRecord): string {
  return JSON.stringify(record, (_key, value) =>
    typeof value === "bigint" ? value.toString() : value,
  );
}

function recordOf(item: DynamoItem): TransferRecord {
  return JSON.parse(String(item.record)) as TransferRecord;
}

/** Index sort key: phase, then update time (zero padded so it sorts as text), then key. */
function indexSortKey(record: TransferRecord): string {
  const updated = Math.max(0, Math.floor(record.updatedAt));
  return `${record.phase}#${String(updated).padStart(16, "0")}#${record.idempotencyKey}`;
}

export interface DynamoTransferStoreOptions extends DynamoStoreOptions {
  /** Clock for lease expiry (default `Date.now`). Keep hosts in sync with NTP. */
  now?: () => number;
}

/**
 * `TransferStore` on one DynamoDB table (see `dynamoTableDefinition`).
 *
 * - `create` writes only if the key does not exist.
 * - `put` is versioned: it writes only if the record is unchanged since it
 *   was read, and otherwise throws `DynamoVersionConflictError` instead of
 *   silently overwriting a newer record.
 * - Leases are separate items, so a key can be claimed before its record
 *   exists. `claim`, `renew` and `release` are single conditional writes on
 *   the owner and expiry, so exactly one caller holds a lease.
 * - `list` and `listByPhase` read the phase and update time index, which
 *   DynamoDB updates eventually; `get` is strongly consistent.
 */
export class DynamoTransferStore implements TransferStore {
  private readonly client: DynamoClient;
  private readonly tableName: string;
  private readonly indexName: string;
  private readonly pageSize: number | undefined;
  private readonly now: () => number;

  constructor(client: DynamoClient, options: DynamoTransferStoreOptions) {
    const resolved = resolveDynamoOptions(options);
    this.client = client;
    this.tableName = resolved.tableName;
    this.indexName = resolved.indexName;
    this.pageSize = resolved.pageSize;
    this.now = options.now ?? (() => Date.now());
  }

  async get(idempotencyKey: string): Promise<TransferRecord | undefined> {
    const item = await this.item(idempotencyKey);
    return item ? recordOf(item) : undefined;
  }

  /** Every transfer in creation order, filtered like the memory and file stores. */
  async list(query: TransferListQuery = {}): Promise<TransferRecord[]> {
    const records = await this.queryIndex(
      "#pk = :pk",
      { "#pk": "gsi1pk" },
      { ":pk": TRANSFER_INDEX_KEY },
    );
    return records
      .filter((record) => matchesTransferQuery(record, query))
      .sort(
        (a, b) =>
          a.createdAt - b.createdAt ||
          a.idempotencyKey.localeCompare(b.idempotencyKey),
      );
  }

  /** Transfers in one phase, least recently updated first. */
  async listByPhase(phase: TransferPhase): Promise<TransferRecord[]> {
    return this.queryIndex(
      "#pk = :pk AND begins_with(#sk, :phase)",
      { "#pk": "gsi1pk", "#sk": "gsi1sk" },
      { ":pk": TRANSFER_INDEX_KEY, ":phase": `${phase}#` },
    );
  }

  async create(record: TransferRecord): Promise<boolean> {
    try {
      await this.client.put({
        TableName: this.tableName,
        Item: this.itemFor(record, 1),
        ConditionExpression: "attribute_not_exists(#pk)",
        ExpressionAttributeNames: { "#pk": "pk" },
      });
      return true;
    } catch (err) {
      if (isConditionalCheckFailed(err)) {
        return false;
      }
      throw err;
    }
  }

  async put(record: TransferRecord): Promise<void> {
    const version = Number(
      (await this.item(record.idempotencyKey))?.version ?? 0,
    );
    try {
      await this.client.put({
        TableName: this.tableName,
        Item: this.itemFor(record, version + 1),
        ...(version === 0
          ? {
              ConditionExpression: "attribute_not_exists(#pk)",
              ExpressionAttributeNames: { "#pk": "pk" },
            }
          : {
              ConditionExpression: "#version = :version",
              ExpressionAttributeNames: { "#version": "version" },
              ExpressionAttributeValues: { ":version": version },
            }),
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
      Key: this.recordKey(idempotencyKey),
    });
    await this.client.delete({
      TableName: this.tableName,
      Key: this.leaseKey(idempotencyKey),
    });
  }

  async claim(
    idempotencyKey: string,
    owner: string,
    leaseMs: number,
  ): Promise<TransferClaim> {
    assertOwner(owner);
    assertLeaseMs(leaseMs);
    const now = this.now();
    let status: TransferClaim["status"] = "claimed";
    try {
      await this.client.update({
        TableName: this.tableName,
        Key: this.leaseKey(idempotencyKey),
        UpdateExpression: "SET #owner = :owner, #expiresAt = :expiresAt",
        ConditionExpression:
          "attribute_not_exists(#pk) OR #owner = :owner OR #expiresAt <= :now",
        ExpressionAttributeNames: {
          "#pk": "pk",
          "#owner": "owner",
          "#expiresAt": "expiresAt",
        },
        ExpressionAttributeValues: {
          ":owner": owner,
          ":expiresAt": now + leaseMs,
          ":now": now,
        },
      });
    } catch (err) {
      if (!isConditionalCheckFailed(err)) {
        throw err;
      }
      status = "busy";
    }
    const record = await this.get(idempotencyKey);
    return record ? { status, record } : { status };
  }

  async renew(
    idempotencyKey: string,
    owner: string,
    leaseMs: number,
  ): Promise<boolean> {
    assertOwner(owner);
    assertLeaseMs(leaseMs);
    const now = this.now();
    try {
      await this.client.update({
        TableName: this.tableName,
        Key: this.leaseKey(idempotencyKey),
        UpdateExpression: "SET #expiresAt = :expiresAt",
        ConditionExpression: "#owner = :owner AND #expiresAt > :now",
        ExpressionAttributeNames: {
          "#owner": "owner",
          "#expiresAt": "expiresAt",
        },
        ExpressionAttributeValues: {
          ":owner": owner,
          ":expiresAt": now + leaseMs,
          ":now": now,
        },
      });
      return true;
    } catch (err) {
      if (isConditionalCheckFailed(err)) {
        return false;
      }
      throw err;
    }
  }

  async release(idempotencyKey: string, owner: string): Promise<void> {
    assertOwner(owner);
    try {
      await this.client.delete({
        TableName: this.tableName,
        Key: this.leaseKey(idempotencyKey),
        ConditionExpression: "#owner = :owner",
        ExpressionAttributeNames: { "#owner": "owner" },
        ExpressionAttributeValues: { ":owner": owner },
      });
    } catch (err) {
      if (!isConditionalCheckFailed(err)) {
        throw err;
      }
    }
  }

  private recordKey(idempotencyKey: string): DynamoItem {
    return { pk: `${TRANSFER_PREFIX}${idempotencyKey}`, sk: "RECORD" };
  }

  private leaseKey(idempotencyKey: string): DynamoItem {
    return { pk: `${LEASE_PREFIX}${idempotencyKey}`, sk: "LEASE" };
  }

  private async item(idempotencyKey: string): Promise<DynamoItem | undefined> {
    const res = await this.client.get({
      TableName: this.tableName,
      Key: this.recordKey(idempotencyKey),
      ConsistentRead: true,
    });
    return res.Item;
  }

  private itemFor(record: TransferRecord, version: number): DynamoItem {
    return {
      ...this.recordKey(record.idempotencyKey),
      gsi1pk: TRANSFER_INDEX_KEY,
      gsi1sk: indexSortKey(record),
      phase: record.phase,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      version,
      record: serialize(record),
    };
  }

  /** Reads every page of an index query. */
  private async queryIndex(
    keyCondition: string,
    names: Record<string, string>,
    values: DynamoItem,
  ): Promise<TransferRecord[]> {
    const records: TransferRecord[] = [];
    let startKey: DynamoItem | undefined;
    do {
      const page = await this.client.query({
        TableName: this.tableName,
        IndexName: this.indexName,
        KeyConditionExpression: keyCondition,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ...(this.pageSize === undefined ? {} : { Limit: this.pageSize }),
        ...(startKey === undefined ? {} : { ExclusiveStartKey: startKey }),
      });
      for (const item of page.Items ?? []) {
        records.push(recordOf(item));
      }
      startKey = page.LastEvaluatedKey;
    } while (startKey !== undefined);
    return records;
  }
}
