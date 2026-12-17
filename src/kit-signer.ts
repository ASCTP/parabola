import {
  Keypair,
  Networks,
  TransactionBuilder,
  type FeeBumpTransaction,
  type Transaction,
} from "@stellar/stellar-sdk";
import { StellarSignerError } from "./errors.js";
import type { StellarSignFunction, StellarSigner } from "./types.js";

/**
 * The slice of Stellar Wallets Kit this adapter calls. Declared structurally so Parabola
 * does not depend on the kit package: a real StellarWalletsKit instance satisfies it, and
 * tests can pass a fake. Both the object response newer kit versions return and the bare
 * XDR string older versions returned are accepted.
 */
export interface StellarWalletsKitLike {
  signTransaction(
    xdr: string,
    options: { networkPassphrase: string; address: string },
  ): Promise<string | { signedTxXdr: string }>;
}

const OTHER_NETWORKS = [
  Networks.PUBLIC,
  Networks.TESTNET,
  Networks.FUTURENET,
  Networks.SANDBOX,
  Networks.STANDALONE,
];

function parseEnvelope(
  xdr: string,
  networkPassphrase: string,
): Transaction | FeeBumpTransaction {
  try {
    return TransactionBuilder.fromXDR(xdr, networkPassphrase);
  } catch (error) {
    throw new StellarSignerError(
      "Wallet returned an unreadable transaction envelope",
      "INVALID_RESPONSE",
      error,
    );
  }
}

function signedXdrOf(result: unknown): string {
  if (typeof result === "string") return result;
  if (
    typeof result === "object" &&
    result !== null &&
    "signedTxXdr" in result &&
    typeof result.signedTxXdr === "string"
  ) {
    return result.signedTxXdr;
  }
  throw new StellarSignerError(
    "Wallet returned no signed transaction XDR",
    "INVALID_RESPONSE",
  );
}

function kitErrorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof error.message === "string"
  ) {
    return error.message;
  }
  return String(error);
}

function mapKitError(error: unknown): StellarSignerError {
  if (error instanceof StellarSignerError) return error;
  const message = kitErrorMessage(error);
  if (/reject|declin|denied|deny|cancel|user (?:closed|abort)/i.test(message)) {
    return new StellarSignerError(
      `Wallet rejected signing: ${message}`,
      "USER_REJECTED",
      error,
    );
  }
  if (/\blocked\b|\bunlock/i.test(message)) {
    return new StellarSignerError(
      `Wallet is locked: ${message}`,
      "WALLET_LOCKED",
      error,
    );
  }
  if (
    /network/i.test(message) &&
    /unsupport|not support|invalid|unknown|wrong|mismatch/i.test(message)
  ) {
    return new StellarSignerError(
      `Wallet does not support the requested network: ${message}`,
      "UNSUPPORTED_NETWORK",
      error,
    );
  }
  return new StellarSignerError(
    `Wallet failed to sign the transaction: ${message}`,
    "SIGNING_FAILED",
    error,
  );
}

/**
 * Wraps a Stellar Wallets Kit instance (or anything with the same signTransaction shape)
 * into a StellarSigner for the given Stellar address. The kit is called with the network
 * passphrase and address on every signature, and the returned envelope is checked to be
 * the same transaction hash that was sent, signed by that address for that network.
 */
export function stellarSignerFromKit(
  kit: StellarWalletsKitLike,
  address: string,
): StellarSigner & { signTransaction: StellarSignFunction } {
  let signerKeypair: Keypair;
  try {
    signerKeypair = Keypair.fromPublicKey(address);
  } catch (error) {
    throw new StellarSignerError(
      `Invalid Stellar address: ${address}`,
      "INVALID_ADDRESS",
      error,
    );
  }

  return {
    publicKey: address,
    signTransaction: async (
      xdr: string,
      networkPassphrase: string,
    ): Promise<string> => {
      const sent = TransactionBuilder.fromXDR(xdr, networkPassphrase);
      const sentHash = sent.hash();

      let result: unknown;
      try {
        result = await kit.signTransaction(xdr, { networkPassphrase, address });
      } catch (error) {
        throw mapKitError(error);
      }

      const signedXdr = signedXdrOf(result);
      const signed = parseEnvelope(signedXdr, networkPassphrase);
      if (!Buffer.from(signed.hash()).equals(Buffer.from(sentHash))) {
        throw new StellarSignerError(
          "Wallet returned a different transaction than the one sent for signing",
          "MODIFIED_TRANSACTION",
        );
      }
      if (signed.signatures.length === 0) {
        throw new StellarSignerError(
          "Wallet returned an unsigned transaction envelope",
          "UNSIGNED_TRANSACTION",
        );
      }
      if (
        signed.signatures.some((sig) =>
          signerKeypair.verify(sentHash, sig.signature),
        )
      ) {
        return signedXdr;
      }

      // Signatures are not part of the transaction hash, so an envelope signed for another
      // network has the same hash but does not verify against this network's hash.
      const signedOnOtherNetwork = OTHER_NETWORKS.some((passphrase) => {
        if (passphrase === networkPassphrase) return false;
        const otherHash = TransactionBuilder.fromXDR(xdr, passphrase).hash();
        return signed.signatures.some((sig) =>
          signerKeypair.verify(otherHash, sig.signature),
        );
      });
      throw new StellarSignerError(
        signedOnOtherNetwork
          ? `Wallet signed for a different network than ${networkPassphrase}`
          : "Wallet returned a signature that does not verify for the signing address",
        signedOnOtherNetwork ? "NETWORK_MISMATCH" : "INVALID_SIGNATURE",
      );
    },
  };
}
