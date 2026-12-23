import { UserRejectedError } from "../errors.js";
import type { Network } from "../types.js";
import {
  assertValidSolanaAddress,
  createSolanaSigner,
  decodeBase58,
  type SolanaSigner,
} from "./index.js";

// The parts of the Wallet Standard used here, declared structurally so that no wallet
// package is needed at runtime:
// https://github.com/wallet-standard/wallet-standard
// https://github.com/anza-xyz/wallet-standard

const SIGN_TRANSACTION = "solana:signTransaction";
const SIGNATURE_BYTES = 64;
const PUBLIC_KEY_BYTES = 32;

/** An account a Wallet Standard wallet has authorized the app to use. */
export interface WalletStandardAccountLike {
  readonly address: string;
  readonly publicKey: ArrayLike<number>;
  readonly chains: readonly string[];
  readonly features: readonly string[];
}

/** A Wallet Standard wallet, as returned by `getWallets().get()`. */
export interface WalletStandardWalletLike {
  readonly name: string;
  readonly features: Readonly<Record<string, unknown>>;
}

export interface WalletStandardSignerOptions {
  wallet: WalletStandardWalletLike;
  /** One of the accounts the user connected, from `wallet.accounts`. */
  account: WalletStandardAccountLike;
  /** Defaults to `"mainnet"`. `"testnet"` signs for Solana devnet. */
  network?: Network;
}

interface SignTransactionFeature {
  readonly supportedTransactionVersions: readonly ("legacy" | 0)[];
  signTransaction(input: {
    account: WalletStandardAccountLike;
    transaction: Uint8Array;
    chain: string;
  }): Promise<readonly { readonly signedTransaction: Uint8Array }[]>;
}

export type SolanaWalletErrorCode =
  | "WALLET_FEATURE_UNSUPPORTED"
  | "WALLET_CHAIN_UNSUPPORTED"
  | "WALLET_ACCOUNT_MISMATCH"
  | "WALLET_TRANSACTION_CHANGED"
  | "WALLET_SIGNING_FAILED";

/** Thrown when a wallet cannot sign, or returns something that must not be submitted. */
export class SolanaWalletError extends Error {
  readonly code: SolanaWalletErrorCode;
  readonly retryable = false as const;

  constructor(
    code: SolanaWalletErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "SolanaWalletError";
    this.code = code;
  }
}

