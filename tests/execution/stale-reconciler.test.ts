import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { main as runCli } from "../../src/cli.js";
import {
  FileTransferStore,
  MAX_TRANSFER_PAGE_LIMIT,
  MemoryTransferStore,
  reconcileStale,
  type StaleReconcileProgress,
  type TransferPage,
  type TransferPageOptions,
  type TransferQuery,
  type TransferRecord,
  type TransferStore,
} from "../../src/execution/index.js";
import { MemoryIndexerCursorStore } from "../../src/indexer/cursor.js";
import { MemoryMetrics } from "../../src/observability.js";
import { createIndexerWorker } from "../../src/worker.js";

function makeRecord(overrides: Partial<TransferRecord> = {}): TransferRecord {
  const createdAt = overrides.createdAt ?? 1_000;
  return {
    idempotencyKey: overrides.idempotencyKey ?? "order-1",
    phase: overrides.phase ?? "burning",
    from: overrides.from ?? "arc",
    to: overrides.to ?? "stellar",
    network: overrides.network ?? "testnet",
    amount: overrides.amount ?? "10.00",
    recipient:
      overrides.recipient ??
      "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    burnTxHash: overrides.burnTxHash ?? "0xburn1",
    createdAt,
    updatedAt: overrides.updatedAt ?? createdAt,
    ...overrides,
  };
}

describe("reconcileStale bulk sweeper", () => {
  it("uses store.query when available and returns a stable summary", async () => {
    const base = new MemoryTransferStore();
    const querySpy = vi.fn(
      async (
        _filter?: TransferQuery,
        page?: TransferPageOptions,
      ): Promise<TransferPage> =>
        page?.cursor === undefined
          ? {
              transfers: [
                makeRecord({ idempotencyKey: "fresh", updatedAt: 940_001 }),
              ],
              nextCursor: "page-2",
            }
          : {
              transfers: [
                makeRecord({
                  idempotencyKey: "k1",
                  phase: "burning",
                  updatedAt: 1_000,
                }),
              ],
            },
    );
    await base.put(
      makeRecord({ idempotencyKey: "k1", phase: "burning", updatedAt: 1_000 }),
    );
    const store: TransferStore = Object.assign(base, {
      query: querySpy,
    });

    const summary = await reconcileStale(store, {
      now: 1_000_000,
      staleAfterMs: 60_000,
      rateLimitPerSecond: 0,
      resolveEvidence: async () => ({
        burnTxHash: "0xburn1",
        mintTxHash: "0xmint1",
      }),
    });

    expect(querySpy.mock.calls).toEqual([
      [
        { phase: expect.any(Array) },
        { limit: MAX_TRANSFER_PAGE_LIMIT, cursor: undefined },
      ],
      [
        { phase: expect.any(Array) },
        { limit: MAX_TRANSFER_PAGE_LIMIT, cursor: "page-2" },
      ],
    ]);
    expect(summary).toMatchObject({
      scanned: 1,
      repaired: 1,
      unchanged: 0,
      failed: 0,
      skipped: 0,
    });
    expect(summary.results).toEqual([
      { idempotencyKey: "k1", status: "repaired", phase: "minted" },
    ]);
  });

  it("enforces the concurrency limit across parallel reconciliations", async () => {
    const store = new MemoryTransferStore();
    for (let i = 0; i < 12; i += 1) {
      await store.put(
        makeRecord({
          idempotencyKey: `conc-${i}`,
          phase: "burned",
          burnTxHash: `0xburn-${i}`,
          updatedAt: 1_000,
        }),
      );
    }

    let inFlight = 0;
    let peakInFlight = 0;

    const summary = await reconcileStale(store, {
      now: 1_000_000,
      staleAfterMs: 1_000,
      concurrency: 3,
      rateLimitPerSecond: 0,
      resolveEvidence: async (record) => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 15));
        inFlight -= 1;
        return {
          burnTxHash: record.burnTxHash,
          mintTxHash: `0xmint-${record.idempotencyKey}`,
        };
      },
    });

    expect(summary.repaired).toBe(12);
    expect(peakInFlight).toBeLessThanOrEqual(3);
    expect(peakInFlight).toBeGreaterThanOrEqual(2);
  });

  it("enforces the shared rate limit across concurrent workers using a deterministic clock", async () => {
    const store = new MemoryTransferStore();
    for (let i = 0; i < 5; i += 1) {
      await store.put(
        makeRecord({
          idempotencyKey: `rl-${i}`,
          phase: "burned",
          burnTxHash: `0xburn-${i}`,
          updatedAt: 1_000,
        }),
      );
    }

    let nowMs = 100_000;
    const initialNowMs = nowMs;
    const sleeps: number[] = [];

    // 2 requests per second -> 500ms minimum spacing between starts
    const summary = await reconcileStale(store, {
      now: 1_000_000,
      staleAfterMs: 1_000,
      concurrency: 4,
      rateLimitPerSecond: 2,
      clock: () => nowMs,
      sleep: async (ms) => {
        sleeps.push(ms);
        nowMs += ms;
      },
      resolveEvidence: async (record) => ({
        burnTxHash: record.burnTxHash,
        mintTxHash: `0xmint-${record.idempotencyKey}`,
      }),
    });

    expect(summary.repaired).toBe(5);
    expect(sleeps).toEqual([500, 500, 500, 500]);
    expect(nowMs - initialNowMs).toBe(2_000);
  });

  it("continues sweeping when one record fails, skips leased records, and reports progress & metrics", async () => {
    const store = new MemoryTransferStore();
    const metrics = new MemoryMetrics();
    const progressEvents: StaleReconcileProgress[] = [];

    await store.put(
      makeRecord({
        idempotencyKey: "ok-repair",
        phase: "burned",
        burnTxHash: "0xburn-ok",
        updatedAt: 1_000,
      }),
    );
    await store.put(
      makeRecord({
        idempotencyKey: "will-fail",
        phase: "burned",
        burnTxHash: "0xburn-fail",
        updatedAt: 1_000,
      }),
    );
    await store.put(
      makeRecord({
        idempotencyKey: "already-leased",
        phase: "burned",
        burnTxHash: "0xburn-leased",
        updatedAt: 1_000,
      }),
    );
    await store.put(
      makeRecord({
        idempotencyKey: "unchanged-1",
        phase: "burned",
        burnTxHash: "0xburn-unchanged",
        updatedAt: 1_000,
      }),
    );
    await store.put(
      makeRecord({
        idempotencyKey: "no-evidence-1",
        phase: "planned",
        burnTxHash: undefined,
        updatedAt: 1_000,
      }),
    );

    await store.claim("already-leased", "other-worker", 60_000);

    const summary = await reconcileStale(store, {
      now: 1_000_000,
      staleAfterMs: 1_000,
      concurrency: 2,
      rateLimitPerSecond: 0,
      metrics,
      onProgress: (p) => progressEvents.push(p),
      resolveEvidence: async (record) => {
        if (record.idempotencyKey === "will-fail") {
          throw new Error("RPC timeout");
        }
        if (record.idempotencyKey === "ok-repair") {
          return { burnTxHash: record.burnTxHash, mintTxHash: "0xmint-ok" };
        }
        if (record.idempotencyKey === "unchanged-1") {
          return { burnTxHash: record.burnTxHash };
        }
        return undefined;
      },
    });

    expect(summary).toMatchObject({
      scanned: 5,
      repaired: 1,
      unchanged: 1,
      failed: 1,
      skipped: 2,
    });
    expect(progressEvents).toHaveLength(5);
    expect(progressEvents[progressEvents.length - 1]?.completed).toBe(5);

    const samples = metrics.snapshot();
    expect(
      samples.filter(
        (s) => s.name === "parabola_reconcile_stale_records_total",
      ),
    ).toHaveLength(5);
    expect(
      samples.filter(
        (s) => s.name === "parabola_reconcile_stale_sweep_duration_ms",
      ),
    ).toHaveLength(1);
  });

  it("validates invalid options", async () => {
    const store = new MemoryTransferStore();
    await expect(reconcileStale(store, { concurrency: 0 })).rejects.toThrow(
      RangeError,
    );
    await expect(reconcileStale(store, { staleAfterMs: -1 })).rejects.toThrow(
      RangeError,
    );
    await expect(
      reconcileStale(store, { rateLimitPerSecond: -5 }),
    ).rejects.toThrow(RangeError);
    await expect(reconcileStale(store, { limit: -1 })).rejects.toThrow(
      RangeError,
    );
  });
});

