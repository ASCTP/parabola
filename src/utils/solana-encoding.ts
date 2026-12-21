import { createHash } from "node:crypto";
import type { Network } from "../types.js";

const BASE58_ALPHABET =
  "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_MAP = new Map<string, number>(
  [...BASE58_ALPHABET].map((ch, i) => [ch, i]),
);

const ED25519_P = (1n << 255n) - 19n;
const ED25519_D =
  37095705934669439343138083508754565189542113879843219016388785533085940283555n;

const PDA_MARKER = Buffer.from("ProgramDerivedAddress", "utf8");

/** SPL Token Program ID (mainnet and devnet). */
export const SOLANA_TOKEN_PROGRAM_ID =
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

/** SPL Associated Token Account Program ID (mainnet and devnet). */
export const SOLANA_ASSOCIATED_TOKEN_PROGRAM_ID =
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

/**
 * Circle's published Solana USDC mint addresses:
 * https://developers.circle.com/stablecoins/usdc-contract-addresses
 */
export const SOLANA_USDC_MINT: Record<Network, string> = {
  mainnet: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  testnet: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
};

export const SOLANA_DEFAULT_RPC_URL: Record<Network, string> = {
  mainnet: "https://api.mainnet-beta.solana.com",
  testnet: "https://api.devnet.solana.com",
};

export class InvalidSolanaAddressError extends Error {
  readonly address: string;

  constructor(address: string, reason: string) {
    super(`Invalid Solana address "${address}": ${reason}`);
    this.name = "InvalidSolanaAddressError";
    this.address = address;
  }
}

export class SolanaRecipientNotReadyError extends Error {
  readonly owner: string;
  readonly tokenAccount: string;

  constructor(owner: string, tokenAccount: string) {
    super(
      `Solana recipient ${owner} has no USDC associated token account (${tokenAccount}).`,
    );
    this.name = "SolanaRecipientNotReadyError";
    this.owner = owner;
    this.tokenAccount = tokenAccount;
  }
}

export interface SolanaRecipientStatus {
  exists: boolean;
  hasTokenAccount: boolean;
  tokenAccount: string;
  ready: boolean;
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) {
      result = (result * b) % mod;
    }
    e >>= 1n;
    b = (b * b) % mod;
  }
  return result;
}

function modInv(a: bigint, mod: bigint): bigint {
  return modPow(a, mod - 2n, mod);
}

/**
 * Returns true if the 32-byte little-endian compressed point lies on the
 * Ed25519 curve (-x^2 + y^2 = 1 + d*x^2*y^2 mod p). Used for PDA off-curve
 * checks and validating on-curve wallet owners.
 */
export function isOnEd25519Curve(bytes: Uint8Array): boolean {
  if (bytes.length !== 32) return false;
  let y = 0n;
  for (let i = 0; i < 32; i++) {
    let byte = bytes[i] ?? 0;
    if (i === 31) byte &= 0x7f;
    y |= BigInt(byte) << BigInt(8 * i);
  }
  if (y >= ED25519_P) return false;

  const y2 = (y * y) % ED25519_P;
  const u = (y2 - 1n + ED25519_P) % ED25519_P;
  const v = (((ED25519_D * y2) % ED25519_P) + 1n) % ED25519_P;
  if (v === 0n) return false;
  const x2 = (u * modInv(v, ED25519_P)) % ED25519_P;
  if (x2 === 0n) return true;

  // Euler's criterion: x2 is a quadratic residue mod p iff x2^((p-1)/2) == 1 mod p
  return modPow(x2, (ED25519_P - 1n) >> 1n, ED25519_P) === 1n;
}

/** Encodes raw bytes to Base58 preserving leading zero bytes as '1'. */
export function encodeBase58(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  let leadingZeros = 0;
  while (leadingZeros < bytes.length && bytes[leadingZeros] === 0) {
    leadingZeros++;
  }
  let value = 0n;
  for (const byte of bytes) {
    value = (value << 8n) | BigInt(byte);
  }
  let encoded = "";
  while (value > 0n) {
    const rem = Number(value % 58n);
    encoded = (BASE58_ALPHABET[rem] ?? "") + encoded;
    value /= 58n;
  }
  return "1".repeat(leadingZeros) + encoded;
}

/** Decodes a Base58 string to bytes, preserving leading '1' characters as 0x00. */
export function decodeBase58(input: string): Uint8Array {
  if (input.length === 0) {
    throw new InvalidSolanaAddressError(input, "address must not be empty");
  }
  let leadingOnes = 0;
  while (leadingOnes < input.length && input[leadingOnes] === "1") {
    leadingOnes++;
  }
  let value = 0n;
  for (const ch of input) {
    const digit = BASE58_MAP.get(ch);
    if (digit === undefined) {
      throw new InvalidSolanaAddressError(
        input,
        `contains invalid Base58 character "${ch}"`,
      );
    }
    value = value * 58n + BigInt(digit);
  }
  const tail: number[] = [];
  while (value > 0n) {
    tail.push(Number(value & 0xffn));
    value >>= 8n;
  }
  tail.reverse();
  const out = new Uint8Array(leadingOnes + tail.length);
  out.set(tail, leadingOnes);
  return out;
}