function isUserRejection(error: unknown): boolean {
  for (let depth = 0; depth < 5; depth += 1) {
    if (typeof error !== "object" || error === null) {
      return false;
    }
    const { code, message, cause } = error as {
      code?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    // 4001 is the EIP-1193 code, which Solana wallets use as well. Others only say so.
    if (
      code === 4001 ||
      (typeof message === "string" &&
        /\buser (has )?(rejected|denied|declined|cancell?ed)\b|\b(rejected|denied|declined|cancell?ed) by (the )?user\b/i.test(
          message,
        ))
    ) {
      return true;
    }
    error = cause;
  }
  return false;
}

/** The account's position among the message's required signers, and the message version. */
function readMessage(message: Uint8Array, publicKey: Uint8Array) {
  const prefix = message[0] ?? 0;
  const versioned = (prefix & 0x80) !== 0;
  const version = versioned ? prefix & 0x7f : ("legacy" as const);
  const header = versioned ? 1 : 0;
  const signers = message[header] ?? 0;

  // The header is three bytes, followed by a compact-u16 count and the account keys.
  let keys = header + 3;
  while (((message[keys] ?? 0) & 0x80) !== 0) {
    keys += 1;
  }
  keys += 1;

  // A transaction is at most 1,232 bytes, which leaves no room for 128 signatures, so the
  // signature count always fits in one byte.
  if (
    signers === 0 ||
    signers > 0x7f ||
    message.length < keys + signers * PUBLIC_KEY_BYTES
  ) {
    throw new RangeError("Expected a serialized Solana transaction message");
  }

  for (let index = 0; index < signers; index += 1) {
    const start = keys + index * PUBLIC_KEY_BYTES;
    if (publicKey.every((byte, i) => message[start + i] === byte)) {
      return { version, signers, index };
    }
  }
  return { version, signers, index: -1 };
}

/**
 * Build a `SolanaSigner` from an account of any Wallet Standard wallet, so that a browser
 * user signs burns and mints with their own wallet.
 *
 * Unsupported wallets, accounts and networks throw a `SolanaWalletError` straight away.
 * When the user declines, signing throws `UserRejectedError`: nothing was submitted, and a
 * durable transfer can be run again with the same idempotency key.
 */
export function createWalletStandardSigner({
  wallet,
  account,
  network = "mainnet",
}: WalletStandardSignerOptions): SolanaSigner {
  const feature = wallet.features[SIGN_TRANSACTION] as
    | SignTransactionFeature
    | undefined;
  if (
    typeof feature?.signTransaction !== "function" ||
    !account.features.includes(SIGN_TRANSACTION)
  ) {
    throw new SolanaWalletError(
      "WALLET_FEATURE_UNSUPPORTED",
      `${wallet.name} does not support ${SIGN_TRANSACTION} for this account`,
    );
  }

  const chain = network === "mainnet" ? "solana:mainnet" : "solana:devnet";
  if (!account.chains.includes(chain)) {
    throw new SolanaWalletError(
      "WALLET_CHAIN_UNSUPPORTED",
      `${wallet.name} does not support ${chain} for this account`,
    );
  }

  assertValidSolanaAddress(account.address);
  const publicKey = decodeBase58(account.address);
  if (
    account.publicKey.length !== PUBLIC_KEY_BYTES ||
    !publicKey.every((byte, i) => account.publicKey[i] === byte)
  ) {
    throw new SolanaWalletError(
      "WALLET_ACCOUNT_MISMATCH",
      `${wallet.name} returned an account whose address and public key differ`,
    );
  }

  return createSolanaSigner({
    address: account.address,
    async signTransaction(message) {
      const { version, signers, index } = readMessage(message, publicKey);
      if (index === -1) {
        throw new SolanaWalletError(
          "WALLET_ACCOUNT_MISMATCH",
          `${account.address} is not a signer of this transaction`,
        );
      }
      if (
        !(feature.supportedTransactionVersions as readonly unknown[]).includes(
          version,
        )
      ) {
        throw new SolanaWalletError(
          "WALLET_FEATURE_UNSUPPORTED",
          `${wallet.name} cannot sign transactions of version ${version}`,
        );
      }

      // Wallets sign whole transactions: a signature count, the signatures (zeros until
      // they are filled in), then the message.
      const messageStart = 1 + signers * SIGNATURE_BYTES;
      const transaction = new Uint8Array(messageStart + message.length);
      transaction[0] = signers;
      transaction.set(message, messageStart);

      let signed: Uint8Array | undefined;
      try {
        const [output] = await feature.signTransaction({
          account,
          transaction,
          chain,
        });
        signed = output?.signedTransaction;
      } catch (error) {
        if (isUserRejection(error)) {
          throw new UserRejectedError(
            `The user declined to sign the transaction in ${wallet.name}`,
            { cause: error },
          );
        }
        throw new SolanaWalletError(
          "WALLET_SIGNING_FAILED",
          `${wallet.name} failed to sign the transaction`,
          { cause: error },
        );
      }

      // Some wallets add instructions, such as a priority fee. Their signature then covers
      // a different message and is useless for the one being submitted.
      if (
        signed?.length !== transaction.length ||
        signed[0] !== signers ||
        !message.every((byte, i) => signed[messageStart + i] === byte)
      ) {
        throw new SolanaWalletError(
          "WALLET_TRANSACTION_CHANGED",
          `${wallet.name} returned a different transaction from the one it was given`,
        );
      }

      const start = 1 + index * SIGNATURE_BYTES;
      const signature = signed.slice(start, start + SIGNATURE_BYTES);
      if (signature.every((byte) => byte === 0)) {
        throw new SolanaWalletError(
          "WALLET_SIGNING_FAILED",
          `${wallet.name} returned the transaction without a signature`,
        );
      }
      return signature;
    },
  });
}
