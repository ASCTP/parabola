import {
  createDurationEstimator,
  estimateFee,
  type DurationEstimatorOptions,
} from "./estimate.js";
import {
  noopErrorReporter,
  reportUnexpectedError,
  type ErrorReporter,
} from "./error-reporting.js";
import { createTransferEventBus, type TransferEventEmitter } from "./events.js";
import { type AuditLog, defaultCliActor } from "./execution/audit.js";
import type { TransferStore } from "./execution/contracts.js";
import {
  evaluateTransferPolicy,
  storeUsage,
  type TransferPolicy,
} from "./execution/policy.js";
import {
  executeTransfer,
  type ExecuteTransferOptions,
  type ExecuteTransferOutcome,
} from "./execution/executor.js";
import {
  reconcileTransfer,
  type ReconcileTransferOptions,
  type ReconcileTransferOutcome,
} from "./execution/reconciler.js";
import { recordTransferPhaseAges } from "./execution/slo-metrics.js";
import { indexArcBurns } from "./indexer/arc-burns.js";
import { indexArcMints } from "./indexer/arc-mints.js";
import {
  syncArcBurns,
  syncArcMints,
  type ArcSyncOptions,
  type ArcSyncResult,
} from "./indexer/arc-sync.js";
import {
  watchArcBurns,
  watchArcMints,
  type ArcLogWatcher,
  type ArcWatchOptions,
} from "./indexer/arc-watch.js";
import type {
  ArcBurnIndexOptions,
  ArcMintIndexOptions,
  IndexerSummary,
  StellarBurnIndexOptions,
  StellarMintIndexOptions,
} from "./indexer/contracts.js";
import { indexStellarBurns } from "./indexer/stellar-burns.js";
import { indexStellarMints } from "./indexer/stellar-mints.js";
import {
  syncStellarBurns,
  syncStellarMints,
  type StellarSyncOptions,
  type StellarSyncResult,
} from "./indexer/stellar-sync.js";
import type { SettlementKernel } from "./kernel/contracts.js";
import { createSettlementKernel } from "./kernel/kernel.js";
import type {
  SettlementLogger,
  SettlementMetrics,
  SettlementTracer,
} from "./observability.js";
import {
  createDefaultSettlementDependencies,
  defaultSettlementDependencies,
} from "./providers/default.js";
import type {
  EstimateFeeParams,
  FeeEstimate,
  ResolveBurnParams,
  ResolvedBurn,
  SimulateTransferParams,
  SimulateTransferReport,
  TransferParams,
} from "./types.js";
export {
  createIndexerWorker,
  type ArcWorkerStreamMode,
  type ArcWorkerStreamOptions,
  type CircuitBreakerState,
  type IndexerTaskName,
  type IndexerWorker,
  type IndexerWorkerOptions,
  type StaleReconcileWorkerOptions,
  type StellarWorkerStreamOptions,
  type StreamSupervisorOptions,
  type StreamSupervisorStatus,
  type WorkerCycleResult,
  type WorkerDrainResult,
  type WorkerStatus,
  type WorkerTaskResult,
} from "./worker.js";

export type {
  TransferEventEmitter,
  TransferEventHandler,
  TransferEventMap,
  TransferEventName,
} from "./events.js";

export interface SettlementRuntimeOptions {
  kernel?: SettlementKernel;
  logger?: SettlementLogger;
  /** Records an audit entry for each index, sync and reconcile call that completes. */
  auditLog?: AuditLog;
  /** Actor recorded on audit entries. Defaults to the local CLI actor. */
  actor?: string;
  errorReporter?: ErrorReporter;
  handlerTimeoutMs?: number;
  /**
   * Applied to every `execute()` that does not pass its own, and reported as the `policy`
   * check of `simulateTransfer()`.
   */
  policy?: ExecuteTransferOptions["policy"];
  durationEstimator?: DurationEstimatorOptions;
  /** Receives retry attempt and failure counts for every transfer's reads. */
  metrics?: SettlementMetrics;
  tracer?: SettlementTracer;
}

