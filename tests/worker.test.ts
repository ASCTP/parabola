import { describe, expect, it, vi } from "vitest";
import type { ArcSyncResult } from "../src/indexer/arc-sync.js";
import type {
  ArcLogWatcher,
  ArcWatchOptions,
} from "../src/indexer/arc-watch.js";
import { MemoryIndexerCursorStore } from "../src/indexer/cursor.js";
import type { StellarSyncResult } from "../src/indexer/stellar-sync.js";
import { MemoryMetrics } from "../src/observability.js";
import {
  createIndexerWorker,
  type IndexerWorker,
  type IndexerWorkerOptions,
} from "../src/worker.js";

type WorkerRuntime = IndexerWorkerOptions["runtime"];

const EMPTY_SUMMARY = {
  reconciled: [],
  unmatched: [],
  ambiguous: [],
  skipped: [],
  busy: [],
};

function arcResult(fromBlock = 1n, toBlock = 2n): ArcSyncResult {
  return {
    summary: EMPTY_SUMMARY,
    fromBlock,
    toBlock,
    rewound: false,
  };
}

function stellarResult(fromLedger = 1, toLedger = 2): StellarSyncResult {
  return {
    summary: EMPTY_SUMMARY,
    fromLedger,
    toLedger,
  };
}

function runtime(overrides: Partial<WorkerRuntime> = {}): WorkerRuntime {
  return {
    syncArcBurns: vi.fn().mockResolvedValue(arcResult()),
    syncArcMints: vi.fn().mockResolvedValue(arcResult()),
    syncStellarBurns: vi.fn().mockResolvedValue(stellarResult()),
    syncStellarMints: vi.fn().mockResolvedValue(stellarResult()),
    ...overrides,
  } as WorkerRuntime;
}

function options(
  overrides: Partial<IndexerWorkerOptions> = {},
): IndexerWorkerOptions {
  return {
    runtime: runtime(),
    cursorStore: new MemoryIndexerCursorStore(),
    arc: {
      network: "mainnet",
      startBlock: 1n,
      confirmations: 0,
    },
    stellar: {
      network: "mainnet",
      startLedger: 1,
    },
    ...overrides,
  };
}

