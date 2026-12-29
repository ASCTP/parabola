import {
  reconcileStale,
  type ReconcileStaleOptions,
  type StaleReconcileSummary,
} from "./execution/stale-reconciler.js";
import { arcConfig } from "./constants.js";
import type { TransferStore } from "./execution/contracts.js";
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
import type { EventInboxStore } from "./indexer/inbox.js";
import type { StellarSyncResult } from "./indexer/stellar-sync.js";
import {
  runInSpan,
  type SettlementLogger,
  type SettlementMetrics,
  type SettlementTracer,
  type TraceContext,
} from "./observability.js";
import type { RpcUrlInput } from "./rpc-pool.js";
import type { SettlementRuntime } from "./runtime.js";
import type { Network } from "./types.js";
import type { InboxWebhookEvent } from "./webhooks/contracts.js";

export type IndexerTaskName =
  | "arc-burns"
  | "arc-mints"
  | "stellar-burns"
  | "stellar-mints"
  | "stale-reconcile";

export interface StaleReconcileWorkerOptions
  extends Omit<ReconcileStaleOptions, "metrics" | "signal"> {
  store: TransferStore;
  /** Minimum interval in ms between stale-reconcile sweeps (defaults to every worker cycle). */
  intervalMs?: number;
}

export type CircuitBreakerState = "closed" | "open" | "half_open";

export type ArcWorkerStreamMode = "poll" | "stream";

export interface StreamSupervisorOptions {
  /** Initial backoff after a stream failure in ms. Defaults to 1000. */
  initialBackoffMs?: number;
  /** Maximum exponential backoff delay in ms. Defaults to 60000. */
  maxBackoffMs?: number;
  /** Multiplier applied per consecutive failure. Defaults to 2. */
  backoffFactor?: number;
  /** Symmetric jitter ratio in [0, 1] applied to intervals and backoffs. Defaults to 0.1. */
  jitterRatio?: number;
  /** Consecutive failures before opening the circuit breaker. Defaults to 5. */
  breakerFailureThreshold?: number;
  /** Probe interval in ms while the breaker is open before transitioning to half_open. Defaults to 30000. */
  breakerProbeIntervalMs?: number;
}

export interface StreamSupervisorStatus {
  task: IndexerTaskName;
  state: CircuitBreakerState;
  consecutiveFailures: number;
  backoffMs: number;
  nextAttemptAt: number | null;
  inFlight: boolean;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  lastError?: string;
}

export interface WorkerStatus {
  running: boolean;
  draining: boolean;
  stopped: boolean;
  streams: StreamSupervisorStatus[];
}

export interface WorkerDrainResult {
  drained: boolean;
  completedInFlight: IndexerTaskName[];
  abandoned: IndexerTaskName[];
  elapsedMs: number;
}

export interface ArcWorkerStreamOptions {
  network: Network;
  startBlock: bigint;
  confirmations: number;
  reorgWindow?: bigint;
  rpcUrl?: RpcUrlInput;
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
  rpcUrl?: RpcUrlInput;
  burns?: boolean;
  mints?: boolean;
}

export interface IndexerWorkerOptions {
  runtime: Pick<
    SettlementRuntime,
    "syncArcBurns" | "syncArcMints" | "syncStellarBurns" | "syncStellarMints"
  > &
    Partial<
      Pick<SettlementRuntime, "watchArcBurns" | "watchArcMints" | "tracer">
    >;
  cursorStore: IndexerCursorStore;
  inboxStore?: EventInboxStore;
  onInboxEvent?: (event: InboxWebhookEvent) => void | Promise<void>;
  arc?: ArcWorkerStreamOptions;
  stellar?: StellarWorkerStreamOptions;
  staleReconcile?: StaleReconcileWorkerOptions;
  intervalMs?: number;
  signal?: AbortSignal;
  metrics?: SettlementMetrics;
  supervision?: StreamSupervisorOptions;
  /** Optional deterministic random source in [0, 1) for jitter testing. */
  random?: () => number;
  /** Optional clock override. Defaults to Date.now. */
  now?: () => number;
  errorReporter?: ErrorReporter;
  /** Optional structured logger; task failures are logged with redacted context. */
  logger?: SettlementLogger;
  /**
   * Tracer for worker cycle and task spans. Defaults to `runtime.tracer`, so a
   * tracer configured only on the runtime still produces indexer spans.
   */
  tracer?: SettlementTracer;
  onCycle?: (cycle: WorkerCycleResult) => void;
  onError?: (error: unknown, task: IndexerTaskName) => void;
}

export interface WorkerTaskResult {
  task: IndexerTaskName;
  ok: boolean;
  skipped?: boolean;
  skipReason?: "backoff" | "circuit_open";
  result?: ArcSyncResult | StellarSyncResult | StaleReconcileSummary;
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
  drain(deadlineMs?: number): Promise<WorkerDrainResult>;
  getStatus(): WorkerStatus;
}

