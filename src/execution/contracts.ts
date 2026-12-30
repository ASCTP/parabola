import type { TransferApprovalState } from "./approvals.js";
import type { TransferPolicyDecision } from "./policy.js";
import type { TransferCosts } from "../costs.js";
import type { TransferPhase } from "../kernel/state.js";
import type { TraceContext } from "../observability.js";
import type {
  ChainId,
  Network,
  TransferMode,
  TransferResult,
} from "../types.js";
import type {
  TransferPage,
  TransferPageOptions,
  TransferQuery,
} from "./query.js";

export const TRANSFER_RECORD_SCHEMA_VERSION = 3;

export type TransferMetadata = Record<string, string>;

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
  /** Record schema version. Legacy v1 records omit this field and migrate on read. */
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
  /** Optional destination-chain address restricted to submitting the mint. */
  destinationCaller?: string;
  transferMode?: TransferMode;
  /** The quoted fast-transfer fee. `costs.protocolFee` is what was actually charged. */
  fee?: string;
  /** What each confirmed step paid. Absent on records written before schema version 3. */
  costs?: TransferCosts;
  burnTxHash?: string;
  attestationHash?: string;
  mintTxHash?: string;
  /** Observed end-to-end completion duration in milliseconds once the transfer reaches `minted`. */
  durationMs?: number;
  error?: string;
  phaseAttempts?: Partial<Record<TransferPhase, number>>;
  phaseLastErrors?: Partial<Record<TransferPhase, string>>;
  quarantined?: boolean;
  quarantinedAt?: number;
  quarantineReason?: string;
  stuckNotifiedAt?: number;
  result?: TransferResult;
  /** Caller metadata. Stored in the transfer store and sent to webhook receivers, never placed on chain. */
  metadata?: TransferMetadata;
  /** Caller tags. Stored and filtered in the transfer store, never placed on chain. */
  tags?: string[];
  /** Present when the transfer was held for approval. */
  approval?: TransferApprovalState;
  /** The transfer policy's decision, when the execution ran under one. */
  policyDecision?: TransferPolicyDecision;
  timeline?: TransferTimelineEntry[];
  timelineTruncated?: boolean;
  timelineOmittedCount?: number;
  timelineTruncationNote?: string;
  /** Trace context captured when the transfer started so resumed workers continue the same trace. */
  traceContext?: TraceContext;
  createdAt: number;
  updatedAt: number;
}

export interface TransferDurationQuery {
  from: ChainId;
  to: ChainId;
  network: Network;
  speed: TransferMode;
  /** Maximum number of recent completed durations to return (newest first). Default 100. */
  limit?: number;
}

export interface TransferListQuery {
  /** Every supplied key/value must match the record metadata. */
  metadata?: Record<string, string>;
  /** Every supplied tag must be present on the record. */
  tags?: readonly string[];
  /** Case-insensitive substring search over record fields, metadata, and tags. */
  search?: string;
}

export interface TransferLease {
  owner: string;
  expiresAt: number;
  fencingToken?: number;
}

export interface TransferPutOptions {
  fencingToken?: number;
}

export type TransferClaim =
  | { status: "claimed"; fencingToken?: number; record?: TransferRecord }
  | { status: "busy"; record?: TransferRecord };

export interface TransferRecordChange {
  readonly record: TransferRecord;
  readonly previousPhase?: TransferPhase;
}

export type TransferChangeListener = (change: TransferRecordChange) => void;

export type TransferChangeUnsubscribe = () => void;

export interface TransferStore {
  get(idempotencyKey: string): Promise<TransferRecord | undefined>;
  list(query?: TransferListQuery): Promise<TransferRecord[]>;
  query?(
    filter?: TransferQuery,
    page?: TransferPageOptions,
  ): Promise<TransferPage>;
  /**
   * Returns recent completion durations in milliseconds (newest first) for
   * completed (`minted`) transfers matching the route, network, and speed.
   */
  listRecentDurations?(query: TransferDurationQuery): Promise<number[]>;
  create(record: TransferRecord): Promise<boolean>;
  put(record: TransferRecord, options?: TransferPutOptions): Promise<void>;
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
  subscribe?(listener: TransferChangeListener): TransferChangeUnsubscribe;
}
