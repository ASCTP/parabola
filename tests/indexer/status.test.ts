import { describe, expect, it, vi } from "vitest";
import type { Hex } from "viem";
import { MemoryTransferStore } from "../../src/execution/memory-store.js";
import { syncArcBurns } from "../../src/indexer/arc-sync.js";
import { MemoryIndexerCursorStore } from "../../src/indexer/cursor.js";
import {
  DEFAULT_INDEXER_THRESHOLDS,
  getIndexerStatus,
  recordIndexerSyncMetrics,
} from "../../src/indexer/status.js";
import { syncStellarMints } from "../../src/indexer/stellar-sync.js";
import { MemoryMetrics } from "../../src/observability.js";

const HASH_A = `0x${"a".repeat(64)}` as Hex;
const HASH_B = `0x${"b".repeat(64)}` as Hex;

describe("indexer lag and freshness metrics", () => {
  it("records gauges and counters on successful Arc sync cycle", async () => {
    const store = new MemoryTransferStore();
    const cursorStore = new MemoryIndexerCursorStore();
    const metrics = new MemoryMetrics();
    let clock = 10_000;

    await cursorStore.put({
      stream: "arc:mainnet:burns",
      blockNumber: 100n,
      blockHash: HASH_A,
      updatedAt: 5_000,
    });

    const result = await syncArcBurns(store, {
      network: "mainnet",
      startBlock: 90n,
      confirmations: 5,
      cursorStore,
      metrics,
      now: () => clock,
      reader: {
        getBlockNumber: async () => 105n,
        getBlock: async (n) =>
          n === 100n ? { hash: HASH_A } : { hash: HASH_B },
      },
    });

    expect(result.headBlock).toBe(105n);
    const samples = metrics.snapshot();
    const labels = { chain: "arc", kind: "burns", network: "mainnet" };

    expect(samples).toContainEqual(
      expect.objectContaining({
        name: "parabola_indexer_sync_cycles_total",
        kind: "counter",
        value: 1,
        labels: { ...labels, status: "ok" },
      }),
    );
    expect(samples).toContainEqual(
      expect.objectContaining({
        name: "parabola_indexer_head_position",
        kind: "gauge",
        value: 105,
        labels,
      }),
    );
    expect(samples).toContainEqual(
      expect.objectContaining({
        name: "parabola_indexer_cursor_position",
        kind: "gauge",
        value: 100,
        labels,
      }),
    );
    expect(samples).toContainEqual(
      expect.objectContaining({
        name: "parabola_indexer_lag",
        kind: "gauge",
        value: 5,
        labels,
      }),
    );
    expect(samples).toContainEqual(
      expect.objectContaining({
        name: "parabola_indexer_cursor_age_seconds",
        kind: "gauge",
        value: 5,
        labels,
      }),
    );
    clock += 1000;
  });

  it("records failure counters when a Stellar sync cycle throws", async () => {
    const store = new MemoryTransferStore();
    const cursorStore = new MemoryIndexerCursorStore();
    const metrics = new MemoryMetrics();

    await expect(
      syncStellarMints(store, {
        network: "testnet",
        startLedger: 100,
        cursorStore,
        metrics,
        ledgerReader: {
          getLatestLedger: async () => {
            throw new Error("RPC down");
          },
          getLedger: async () => undefined,
        },
      }),
    ).rejects.toThrow("RPC down");

    const samples = metrics.snapshot();
    const labels = { chain: "stellar", kind: "mints", network: "testnet" };

    expect(samples).toContainEqual(
      expect.objectContaining({
        name: "parabola_indexer_sync_cycles_total",
        kind: "counter",
        value: 1,
        labels: { ...labels, status: "error" },
      }),
    );
    expect(samples).toContainEqual(
      expect.objectContaining({
        name: "parabola_indexer_sync_failures_total",
        kind: "counter",
        value: 1,
        labels,
      }),
    );
  });

  it("records matched, unmatched, and ambiguous event counters", () => {
    const metrics = new MemoryMetrics();
    recordIndexerSyncMetrics(metrics, {
      chain: "arc",
      kind: "mints",
      network: "testnet",
      status: "ok",
      head: 500n,
      cursor: {
        stream: "arc:testnet:mints",
        blockNumber: 498n,
        blockHash: HASH_A,
        updatedAt: 9_000,
      },
      now: 10_000,
      summary: {
        reconciled: [{} as never, {} as never],
        unmatched: [{} as never],
        ambiguous: [{} as never, {} as never, {} as never],
        skipped: [],
        busy: [],
      },
    });

    const samples = metrics.snapshot();
    const base = { chain: "arc", kind: "mints", network: "testnet" };
    expect(samples).toContainEqual(
      expect.objectContaining({
        name: "parabola_indexer_events_total",
        value: 2,
        labels: { ...base, outcome: "matched" },
      }),
    );
    expect(samples).toContainEqual(
      expect.objectContaining({
        name: "parabola_indexer_events_total",
        value: 1,
        labels: { ...base, outcome: "unmatched" },
      }),
    );
    expect(samples).toContainEqual(
      expect.objectContaining({
        name: "parabola_indexer_events_total",
        value: 3,
        labels: { ...base, outcome: "ambiguous" },
      }),
    );
  });
});

