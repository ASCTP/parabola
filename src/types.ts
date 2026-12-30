import type { TransferCosts } from "./costs.js";
import type { WalletClient } from "viem";
import type { Keypair } from "@stellar/stellar-sdk";
import type { RpcUrlInput } from "./rpc-pool.js";
import type { TransferMetadata } from "./execution/contracts.js";
import type { CctpBurnMessage } from "./utils/message.js";
import type { RetryOption } from "./utils/retry.js";

export type { CctpBurnMessage, TransferMetadata };

/** Which deployment to transact against. Defaults to "mainnet" wherever it is accepted. */
export type Network = "mainnet" | "testnet";
export type TransferSpeed = "standard" | "fast";
export type TransferMode = "standard" | "fast";
export type TransferStatus = "success" | "pending" | "failed";

/** Signs Arc (EVM) transactions. Wraps a viem WalletClient with an account attached. */
export interface ArcSigner {
  walletClient: WalletClient;
}

/** Signs a prepared Stellar transaction XDR and returns the signed XDR. */
export type StellarSignFunction = (
  xdr: string,
  networkPassphrase: string,
) => Promise<string>;

/**
 * Signs Stellar transactions. `publicKey` is always required. At least one signing route
 * must also be supplied, either a Keypair held in process or a custom sign function for a
 * hardware wallet or an external signer, so the "neither was provided" case is a compile
 * error rather than a throw discovered after a Soroban round trip.
 *
 * Supplying both is allowed; signTransaction is then preferred.
 */
export type StellarSigner = { publicKey: string } & (
  | { keypair: Keypair; signTransaction?: StellarSignFunction }
  | { keypair?: undefined; signTransaction: StellarSignFunction }
);

/** Signs a serialized Solana transaction and returns the signed transaction bytes. */
export type SolanaSignFunction = (
  transaction: Uint8Array,
) => Promise<Uint8Array>;

/**
 * Signs Solana transactions. `publicKey` is the base58-encoded public key of the signer,
 * and `signTransaction` signs a serialized transaction, mirroring StellarSigner's external
 * signing route.
 */
export interface SolanaSigner {
  publicKey: string;
  signTransaction: SolanaSignFunction;
}

export interface TransferOptionsBase {
  /** Max USDC fee tolerated for a fast transfer. Falls back to standard if the quoted fee exceeds this. */
  maxFee?: string;
  /** Max seconds to wait before falling back to standard transfer. */
  maxWait?: number;
  /** Milliseconds between Iris attestation polls. Default 3000. */
  pollInterval?: number;
  /** Milliseconds before polling gives up. Default 300000. */
  pollTimeout?: number;
  /**
   * Overrides the Stellar Soroban RPC URL. The mainnet default endpoint is
   * rate-limited; supply your own provider for real usage. No effect on Arc.
   */
  stellarRpcUrl?: RpcUrlInput;
  /**
   * Maximum total Stellar fee in stroops tolerated after adding resource and inclusion fee headroom.
   */
  maxStellarFee?: number;
  /**
   * Overrides the Arc RPC URL (or list / comma-separated list of URLs). Only used
   * for reading receipts; the signer's own client broadcasts. No effect on Stellar.
   */
  arcRpcUrl?: RpcUrlInput;
  /**
   * Controls EIP-5792 atomic approve+burn batching on Arc smart-account signers.
   * Default: "auto" (uses atomic batching when supported, falls back to two transactions).
   */
  batching?: "auto" | "off";
  /**
   * Optional destination-chain address permitted to submit the mint.
   * When omitted, CCTP sets destinationCaller to zero (any relayer may mint).
   */
  destinationCaller?: string;
  /**
   * Retry policy for the reads a transfer makes: the Iris fee quote and attestation read,
   * balance, allowance and recipient checks, and the account and status reads around each
   * send. Fields left out keep their defaults (3 attempts, 500 ms base, 5 s cap, 30 s
   * budget). `false` turns retries off. Sends are never retried.
   */
  retry?: RetryOption;
  /**
   * Stops the transfer between steps with a TransferAbortedError. A request or
   * transaction already sent is allowed to finish, so the outcome is always known.
   */
  signal?: AbortSignal;
}

/**
 * Options for a transfer whose destination is Arc. `destinationSigner`, when present, is the
 * Arc signer that submits receiveMessage.
 */
export interface ArcDestinationOptions extends TransferOptionsBase {
  /**
   * Signer for the destination-chain completion call, submit by receiveMessage on Arc. This is
   * a separate signature from `signer` because completing a CCTP transfer requires paying gas
   * natively on the destination chain, which the source-chain signer cannot do. Omit this to
   * perform only the burn and attestation steps: the result comes back with status "pending"
   * and an empty mintTxHash. Call completeMint() with burnTxHash and a destination-chain
   * signer to finish it later (e.g. from a backend process holding the destination key).
   */
  destinationSigner?: ArcSigner;
}

/**
 * Options for a transfer whose destination is Stellar. `destinationSigner`, when present, is
 * the Stellar signer that submits mint_and_forward.
 */