describe("indexer worker", () => {
  it("runs every configured stream once", async () => {
    const source = runtime();
    const worker = createIndexerWorker(options({ runtime: source }));

    const cycle = await worker.runOnce();

    expect(cycle.tasks.map((task) => task.task)).toEqual([
      "arc-burns",
      "arc-mints",
      "stellar-burns",
      "stellar-mints",
    ]);
    expect(cycle.tasks.every((task) => task.ok)).toBe(true);
    expect(source.syncArcBurns).toHaveBeenCalledWith(
      expect.objectContaining({
        network: "mainnet",
        startBlock: 1n,
        confirmations: 0,
      }),
    );
    expect(source.syncStellarMints).toHaveBeenCalledWith(
      expect.objectContaining({
        network: "mainnet",
        startLedger: 1,
      }),
    );
  });

  it("records task and cycle metrics", async () => {
    const metrics = new MemoryMetrics();
    const worker = createIndexerWorker(options({ metrics }));

    await worker.runOnce();

    const samples = metrics.snapshot();
    expect(
      samples.filter(
        (sample) =>
          sample.name === "parabola_indexer_task_total" &&
          sample.labels?.status === "ok",
      ),
    ).toHaveLength(4);
    expect(
      samples.filter(
        (sample) => sample.name === "parabola_indexer_task_duration_ms",
      ),
    ).toHaveLength(4);
    expect(samples).toContainEqual(
      expect.objectContaining({
        name: "parabola_indexer_cycle_total",
        kind: "counter",
        value: 1,
        labels: { status: "ok" },
      }),
    );
  });

  it("honors per-stream burn and mint switches", async () => {
    const source = runtime();
    const worker = createIndexerWorker(
      options({
        runtime: source,
        arc: {
          network: "mainnet",
          startBlock: 1n,
          confirmations: 0,
          mints: false,
        },
        stellar: {
          network: "mainnet",
          startLedger: 1,
          burns: false,
        },
      }),
    );

    const cycle = await worker.runOnce();

    expect(cycle.tasks.map((task) => task.task)).toEqual([
      "arc-burns",
      "stellar-mints",
    ]);
    expect(source.syncArcMints).not.toHaveBeenCalled();
    expect(source.syncStellarBurns).not.toHaveBeenCalled();
  });

  it("reports one failed stream without stopping the others", async () => {
    const failure = new Error("rpc unavailable");
    const source = runtime({
      syncArcMints: vi.fn().mockRejectedValue(failure),
    });
    const onError = vi.fn();
    const worker = createIndexerWorker(options({ runtime: source, onError }));

    const cycle = await worker.runOnce();

    expect(cycle.tasks.find((task) => task.task === "arc-mints")).toMatchObject(
      {
        ok: false,
        error: failure,
      },
    );
    expect(cycle.tasks.find((task) => task.task === "arc-burns")?.ok).toBe(
      true,
    );
    expect(onError).toHaveBeenCalledWith(failure, "arc-mints");
  });

  it("requires at least one configured stream", () => {
    expect(() =>
      createIndexerWorker(options({ arc: undefined, stellar: undefined })),
    ).toThrow(/At least one indexer stream/);
  });

  it("rejects a non-positive interval", () => {
    expect(() => createIndexerWorker(options({ intervalMs: 0 }))).toThrow(
      RangeError,
    );
  });

  it("loops until stopped", async () => {
    let cycles = 0;
    let worker: IndexerWorker;
    worker = createIndexerWorker(
      options({
        intervalMs: 1,
        onCycle: () => {
          cycles += 1;
          if (cycles === 2) {
            worker.stop();
          }
        },
      }),
    );

    await worker.start();

    expect(cycles).toBe(2);
  });

  it("does not start when the caller's signal is already aborted", async () => {
    const source = runtime();
    const controller = new AbortController();
    controller.abort();
    const worker = createIndexerWorker(
      options({ runtime: source, signal: controller.signal }),
    );

    await worker.start();

    expect(source.syncArcBurns).not.toHaveBeenCalled();
  });

  it("supports per-stream streaming mode alongside polling streams on testnet", async () => {
    const started: ArcWatchOptions[] = [];
    const stopped: string[] = [];

    function fakeWatcher(
      stream: string,
      watchOptions: ArcWatchOptions,
    ): ArcLogWatcher {
      started.push(watchOptions);
      let resolveClosed!: () => void;
      const closed = new Promise<void>((resolve) => {
        resolveClosed = resolve;
      });
      const finish = () => {
        if (!stopped.includes(stream)) {
          stopped.push(stream);
          resolveClosed();
        }
      };
      watchOptions.signal?.addEventListener("abort", finish, { once: true });
      return {
        stream,
        mode: "stream",
        state: "connected",
        ready: Promise.resolve(),
        closed,
        async stop() {
          finish();
        },
      };
    }

    const watchArcBurns = vi.fn((watchOptions: ArcWatchOptions) =>
      fakeWatcher("arc:testnet:burns", watchOptions),
    );
    const watchArcMints = vi.fn((watchOptions: ArcWatchOptions) =>
      fakeWatcher("arc:testnet:mints", watchOptions),
    );
    const source = runtime({ watchArcBurns, watchArcMints });
    const onError = vi.fn();

    let worker!: IndexerWorker;
    worker = createIndexerWorker(
      options({
        runtime: source,
        intervalMs: 5,
        arc: {
          network: "testnet",
          startBlock: 10n,
          confirmations: 0,
          burns: "stream",
          mints: "poll",
        },
        stellar: undefined,
        onError,
        onCycle: () => {
          started[0]?.onError?.(new Error("socket dropped"));
          worker.stop();
        },
      }),
    );

    await worker.start();

    expect(watchArcBurns).toHaveBeenCalledTimes(1);
    expect(watchArcMints).not.toHaveBeenCalled();
    expect(source.syncArcBurns).not.toHaveBeenCalled();
    expect(source.syncArcMints).toHaveBeenCalledTimes(1);
    expect(stopped).toEqual(["arc:testnet:burns"]);
    expect(onError).toHaveBeenCalledWith(expect.any(Error), "arc-burns");
  });

  it("falls back to range polling on mainnet when no wsUrl is supplied", async () => {
    const watchArcBurns = vi.fn();
    const watchArcMints = vi.fn();
    const source = runtime({ watchArcBurns, watchArcMints });

    let worker!: IndexerWorker;
    worker = createIndexerWorker(
      options({
        runtime: source,
        intervalMs: 5,
        arc: {
          network: "mainnet",
          startBlock: 10n,
          confirmations: 0,
          mode: "stream",
        },
        stellar: undefined,
        onCycle: () => {
          worker.stop();
        },
      }),
    );

    await worker.start();

    expect(watchArcBurns).not.toHaveBeenCalled();
    expect(watchArcMints).not.toHaveBeenCalled();
    expect(source.syncArcBurns).toHaveBeenCalledTimes(1);
    expect(source.syncArcMints).toHaveBeenCalledTimes(1);
  });

  it("streams on mainnet when a custom wsUrl is supplied", async () => {
    const watchers: Array<{ stop: () => void }> = [];
    const createStub = (stream: string) =>
      vi.fn((watchOptions: ArcWatchOptions): ArcLogWatcher => {
        let resolveClosed!: () => void;
        const closed = new Promise<void>((resolve) => {
          resolveClosed = resolve;
        });
        const finish = () => resolveClosed();
        watchOptions.signal?.addEventListener("abort", finish, { once: true });
        watchers.push({ stop: finish });
        return {
          stream,
          mode: "stream",
          state: "connected",
          ready: Promise.resolve(),
          closed,
          async stop() {
            finish();
          },
        };
      });

    const watchArcBurns = createStub("arc:mainnet:burns");
    const watchArcMints = createStub("arc:mainnet:mints");
    const source = runtime({ watchArcBurns, watchArcMints });

    const worker = createIndexerWorker(
      options({
        runtime: source,
        arc: {
          network: "mainnet",
          startBlock: 10n,
          confirmations: 0,
          wsUrl: "wss://mainnet-arc.example.test",
          mode: "stream",
        },
        stellar: undefined,
      }),
    );

    const running = worker.start();
    await new Promise((resolve) => setTimeout(resolve, 10));
    worker.stop();
    await running;

    expect(watchArcBurns).toHaveBeenCalledWith(
      expect.objectContaining({ wsUrl: "wss://mainnet-arc.example.test" }),
    );
    expect(watchArcMints).toHaveBeenCalledWith(
      expect.objectContaining({ wsUrl: "wss://mainnet-arc.example.test" }),
    );
    expect(source.syncArcBurns).not.toHaveBeenCalled();
    expect(source.syncArcMints).not.toHaveBeenCalled();
  });

  it("rejects streaming mode when the runtime does not implement watch methods", () => {
    const source = runtime();

    expect(() =>
      createIndexerWorker(
        options({
          runtime: source,
          arc: {
            network: "testnet",
            startBlock: 1n,
            confirmations: 0,
            burns: "stream",
            mints: false,
          },
          stellar: undefined,
        }),
      ),
    ).toThrow(/watchArcBurns/);

    expect(() =>
      createIndexerWorker(
        options({
          runtime: source,
          arc: {
            network: "testnet",
            startBlock: 1n,
            confirmations: 0,
            burns: false,
            mints: "stream",
          },
          stellar: undefined,
        }),
      ),
    ).toThrow(/watchArcMints/);
  });

  describe("stream supervision, circuit breakers, jitter, and drain", () => {
    it("grows exponential backoff on consecutive failures and resets on success", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(1_000);
        const fail = vi.fn().mockRejectedValue(new Error("rpc 503"));
        const source = runtime({ syncArcBurns: fail });
        const metrics = new MemoryMetrics();

        const worker = createIndexerWorker(
          options({
            runtime: source,
            stellar: undefined,
            arc: {
              network: "mainnet",
              startBlock: 1n,
              confirmations: 0,
              mints: false,
            },
            metrics,
            random: () => 0.5, // zero jitter offset
            supervision: {
              initialBackoffMs: 1_000,
              backoffFactor: 2,
              maxBackoffMs: 10_000,
              jitterRatio: 0.1,
              breakerFailureThreshold: 4,
            },
          }),
        );

        // Failure 1 -> backoff 1000ms
        await worker.runOnce();
        expect(worker.getStatus().streams[0]).toMatchObject({
          task: "arc-burns",
          state: "closed",
          consecutiveFailures: 1,
          backoffMs: 1_000,
          nextAttemptAt: 2_000,
          lastError: "rpc 503",
        });

        // Calling before nextAttemptAt skips due to backoff
        vi.advanceTimersByTime(500);
        const skipped = await worker.runOnce();
        expect(skipped.tasks[0]).toMatchObject({
          task: "arc-burns",
          ok: true,
          skipped: true,
          skipReason: "backoff",
        });
        expect(fail).toHaveBeenCalledTimes(1);

        // Advance past backoff -> failure 2 -> backoff 2000ms
        vi.advanceTimersByTime(500);
        await worker.runOnce();
        expect(worker.getStatus().streams[0]).toMatchObject({
          consecutiveFailures: 2,
          backoffMs: 2_000,
          nextAttemptAt: 4_000,
        });

        // Advance past 2000ms -> succeeds -> resets backoff & failure count
        fail.mockResolvedValueOnce(arcResult());
        vi.advanceTimersByTime(2_000);
        const recovered = await worker.runOnce();
        expect(recovered.tasks[0]?.ok).toBe(true);
        expect(worker.getStatus().streams[0]).toMatchObject({
          state: "closed",
          consecutiveFailures: 0,
          backoffMs: 0,
          nextAttemptAt: null,
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("transitions circuit breaker closed -> open -> half_open -> closed and reopens on probe failure", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(10_000);
        const sync = vi.fn().mockRejectedValue(new Error("down"));
        const source = runtime({ syncArcBurns: sync });
        const metrics = new MemoryMetrics();

        const worker = createIndexerWorker(
          options({
            runtime: source,
            stellar: undefined,
            arc: {
              network: "mainnet",
              startBlock: 1n,
              confirmations: 0,
              mints: false,
            },
            metrics,
            random: () => 0.5,
            supervision: {
              initialBackoffMs: 500,
              breakerFailureThreshold: 2,
              breakerProbeIntervalMs: 5_000,
              jitterRatio: 0,
            },
          }),
        );

        // Failure 1 (closed)
        await worker.runOnce();
        expect(worker.getStatus().streams[0]?.state).toBe("closed");

        // Failure 2 -> opens breaker for 5000ms
        vi.advanceTimersByTime(500);
        await worker.runOnce();
        expect(worker.getStatus().streams[0]).toMatchObject({
          state: "open",
          consecutiveFailures: 2,
          backoffMs: 5_000,
        });

        // While open, stream is skipped with circuit_open
        vi.advanceTimersByTime(2_000);
        const skipped = await worker.runOnce();
        expect(skipped.tasks[0]).toMatchObject({
          skipped: true,
          skipReason: "circuit_open",
        });
        expect(sync).toHaveBeenCalledTimes(2);

        // After probe interval, half_open probe fails -> immediately re-opens
        vi.advanceTimersByTime(3_000);
        await worker.runOnce();
        expect(sync).toHaveBeenCalledTimes(3);
        expect(worker.getStatus().streams[0]?.state).toBe("open");

        // Next probe interval succeeds -> closes and resets
        sync.mockResolvedValueOnce(arcResult());
        vi.advanceTimersByTime(5_000);
        const closed = await worker.runOnce();
        expect(closed.tasks[0]?.ok).toBe(true);
        expect(worker.getStatus().streams[0]).toMatchObject({
          state: "closed",
          consecutiveFailures: 0,
          backoffMs: 0,
        });

        const samples = metrics.snapshot();
        expect(samples).toContainEqual(
          expect.objectContaining({
            name: "parabola_indexer_stream_breaker_state",
            value: 2,
            labels: { task: "arc-burns" },
          }),
        );
        expect(samples).toContainEqual(
          expect.objectContaining({
            name: "parabola_indexer_stream_skipped_total",
            value: 1,
            labels: { task: "arc-burns", reason: "circuit_open" },
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it("bounds jitter on intervals and backoffs within configured jitterRatio", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(0);
        const randomValues = [0, 1]; // min (-20%) and max (+20%)
        let idx = 0;
        const sync = vi.fn().mockRejectedValue(new Error("boom"));
        const worker = createIndexerWorker(
          options({
            runtime: runtime({ syncArcBurns: sync }),
            stellar: undefined,
            arc: {
              network: "mainnet",
              startBlock: 1n,
              confirmations: 0,
              mints: false,
            },
            random: () => randomValues[idx++] ?? 0.5,
            supervision: {
              initialBackoffMs: 1_000,
              backoffFactor: 2,
              jitterRatio: 0.2,
              breakerFailureThreshold: 5,
            },
          }),
        );

        await worker.runOnce();
        expect(worker.getStatus().streams[0]?.backoffMs).toBe(800);

        vi.advanceTimersByTime(800);
        await worker.runOnce();
        expect(worker.getStatus().streams[0]?.backoffMs).toBe(2_400);
      } finally {
        vi.useRealTimers();
      }
    });

    it("drains cleanly when in-flight tasks finish before deadline and reports abandoned tasks past deadline", async () => {
      vi.useFakeTimers();
      try {
        let releaseSlow!: () => void;
        const slowPromise = new Promise<ArcSyncResult>((resolve) => {
          releaseSlow = () => resolve(arcResult());
        });
        const source = runtime({
          syncArcBurns: vi.fn().mockReturnValueOnce(slowPromise),
          syncArcMints: vi.fn().mockResolvedValue(arcResult()),
        });

        const worker = createIndexerWorker(
          options({
            runtime: source,
            stellar: undefined,
            intervalMs: 1_000,
          }),
        );

        const cyclePromise = worker.runOnce();
        // Let fast task complete while slow task stays in flight
        await Promise.resolve();
        await Promise.resolve();

        const drainPromise = worker.drain(500);
        vi.advanceTimersByTime(500);
        const abandoned = await drainPromise;

        expect(abandoned.drained).toBe(false);
        expect(abandoned.abandoned).toEqual(["arc-burns"]);
        expect(abandoned.completedInFlight).toContain("arc-mints");

        // Clean up the pending promise
        releaseSlow();
        await cyclePromise;

        // Second drain with nothing in flight completes immediately
        const clean = await worker.drain(500);
        expect(clean).toMatchObject({
          drained: true,
          abandoned: [],
          completedInFlight: [],
        });
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
