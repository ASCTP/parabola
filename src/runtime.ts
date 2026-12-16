import { type AuditLog, defaultCliActor } from "./execution/audit.js";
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

export interface SettlementRuntimeOptions {
  kernel?: SettlementKernel;
  auditLog?: AuditLog;
  actor?: string;
}

export interface SettlementRuntime {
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

  const recordSync = async (
    chain: "arc" | "stellar",
    kind: "burns" | "mints",
    network: string,
    result: ArcSyncResult | StellarSyncResult,
  ) => {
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
    execute(params, executeOptions) {
      return executeTransfer(kernel, store, params, executeOptions);
    },
    reconcile(reconcileOptions) {
      return reconcileTransfer(store, {
        auditLog,
        actor,
        ...reconcileOptions,
      });
    },
    resolveBurn(params) {
      return kernel.resolveBurn(params);
    },
    async indexArcBurns(indexOptions) {
      return recordIndex(
        "arc",
        "burns",
        indexOptions.network,
        await indexArcBurns(store, indexOptions),
      );
    },
    async indexArcMints(indexOptions) {
      return recordIndex(
        "arc",
        "mints",
        indexOptions.network,
        await indexArcMints(store, indexOptions),
      );
    },
    async indexStellarBurns(indexOptions) {
      return recordIndex(
        "stellar",
        "burns",
        indexOptions.network,
        await indexStellarBurns(store, indexOptions),
      );
    },
    async indexStellarMints(indexOptions) {
      return recordIndex(
        "stellar",
        "mints",
        indexOptions.network,
        await indexStellarMints(store, indexOptions),
      );
    },
    async syncArcBurns(syncOptions) {
      return (await recordSync(
        "arc",
        "burns",
        syncOptions.network,
        await syncArcBurns(store, syncOptions),
      )) as ArcSyncResult;
    },
    async syncArcMints(syncOptions) {
      return (await recordSync(
        "arc",
        "mints",
        syncOptions.network,
        await syncArcMints(store, syncOptions),
      )) as ArcSyncResult;
    },
    async syncStellarBurns(syncOptions) {
      return (await recordSync(
        "stellar",
        "burns",
        syncOptions.network,
        await syncStellarBurns(store, syncOptions),
      )) as StellarSyncResult;
    },
    async syncStellarMints(syncOptions) {
      return (await recordSync(
        "stellar",
        "mints",
        syncOptions.network,
        await syncStellarMints(store, syncOptions),
      )) as StellarSyncResult;
    },
  };
}
