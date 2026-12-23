import {
  TransferError,
  type CompleteMintParams,
  type CompleteMintResult,
  type ResolveBurnParams,
  type ResolvedBurn,
  type TransferParams,
  type TransferResult,
} from "@asctp/parabola";
import type { TransferRecord, TransferStore } from "@asctp/parabola/execution";
import type {
  ArcSyncOptions,
  ArcSyncResult,
  IndexerSummary,
  StellarSyncOptions,
  StellarSyncResult,
} from "@asctp/parabola/indexer";
import {
  createSettlementRuntime,
  type SettlementRuntime,
} from "@asctp/parabola/runtime";

interface SimulatedProgress {
  phase: TransferRecord["phase"];
  burnTxHash?: string;
  attestationHash?: string;
  mintTxHash?: string;
  transferMode?: "standard" | "fast";
  fee?: string;
}

interface SimulatedRunOptions {
  onProgress?: (progress: SimulatedProgress) => void | Promise<void>;
}

interface SimulatedKernel {
  transfer(
    params: TransferParams,
    options?: SimulatedRunOptions,
  ): Promise<TransferResult>;
  completeMint(
    params: CompleteMintParams,
    options?: SimulatedRunOptions,
  ): Promise<CompleteMintResult>;
  resolveBurn(params: ResolveBurnParams): Promise<ResolvedBurn>;
}

const SIMULATED_ARC_BLOCK_HASH = `0x${"ab".repeat(32)}` as const;
const SIMULATED_STELLAR_LEDGER_HASH = `0x${"cd".repeat(32)}` as const;
const SIMULATED_ARC_TIP = 100n;
const SIMULATED_STELLAR_TIP = 1_000;

export interface SimulatedTransaction {
  kind: "burn" | "mint";
  chain: "arc" | "stellar";
  hash: string;
  recipient: string;
  recordedAt: number;
}

export interface SimulatedNetwork {
  readonly transactions: SimulatedTransaction[];
  readonly burns: Map<string, SimulatedTransaction>;
  readonly mints: Map<string, SimulatedTransaction>;
  failNextAttestation(): void;
  createRuntime(store: TransferStore): SettlementRuntime;
}

function emptySummary(): IndexerSummary {
  return {
    reconciled: [],
    unmatched: [],
    ambiguous: [],
    skipped: [],
    busy: [],
  };
}