export interface StellarDestinationOptions extends TransferOptionsBase {
  /** Signer for the destination-chain completion call, submit by mint_and_forward on Stellar. */
  destinationSigner?: StellarSigner;
}

/**
 * Options for a transfer whose destination is Solana. `destinationSigner`, when present, is
 * the Solana signer that submits receiveMessage.
 */
export interface SolanaDestinationOptions extends TransferOptionsBase {
  /** Signer for the destination-chain completion call on Solana. */
  destinationSigner?: SolanaSigner;
}

/**
 * Single chain table mapping each supported chain to its native signer and destination
 * options. Adding a new chain here widens ChainId, Signer, TransferOptions, TransferParams,
 * and CompleteMintParams together.
 */
export interface ChainTypeMap {
  arc: {
    signer: ArcSigner;
    destinationOptions: ArcDestinationOptions;
  };
  stellar: {
    signer: StellarSigner;
    destinationOptions: StellarDestinationOptions;
  };
  solana: {
    signer: SolanaSigner;
    destinationOptions: SolanaDestinationOptions;
  };
}

export type ChainId = keyof ChainTypeMap;
export type Signer = ChainTypeMap[ChainId]["signer"];
export type TransferOptions = ChainTypeMap[ChainId]["destinationOptions"];

type TransferDirection<From extends ChainId = ChainId> = From extends ChainId
  ? {
      [To in Exclude<ChainId, From>]: {
        from: From;
        to: To;
        signer: ChainTypeMap[From]["signer"];
        options?: ChainTypeMap[To]["destinationOptions"];
      };
    }[Exclude<ChainId, From>]
  : never;

/**
 * Parameters for transfer(). The direction decides which signers are required: a transfer
 * burns on its source chain, so `signer` must be native to `from`, and it mints on its
 * destination chain, so `options.destinationSigner` must be native to `to`. Naming a signer
 * for the wrong chain is a compile error rather than a failure after the burn.
 */
export type TransferParams = TransferParamsBase & TransferDirection;

interface TransferParamsBase {
  amount: string;
  recipient: string;
  speed: TransferSpeed;
  /** Which deployment to transact against. Default "mainnet". */
  network?: Network;
  /**
   * Caller-supplied string metadata for the durable runtime. Stored in the transfer
   * store and sent to webhook receivers, never placed on chain. At most 32 entries,
   * keys 1-64 chars from A-Za-z0-9._-, values up to 256 printable ASCII chars.
   */
  metadata?: TransferMetadata;
  /**
   * Caller-supplied labels for the durable runtime. Stored and filtered in the
   * transfer store, never placed on chain. At most 32 unique tags, 1-64 chars from
   * A-Za-z0-9._:/-.
   */
  tags?: string[];
}

export interface TransferResult {
  status: TransferStatus;
  transferMode: TransferMode;
  burnTxHash: string;
  attestationHash: string;
  mintTxHash: string;
  fee: string;
  durationMs: number;
  /** What the transfer actually paid, when the dependencies can read it. */
  costs?: TransferCosts;
}

export type EstimatedDurationSource = "default" | "observed";

export interface DurationEstimate {
  /** Median (p50) observed completion time in whole seconds. */
  medianSeconds: number;
  /** Ninetieth-percentile (p90) observed completion time in whole seconds. */
  p90Seconds: number;
  /** Number of completed transfers used to compute the percentiles. */
  sampleCount: number;
}

export interface DurationEstimator {
  estimate(query: {
    from: ChainId;
    to: ChainId;
    network: Network;
    speed: TransferMode;
  }): Promise<DurationEstimate | undefined>;
}

export interface EstimateFeeParams {
  from: ChainId;
  to: ChainId;
  amount: string;
  speed: TransferSpeed;
  /** Which deployment to quote against. Default "mainnet". */
  network?: Network;
  /** Optional observed-duration estimator backed by a durable transfer store. */
  durationEstimator?: DurationEstimator;
}

export interface FeeEstimate {
  protocolFee: string;
  estimatedDurationSeconds: number;
  /** Ninetieth-percentile observed duration in seconds when `estimatedDurationSource` is `"observed"`. */
  estimatedDurationP90Seconds?: number;
  /** Whether `estimatedDurationSeconds` came from fixed defaults or observed transfer history. */
  estimatedDurationSource: EstimatedDurationSource;
  transferMode: TransferMode;
}

/**
 * Knobs for the completion step. Mirrors TransferOptions where the two overlap, so a
 * caller that already holds a TransferOptions-shaped object can reuse it.
 */
