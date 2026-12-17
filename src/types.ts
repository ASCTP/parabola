import type { WalletClient } from "viem";
import type { Keypair } from "@stellar/stellar-sdk";
import type { CctpBurnMessage } from "./utils/message.js";

export type { CctpBurnMessage };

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
  stellarRpcUrl?: string;
  /**
   * Overrides the Arc RPC URL. Only used for reading receipts; the signer's own
   * client broadcasts. No effect on Stellar.
   */
  arcRpcUrl?: string;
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
}

export interface TransferResult {
  status: TransferStatus;
  transferMode: TransferMode;
  burnTxHash: string;
  attestationHash: string;
  mintTxHash: string;
  fee: string;
  durationMs: number;
}

export interface EstimateFeeParams {
  from: ChainId;
  to: ChainId;
  amount: string;
  speed: TransferSpeed;
  /** Which deployment to quote against. Default "mainnet". */
  network?: Network;
}

export interface FeeEstimate {
  protocolFee: string;
  estimatedDurationSeconds: number;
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
  stellarRpcUrl?: string;
  /** Overrides the Arc RPC URL. No effect on Stellar. */
  arcRpcUrl?: string;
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
  stellarRpcUrl?: string;
  /** Overrides the Arc RPC URL. No effect on Stellar. */
  arcRpcUrl?: string;
}

export interface CompleteMintResult {
  mintTxHash: string;
  attestationHash: string;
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
