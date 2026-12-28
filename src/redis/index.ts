import type {
  TransferClaim,
  TransferRecord,
  TransferStore,
} from "../execution/contracts.js";
import type { IndexerCursor, IndexerCursorStore } from "../indexer/cursor.js";

export interface RedisSetOptions {
  nx?: boolean;
  px?: number;
}

/**
 * Minimal Redis client interface satisfied by ioredis, node-redis (via a thin adapter),
 * or Upstash Redis without adding any runtime dependency to `@asctp/parabola`.
 */
export interface RedisClient {
  get(key: string): Promise<string | null>;
  set(
    key: string,
    value: string,
    options?: RedisSetOptions,
  ): Promise<"OK" | null>;
  del(...keys: string[]): Promise<number>;
  sadd(key: string, ...members: string[]): Promise<number>;
  srem(key: string, ...members: string[]): Promise<number>;
  smembers(key: string): Promise<string[]>;
  zadd(key: string, score: number, member: string): Promise<number>;
  zrem(key: string, ...members: string[]): Promise<number>;
  zrange(key: string, start: number, stop: number): Promise<string[]>;
  eval(
    script: string,
    keys: readonly string[],
    args: readonly (string | number)[],
  ): Promise<unknown>;
}

export const RENEW_LEASE_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("PEXPIRE", KEYS[1], tonumber(ARGV[2]))
end
return 0
`.trim();

export const RELEASE_LEASE_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`.trim();

export interface RedisStoreOptions {
  client: RedisClient;
  /** Key prefix. Default: "parabola". */
  prefix?: string;
}

export class RedisTransferStore implements TransferStore {
  private readonly client: RedisClient;
  private readonly prefix: string;

  constructor(options: RedisStoreOptions) {
    this.client = options.client;
    this.prefix = options.prefix ?? "parabola";
  }

  private recordKey(idempotencyKey: string): string {
    return `${this.prefix}:transfer:${idempotencyKey}`;
  }

  private leaseKey(idempotencyKey: string): string {
    return `${this.prefix}:lease:${idempotencyKey}`;
  }

  private indexKey(): string {
    return `${this.prefix}:transfers:by_updated`;
  }

  private phaseKey(phase: string): string {
    return `${this.prefix}:transfers:phase:${phase}`;
  }

  async get(idempotencyKey: string): Promise<TransferRecord | undefined> {
    const raw = await this.client.get(this.recordKey(idempotencyKey));
    if (raw === null) {
      return undefined;
    }
    return JSON.parse(raw) as TransferRecord;
  }

  async list(): Promise<TransferRecord[]> {
    const keys = await this.client.zrange(this.indexKey(), 0, -1);
    const records: TransferRecord[] = [];
    for (const key of keys) {
      const record = await this.get(key);
      if (record) {
        records.push(record);
      }
    }
    return records.sort(
      (a, b) =>
        a.createdAt - b.createdAt ||
        a.idempotencyKey.localeCompare(b.idempotencyKey),
    );
  }

  async create(record: TransferRecord): Promise<boolean> {
    const res = await this.client.set(
      this.recordKey(record.idempotencyKey),
      JSON.stringify(record),
      { nx: true },
    );
    if (res !== "OK") {
      return false;
    }
    await this.client.zadd(
      this.indexKey(),
      record.updatedAt,
      record.idempotencyKey,
    );
    await this.client.sadd(this.phaseKey(record.phase), record.idempotencyKey);
    return true;
  }

  async put(record: TransferRecord): Promise<void> {
    const previous = await this.get(record.idempotencyKey);
    await this.client.set(
      this.recordKey(record.idempotencyKey),
      JSON.stringify(record),
    );
    await this.client.zadd(
      this.indexKey(),
      record.updatedAt,
      record.idempotencyKey,
    );
    if (previous && previous.phase !== record.phase) {
      await this.client.srem(
        this.phaseKey(previous.phase),
        record.idempotencyKey,
      );
    }
    await this.client.sadd(this.phaseKey(record.phase), record.idempotencyKey);
  }

  async delete(idempotencyKey: string): Promise<void> {
    const existing = await this.get(idempotencyKey);
    await this.client.del(
      this.recordKey(idempotencyKey),
      this.leaseKey(idempotencyKey),
    );
    await this.client.zrem(this.indexKey(), idempotencyKey);
    if (existing) {
      await this.client.srem(this.phaseKey(existing.phase), idempotencyKey);
    }
  }

  async claim(
    idempotencyKey: string,
    owner: string,
    leaseMs: number,
  ): Promise<TransferClaim> {
    const key = this.leaseKey(idempotencyKey);
    const acquired = await this.client.set(key, owner, {
      nx: true,
      px: leaseMs,
    });
    if (acquired === "OK") {
      const record = await this.get(idempotencyKey);
      return record ? { status: "claimed", record } : { status: "claimed" };
    }

    // Re-entrant claim by the same owner refreshes TTL atomically
    const renewed = await this.renew(idempotencyKey, owner, leaseMs);
    const record = await this.get(idempotencyKey);
    if (renewed) {
      return record ? { status: "claimed", record } : { status: "claimed" };
    }
    return { status: "busy", record };
  }

  async renew(
    idempotencyKey: string,
    owner: string,
    leaseMs: number,
  ): Promise<boolean> {
    const result = await this.client.eval(
      RENEW_LEASE_LUA,
      [this.leaseKey(idempotencyKey)],
      [owner, leaseMs],
    );
    return Number(result) === 1;
  }

  async release(idempotencyKey: string, owner: string): Promise<void> {
    await this.client.eval(
      RELEASE_LEASE_LUA,
      [this.leaseKey(idempotencyKey)],
      [owner],
    );
  }
}

export class RedisIndexerCursorStore implements IndexerCursorStore {
  private readonly client: RedisClient;
  private readonly prefix: string;

  constructor(options: RedisStoreOptions) {
    this.client = options.client;
    this.prefix = options.prefix ?? "parabola";
  }

  private cursorKey(stream: string): string {
    return `${this.prefix}:cursor:${stream}`;
  }

  private cursorSetKey(): string {
    return `${this.prefix}:cursors`;
  }

  async get(stream: string): Promise<IndexerCursor | undefined> {
    const raw = await this.client.get(this.cursorKey(stream));
    if (raw === null) {
      return undefined;
    }
    const parsed = JSON.parse(raw) as {
      stream: string;
      blockNumber: string;
      blockHash: `0x${string}`;
      updatedAt: number;
    };
    return {
      stream: parsed.stream,
      blockNumber: BigInt(parsed.blockNumber),
      blockHash: parsed.blockHash,
      updatedAt: parsed.updatedAt,
    };
  }

  async put(cursor: IndexerCursor): Promise<void> {
    await this.client.set(
      this.cursorKey(cursor.stream),
      JSON.stringify({
        stream: cursor.stream,
        blockNumber: cursor.blockNumber.toString(),
        blockHash: cursor.blockHash,
        updatedAt: cursor.updatedAt,
      }),
    );
    await this.client.sadd(this.cursorSetKey(), cursor.stream);
  }

  async delete(stream: string): Promise<void> {
    await this.client.del(this.cursorKey(stream));
    await this.client.srem(this.cursorSetKey(), stream);
  }

  async list(): Promise<IndexerCursor[]> {
    const streams = await this.client.smembers(this.cursorSetKey());
    const cursors: IndexerCursor[] = [];
    for (const stream of streams.sort()) {
      const cursor = await this.get(stream);
      if (cursor) {
        cursors.push(cursor);
      }
    }
    return cursors;
  }
}
