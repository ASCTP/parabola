import type { TransferPhase } from "../kernel/state.js";
import type {
  ChainId,
  Network,
  TransferMode,
  TransferResult,
} from "../types.js";

export type TransferTimelineSource =
  | "executor"
  | "reconciler"
  | "indexer:arc-burns"
  | "indexer:arc-mints"
  | "indexer:stellar-burns"
  | "indexer:stellar-mints"
  | (string & {});

export interface TransferTimelineEvidence {
  burnTxHash?: string;
  attestationHash?: string;
  mintTxHash?: string;
}

export interface TransferTimelineEntry {
  from?: TransferPhase;
  to: TransferPhase;
  timestamp: number;
  source: TransferTimelineSource;
  evidence?: TransferTimelineEvidence;
  note?: string;
}

export interface TransferRecord {
  schemaVersion?: number;
  idempotencyKey: string;
  phase: TransferPhase;
  from: ChainId;
  to: ChainId;
  network: Network;
  amount: string;
  recipient: string;
  /** Address that submits the source-chain burn, when known. Used for reconciliation. */
  sourceAddress?: string;
  transferMode?: TransferMode;
  fee?: string;
  burnTxHash?: string;
  attestationHash?: string;
  mintTxHash?: string;
  error?: string;
  result?: TransferResult;
  timeline?: TransferTimelineEntry[];
  timelineTruncated?: boolean;
  timelineOmittedCount?: number;
  timelineTruncationNote?: string;
  createdAt: number;
  updatedAt: number;
}

export interface TransferLease {
  owner: string;
  expiresAt: number;
}

export type TransferClaim =
  | { status: "claimed"; record?: TransferRecord }
  | { status: "busy"; record?: TransferRecord };

export interface TransferStore {
  get(idempotencyKey: string): Promise<TransferRecord | undefined>;
  list(): Promise<TransferRecord[]>;
  create(record: TransferRecord): Promise<boolean>;
  put(record: TransferRecord): Promise<void>;
  delete(idempotencyKey: string): Promise<void>;
  claim(
    idempotencyKey: string,
    owner: string,
    leaseMs: number,
  ): Promise<TransferClaim>;
  renew(
    idempotencyKey: string,
    owner: string,
    leaseMs: number,
  ): Promise<boolean>;
  release(idempotencyKey: string, owner: string): Promise<void>;
}