export interface SettlementRuntime {
  readonly events: TransferEventEmitter;
  on: TransferEventEmitter["on"];
  once: TransferEventEmitter["once"];
  off: TransferEventEmitter["off"];
  estimateFee(params: EstimateFeeParams): Promise<FeeEstimate>;
  execute(
    params: TransferParams,
    options: ExecuteTransferOptions,
  ): Promise<ExecuteTransferOutcome>;
  recordPhaseAges(now?: number): Promise<void>;
  reconcile(
    options: ReconcileTransferOptions,
  ): Promise<ReconcileTransferOutcome>;
  resolveBurn(params: ResolveBurnParams): Promise<ResolvedBurn>;
  simulateTransfer(
    params: SimulateTransferParams,
  ): Promise<SimulateTransferReport>;
  indexArcBurns(options: ArcBurnIndexOptions): Promise<IndexerSummary>;
  indexArcMints(options: ArcMintIndexOptions): Promise<IndexerSummary>;
  indexStellarBurns(options: StellarBurnIndexOptions): Promise<IndexerSummary>;
  indexStellarMints(options: StellarMintIndexOptions): Promise<IndexerSummary>;
  syncArcBurns(options: ArcSyncOptions): Promise<ArcSyncResult>;
  syncArcMints(options: ArcSyncOptions): Promise<ArcSyncResult>;
  watchArcBurns(options: ArcWatchOptions): ArcLogWatcher;
  watchArcMints(options: ArcWatchOptions): ArcLogWatcher;
  syncStellarBurns(options: StellarSyncOptions): Promise<StellarSyncResult>;
  syncStellarMints(options: StellarSyncOptions): Promise<StellarSyncResult>;
  /** Tracer used by runtime operations when a call does not supply its own. */
  readonly tracer?: SettlementTracer;
}

const defaultKernel = createSettlementKernel(defaultSettlementDependencies);

