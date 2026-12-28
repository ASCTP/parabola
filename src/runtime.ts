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
import type { TransferStore } from "./execution/contracts.js";
import {
  evaluateTransferPolicy,
  storeUsage,
  type TransferPolicy,
} from "./execution/policy.js";
import type { SettlementMetrics } from "./observability.js";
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
import {
  syncSolanaBurns,
  syncSolanaMints,
  type SolanaBurnEvent,
  type SolanaMintEvent,
  type SyncSolanaOptions,
  type SyncSolanaResult,
} from "./indexer/solana-indexer.js";
import type { IndexerCursorStore } from "./indexer/cursor.js";
import type { SettlementKernel } from "./kernel/contracts.js";
import { createSettlementKernel } from "./kernel/kernel.js";
import type { SettlementTracer } from "./observability.js";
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
  type SolanaWorkerStreamOptions,
  type StellarWorkerStreamOptions,
  type StreamSupervisorOptions,
  type StreamSupervisorStatus,
  type WorkerCycleResult,
  type WorkerDrainResult,
  type WorkerStatus,
  type WorkerTaskResult,
} from "./worker.js";

export interface SettlementRuntimeOptions {
  kernel?: SettlementKernel;
  /**
   * Applied to every `execute()` that does not pass its own, and reported as the `policy`
   * check of `simulateTransfer()`.
   */
  policy?: ExecuteTransferOptions["policy"];
  durationEstimator?: DurationEstimatorOptions;
  errorReporter?: ErrorReporter;
  /** Receives retry attempt and failure counts for every transfer's reads. */
  metrics?: SettlementMetrics;
  tracer?: SettlementTracer;
}

export interface SettlementRuntime {
  estimateFee(params: EstimateFeeParams): Promise<FeeEstimate>;
  execute(
    params: TransferParams,
    options: ExecuteTransferOptions,
  ): Promise<ExecuteTransferOutcome>;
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
  syncSolanaBurns(
    options: SolanaSyncRuntimeOptions<SolanaBurnEvent>,
  ): Promise<SyncSolanaResult>;
  syncSolanaMints(
    options: SolanaSyncRuntimeOptions<SolanaMintEvent>,
  ): Promise<SyncSolanaResult>;
  /** Tracer used by runtime operations when a call does not supply its own. */
  readonly tracer?: SettlementTracer;
}

export interface SolanaSyncRuntimeOptions<TEvent>
  extends SyncSolanaOptions<TEvent> {
  cursorStore: IndexerCursorStore;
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

  return {
    tracer,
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
        ),
      );
    },
    reconcile(reconcileOptions) {
      return capture("reconcile", reconcileOptions.idempotencyKey, () =>
        reconcileTransfer(store, reconcileOptions),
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
      return capture("indexArcBurns", undefined, () =>
        indexArcBurns(store, withTracer(indexOptions)),
      );
    },
    indexArcMints(indexOptions) {
      return capture("indexArcMints", undefined, () =>
        indexArcMints(store, withTracer(indexOptions)),
      );
    },
    indexStellarBurns(indexOptions) {
      return capture("indexStellarBurns", undefined, () =>
        indexStellarBurns(store, withTracer(indexOptions)),
      );
    },
    indexStellarMints(indexOptions) {
      return capture("indexStellarMints", undefined, () =>
        indexStellarMints(store, withTracer(indexOptions)),
      );
    },
    syncArcBurns(syncOptions) {
      return capture("syncArcBurns", undefined, () =>
        syncArcBurns(store, withTracer(syncOptions)),
      );
    },
    syncArcMints(syncOptions) {
      return capture("syncArcMints", undefined, () =>
        syncArcMints(store, withTracer(syncOptions)),
      );
    },
    watchArcBurns(watchOptions) {
      return watchArcBurns(store, watchOptions);
    },
    watchArcMints(watchOptions) {
      return watchArcMints(store, watchOptions);
    },
    syncStellarBurns(syncOptions) {
      return capture("syncStellarBurns", undefined, () =>
        syncStellarBurns(store, withTracer(syncOptions)),
      );
    },
    syncStellarMints(syncOptions) {
      return capture("syncStellarMints", undefined, () =>
        syncStellarMints(store, withTracer(syncOptions)),
      );
    },
    syncSolanaBurns({ cursorStore, ...syncOptions }) {
      return capture("syncSolanaBurns", undefined, () =>
        syncSolanaBurns(store, cursorStore, syncOptions),
      );
    },
    syncSolanaMints({ cursorStore, ...syncOptions }) {
      return capture("syncSolanaMints", undefined, () =>
        syncSolanaMints(store, cursorStore, syncOptions),
      );
    },
  };
}
