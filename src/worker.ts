import { arcConfig } from "./constants.js";
import {
  reportUnexpectedError,
  type ErrorReporter,
} from "./error-reporting.js";
import type { ArcSyncResult } from "./indexer/arc-sync.js";
import type {
  ArcLogSubscriptionTransport,
  ArcLogWatcher,
  ArcWatchOptions,
} from "./indexer/arc-watch.js";
import type { IndexerCursorStore } from "./indexer/cursor.js";
import type { StellarSyncResult } from "./indexer/stellar-sync.js";
import type { SettlementMetrics } from "./observability.js";
import type { SettlementRuntime } from "./runtime.js";
import type { Network } from "./types.js";

export type IndexerTaskName =
  | "arc-burns"
  | "arc-mints"
  | "stellar-burns"
  | "stellar-mints";

export type ArcWorkerStreamMode = "poll" | "stream";

export interface ArcWorkerStreamOptions {
  network: Network;
  startBlock: bigint;
  confirmations: number;
  reorgWindow?: bigint;
  rpcUrl?: string;
  wsUrl?: string;
  mode?: ArcWorkerStreamMode;
  burns?: boolean | ArcWorkerStreamMode;
  mints?: boolean | ArcWorkerStreamMode;
  transport?: ArcLogSubscriptionTransport;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
}

export interface StellarWorkerStreamOptions {
  network: Network;
  startLedger: number;
  rpcUrl?: string;
  burns?: boolean;
  mints?: boolean;
}

export interface IndexerWorkerOptions {
  runtime: Pick<
    SettlementRuntime,
    "syncArcBurns" | "syncArcMints" | "syncStellarBurns" | "syncStellarMints"
  > &
    Partial<Pick<SettlementRuntime, "watchArcBurns" | "watchArcMints">>;
  cursorStore: IndexerCursorStore;
  arc?: ArcWorkerStreamOptions;
  stellar?: StellarWorkerStreamOptions;
  intervalMs?: number;
  signal?: AbortSignal;
  metrics?: SettlementMetrics;
  errorReporter?: ErrorReporter;
  onCycle?: (cycle: WorkerCycleResult) => void;
  onError?: (error: unknown, task: IndexerTaskName) => void;
}

export interface WorkerTaskResult {
  task: IndexerTaskName;
  ok: boolean;
  result?: ArcSyncResult | StellarSyncResult;
  error?: unknown;
}

export interface WorkerCycleResult {
  startedAt: number;
  finishedAt: number;
  tasks: WorkerTaskResult[];
}

export interface IndexerWorker {
  runOnce(): Promise<WorkerCycleResult>;
  start(): Promise<void>;
  stop(): void;
}

const DEFAULT_INTERVAL_MS = 15_000;

interface Task {
  name: IndexerTaskName;
  run: () => Promise<ArcSyncResult | StellarSyncResult>;
}

interface StreamTask {
  name: "arc-burns" | "arc-mints";
  start: (signal: AbortSignal, intervalMs: number) => ArcLogWatcher;
}

interface ConfiguredStreams {
  allTasks: Task[];
  pollTasks: Task[];
  streamTasks: StreamTask[];
}

function resolveArcStreamMode(
  setting: boolean | ArcWorkerStreamMode | undefined,
  defaultMode: ArcWorkerStreamMode,
): ArcWorkerStreamMode | undefined {
  if (setting === false) {
    return undefined;
  }
  if (setting === "poll" || setting === "stream") {
    return setting;
  }
  return defaultMode;
}

function canStreamArc(stream: ArcWorkerStreamOptions): boolean {
  if (stream.transport !== undefined) {
    return true;
  }
  return (stream.wsUrl ?? arcConfig(stream.network).wsUrl).trim() !== "";
}