const DEFAULT_INTERVAL_MS = 15_000;
const DEFAULT_INITIAL_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 60_000;
const DEFAULT_BACKOFF_FACTOR = 2;
const DEFAULT_JITTER_RATIO = 0.1;
const DEFAULT_BREAKER_THRESHOLD = 5;
const DEFAULT_BREAKER_PROBE_MS = 30_000;
const DEFAULT_DRAIN_DEADLINE_MS = 10_000;

interface Task {
  name: IndexerTaskName;
  run: (
    parentTraceContext?: TraceContext,
  ) => Promise<ArcSyncResult | StellarSyncResult | StaleReconcileSummary>;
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

interface InternalStreamState {
  task: IndexerTaskName;
  state: CircuitBreakerState;
  consecutiveFailures: number;
  backoffMs: number;
  nextAttemptAt: number | null;
  inFlight: boolean;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  lastError?: string;
}

function breakerMetricValue(state: CircuitBreakerState): number {
  if (state === "closed") {
    return 0;
  }
  if (state === "half_open") {
    return 1;
  }
  return 2;
}

function applyJitter(
  baseMs: number,
  jitterRatio: number,
  random: () => number,
): number {
  if (jitterRatio === 0) {
    return Math.max(1, Math.round(baseMs));
  }
  const offset = (random() * 2 - 1) * jitterRatio;
  return Math.max(1, Math.round(baseMs * (1 + offset)));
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

function resolveTracer(
  options: IndexerWorkerOptions,
): SettlementTracer | undefined {
  return options.tracer ?? options.runtime.tracer;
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
        run: (parentTraceContext) =>
          options.runtime.syncArcBurns({
            network: stream.network,
            startBlock: stream.startBlock,
            confirmations: stream.confirmations,
            reorgWindow: stream.reorgWindow,
            rpcUrl: stream.rpcUrl,
            cursorStore: options.cursorStore,
            inboxStore: options.inboxStore,
            onInboxEvent: options.onInboxEvent,
            ...metricsOpt,
            tracer: resolveTracer(options),
            parentTraceContext,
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
        run: (parentTraceContext) =>
          options.runtime.syncArcMints({
            network: stream.network,
            startBlock: stream.startBlock,
            confirmations: stream.confirmations,
            reorgWindow: stream.reorgWindow,
            rpcUrl: stream.rpcUrl,
            cursorStore: options.cursorStore,
            inboxStore: options.inboxStore,
            onInboxEvent: options.onInboxEvent,
            ...metricsOpt,
            tracer: resolveTracer(options),
            parentTraceContext,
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
        run: (parentTraceContext) =>
          options.runtime.syncStellarBurns({
            network: stream.network,
            startLedger: stream.startLedger,
            rpcUrl: stream.rpcUrl,
            cursorStore: options.cursorStore,
            inboxStore: options.inboxStore,
            onInboxEvent: options.onInboxEvent,
            ...metricsOpt,
            tracer: resolveTracer(options),
            parentTraceContext,
          }),
      };
      allTasks.push(task);
      pollTasks.push(task);
    }
    if (options.stellar.mints !== false) {
      const stream = options.stellar;
      const task: Task = {
        name: "stellar-mints",
        run: (parentTraceContext) =>
          options.runtime.syncStellarMints({
            network: stream.network,
            startLedger: stream.startLedger,
            rpcUrl: stream.rpcUrl,
            cursorStore: options.cursorStore,
            inboxStore: options.inboxStore,
            onInboxEvent: options.onInboxEvent,
            ...metricsOpt,
            tracer: resolveTracer(options),
            parentTraceContext,
          }),
      };
      allTasks.push(task);
      pollTasks.push(task);
    }
  }

  if (options.staleReconcile) {
    const staleOptions = options.staleReconcile;
    if (
      staleOptions.intervalMs !== undefined &&
      (!Number.isInteger(staleOptions.intervalMs) ||
        staleOptions.intervalMs <= 0)
    ) {
      throw new RangeError(
        "staleReconcile.intervalMs must be a positive integer",
      );
    }
    let lastRunAt = -Infinity;
    const task: Task = {
      name: "stale-reconcile",
      run: async () => {
        const now = (staleOptions.clock ?? (() => Date.now()))();
        if (
          staleOptions.intervalMs !== undefined &&
          now - lastRunAt < staleOptions.intervalMs
        ) {
          return {
            scanned: 0,
            repaired: 0,
            unchanged: 0,
            failed: 0,
            skipped: 0,
            startedAt: now,
            finishedAt: now,
            results: [],
          };
        }
        lastRunAt = now;
        return await reconcileStale(staleOptions.store, {
          ...staleOptions,
          metrics: options.metrics,
          signal: options.signal,
        });
      },
    };
    allTasks.push(task);
    pollTasks.push(task);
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

  const initialBackoffMs =
    options.supervision?.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
  const maxBackoffMs =
    options.supervision?.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const backoffFactor =
    options.supervision?.backoffFactor ?? DEFAULT_BACKOFF_FACTOR;
  const jitterRatio = options.supervision?.jitterRatio ?? DEFAULT_JITTER_RATIO;
  const breakerFailureThreshold =
    options.supervision?.breakerFailureThreshold ?? DEFAULT_BREAKER_THRESHOLD;
  const breakerProbeIntervalMs =
    options.supervision?.breakerProbeIntervalMs ?? DEFAULT_BREAKER_PROBE_MS;

  if (!Number.isFinite(initialBackoffMs) || initialBackoffMs <= 0) {
    throw new RangeError("initialBackoffMs must be positive");
  }
  if (!Number.isFinite(maxBackoffMs) || maxBackoffMs < initialBackoffMs) {
    throw new RangeError("maxBackoffMs must be >= initialBackoffMs");
  }
  if (!Number.isFinite(backoffFactor) || backoffFactor < 1) {
    throw new RangeError("backoffFactor must be >= 1");
  }
  if (!Number.isFinite(jitterRatio) || jitterRatio < 0 || jitterRatio > 1) {
    throw new RangeError("jitterRatio must be between 0 and 1");
  }
  if (
    !Number.isInteger(breakerFailureThreshold) ||
    breakerFailureThreshold <= 0
  ) {
    throw new RangeError("breakerFailureThreshold must be a positive integer");
  }
  if (!Number.isFinite(breakerProbeIntervalMs) || breakerProbeIntervalMs <= 0) {
    throw new RangeError("breakerProbeIntervalMs must be positive");
  }

  const random = options.random ?? Math.random;
  const now = options.now ?? Date.now;

  const streamStates = new Map<IndexerTaskName, InternalStreamState>();
  for (const task of allTasks) {
    streamStates.set(task.name, {
      task: task.name,
      state: "closed",
      consecutiveFailures: 0,
      backoffMs: 0,
      nextAttemptAt: null,
      inFlight: false,
      lastSuccessAt: null,
      lastFailureAt: null,
    });
  }

  const controller = new AbortController();
  let running = false;
  let draining = false;
  let stopped = false;
  let activeCycle: Promise<WorkerCycleResult> | null = null;
  let inFlightCompleted: IndexerTaskName[] = [];

  const recordSupervisorMetrics = (state: InternalStreamState) => {
    options.metrics?.gauge(
      "parabola_indexer_stream_breaker_state",
      breakerMetricValue(state.state),
      { task: state.task },
    );
    options.metrics?.gauge(
      "parabola_indexer_stream_consecutive_failures",
      state.consecutiveFailures,
      { task: state.task },
    );
    options.metrics?.gauge(
      "parabola_indexer_stream_backoff_ms",
      state.backoffMs,
      { task: state.task },
    );
  };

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

  async function executeCycle(tasksToRun: Task[]): Promise<WorkerCycleResult> {
    return runInSpan(
      resolveTracer(options),
      "parabola.indexer.cycle",
      { "parabola.indexer.task_count": tasksToRun.length },
      undefined,
      async (cycleSpan) => {
        const startedAt = now();
        inFlightCompleted = [];

        const results = await Promise.all(
          tasksToRun.map(async (task): Promise<WorkerTaskResult> => {
            const state = streamStates.get(task.name) as InternalStreamState;
            const current = now();

            if (state.state === "open") {
              if (
                state.nextAttemptAt !== null &&
                current < state.nextAttemptAt
              ) {
                options.metrics?.counter(
                  "parabola_indexer_stream_skipped_total",
                  1,
                  {
                    task: task.name,
                    reason: "circuit_open",
                  },
                );
                recordSupervisorMetrics(state);
                return {
                  task: task.name,
                  ok: true,
                  skipped: true,
                  skipReason: "circuit_open",
                };
              }
              state.state = "half_open";
              recordSupervisorMetrics(state);
            } else if (
              state.state === "closed" &&
              state.nextAttemptAt !== null &&
              current < state.nextAttemptAt
            ) {
              options.metrics?.counter(
                "parabola_indexer_stream_skipped_total",
                1,
                {
                  task: task.name,
                  reason: "backoff",
                },
              );
              recordSupervisorMetrics(state);
              return {
                task: task.name,
                ok: true,
                skipped: true,
                skipReason: "backoff",
              };
            }

            const taskStartedAt = now();
            state.inFlight = true;
            try {
              const result = await runInSpan(
                resolveTracer(options),
                "parabola.indexer.task",
                { "parabola.indexer.task": task.name },
                cycleSpan.context,
                (taskSpan) => task.run(taskSpan.context),
              );
              const completedAt = now();
              state.state = "closed";
              state.consecutiveFailures = 0;
              state.backoffMs = 0;
              state.nextAttemptAt = null;
              state.lastSuccessAt = completedAt;
              state.lastError = undefined;

              options.metrics?.counter("parabola_indexer_task_total", 1, {
                task: task.name,
                status: "ok",
              });
              options.metrics?.histogram(
                "parabola_indexer_task_duration_ms",
                completedAt - taskStartedAt,
                { task: task.name },
              );
              recordSupervisorMetrics(state);
              return { task: task.name, ok: true, result };
            } catch (error) {
              const failedAt = now();
              state.consecutiveFailures += 1;
              state.lastFailureAt = failedAt;
              state.lastError =
                error instanceof Error ? error.message : String(error);

              if (
                state.state === "half_open" ||
                state.consecutiveFailures >= breakerFailureThreshold
              ) {
                state.state = "open";
                const delay = applyJitter(
                  breakerProbeIntervalMs,
                  jitterRatio,
                  random,
                );
                state.backoffMs = delay;
                state.nextAttemptAt = failedAt + delay;
              } else {
                const rawDelay = Math.min(
                  maxBackoffMs,
                  initialBackoffMs *
                    backoffFactor ** (state.consecutiveFailures - 1),
                );
                const delay = Math.min(
                  maxBackoffMs,
                  applyJitter(rawDelay, jitterRatio, random),
                );
                state.backoffMs = delay;
                state.nextAttemptAt = failedAt + delay;
              }

              options.metrics?.counter("parabola_indexer_task_total", 1, {
                task: task.name,
                status: "error",
              });
              options.metrics?.histogram(
                "parabola_indexer_task_duration_ms",
                failedAt - taskStartedAt,
                { task: task.name },
              );
              recordSupervisorMetrics(state);
              reportUnexpectedError(options.errorReporter, error, {
                component: "worker",
                phase: task.name,
              });
              options.logger?.log({
                time: new Date(failedAt).toISOString(),
                level: "error",
                component: "worker",
                event: "worker.task.failed",
                message: `Indexer task ${task.name} failed`,
                context: {
                  task: task.name,
                  error: error instanceof Error ? error.message : String(error),
                },
              });
              options.onError?.(error, task.name);
              return { task: task.name, ok: false, error };
            } finally {
              state.inFlight = false;
              inFlightCompleted.push(task.name);
            }
          }),
        );

        const finishedAt = now();
        const failed = results.filter((result) => !result.ok).length;
        cycleSpan.setAttribute(
          "parabola.indexer.status",
          failed === 0 ? "ok" : "partial",
        );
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
      },
    );
  }

  async function runTasks(tasksToRun: Task[]): Promise<WorkerCycleResult> {
    const cyclePromise = executeCycle(tasksToRun);
    activeCycle = cyclePromise;
    try {
      return await cyclePromise;
    } finally {
      if (activeCycle === cyclePromise) {
        activeCycle = null;
      }
    }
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
      const waitMs = applyJitter(intervalMs, jitterRatio, random);
      try {
        await sleep(waitMs, controller.signal);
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

  async function drain(
    deadlineMs = DEFAULT_DRAIN_DEADLINE_MS,
  ): Promise<WorkerDrainResult> {
    if (!Number.isFinite(deadlineMs) || deadlineMs < 0) {
      throw new RangeError("deadlineMs must be a non-negative number");
    }
    const startedAt = now();
    draining = true;
    stop();

    const current = activeCycle;
    if (!current) {
      draining = false;
      return {
        drained: true,
        completedInFlight: [],
        abandoned: [],
        elapsedMs: Math.max(0, now() - startedAt),
      };
    }

    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        current.then(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, deadlineMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      draining = false;
    }

    const abandoned = timedOut
      ? Array.from(streamStates.values())
          .filter((s) => s.inFlight)
          .map((s) => s.task)
      : [];

    return {
      drained: !timedOut && abandoned.length === 0,
      completedInFlight: [...inFlightCompleted],
      abandoned,
      elapsedMs: Math.max(0, now() - startedAt),
    };
  }

  function getStatus(): WorkerStatus {
    return {
      running,
      draining,
      stopped,
      streams: allTasks.map((task) => {
        const s = streamStates.get(task.name) as InternalStreamState;
        return {
          task: s.task,
          state: s.state,
          consecutiveFailures: s.consecutiveFailures,
          backoffMs: s.backoffMs,
          nextAttemptAt: s.nextAttemptAt,
          inFlight: s.inFlight,
          lastSuccessAt: s.lastSuccessAt,
          lastFailureAt: s.lastFailureAt,
          ...(s.lastError !== undefined ? { lastError: s.lastError } : {}),
        };
      }),
    };
  }

  return { runOnce, start, stop, drain, getStatus };
}
