import { createTransferEventBus, type TransferEventEmitter } from "./events.js";
import type { TransferStore } from "./execution/contracts.js";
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
  SettlementErrorReporter,
  SettlementLogger,
} from "./observability.js";
import { defaultSettlementDependencies } from "./providers/default.js";
import type {
  ResolveBurnParams,
  ResolvedBurn,
  TransferParams,
} from "./types.js";
export {
  createIndexerWorker,
  type ArcWorkerStreamOptions,
  type IndexerTaskName,
  type IndexerWorker,
  type IndexerWorkerOptions,
  type StellarWorkerStreamOptions,
  type WorkerCycleResult,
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
  errorReporter?: SettlementErrorReporter;
  handlerTimeoutMs?: number;
}

export interface SettlementRuntime {
  readonly events: TransferEventEmitter;
  on: TransferEventEmitter["on"];
  once: TransferEventEmitter["once"];
  off: TransferEventEmitter["off"];
  execute(
    params: TransferParams,
    options: ExecuteTransferOptions,
  ): Promise<ExecuteTransferOutcome>;
  reconcile(
    options: ReconcileTransferOptions,
  ): Promise<ReconcileTransferOutcome>;
  resolveBurn(params: ResolveBurnParams): Promise<ResolvedBurn>;
  indexArcBurns(options: ArcBurnIndexOptions): Promise<IndexerSummary>;
  indexArcMints(options: ArcMintIndexOptions): Promise<IndexerSummary>;
  indexStellarBurns(options: StellarBurnIndexOptions): Promise<IndexerSummary>;
  indexStellarMints(options: StellarMintIndexOptions): Promise<IndexerSummary>;
  syncArcBurns(options: ArcSyncOptions): Promise<ArcSyncResult>;
  syncArcMints(options: ArcSyncOptions): Promise<ArcSyncResult>;
  syncStellarBurns(options: StellarSyncOptions): Promise<StellarSyncResult>;
  syncStellarMints(options: StellarSyncOptions): Promise<StellarSyncResult>;
}

export function createSettlementRuntime(
  store: TransferStore,
  options: SettlementRuntimeOptions = {},
): SettlementRuntime {
  const kernel =
    options.kernel ?? createSettlementKernel(defaultSettlementDependencies);
  const bus = createTransferEventBus({
    logger: options.logger,
    errorReporter: options.errorReporter,
    handlerTimeoutMs: options.handlerTimeoutMs,
  });

  return {
    events: bus.emitter,
    on: bus.emitter.on,
    once: bus.emitter.once,
    off: bus.emitter.off,
    execute(params, executeOptions) {
      return executeTransfer(kernel, store, params, executeOptions, bus.emit);
    },
    reconcile(reconcileOptions) {
      return reconcileTransfer(store, reconcileOptions, bus.emit);
    },
    resolveBurn(params) {
      return kernel.resolveBurn(params);
    },
    indexArcBurns(indexOptions) {
      return indexArcBurns(store, indexOptions, bus.emit);
    },
    indexArcMints(indexOptions) {
      return indexArcMints(store, indexOptions, bus.emit);
    },
    indexStellarBurns(indexOptions) {
      return indexStellarBurns(store, indexOptions, bus.emit);
    },
    indexStellarMints(indexOptions) {
      return indexStellarMints(store, indexOptions, bus.emit);
    },
    syncArcBurns(syncOptions) {
      return syncArcBurns(store, syncOptions, bus.emit);
    },
    syncArcMints(syncOptions) {
      return syncArcMints(store, syncOptions, bus.emit);
    },
    syncStellarBurns(syncOptions) {
      return syncStellarBurns(store, syncOptions, bus.emit);
    },
    syncStellarMints(syncOptions) {
      return syncStellarMints(store, syncOptions, bus.emit);
    },
  };
}