// The simulated network replaces the chain adapters, Iris, and fee oracle with an
// in-memory ledger. It lets the service, stores, worker, and webhooks run offline.
export function createSimulatedNetwork(): SimulatedNetwork {
  let sequence = 0;
  let failAttestation = false;
  const transactions: SimulatedTransaction[] = [];
  const burns = new Map<string, SimulatedTransaction>();
  const mints = new Map<string, SimulatedTransaction>();

  function nextHash(): string {
    sequence += 1;
    return `0x${sequence.toString(16).padStart(64, "0")}`;
  }

  function record(
    kind: "burn" | "mint",
    chain: "arc" | "stellar",
    recipient: string,
  ): SimulatedTransaction {
    const transaction: SimulatedTransaction = {
      kind,
      chain,
      hash: nextHash(),
      recipient,
      recordedAt: Date.now(),
    };
    transactions.push(transaction);
    (kind === "burn" ? burns : mints).set(transaction.hash, transaction);
    return transaction;
  }

  const kernel: SimulatedKernel = {
    async transfer(
      params: TransferParams,
      runOptions?: SimulatedRunOptions,
    ): Promise<TransferResult> {
      const startedAt = Date.now();
      const report = runOptions?.onProgress;
      const transferMode = params.speed;

      await report?.({ phase: "burning", transferMode, fee: "0" });
      const burn = record("burn", params.from, params.recipient);
      await report?.({
        phase: "burned",
        burnTxHash: burn.hash,
        transferMode,
        fee: "0",
      });

      if (failAttestation) {
        failAttestation = false;
        throw new TransferError(
          "Simulated attestation outage after burn",
          burn.hash,
        );
      }

      await report?.({
        phase: "attesting",
        burnTxHash: burn.hash,
        transferMode,
        fee: "0",
      });
      const attestationHash = nextHash();
      await report?.({
        phase: "attested",
        burnTxHash: burn.hash,
        attestationHash,
        transferMode,
        fee: "0",
      });

      if (params.options?.destinationSigner) {
        await report?.({
          phase: "minting",
          burnTxHash: burn.hash,
          attestationHash,
          transferMode,
          fee: "0",
        });
        const mint = record("mint", params.to, params.recipient);
        await report?.({
          phase: "minted",
          burnTxHash: burn.hash,
          attestationHash,
          mintTxHash: mint.hash,
          transferMode,
          fee: "0",
        });
        return {
          status: "success",
          transferMode,
          burnTxHash: burn.hash,
          attestationHash,
          mintTxHash: mint.hash,
          fee: "0",
          durationMs: Date.now() - startedAt,
        };
      }

      await report?.({
        phase: "pending",
        burnTxHash: burn.hash,
        attestationHash,
        transferMode,
        fee: "0",
      });
      return {
        status: "pending",
        transferMode,
        burnTxHash: burn.hash,
        attestationHash,
        mintTxHash: "",
        fee: "0",
        durationMs: Date.now() - startedAt,
      };
    },

    async completeMint(
      params: CompleteMintParams,
      runOptions?: SimulatedRunOptions,
    ): Promise<CompleteMintResult> {
      const report = runOptions?.onProgress;
      await report?.({ phase: "attesting", burnTxHash: params.burnTxHash });
      const attestationHash = nextHash();
      await report?.({
        phase: "attested",
        burnTxHash: params.burnTxHash,
        attestationHash,
      });

      if (!burns.has(params.burnTxHash)) {
        throw new Error(
          `Simulated burn ${params.burnTxHash} is not known to this network`,
        );
      }

      await report?.({
        phase: "minting",
        burnTxHash: params.burnTxHash,
        attestationHash,
      });
      const mint = record("mint", params.to, "resumed");
      await report?.({
        phase: "minted",
        burnTxHash: params.burnTxHash,
        attestationHash,
        mintTxHash: mint.hash,
      });
      return { mintTxHash: mint.hash, attestationHash };
    },

    async resolveBurn(params: ResolveBurnParams): Promise<ResolvedBurn> {
      const burn = burns.get(params.burnTxHash);
      if (!burn) {
        throw new Error(`Simulated burn ${params.burnTxHash} was not found`);
      }
      return {
        forwardRecipient: burn.recipient,
        attestation: nextHash(),
      } as unknown as ResolvedBurn;
    },
  };

  async function syncArc(
    options: ArcSyncOptions,
    stream: string,
  ): Promise<ArcSyncResult> {
    if (SIMULATED_ARC_TIP < options.startBlock) {
      return {
        summary: emptySummary(),
        fromBlock: options.startBlock,
        toBlock: SIMULATED_ARC_TIP,
        rewound: false,
      };
    }
    const existing = await options.cursorStore.get(stream);
    if (existing && existing.blockNumber === SIMULATED_ARC_TIP) {
      return {
        summary: emptySummary(),
        fromBlock: SIMULATED_ARC_TIP + 1n,
        toBlock: SIMULATED_ARC_TIP,
        cursor: existing,
        rewound: false,
      };
    }
    const fromBlock = existing ? existing.blockNumber + 1n : options.startBlock;
    const cursor = {
      stream,
      blockNumber: SIMULATED_ARC_TIP,
      blockHash: SIMULATED_ARC_BLOCK_HASH,
      updatedAt: Date.now(),
    };
    await options.cursorStore.put(cursor);
    return {
      summary: emptySummary(),
      fromBlock,
      toBlock: SIMULATED_ARC_TIP,
      cursor,
      rewound: false,
    };
  }

  async function syncStellar(
    options: StellarSyncOptions,
    stream: string,
  ): Promise<StellarSyncResult> {
    const tip = BigInt(SIMULATED_STELLAR_TIP);
    if (SIMULATED_STELLAR_TIP < options.startLedger) {
      return {
        summary: emptySummary(),
        fromLedger: options.startLedger,
        toLedger: SIMULATED_STELLAR_TIP,
      };
    }
    const existing = await options.cursorStore.get(stream);
    if (existing && existing.blockNumber === tip) {
      return {
        summary: emptySummary(),
        fromLedger: SIMULATED_STELLAR_TIP + 1,
        toLedger: SIMULATED_STELLAR_TIP,
        cursor: existing,
      };
    }
    const fromLedger = existing
      ? Number(existing.blockNumber) + 1
      : options.startLedger;
    const cursor = {
      stream,
      blockNumber: tip,
      blockHash: SIMULATED_STELLAR_LEDGER_HASH,
      updatedAt: Date.now(),
    };
    await options.cursorStore.put(cursor);
    return {
      summary: emptySummary(),
      fromLedger,
      toLedger: SIMULATED_STELLAR_TIP,
      cursor,
    };
  }

  return {
    transactions,
    burns,
    mints,
    failNextAttestation() {
      failAttestation = true;
    },
    createRuntime(store: TransferStore): SettlementRuntime {
      const base = createSettlementRuntime(store, { kernel });
      return {
        ...base,
        syncArcBurns(options: ArcSyncOptions) {
          return syncArc(
            options,
            options.stream ?? `arc:${options.network}:burns`,
          );
        },
        syncArcMints(options: ArcSyncOptions) {
          return syncArc(
            options,
            options.stream ?? `arc:${options.network}:mints`,
          );
        },
        syncStellarBurns(options: StellarSyncOptions) {
          return syncStellar(
            options,
            options.stream ?? `stellar:${options.network}:burns`,
          );
        },
        syncStellarMints(options: StellarSyncOptions) {
          return syncStellar(
            options,
            options.stream ?? `stellar:${options.network}:mints`,
          );
        },
      };
    },
  };
}
