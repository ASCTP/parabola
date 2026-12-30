import { createHash } from "node:crypto";
import { ARC_DOMAIN, STELLAR_DOMAIN, stellarConfig } from "../constants.js";
import type { Network, TransferMode } from "../types.js";
import {
  encodeStellarForwardHook,
  evmAddressToBytes32,
  parseUsdcAmount,
  stellarAddressToBytes32,
} from "../utils/encoding.js";

export const SOLANA_USDC_DECIMALS = 6;
export const SOLANA_FAST_FINALITY_THRESHOLD = 1000;
export const SOLANA_STANDARD_FINALITY_THRESHOLD = 2000;

export type SolanaBurnDestination = "arc" | "stellar";

export interface SolanaDepositForBurnParams {
  destination: SolanaBurnDestination;
  network: Network;
  /** Human-readable USDC amount (up to 6 decimal places). */
  amount: string;
  /** Recipient address on the destination chain (0x... for Arc, G.../C... for Stellar). */
  recipient: string;
  /** Maximum Circle fast-transfer fee in raw 6-decimal USDC subunits. */
  maxFee: bigint;
  /** Transfer finality mode ("fast" = 1000, "standard" = 2000). */
  transferMode?: TransferMode;
  /** Optional 32-byte destination caller (defaults to 32 zero bytes = permissionless). */
  destinationCaller?: `0x${string}`;
}

export interface EncodedSolanaBurnInstruction {
  method: "deposit_for_burn" | "deposit_for_burn_with_hook";
  destinationDomain: number;
  amountRaw: bigint;
  maxFee: bigint;
  minFinalityThreshold: number;
  mintRecipient: Uint8Array;
  destinationCaller: Uint8Array;
  hookData: Uint8Array;
  data: Uint8Array;
}

export type SolanaBurnFailureReason =
  | "insufficient_balance"
  | "missing_token_account"
  | "expired_blockhash"
  | "program_error"
  | "unknown";

export class SolanaBurnError extends Error {
  readonly reason: SolanaBurnFailureReason;
  readonly programCode?: number;

  constructor(
    message: string,
    reason: SolanaBurnFailureReason,
    programCode?: number,
  ) {
    super(message);
    this.name = "SolanaBurnError";
    this.reason = reason;
    this.programCode = programCode;
  }
}

export function anchorInstructionDiscriminator(name: string): Uint8Array {
  return new Uint8Array(
    createHash("sha256")
      .update(`global:${name}`, "utf8")
      .digest()
      .subarray(0, 8),
  );
}

function hexToFixedBytes32(hex: `0x${string}`): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (!/^[0-9a-fA-F]{64}$/.test(clean)) {
    throw new Error(`Expected 32-byte hex value, received "${hex}"`);
  }
  return new Uint8Array(Buffer.from(clean, "hex"));
}

function hexToBytes(hex: `0x${string}`): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  return new Uint8Array(Buffer.from(clean, "hex"));
}

/**
 * Encodes the Anchor instruction data for Circle's TokenMessengerMinterV2
 * `deposit_for_burn` (Arc destination) or `deposit_for_burn_with_hook`
 * (Stellar destination with CctpForwarder mint recipient and hook payload).
 */
export function encodeSolanaDepositForBurnInstruction(
  params: SolanaDepositForBurnParams,
): EncodedSolanaBurnInstruction {
  const amountRaw = parseUsdcAmount(params.amount, SOLANA_USDC_DECIMALS);
  if (amountRaw <= 0n) {
    throw new Error("Burn amount must be greater than zero");
  }
  if (params.maxFee < 0n || params.maxFee >= amountRaw) {
    throw new Error(
      `maxFee (${params.maxFee}) must be non-negative and less than amount (${amountRaw})`,
    );
  }

  const mode: TransferMode = params.transferMode ?? "standard";
  const minFinalityThreshold =
    mode === "fast"
      ? SOLANA_FAST_FINALITY_THRESHOLD
      : SOLANA_STANDARD_FINALITY_THRESHOLD;

  const destinationCaller = params.destinationCaller
    ? hexToFixedBytes32(params.destinationCaller)
    : new Uint8Array(32);

  let destinationDomain: number;
  let mintRecipient: Uint8Array;
  let hookData: Uint8Array;
  let method: "deposit_for_burn" | "deposit_for_burn_with_hook";

  if (params.destination === "arc") {
    destinationDomain = ARC_DOMAIN;
    mintRecipient = hexToFixedBytes32(evmAddressToBytes32(params.recipient));
    hookData = new Uint8Array(0);
    method = "deposit_for_burn";
  } else {
    destinationDomain = STELLAR_DOMAIN;
    const cfg = stellarConfig(params.network);
    mintRecipient = hexToFixedBytes32(
      stellarAddressToBytes32(cfg.cctpForwarder),
    );
    hookData = hexToBytes(encodeStellarForwardHook(params.recipient));
    method = "deposit_for_burn_with_hook";
  }

  const discriminator = anchorInstructionDiscriminator(method);
  const baseSize = 8 + 8 + 4 + 32 + 32 + 8 + 4;
  const totalSize =
    method === "deposit_for_burn_with_hook"
      ? baseSize + 4 + hookData.length
      : baseSize;

  const buf = Buffer.alloc(totalSize);
  let offset = 0;
  buf.set(discriminator, offset);
  offset += 8;
  buf.writeBigUInt64LE(amountRaw, offset);
  offset += 8;
  buf.writeUInt32LE(destinationDomain, offset);
  offset += 4;
  buf.set(mintRecipient, offset);
  offset += 32;
  buf.set(destinationCaller, offset);
  offset += 32;
  buf.writeBigUInt64LE(params.maxFee, offset);
  offset += 8;
  buf.writeUInt32LE(minFinalityThreshold, offset);
  offset += 4;

  if (method === "deposit_for_burn_with_hook") {
    buf.writeUInt32LE(hookData.length, offset);
    offset += 4;
    buf.set(hookData, offset);
  }

  return {
    method,
    destinationDomain,
    amountRaw,
    maxFee: params.maxFee,
    minFinalityThreshold,
    mintRecipient,
    destinationCaller,
    hookData,
    data: new Uint8Array(buf),
  };
}

/**
 * Classifies common Solana RPC / on-chain burn failure errors into typed
 * `SolanaBurnError` instances.
 */
export function classifySolanaBurnError(err: unknown): SolanaBurnError {
  if (err instanceof SolanaBurnError) return err;
  const message = err instanceof Error ? err.message : String(err);

  if (/insufficient funds|insufficient balance/i.test(message)) {
    return new SolanaBurnError(message, "insufficient_balance");
  }
  if (
    /account not found|invalid account data|could not find account/i.test(
      message,
    )
  ) {
    return new SolanaBurnError(message, "missing_token_account");
  }
  if (/blockhash not found|block height exceeded|expired/i.test(message)) {
    return new SolanaBurnError(message, "expired_blockhash");
  }
  const customMatch = message.match(
    /custom program error:\s*0x([0-9a-fA-F]+)/i,
  );
  if (customMatch?.[1]) {
    const code = Number.parseInt(customMatch[1], 16);
    return new SolanaBurnError(message, "program_error", code);
  }
  return new SolanaBurnError(message, "unknown");
}