export function createSettlementRuntime(
  store: TransferStore,
  options: SettlementRuntimeOptions = {},
): SettlementRuntime {
  const tracer = options.tracer;
  const kernel =
    options.kernel ??
    (tracer
      ? createSettlementKernel(createDefaultSettlementDependencies({ tracer }))
      : defaultKernel);
  const durationEstimator = createDurationEstimator(
    store,
    options.durationEstimator,
  );
  const errorReporter = options.errorReporter ?? noopErrorReporter;
  const bus = createTransferEventBus({
    logger: options.logger,
    errorReporter,
    handlerTimeoutMs: options.handlerTimeoutMs,
  });
  // An explicit undefined tracer on a call would otherwise hide the runtime tracer.
  const withTracer = <T extends { tracer?: SettlementTracer }>(
    callOptions: T,
  ): T => ({ ...callOptions, tracer: callOptions.tracer ?? tracer });

  const capture = async <T>(
    phase: string,
    transferKey: string | undefined,
    fn: () => Promise<T>,
  ): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      reportUnexpectedError(errorReporter, error, {
        component: "runtime",
        phase,
        transferKey,
      });
      throw error;
    }
  };

  const auditLog = options.auditLog;
  const actor = options.actor ?? defaultCliActor();

  const recordIndex = async (
    chain: "arc" | "stellar",
    kind: "burns" | "mints",
    network: string,
    summary: IndexerSummary,
  ): Promise<IndexerSummary> => {
    if (auditLog) {
      await auditLog.append({
        action: "index.run",
        actor,
        target: `${chain}:${network}:${kind}`,
        outcome: "ok",
        details: {
          chain,
          kind,
          network,
          reconciled: summary.reconciled.length,
          unmatched: summary.unmatched.length,
          skipped: summary.skipped.length,
        },
      });
    }
    return summary;
  };

  const recordSync = async <T extends ArcSyncResult | StellarSyncResult>(
    chain: "arc" | "stellar",
    kind: "burns" | "mints",
    network: string,
    result: T,
  ): Promise<T> => {
    if (auditLog) {
      await auditLog.append({
        action: "cursor.sync",
        actor,
        target: result.cursor?.stream ?? `${chain}:${network}:${kind}`,
        outcome: "ok",
        details: {
          chain,
          kind,
          network,
          rewound: "rewound" in result ? result.rewound : false,
        },
      });
    }
    return result;
  };

  return {
    tracer,
    events: bus.emitter,
    on: bus.emitter.on,
    once: bus.emitter.once,
    off: bus.emitter.off,
    estimateFee(params) {
      return estimateFee({
        ...params,
        durationEstimator: params.durationEstimator ?? durationEstimator,
      });
    },
    execute(params, executeOptions) {
      return capture("execute", executeOptions.idempotencyKey, () =>
        executeTransfer(
          kernel,
          store,
          params,
          withTracer({
            ...executeOptions,
            policy: executeOptions.policy ?? options.policy,
            metrics: executeOptions.metrics ?? options.metrics,
          }),
          bus.emit,
        ),
      );
    },
    recordPhaseAges(now) {
      return recordTransferPhaseAges(store, options.metrics, now);
    },
    reconcile(reconcileOptions) {
      return capture("reconcile", reconcileOptions.idempotencyKey, () =>
        reconcileTransfer(
          store,
          { auditLog, actor, ...reconcileOptions },
          bus.emit,
        ),
      );
    },
    resolveBurn(params) {
      return capture("resolveBurn", undefined, () =>
        kernel.resolveBurn(params),
      );
    },
    async simulateTransfer(params) {
      const report = await (kernel.simulateTransfer
        ? kernel.simulateTransfer(params)
        : defaultKernel.simulateTransfer(params));
      if (!options.policy) {
        return report;
      }
      const policy: TransferPolicy =
        typeof options.policy === "function"
          ? await options.policy()
          : options.policy;
      const decision = await evaluateTransferPolicy(
        policy,
        {
          from: params.from,
          to: params.to,
          network: params.network ?? "mainnet",
          amount: params.amount,
          recipient: params.recipient,
          sourceAddress: params.sourceAddress,
        },
        { usage: storeUsage(store, policy.id) },
      );
      const checks = [
        ...report.checks,
        {
          name: "policy" as const,
          status: decision.allowed ? ("pass" as const) : ("fail" as const),
          reason: decision.allowed
            ? `allowed by policy ${policy.id}`
            : `rule ${decision.ruleId}: ${decision.reason}`,
        },
      ];
      return { ...report, ok: report.ok && decision.allowed, checks };
    },
    indexArcBurns(indexOptions) {
      return capture("indexArcBurns", undefined, async () =>
        recordIndex(
          "arc",
          "burns",
          indexOptions.network,
          await indexArcBurns(store, withTracer(indexOptions), bus.emit),
        ),
      );
    },
    indexArcMints(indexOptions) {
      return capture("indexArcMints", undefined, async () =>
        recordIndex(
          "arc",
          "mints",
          indexOptions.network,
          await indexArcMints(store, withTracer(indexOptions), bus.emit),
        ),
      );
    },
    indexStellarBurns(indexOptions) {
      return capture("indexStellarBurns", undefined, async () =>
        recordIndex(
          "stellar",
          "burns",
          indexOptions.network,
          await indexStellarBurns(store, withTracer(indexOptions), bus.emit),
        ),
      );
    },
    indexStellarMints(indexOptions) {
      return capture("indexStellarMints", undefined, async () =>
        recordIndex(
          "stellar",
          "mints",
          indexOptions.network,
          await indexStellarMints(store, withTracer(indexOptions), bus.emit),
        ),
      );
    },
    syncArcBurns(syncOptions) {
      return capture("syncArcBurns", undefined, async () =>
        recordSync(
          "arc",
          "burns",
          syncOptions.network,
          await syncArcBurns(store, withTracer(syncOptions), bus.emit),
        ),
      );
    },
    syncArcMints(syncOptions) {
      return capture("syncArcMints", undefined, async () =>
        recordSync(
          "arc",
          "mints",
          syncOptions.network,
          await syncArcMints(store, withTracer(syncOptions), bus.emit),
        ),
      );
    },
    watchArcBurns(watchOptions) {
      return watchArcBurns(store, watchOptions);
    },
    watchArcMints(watchOptions) {
      return watchArcMints(store, watchOptions);
    },
    syncStellarBurns(syncOptions) {
      return capture("syncStellarBurns", undefined, async () =>
        recordSync(
          "stellar",
          "burns",
          syncOptions.network,
          await syncStellarBurns(store, withTracer(syncOptions), bus.emit),
        ),
      );
    },
    syncStellarMints(syncOptions) {
      return capture("syncStellarMints", undefined, async () =>
        recordSync(
          "stellar",
          "mints",
          syncOptions.network,
          await syncStellarMints(store, withTracer(syncOptions), bus.emit),
        ),
      );
    },
  };
}