describe("getIndexerStatus", () => {
  it("reports ok when all streams are within lag and freshness thresholds", async () => {
    const cursorStore = new MemoryIndexerCursorStore();
    await cursorStore.put({
      stream: "arc:mainnet:burns",
      blockNumber: 980n,
      blockHash: HASH_A,
      updatedAt: 95_000,
    });
    await cursorStore.put({
      stream: "stellar:mainnet:mints",
      blockNumber: 495n,
      blockHash: HASH_B,
      updatedAt: 90_000,
    });

    const status = await getIndexerStatus({
      cursorStore,
      now: () => 100_000,
      streams: [
        {
          chain: "arc",
          kind: "burns",
          network: "mainnet",
          getHead: async () => 1_000n,
        },
        {
          chain: "stellar",
          kind: "mints",
          network: "mainnet",
          getHead: async () => 500n,
        },
      ],
    });

    expect(status.status).toBe("ok");
    expect(status.reasons).toEqual([]);
    expect(status.streams).toMatchObject([
      {
        stream: "arc:mainnet:burns",
        head: 1_000n,
        cursor: 980n,
        lag: 20n,
        secondsSinceUpdate: 5,
        status: "ok",
      },
      {
        stream: "stellar:mainnet:mints",
        head: 500n,
        cursor: 495n,
        lag: 5n,
        secondsSinceUpdate: 10,
        status: "ok",
      },
    ]);
    expect(DEFAULT_INDEXER_THRESHOLDS.maxArcBlockLag).toBe(50n);
  });

  it("reports degraded with explicit reasons for lag, staleness, missing cursor, and head errors", async () => {
    const cursorStore = new MemoryIndexerCursorStore();
    await cursorStore.put({
      stream: "arc:mainnet:burns",
      blockNumber: 100n,
      blockHash: HASH_A,
      updatedAt: 0,
    });

    const status = await getIndexerStatus({
      cursorStore,
      now: () => 500_000,
      thresholds: {
        maxArcBlockLag: 10n,
        maxStellarLedgerLag: 5n,
        maxStalenessSeconds: 60,
      },
      streams: [
        {
          chain: "arc",
          kind: "burns",
          network: "mainnet",
          getHead: async () => 200n,
        },
        {
          chain: "stellar",
          kind: "mints",
          network: "mainnet",
          getHead: vi.fn().mockRejectedValue(new Error("timeout")),
        },
      ],
    });

    expect(status.status).toBe("degraded");
    expect(
      status.reasons.some((r) => r.includes("lag 100 exceeds threshold 10")),
    ).toBe(true);
    expect(
      status.reasons.some((r) =>
        r.includes("cursor age 500s exceeds threshold 60s"),
      ),
    ).toBe(true);
    expect(
      status.reasons.some((r) =>
        r.includes("Failed to read head for stellar:mainnet:mints: timeout"),
      ),
    ).toBe(true);
    expect(
      status.reasons.some((r) =>
        r.includes("No cursor recorded for stellar:mainnet:mints"),
      ),
    ).toBe(true);
  });
});
