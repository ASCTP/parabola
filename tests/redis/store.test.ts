import { describe, expect, it } from "vitest";
import type { TransferRecord } from "../../src/execution/contracts.js";
import {
  RELEASE_LEASE_LUA,
  RENEW_LEASE_LUA,
  type RedisClient,
  RedisIndexerCursorStore,
  type RedisSetOptions,
  RedisTransferStore,
} from "../../src/redis/index.js";

class FakeRedisClient implements RedisClient {
  private readonly strings = new Map<
    string,
    { value: string; expiresAt?: number }
  >();
  private readonly sets = new Map<string, Set<string>>();
  private readonly zsets = new Map<string, Map<string, number>>();
  now = 1_700_000_000_000;

  private readEntry(key: string): string | null {
    const entry = this.strings.get(key);
    if (!entry) {
      return null;
    }
    if (entry.expiresAt !== undefined && entry.expiresAt <= this.now) {
      this.strings.delete(key);
      return null;
    }
    return entry.value;
  }

  async get(key: string): Promise<string | null> {
    return this.readEntry(key);
  }

  async set(
    key: string,
    value: string,
    options?: RedisSetOptions,
  ): Promise<"OK" | null> {
    if (options?.nx && this.readEntry(key) !== null) {
      return null;
    }
    this.strings.set(key, {
      value,
      expiresAt: options?.px !== undefined ? this.now + options.px : undefined,
    });
    return "OK";
  }

  async del(...keys: string[]): Promise<number> {
    let deleted = 0;
    for (const key of keys) {
      if (this.strings.delete(key)) {
        deleted += 1;
      }
    }
    return deleted;
  }

  async sadd(key: string, ...members: string[]): Promise<number> {
    const set = this.sets.get(key) ?? new Set<string>();
    this.sets.set(key, set);
    let added = 0;
    for (const m of members) {
      if (!set.has(m)) {
        set.add(m);
        added += 1;
      }
    }
    return added;
  }

  async srem(key: string, ...members: string[]): Promise<number> {
    const set = this.sets.get(key);
    if (!set) return 0;
    let removed = 0;
    for (const m of members) {
      if (set.delete(m)) removed += 1;
    }
    return removed;
  }

  async smembers(key: string): Promise<string[]> {
    return [...(this.sets.get(key) ?? [])];
  }

  async zadd(key: string, score: number, member: string): Promise<number> {
    const zset = this.zsets.get(key) ?? new Map<string, number>();
    this.zsets.set(key, zset);
    const existed = zset.has(member);
    zset.set(member, score);
    return existed ? 0 : 1;
  }

  async zrem(key: string, ...members: string[]): Promise<number> {
    const zset = this.zsets.get(key);
    if (!zset) return 0;
    let removed = 0;
    for (const m of members) {
      if (zset.delete(m)) removed += 1;
    }
    return removed;
  }

  async zrange(key: string): Promise<string[]> {
    const zset = this.zsets.get(key);
    if (!zset) return [];
    return [...zset.entries()]
      .sort((a, b) => a[1] - b[1])
      .map(([member]) => member);
  }

  async eval(
    script: string,
    keys: readonly string[],
    args: readonly (string | number)[],
  ): Promise<unknown> {
    const key = keys[0] as string;
    const owner = String(args[0]);
    if (script === RENEW_LEASE_LUA) {
      const current = this.readEntry(key);
      if (current !== owner) return 0;
      const ttl = Number(args[1]);
      this.strings.set(key, { value: owner, expiresAt: this.now + ttl });
      return 1;
    }
    if (script === RELEASE_LEASE_LUA) {
      const current = this.readEntry(key);
      if (current !== owner) return 0;
      this.strings.delete(key);
      return 1;
    }
    throw new Error(`Unsupported Lua script in fake: ${script}`);
  }
}

function makeRecord(
  key: string,
  phase: TransferRecord["phase"],
): TransferRecord {
  return {
    idempotencyKey: key,
    phase,
    from: "arc",
    to: "stellar",
    network: "testnet",
    amount: "5.00",
    recipient: "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  };
}

describe("@asctp/parabola/redis", () => {
  it("supports exclusive claims, lease expiry, renewal, release, and CRUD", async () => {
    const redis = new FakeRedisClient();
    const store = new RedisTransferStore({ client: redis });

    expect(await store.create(makeRecord("ord-1", "planned"))).toBe(true);
    expect(await store.create(makeRecord("ord-1", "planned"))).toBe(false);
    expect((await store.list()).map((r) => r.idempotencyKey)).toEqual([
      "ord-1",
    ]);

    // Exclusive claim
    const claimA = await store.claim("ord-1", "worker-a", 1_000);
    expect(claimA.status).toBe("claimed");

    const claimB = await store.claim("ord-1", "worker-b", 1_000);
    expect(claimB.status).toBe("busy");

    // Only owner can renew
    expect(await store.renew("ord-1", "worker-b", 1_000)).toBe(false);
    expect(await store.renew("ord-1", "worker-a", 1_000)).toBe(true);

    // Advance clock past expiry -> renewal fails and worker-b can claim
    redis.now += 2_000;
    expect(await store.renew("ord-1", "worker-a", 1_000)).toBe(false);

    const claimB2 = await store.claim("ord-1", "worker-b", 1_000);
    expect(claimB2.status).toBe("claimed");

    // Release by wrong owner is a no-op; release by owner frees the lease
    await store.release("ord-1", "worker-a");
    expect((await store.claim("ord-1", "worker-c", 1_000)).status).toBe("busy");
    await store.release("ord-1", "worker-b");
    expect((await store.claim("ord-1", "worker-c", 1_000)).status).toBe(
      "claimed",
    );

    await store.put(makeRecord("ord-1", "minted"));
    expect((await store.get("ord-1"))?.phase).toBe("minted");

    await store.delete("ord-1");
    expect(await store.get("ord-1")).toBeUndefined();
  });

  it("round-trips bigint cursors in RedisIndexerCursorStore", async () => {
    const redis = new FakeRedisClient();
    const cursors = new RedisIndexerCursorStore({ client: redis });

    await cursors.put({
      stream: "arc:burns",
      blockNumber: 123_456n,
      blockHash: `0x${"cd".repeat(32)}`,
      updatedAt: 1_700_000_000_000,
    });

    const loaded = await cursors.get("arc:burns");
    expect(loaded?.blockNumber).toBe(123_456n);
    expect((await cursors.list()).length).toBe(1);

    await cursors.delete("arc:burns");
    expect(await cursors.get("arc:burns")).toBeUndefined();
  });
});