function buildWatchOptions(
  stream: ArcWorkerStreamOptions,
  options: IndexerWorkerOptions,
  taskName: "arc-burns" | "arc-mints",
  signal: AbortSignal,
  intervalMs: number,
): ArcWatchOptions {
  return {
    network: stream.network,
    startBlock: stream.startBlock,
    confirmations: stream.confirmations,
    reorgWindow: stream.reorgWindow,
    rpcUrl: stream.rpcUrl,
    wsUrl: stream.wsUrl,
    cursorStore: options.cursorStore,
    signal,
    metrics: options.metrics,
    transport: stream.transport,
    reconnectBaseDelayMs: stream.reconnectBaseDelayMs,
    reconnectMaxDelayMs: stream.reconnectMaxDelayMs,
    pollIntervalMs: intervalMs,
    onError: (error) => options.onError?.(error, taskName),
  };
}

function configuredStreams(options: IndexerWorkerOptions): ConfiguredStreams {
  const allTasks: Task[] = [];
  const pollTasks: Task[] = [];
  const streamTasks: StreamTask[] = [];
  const metricsOpt =
    options.metrics !== undefined ? { metrics: options.metrics } : {};

  if (options.arc) {
    const stream = options.arc;
    const defaultMode = stream.mode ?? "poll";
    const streamCapable = canStreamArc(stream);

    const burnsMode = resolveArcStreamMode(stream.burns, defaultMode);
    if (burnsMode !== undefined) {
      const task: Task = {
        name: "arc-burns",
        run: () =>
          options.runtime.syncArcBurns({
            network: stream.network,
            startBlock: stream.startBlock,
            confirmations: stream.confirmations,
            reorgWindow: stream.reorgWindow,
            rpcUrl: stream.rpcUrl,
            cursorStore: options.cursorStore,
            ...metricsOpt,
          }),
      };
      allTasks.push(task);
      if (burnsMode === "stream" && streamCapable) {
        const watchArcBurns = options.runtime.watchArcBurns;
        if (!watchArcBurns) {
          throw new Error(
            "Runtime does not support watchArcBurns for streaming mode",
          );
        }
        streamTasks.push({
          name: "arc-burns",
          start: (signal, intervalMs) =>
            watchArcBurns(
              buildWatchOptions(
                stream,
                options,
                "arc-burns",
                signal,
                intervalMs,
              ),
            ),
        });
      } else {
        pollTasks.push(task);
      }
    }

    const mintsMode = resolveArcStreamMode(stream.mints, defaultMode);
    if (mintsMode !== undefined) {
      const task: Task = {
        name: "arc-mints",
        run: () =>
          options.runtime.syncArcMints({
            network: stream.network,
            startBlock: stream.startBlock,
            confirmations: stream.confirmations,
            reorgWindow: stream.reorgWindow,
            rpcUrl: stream.rpcUrl,
            cursorStore: options.cursorStore,
            ...metricsOpt,
          }),
      };
      allTasks.push(task);
      if (mintsMode === "stream" && streamCapable) {
        const watchArcMints = options.runtime.watchArcMints;
        if (!watchArcMints) {
          throw new Error(
            "Runtime does not support watchArcMints for streaming mode",
          );
        }
        streamTasks.push({
          name: "arc-mints",
          start: (signal, intervalMs) =>
            watchArcMints(
              buildWatchOptions(
                stream,
                options,
                "arc-mints",
                signal,
                intervalMs,
              ),
            ),
        });
      } else {
        pollTasks.push(task);
      }
    }
  }

  if (options.stellar) {
    if (options.stellar.burns !== false) {
      const stream = options.stellar;
      const task: Task = {
        name: "stellar-burns",
        run: () =>
          options.runtime.syncStellarBurns({
            network: stream.network,
            startLedger: stream.startLedger,
            rpcUrl: stream.rpcUrl,
            cursorStore: options.cursorStore,
            ...metricsOpt,
          }),
      };
      allTasks.push(task);
      pollTasks.push(task);
    }
    if (options.stellar.mints !== false) {
      const stream = options.stellar;
      const task: Task = {
        name: "stellar-mints",
        run: () =>
          options.runtime.syncStellarMints({
            network: stream.network,
            startLedger: stream.startLedger,
            rpcUrl: stream.rpcUrl,
            cursorStore: options.cursorStore,
            ...metricsOpt,
          }),
      };
      allTasks.push(task);
      pollTasks.push(task);
    }
  }

  return { allTasks, pollTasks, streamTasks };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error("Indexer worker stopped"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("Indexer worker stopped"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted && error === signal.reason;
}

export function createIndexerWorker(
  options: IndexerWorkerOptions,
): IndexerWorker {
  const { allTasks, pollTasks, streamTasks } = configuredStreams(options);
  if (allTasks.length === 0) {
    throw new Error("At least one indexer stream must be configured");
  }

  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  if (!Number.isInteger(intervalMs) || intervalMs <= 0) {
    throw new RangeError("intervalMs must be a positive integer");
  }

  const controller = new AbortController();
  let running = false;
  let stopped = false;

  const stop = () => {
    stopped = true;
    if (!controller.signal.aborted) {
      controller.abort(new Error("Indexer worker stopped"));
    }
  };

  if (options.signal) {
    if (options.signal.aborted) {
      stop();
    } else {
      options.signal.addEventListener("abort", stop, { once: true });
    }
  }

  async function runTasks(tasksToRun: Task[]): Promise<WorkerCycleResult> {
    const startedAt = Date.now();
    const settled = await Promise.allSettled(
      tasksToRun.map(async (task) => {
        const taskStartedAt = Date.now();
        try {
          const result = await task.run();
          options.metrics?.counter("parabola_indexer_task_total", 1, {
            task: task.name,
            status: "ok",
          });
          options.metrics?.histogram(
            "parabola_indexer_task_duration_ms",
            Date.now() - taskStartedAt,
            { task: task.name },
          );
          return result;
        } catch (error) {
          options.metrics?.counter("parabola_indexer_task_total", 1, {
            task: task.name,
            status: "error",
          });
          options.metrics?.histogram(
            "parabola_indexer_task_duration_ms",
            Date.now() - taskStartedAt,
            { task: task.name },
          );
          throw error;
        }
      }),
    );

    const results: WorkerTaskResult[] = settled.map((outcome, index) => {
      const task = tasksToRun[index] as Task;
      if (outcome.status === "fulfilled") {
        return { task: task.name, ok: true, result: outcome.value };
      }
      reportUnexpectedError(options.errorReporter, outcome.reason, {
        component: "worker",
        phase: task.name,
      });
      options.onError?.(outcome.reason, task.name);
      return { task: task.name, ok: false, error: outcome.reason };
    });

    const finishedAt = Date.now();
    const failed = results.filter((result) => !result.ok).length;
    options.metrics?.counter("parabola_indexer_cycle_total", 1, {
      status: failed === 0 ? "ok" : "partial",
    });
    options.metrics?.histogram(
      "parabola_indexer_cycle_duration_ms",
      finishedAt - startedAt,
    );

    const cycle: WorkerCycleResult = {
      startedAt,
      finishedAt,
      tasks: results,
    };
    options.onCycle?.(cycle);
    return cycle;
  }

  function runOnce(): Promise<WorkerCycleResult> {
    return runTasks(allTasks);
  }

  async function runPollLoop(): Promise<void> {
    while (!stopped) {
      await runTasks(pollTasks);
      if (stopped) {
        break;
      }
      try {
        await sleep(intervalMs, controller.signal);
      } catch (err) {
        if (isAbort(err, controller.signal)) {
          break;
        }
        throw err;
      }
    }
  }

  async function start(): Promise<void> {
    if (running) {
      throw new Error("Indexer worker is already running");
    }
    if (stopped) {
      return;
    }
    running = true;

    const watchers: ArcLogWatcher[] = [];
    try {
      for (const streamTask of streamTasks) {
        watchers.push(streamTask.start(controller.signal, intervalMs));
      }

      const work: Promise<void>[] = watchers.map((watcher) => watcher.closed);
      if (pollTasks.length > 0) {
        work.push(runPollLoop());
      }
      await Promise.all(work);
    } finally {
      await Promise.all(watchers.map((watcher) => watcher.stop()));
      running = false;
    }
  }

  return { runOnce, start, stop };
}
