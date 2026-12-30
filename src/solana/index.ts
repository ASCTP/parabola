// Solana CCTP V2 program addresses and USDC mints sourced from Circle's official references:
// - https://developers.circle.com/cctp/solana-programs
// - https://developers.circle.com/stablecoins/usdc-contract-addresses

import type {
  BurnReceipt,
  BurnRequest,
  MintReceipt,
  MintRequest,
  RecipientCheckRequest,
} from "../kernel/contracts.js";
import type { Network } from "../types.js";

/** Circle CCTP domain identifier for Solana. */
export const SOLANA_DOMAIN = 5;

export const SOLANA_MAINNET = {
  rpcUrl: "https://api.mainnet-beta.solana.com",
  messageTransmitterV2: "CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC",
  tokenMessengerMinterV2: "CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe",
  usdc: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  usdcDecimals: 6,
} as const;

export const SOLANA_DEVNET = {
  rpcUrl: "https://api.devnet.solana.com",
  messageTransmitterV2: "CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC",
  tokenMessengerMinterV2: "CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe",
  usdc: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
  usdcDecimals: 6,
} as const;

export type SolanaConfig = typeof SOLANA_MAINNET | typeof SOLANA_DEVNET;

export function solanaConfig(network: Network): SolanaConfig {
  return network === "mainnet" ? SOLANA_MAINNET : SOLANA_DEVNET;
}

const BASE58_ALPHABET =
  "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

const BASE58_MAP = new Map<string, number>(
  [...BASE58_ALPHABET].map((ch, idx) => [ch, idx]),
);

/**
 * Decode a base58 string into raw bytes.
 * Throws a RangeError if the input contains non-base58 characters.
 */
export function decodeBase58(input: string): Uint8Array {
  if (input.length === 0) {
    throw new RangeError("Base58 string must not be empty");
  }
  const bytes: number[] = [0];
  for (const ch of input) {
    const value = BASE58_MAP.get(ch);
    if (value === undefined) {
      throw new RangeError(`Invalid base58 character: "${ch}"`);
    }
    let carry = value;
    for (let i = 0; i < bytes.length; i += 1) {
      carry += (bytes[i] ?? 0) * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  let leadingZeros = 0;
  for (const ch of input) {
    if (ch === "1") {
      leadingZeros += 1;
    } else {
      break;
    }
  }
  const result = new Uint8Array(leadingZeros + bytes.length);
  for (let i = 0; i < bytes.length; i += 1) {
    result[leadingZeros + i] = bytes[bytes.length - 1 - i] ?? 0;
  }
  return result;
}

/**
 * Validate that a string is a valid 32-byte base58-encoded Solana public key.
 */
export function assertValidSolanaAddress(address: string): void {
  if (typeof address !== "string" || address.trim() === "") {
    throw new RangeError("Solana address must be a non-empty string");
  }
  const decoded = decodeBase58(address);
  if (decoded.length !== 32) {
    throw new RangeError(
      `Solana address must decode to 32 bytes, got ${decoded.length}`,
    );
  }
}

/**
 * Structural keypair interface compatible with WebCrypto CryptoKeyPair and `@solana/kit`.
 */
export interface SolanaKeyPairLike {
  readonly publicKey: unknown;
  readonly privateKey: unknown;
}

/**
 * Signs a serialized Solana transaction message and returns the 64-byte signature.
 */
export type SolanaSignFunction = (
  transactionBytes: Uint8Array,
) => Promise<Uint8Array>;

/**
 * Signs Solana transactions via either an in-process key pair or an external sign function.
 */
export type SolanaSigner = {
  readonly address: string;
} & (
  | {
      readonly keyPair: SolanaKeyPairLike;
      readonly signTransaction?: SolanaSignFunction;
    }
  | {
      readonly keyPair?: undefined;
      readonly signTransaction: SolanaSignFunction;
    }
);

/**
 * Create a validated `SolanaSigner` from a key pair or external signing function.
 */
export function createSolanaSigner(signer: SolanaSigner): SolanaSigner {
  assertValidSolanaAddress(signer.address);
  if (!signer.keyPair && !signer.signTransaction) {
    throw new RangeError(
      "SolanaSigner requires either a keyPair or a signTransaction function",
    );
  }
  return signer;
}

/**
 * Thrown by Solana adapter operations that are not yet implemented in this release.
 */
export class SolanaNotImplementedError extends Error {
  readonly operation: "burn" | "mint";

  constructor(operation: "burn" | "mint") {
    super(
      `Solana adapter "${operation}" is not yet implemented in @asctp/parabola/solana`,
    );
    this.name = new.target.name;
    this.operation = operation;
  }
}

export interface SolanaChainAdapter {
  readonly chain: "solana";
  burn(request: BurnRequest): Promise<BurnReceipt>;
  mint(request: MintRequest): Promise<MintReceipt>;
  assertCanReceive(request: RecipientCheckRequest): Promise<void>;
}

/**
 * Solana ChainAdapter shell. `burn` and `mint` throw `SolanaNotImplementedError`
 * until the burn and mint implementations are added; `assertCanReceive` validates
 * that the recipient is a valid 32-byte base58 Solana address.
 */
export const solanaChainAdapter: SolanaChainAdapter = {
  chain: "solana",

  async burn(): Promise<BurnReceipt> {
    throw new SolanaNotImplementedError("burn");
  },

  async mint(): Promise<MintReceipt> {
    throw new SolanaNotImplementedError("mint");
  },

  async assertCanReceive(request: RecipientCheckRequest): Promise<void> {
    assertValidSolanaAddress(request.recipient);
  },
};

export {
  SOLANA_EVENT_ACCOUNT_WINDOW_SECONDS,
  SOLANA_MESSAGE_TRANSMITTER_STATE,
  createReclaimEventAccountInstruction,
  decodeSolanaEventAccount,
  solanaReclaimStatus,
  type SolanaEventAccount,
  type SolanaInstruction,
  type SolanaReclaimStatus,
} from "./reclaim-event-account.js";