/** Validates and decodes a Base58 Solana public key to its exact 32-byte representation. */
export function solanaAddressToBytes(
  address: string,
  options: { requireOnCurve?: boolean } = {},
): Uint8Array {
  const bytes = decodeBase58(address);
  if (bytes.length !== 32) {
    throw new InvalidSolanaAddressError(
      address,
      `expected 32 bytes, decoded ${bytes.length} bytes`,
    );
  }
  if (options.requireOnCurve && !isOnEd25519Curve(bytes)) {
    throw new InvalidSolanaAddressError(
      address,
      "public key is off the Ed25519 curve",
    );
  }
  return bytes;
}

/** Converts a Base58 Solana public key to a 32-byte 0x-prefixed hex string for CCTP. */
export function solanaAddressToBytes32(
  address: string,
  options: { requireOnCurve?: boolean } = {},
): `0x${string}` {
  const bytes = solanaAddressToBytes(address, options);
  return `0x${Buffer.from(bytes).toString("hex")}`;
}

/** Inverse of solanaAddressToBytes32. */
export function bytes32ToSolanaAddress(bytes32: `0x${string}`): string {
  const hex = bytes32.startsWith("0x") ? bytes32.slice(2) : bytes32;
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new InvalidSolanaAddressError(
      bytes32,
      "expected a 32-byte 0x-prefixed hex string",
    );
  }
  return encodeBase58(Buffer.from(hex, "hex"));
}

/** Derives a Solana Program Derived Address (PDA) and its canonical bump seed. */
export function findProgramAddressSync(
  seeds: readonly Uint8Array[],
  programId: string,
): [string, number] {
  const programBytes = solanaAddressToBytes(programId);
  for (let bump = 255; bump >= 0; bump--) {
    const hash = createHash("sha256");
    for (const seed of seeds) {
      if (seed.length > 32) {
        throw new Error(`PDA seed exceeds 32 bytes (${seed.length})`);
      }
      hash.update(seed);
    }
    hash.update(Uint8Array.of(bump));
    hash.update(programBytes);
    hash.update(PDA_MARKER);
    const candidate = new Uint8Array(hash.digest());
    if (!isOnEd25519Curve(candidate)) {
      return [encodeBase58(candidate), bump];
    }
  }
  throw new Error("Unable to find a valid off-curve program derived address");
}

/**
 * Derives the canonical SPL Associated Token Account (ATA) for an on-curve
 * wallet owner and token mint.
 */
export function deriveAssociatedTokenAddress(
  owner: string,
  mint: string,
  tokenProgramId: string = SOLANA_TOKEN_PROGRAM_ID,
  associatedTokenProgramId: string = SOLANA_ASSOCIATED_TOKEN_PROGRAM_ID,
): string {
  const ownerBytes = solanaAddressToBytes(owner, { requireOnCurve: true });
  const tokenProgramBytes = solanaAddressToBytes(tokenProgramId);
  const mintBytes = solanaAddressToBytes(mint);
  const [ata] = findProgramAddressSync(
    [ownerBytes, tokenProgramBytes, mintBytes],
    associatedTokenProgramId,
  );
  return ata;
}

/**
 * Derives the recipient's USDC associated token account and encodes it as the
 * 32-byte hex value CCTP expects as `mintRecipient`.
 */
export function solanaRecipientToCctpBytes32(
  owner: string,
  network: Network = "mainnet",
): { tokenAccount: string; mintRecipient: `0x${string}` } {
  const tokenAccount = deriveAssociatedTokenAddress(
    owner,
    SOLANA_USDC_MINT[network],
  );
  return {
    tokenAccount,
    mintRecipient: solanaAddressToBytes32(tokenAccount),
  };
}

/**
 * Checks whether a Solana recipient wallet's USDC associated token account
 * already exists on-chain using Solana JSON-RPC `getAccountInfo`.
 */
export async function checkSolanaRecipientReady(
  owner: string,
  network: Network = "mainnet",
  rpcUrl?: string,
  fetcher: typeof fetch = fetch,
): Promise<SolanaRecipientStatus> {
  const tokenAccount = deriveAssociatedTokenAddress(
    owner,
    SOLANA_USDC_MINT[network],
  );
  const endpoint = rpcUrl ?? SOLANA_DEFAULT_RPC_URL[network];

  const response = await fetcher(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getAccountInfo",
      params: [tokenAccount, { encoding: "base64" }],
    }),
  });
  if (!response.ok) {
    throw new Error(
      `Solana RPC getAccountInfo failed with HTTP ${response.status}`,
    );
  }
  const payload = (await response.json()) as {
    result?: { value: { owner?: string } | null };
    error?: { message?: string };
  };
  if (payload.error) {
    throw new Error(
      `Solana RPC error: ${payload.error.message ?? "unknown error"}`,
    );
  }
  const accountInfo = payload.result?.value ?? null;
  const hasTokenAccount =
    accountInfo !== null &&
    (accountInfo.owner === undefined ||
      accountInfo.owner === SOLANA_TOKEN_PROGRAM_ID);

  return {
    exists: accountInfo !== null,
    hasTokenAccount,
    tokenAccount,
    ready: hasTokenAccount,
  };
}
