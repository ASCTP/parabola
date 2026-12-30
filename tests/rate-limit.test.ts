import { describe, expect, it } from "vitest";
import {
  createApiServer,
  createRateLimiter,
  createStoreServer,
} from "../src/api.js";
import { main as runCli } from "../src/cli.js";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import { MemoryIndexerCursorStore } from "../src/indexer/cursor.js";
import { MemoryMetrics } from "../src/observability.js";

describe("RateLimiter token bucket with fake clock", () => {
  it("enforces burst capacity, continuous refill, and accurate header values", () => {
    let nowMs = 1_000_000;
    // 2 requests per 10s (1 token every 5s), burst of 3
    const limiter = createRateLimiter({
      read: { requests: 2, intervalMs: 10_000, burst: 3 },
      now: () => nowMs,
    });

    const d1 = limiter.consume("alice", "read");
    expect(d1).toEqual({
      allowed: true,
      group: "read",
      limit: 3,
      remaining: 2,
      resetSeconds: 5,
      retryAfterSeconds: 0,
    });

    const d2 = limiter.consume("alice", "read");
    expect(d2).toEqual({
      allowed: true,
      group: "read",
      limit: 3,
      remaining: 1,
      resetSeconds: 10,
      retryAfterSeconds: 0,
    });

    const d3 = limiter.consume("alice", "read");
    expect(d3).toEqual({
      allowed: true,
      group: "read",
      limit: 3,
      remaining: 0,
      resetSeconds: 15,
      retryAfterSeconds: 0,
    });

    // Exhausted -> rejected with Retry-After: 5s
    const d4 = limiter.consume("alice", "read");
    expect(d4).toEqual({
      allowed: false,
      group: "read",
      limit: 3,
      remaining: 0,
      resetSeconds: 15,
      retryAfterSeconds: 5,
    });

    // Advance 2.5s -> still 0.5 tokens (< 1), Retry-After: 3s
    nowMs += 2_500;
    const d5 = limiter.consume("alice", "read");
    expect(d5?.allowed).toBe(false);
    expect(d5?.retryAfterSeconds).toBe(3);

    // Advance another 2.5s (total 5s) -> 1 token refilled, allowed!
    nowMs += 2_500;
    const d6 = limiter.consume("alice", "read");
    expect(d6?.allowed).toBe(true);
    expect(d6?.remaining).toBe(0);

    // Advance 60s -> refilled up to burst cap (3), not beyond
    nowMs += 60_000;
    const d7 = limiter.consume("alice", "read");
    expect(d7?.allowed).toBe(true);
    expect(d7?.remaining).toBe(2);
  });

  it("enforces separate read and operate limits independently per caller", () => {
    const nowMs = 1_000_000;
    const limiter = createRateLimiter({
      read: { requests: 5, intervalMs: 60_000 },
      operate: { requests: 1, intervalMs: 60_000 },
      now: () => nowMs,
    });

    expect(limiter.consume("alice", "operate")?.allowed).toBe(true);
    expect(limiter.consume("alice", "operate")?.allowed).toBe(false);

    // Alice's read quota is unaffected by operate exhaustion
    expect(limiter.consume("alice", "read")?.allowed).toBe(true);
    expect(limiter.consume("alice", "read")?.remaining).toBe(3);

    // Bob's operate quota is independent of Alice's
    expect(limiter.consume("bob", "operate")?.allowed).toBe(true);
  });

  it("bounds tracked identities with LRU eviction", () => {
    const nowMs = 1_000_000;
    const limiter = createRateLimiter({
      read: { requests: 1, intervalMs: 60_000 },
      maxIdentities: 2,
      now: () => nowMs,
    });

    expect(limiter.consume("c1", "read")?.allowed).toBe(true);
    expect(limiter.consume("c2", "read")?.allowed).toBe(true);
    expect(limiter.trackedIdentities).toBe(2);

    // Touch c1 so c2 becomes the oldest
    expect(limiter.consume("c1", "read")?.allowed).toBe(false);

    // Adding c3 evicts c2; table stays bounded at 2
    expect(limiter.consume("c3", "read")?.allowed).toBe(true);
    expect(limiter.trackedIdentities).toBe(2);

    // c1 was retained (still exhausted), c2 was evicted (starts fresh)
    expect(limiter.consume("c1", "read")?.allowed).toBe(false);
    expect(limiter.consume("c2", "read")?.allowed).toBe(true);
  });

  it("validates invalid rule and maxIdentities options", () => {
    expect(() =>
      createRateLimiter({ read: { requests: 0, intervalMs: 1_000 } }),
    ).toThrow(RangeError);
    expect(() =>
      createRateLimiter({ read: { requests: 1, intervalMs: -1 } }),
    ).toThrow(RangeError);
    expect(() =>
      createRateLimiter({ read: { requests: 1, intervalMs: 1_000, burst: 0 } }),
    ).toThrow(RangeError);
    expect(() =>
      createRateLimiter({
        read: { requests: 1, intervalMs: 1_000 },
        maxIdentities: 0,
      }),
    ).toThrow(RangeError);
  });
});

