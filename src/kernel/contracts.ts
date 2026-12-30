import type { SettlementTracer, TraceContext } from "../observability.js";
import type { RpcUrlInput } from "../rpc-pool.js";
import type {
  ChainId,
  CompleteMintParams,
  CompleteMintResult,
  Network,
  ResolveBurnParams,
  ResolvedBurn,
  Signer,
  SimulateTransferParams,
  SimulateTransferReport,
  TransferMode,
  TransferParams,
  TransferResult,
} from "../types.js";
import type { SettlementMetrics } from "../observability.js";
import type { RetryContext } from "../utils/retry.js";
import type { CostReader, TransferCosts } from "../costs.js";
import type { TransferPhase } from "./state.js";

export interface BurnRequest {
  from: ChainId;
  to: ChainId;
  network: Network;
  amountRaw: bigint;
  recipient: string;
  maxFeeRaw: bigint;
  minFinalityThreshold: number;
  signer: Signer;
  rpcUrl?: RpcUrlInput;
  /** Applies to the reads around the send (account, status), never to the send itself. */
  retry?: RetryContext;
}

export interface BurnReceipt {
  transactionHash: string;
}

export interface MintRequest {
  from: ChainId;
  to: ChainId;
  network: Network;
  message: `0x${string}`;
  attestation: `0x${string}`;
  signer: Signer;
  rpcUrl?: RpcUrlInput;
  /** Applies to the reads around the send (account, status), never to the send itself. */
  retry?: RetryContext;
}

export interface MintReceipt {
  transactionHash: string;
}

export interface RecipientCheckRequest {
  recipient: string;
  network: Network;
  rpcUrl?: RpcUrlInput;
  retry?: RetryContext;
}

export interface BalanceCheckRequest {
  address: string;
  network: Network;
  rpcUrl?: RpcUrlInput;
  retry?: RetryContext;
}

export interface AllowanceCheckRequest {
  owner: string;
  network: Network;
  rpcUrl?: RpcUrlInput;
  retry?: RetryContext;
}

export interface MintStatusRequest {
  sourceDomain: number;
  nonce: `0x${string}`;
  network: Network;
  rpcUrl?: RpcUrlInput;
}

export interface MintStatus {
  minted: boolean;
  mintTxHash?: string;
}

export interface ChainAdapter {
  readonly chain: ChainId;
  burn(request: BurnRequest): Promise<BurnReceipt>;
  mint(request: MintRequest): Promise<MintReceipt>;
  assertCanReceive?(request: RecipientCheckRequest): Promise<void>;
  getUsdcBalance?(request: BalanceCheckRequest): Promise<bigint>;
  getUsdcAllowance?(request: AllowanceCheckRequest): Promise<bigint>;
  checkMintStatus?(request: MintStatusRequest): Promise<MintStatus>;
}

export interface AttestationRecord {
  attestation: string | null;
  message: string | null;
  status: "pending_confirmations" | "complete";
}

export interface AttestationReadRequest {
  source: ChainId;
  transactionHash: string;
  network: Network;
  retry?: RetryContext;
  traceContext?: TraceContext;
  route?: string;
  idempotencyKey?: string;
}

export interface AttestationPollRequest extends AttestationReadRequest {
  pollInterval?: number;
  pollTimeout?: number;
  /** Stops polling between requests. A request already sent is allowed to finish. */
  signal?: AbortSignal;
}

export interface AttestationReachabilityRequest {
  from: ChainId;
  to: ChainId;
  network: Network;
}

export interface AttestationAdapter {
  read(request: AttestationReadRequest): Promise<AttestationRecord>;
  poll(request: AttestationPollRequest): Promise<AttestationRecord>;
  checkReachable?(request: AttestationReachabilityRequest): Promise<void>;
}

export interface FeeRequest {
  from: ChainId;
  to: ChainId;
  network: Network;
  retry?: RetryContext;
  traceContext?: TraceContext;
  idempotencyKey?: string;
}

export interface FeeAdapter {
  fastTransferFeeBps(request: FeeRequest): Promise<number>;
}

export interface SettlementDependencies {
  chains: Record<ChainId, ChainAdapter>;
  attestations: AttestationAdapter;
  fees: FeeAdapter;
  /** Reads what each confirmed step paid. Without it, records carry no `costs`. */
  costs?: CostReader;
  tracer?: SettlementTracer;
}

export interface TransferProgress {
  phase: TransferPhase;
  burnTxHash?: string;
  attestationHash?: string;
  mintTxHash?: string;
  transferMode?: TransferMode;
  fee?: string;
  /** Costs learned so far. Merge into what the record already has. */
  costs?: Partial<TransferCosts>;
}

export type TransferProgressHandler = (
  progress: TransferProgress,
) => void | Promise<void>;

export interface TransferRunOptions {
  onProgress?: TransferProgressHandler;
  /** Receives retry attempt and failure counts for the reads this run makes. */
  metrics?: SettlementMetrics;
  /** Checked between phases. Takes precedence over `options.signal` on the params. */
  signal?: AbortSignal;
  traceContext?: TraceContext;
  idempotencyKey?: string;
}

export interface SettlementKernel {
  transfer(
    params: TransferParams,
    options?: TransferRunOptions,
  ): Promise<TransferResult>;
  completeMint(
    params: CompleteMintParams,
    options?: TransferRunOptions,
  ): Promise<CompleteMintResult>;
  resolveBurn(params: ResolveBurnParams): Promise<ResolvedBurn>;
  simulateTransfer?(
    params: SimulateTransferParams,
  ): Promise<SimulateTransferReport>;
}

export interface DefaultSettlementKernel extends SettlementKernel {
  simulateTransfer(
    params: SimulateTransferParams,
  ): Promise<SimulateTransferReport>;
}
