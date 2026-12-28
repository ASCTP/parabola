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
import type { ScreeningOptions } from "./execution/screening.js";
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
  /** Applied to every `execute()` that does not pass its own. */
  screening?: ScreeningOptions;
  metrics?: SettlementMetrics;
  durationEstimator?: DurationEstimatorOptions;
  errorReporter?: ErrorReporter;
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
            // An explicit undefined on a call must not hide the runtime-level defaults.
            screening: executeOptions.screening ?? options.screening,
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
    simulateTransfer(params) {
      return kernel.simulateTransfer
        ? kernel.simulateTransfer(params)
        : defaultKernel.simulateTransfer(params);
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
  };
}