describe("worker task and CLI --stale integration", () => {
  it("runs stale-reconcile as an optional worker task respecting its interval", async () => {
    const store = new MemoryTransferStore();
    const cursorStore = new MemoryIndexerCursorStore();
    let nowMs = 1_000_000;

    await store.put(
      makeRecord({
        idempotencyKey: "w-1",
        phase: "burning",
        burnTxHash: "0xburn-w1",
        updatedAt: 1_000,
      }),
    );

    const runtime = {
      syncArcBurns: vi.fn(),
      syncArcMints: vi.fn(),
      syncStellarBurns: vi.fn(),
      syncStellarMints: vi.fn(),
    };

    const worker = createIndexerWorker({
      runtime,
      cursorStore,
      staleReconcile: {
        store,
        staleAfterMs: 1_000,
        rateLimitPerSecond: 0,
        intervalMs: 60_000,
        clock: () => nowMs,
        resolveEvidence: async (record) => ({
          burnTxHash: record.burnTxHash,
          mintTxHash: "0xmint-w1",
        }),
      },
    });

    const cycle1 = await worker.runOnce();
    expect(cycle1.tasks).toHaveLength(1);
    expect(cycle1.tasks[0]?.task).toBe("stale-reconcile");
    expect(cycle1.tasks[0]?.ok).toBe(true);
    expect(cycle1.tasks[0]?.result).toMatchObject({ scanned: 1, repaired: 1 });

    // Within staleReconcile.intervalMs -> skipped sweep (scanned: 0)
    nowMs += 10_000;
    const cycle2 = await worker.runOnce();
    expect(cycle2.tasks[0]?.result).toMatchObject({ scanned: 0, repaired: 0 });
  });

  it("runs parabola reconcile --stale from the CLI", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parabola-stale-cli-"));
    try {
      const store = new FileTransferStore(dir);
      await store.put(
        makeRecord({
          idempotencyKey: "cli-stale-1",
          phase: "burning",
          burnTxHash: "0xburn-cli",
          updatedAt: 1_000,
        }),
      );

      let stdout = "";
      let stderr = "";
      const io = {
        stdout: {
          write(chunk: string) {
            stdout += chunk;
          },
        },
        stderr: {
          write(chunk: string) {
            stderr += chunk;
          },
        },
      };

      const code = await runCli(
        [
          "reconcile",
          "--stale",
          "--store-dir",
          dir,
          "--stale-after",
          "1000",
          "--concurrency",
          "2",
          "--rate-limit",
          "0",
          "--json",
        ],
        io,
      );
      expect(code).toBe(0);
      expect(stderr).toBe("");
      const parsed = JSON.parse(stdout) as {
        scanned: number;
        repaired: number;
      };
      expect(parsed.scanned).toBe(1);
      expect(parsed.repaired).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