describe("HTTP API and store server rate limiting integration", () => {
  it("keeps current behavior with no limit when rateLimit is omitted", async () => {
    const store = new MemoryTransferStore();
    const cursorStore = new MemoryIndexerCursorStore();
    const api = createApiServer({ store, cursorStore, port: 0 });
    const address = await api.listen();

    try {
      const res = await fetch(`${address.url}/transfers`);
      expect(res.status).toBe(200);
      expect(res.headers.get("ratelimit-limit")).toBeNull();
      expect(res.headers.get("ratelimit-remaining")).toBeNull();
      expect(res.headers.get("ratelimit-reset")).toBeNull();
    } finally {
      await api.close();
    }
  });

  it("returns standard RateLimit-* headers, 429 + Retry-After, and increments metrics on API server", async () => {
    let nowMs = 2_000_000;
    const store = new MemoryTransferStore();
    const cursorStore = new MemoryIndexerCursorStore();
    const metrics = new MemoryMetrics();

    await store.put({
      idempotencyKey: "order-1",
      phase: "burned",
      from: "arc",
      to: "stellar",
      network: "testnet",
      amount: "10",
      recipient: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
      burnTxHash: "0xburn1",
      createdAt: 1_000,
      updatedAt: 1_000,
    });

    const api = createApiServer({
      store,
      cursorStore,
      port: 0,
      metrics,
      rateLimit: {
        read: { requests: 2, intervalMs: 10_000 },
        operate: { requests: 1, intervalMs: 10_000 },
        now: () => nowMs,
      },
    });
    const address = await api.listen();

    try {
      // /health is exempt
      const health = await fetch(`${address.url}/health`);
      expect(health.status).toBe(200);
      expect(health.headers.get("ratelimit-limit")).toBeNull();

      // Read 1 & 2 succeed with headers
      const r1 = await fetch(`${address.url}/transfers`);
      expect(r1.status).toBe(200);
      expect(r1.headers.get("ratelimit-limit")).toBe("2");
      expect(r1.headers.get("ratelimit-remaining")).toBe("1");
      expect(r1.headers.get("ratelimit-reset")).toBe("5");

      const r2 = await fetch(`${address.url}/transfers`);
      expect(r2.status).toBe(200);
      expect(r2.headers.get("ratelimit-remaining")).toBe("0");

      // Read 3 rejected with 429 + Retry-After
      const r3 = await fetch(`${address.url}/transfers`);
      expect(r3.status).toBe(429);
      expect(r3.headers.get("retry-after")).toBe("5");
      expect(r3.headers.get("ratelimit-remaining")).toBe("0");

      // Operate route has its own separate bucket (1 allowed, 2nd rejected)
      const op1 = await fetch(`${address.url}/transfers/order-1/reconcile`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ burnTxHash: "0xburn1", mintTxHash: "0xmint1" }),
      });
      expect(op1.status).toBe(200);
      expect(op1.headers.get("ratelimit-limit")).toBe("1");
      expect(op1.headers.get("ratelimit-remaining")).toBe("0");

      const op2 = await fetch(`${address.url}/transfers/order-1/reconcile`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ burnTxHash: "0xburn1", mintTxHash: "0xmint1" }),
      });
      expect(op2.status).toBe(429);
      expect(op2.headers.get("retry-after")).toBe("10");

      // Different bearer token gets its own identity bucket
      const rOtherCaller = await fetch(`${address.url}/transfers`, {
        headers: { authorization: "Bearer caller-two" },
      });
      expect(rOtherCaller.status).toBe(200);

      // Advance fake clock -> original caller refills
      nowMs += 10_000;
      const rAfterRefill = await fetch(`${address.url}/transfers`);
      expect(rAfterRefill.status).toBe(200);

      // Metrics recorded per route_group
      const rejected = metrics
        .snapshot()
        .filter((s) => s.name === "parabola_rate_limit_rejected_total");
      expect(rejected).toHaveLength(2);
      expect(rejected.map((s) => s.labels)).toEqual([
        { route_group: "read" },
        { route_group: "operate" },
      ]);
    } finally {
      await api.close();
    }
  });

  it("enforces rate limits on store server routes", async () => {
    const transferStore = new MemoryTransferStore();
    const cursorStore = new MemoryIndexerCursorStore();
    const metrics = new MemoryMetrics();

    const storeServer = createStoreServer({
      transferStore,
      cursorStore,
      port: 0,
      metrics,
      rateLimit: {
        read: { requests: 1, intervalMs: 60_000 },
        operate: { requests: 1, intervalMs: 60_000 },
        identity: (req) => String(req.headers["x-caller"] ?? "anon"),
      },
    });
    const address = await storeServer.listen();

    try {
      const ok = await fetch(`${address.url}/transfers`, {
        headers: { "x-caller": "svc-a" },
      });
      expect(ok.status).toBe(200);
      expect(ok.headers.get("ratelimit-limit")).toBe("1");
      expect(ok.headers.get("ratelimit-remaining")).toBe("0");

      const limited = await fetch(`${address.url}/transfers`, {
        headers: { "x-caller": "svc-a" },
      });
      expect(limited.status).toBe(429);
      expect(limited.headers.get("retry-after")).toBe("60");

      const other = await fetch(`${address.url}/transfers`, {
        headers: { "x-caller": "svc-b" },
      });
      expect(other.status).toBe(200);
    } finally {
      await storeServer.close();
    }
  });

  it("rejects burst flags in CLI when no base rate limit is specified", async () => {
    let stderr = "";
    const io = {
      stdout: { write() {} },
      stderr: {
        write(chunk: string) {
          stderr += chunk;
        },
      },
    };
    const code = await runCli(["serve", "--rate-limit-read-burst", "10"], io);
    expect(code).toBe(1);
    expect(stderr).toContain("--rate-limit-read or --rate-limit-operate");
  });
});
