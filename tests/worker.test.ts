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
});