export interface CompleteMintOptions {
  /** Milliseconds between Iris attestation polls. Default 3000. */
  pollInterval?: number;
  /** Milliseconds before polling gives up. Default 300000. */
  pollTimeout?: number;
  /**
   * Overrides the Stellar Soroban RPC URL. The mainnet default endpoint is
   * rate-limited; supply your own provider for real usage. No effect on Arc.
   */
  stellarRpcUrl?: RpcUrlInput;
  /**
   * Maximum total Stellar fee in stroops tolerated after adding resource and inclusion fee headroom.
   */
  maxStellarFee?: number;
  /** Overrides the Arc RPC URL (or list / comma-separated list of URLs). No effect on Stellar. */
  arcRpcUrl?: RpcUrlInput;
  /** Retry policy for reads. See TransferOptionsBase.retry. */
  retry?: RetryOption;
  /** Stops the completion between steps. See TransferOptionsBase.signal. */
  signal?: AbortSignal;
}

type CompleteMintDirection<From extends ChainId = ChainId> =
  From extends ChainId
    ? {
        [To in Exclude<ChainId, From>]: {
          from: From;
          to: To;
          signer: ChainTypeMap[To]["signer"];
        };
      }[Exclude<ChainId, From>]
    : never;

/**
 * Parameters for completeMint(). The mint runs on `to`, so `signer` must be native to
 * `to`, which is what the direction pair pins down at compile time.
 */
export type CompleteMintParams = CompleteMintParamsBase & CompleteMintDirection;

interface CompleteMintParamsBase {
  /** The burnTxHash returned by the earlier pending transfer() call. */
  burnTxHash: string;
  /** Which deployment the original transfer ran on. Default "mainnet". */
  network?: Network;
  /** Polling and RPC knobs. Preferred over the top-level equivalents below. */
  options?: CompleteMintOptions;
  /** Milliseconds between Iris attestation polls. Default 3000. */
  pollInterval?: number;
  /** Milliseconds before polling gives up. Default 300000. */
  pollTimeout?: number;
  /** Overrides the Stellar Soroban RPC URL. No effect on Arc. */
  stellarRpcUrl?: RpcUrlInput;
  /** Overrides the Arc RPC URL (or list / comma-separated list of URLs). No effect on Stellar. */
  arcRpcUrl?: RpcUrlInput;
}

export interface CompleteMintResult {
  mintTxHash: string;
  attestationHash: string;
  costs?: TransferCosts;
}

export interface ResolveBurnParams {
  /** The chain the burn happened on (the "from" of the original transfer). */
  from: ChainId;
  /** The burn transaction hash, whether this SDK produced it or not. */
  burnTxHash: string;
  /** Which deployment the burn happened on. Default "mainnet". */
  network?: Network;
}

/**
 * What a burn has already committed to, read back from Circle's attestation message. For a
 * Stellar-bound burn, `forwardRecipient` is the account the mint will actually pay, which
 * is the only way to know it without trusting a caller-supplied value.
 */
export interface ResolvedBurn extends CctpBurnMessage {
  /** Circle's attestation for the burn, or null while it is still pending. */
  attestation: string | null;
}

export type SimulationCheckStatus = "pass" | "fail" | "unknown";

export type SimulationCheckName =
  | "route"
  | "iris"
  | "fee"
  | "source_balance"
  | "allowance"
  | "destination_recipient"
  | "destination_signer"
  | "policy";

export interface SimulationCheck {
  name: SimulationCheckName;
  status: SimulationCheckStatus;
  reason: string;
}

/**
 * Parameters for simulateTransfer(). Accepts any TransferParams directly, and also allows
 * omitting `signer` (optionally supplying `sourceAddress` instead) for read-only callers
 * such as the CLI or HTTP API.
 */
export type SimulateTransferParams = TransferParamsBase & {
  /**
   * Optional source account address used for balance and allowance checks when `signer`
   * is not provided (for example from the CLI or HTTP API). When `signer` carries an
   * address, the signer's address takes precedence.
   */
  sourceAddress?: string;
} & (
    | {
        from: "arc";
        to: "stellar";
        signer?: ArcSigner;
        options?: StellarDestinationOptions;
      }
    | {
        from: "stellar";
        to: "arc";
        signer?: StellarSigner;
        options?: ArcDestinationOptions;
      }
    | {
        from: ChainId;
        to: ChainId;
        signer?: undefined;
        options?: TransferOptionsBase;
      }
  );

export interface SimulateTransferReport {
  /**
   * True when no check failed. Checks with status `"unknown"` mean the check could not be
   * performed with the supplied inputs and do not mark `ok` false.
   */
  ok: boolean;
  from: ChainId;
  to: ChainId;
  network: Network;
  amount: string;
  recipient: string;
  /** Resolved transfer mode after applying maxFee/maxWait fallback, or null when unknown. */
  transferMode: TransferMode | null;
  /** Quoted protocol fee in whole USDC ("0" for standard), or null when unknown. */
  fee: string | null;
  /** CCTP minFinalityThreshold (1000 for fast, 2000 for standard), or null when unknown. */
  minFinalityThreshold: number | null;
  /** Whether a USDC approve transaction will be needed before burning, or null when unknown. */
  approvalNeeded: boolean | null;
  /** Whether a valid destinationSigner is supplied so transfer() can finish minting in one call. */
  singleCallCompletion: boolean;
  /** Ordered list of pre-flight check outcomes. */
  checks: SimulationCheck[];
}
