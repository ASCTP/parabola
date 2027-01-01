import { CctpMessageDecodeError } from "../errors.js";
import { decodeStellarForwardHook } from "./encoding.js";

/**
 * Byte offsets into the CCTP V2 message and its burn body, taken from Circle's reference
 * contracts (circlefin/evm-cctp-contracts, src/messages/v2/MessageV2.sol and
 * src/messages/v2/BurnMessageV2.sol) rather than inferred. The header is a fixed 148 bytes
 * for every CCTP V2 message; the token-transfer body that follows is 228 bytes, with any
 * hook data appended after it, so a message carrying a hook is longer than 376.
 *
 * Cross-checked against a live testnet attestation from Circle's Iris sandbox, whose
 * message decodes at these offsets to a 0x3600...0000 burn token, an amount of 0xf4240
 * (1.000000 USDC), and a 56-byte Stellar strkey inside the hook data.
 */
const HEADER_OFFSET = {
  version: 0,
  sourceDomain: 4,
  destinationDomain: 8,
  nonce: 12,
  sender: 44,
  recipient: 76,
  destinationCaller: 108,
  minFinalityThreshold: 140,
  finalityThresholdExecuted: 144,
} as const;

const BODY_OFFSET = {
  version: 148,
  burnToken: 152,
  mintRecipient: 184,
  amount: 216,
  messageSender: 248,
  maxFee: 280,
  feeExecuted: 312,
  expirationBlock: 344,
  hookData: 376,
} as const;

const BURN_BODY_OFFSET = {
  version: 0,
  burnToken: 4,
  mintRecipient: 36,
  amount: 68,
  messageSender: 100,
  maxFee: 132,
  feeExecuted: 164,
  expirationBlock: 196,
  hookData: 228,
} as const;

/** Every CCTP V2 message header is this long, and every burn body at least this long. */
const V2_BURN_MESSAGE_MINIMUM_LENGTH = BODY_OFFSET.hookData;
const V2_BURN_BODY_MINIMUM_LENGTH = BURN_BODY_OFFSET.hookData;

export interface CctpBurnBody {
  burnBodyVersion: number;
  burnToken: `0x${string}`;
  mintRecipient: `0x${string}`;
  /** Amount burned, in canonical six-decimal base units. */
  amountRaw: bigint;
  messageSender: `0x${string}`;
  maxFeeRaw: bigint;
  feeExecutedRaw: bigint;
  expirationBlockRaw: bigint;
  hookData: `0x${string}` | null;
  /** Stellar account encoded in a forward hook, when present and decodable. */
  forwardRecipient: string | null;
}

export interface CctpBurnMessage {
  version: number;
  sourceDomain: number;
  destinationDomain: number;
  nonce: `0x${string}`;
  sender: `0x${string}`;
  /** The destination-chain contract that handles the body. For Stellar this is the CctpForwarder. */
  recipient: `0x${string}`;
  destinationCaller: `0x${string}`;
  minFinalityThreshold: number;
  finalityThresholdExecuted: number;
  burnBodyVersion: number;
  burnToken: `0x${string}`;
  mintRecipient: `0x${string}`;
  /** Amount burned, in the source chain's base units (6 decimals on Arc, 7 on Stellar). */
  amountRaw: bigint;
  messageSender: `0x${string}`;
  maxFeeRaw: bigint;
  feeExecutedRaw: bigint;
  expirationBlockRaw: bigint;
  hookData: `0x${string}` | null;
  /**
   * Stellar account the forward hook will pay, decoded from the hook data. Null when the
   * burn carried no hook, or carried one this SDK cannot read. A Stellar-bound CCTP
   * transfer always encodes its real recipient here, because CCTP cannot mint to a Stellar
   * address directly.
   */
  forwardRecipient: string | null;
}

function hexToBuffer(hex: string): Buffer {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new CctpMessageDecodeError(
      `Not a valid hex string: ${hex.length > 80 ? `${hex.slice(0, 80)}...` : hex}`,
    );
  }
  return Buffer.from(clean, "hex");
}

function readBytes32(raw: Buffer, offset: number): `0x${string}` {
  return `0x${raw.subarray(offset, offset + 32).toString("hex")}`;
}

/**
 * Decodes the burn body carried inside a CCTP V2 message. Destination-chain events such as
 * `MessageReceived` expose only this body, without the 148-byte message header, so it has
 * its own offsets and length check.
 */
export function decodeCctpBurnBody(body: string): CctpBurnBody {
  const raw = hexToBuffer(body);
  if (raw.length < V2_BURN_BODY_MINIMUM_LENGTH) {
    throw new CctpMessageDecodeError(
      `CCTP burn body is ${raw.length} bytes, shorter than the ${V2_BURN_BODY_MINIMUM_LENGTH}-byte V2 burn body minimum`,
    );
  }

  const hookBytes = raw.subarray(BURN_BODY_OFFSET.hookData);
  const hookData =
    hookBytes.length > 0
      ? (`0x${hookBytes.toString("hex")}` as `0x${string}`)
      : null;

  return {
    burnBodyVersion: raw.readUInt32BE(BURN_BODY_OFFSET.version),
    burnToken: readBytes32(raw, BURN_BODY_OFFSET.burnToken),
    mintRecipient: readBytes32(raw, BURN_BODY_OFFSET.mintRecipient),
    amountRaw: BigInt(readBytes32(raw, BURN_BODY_OFFSET.amount)),
    messageSender: readBytes32(raw, BURN_BODY_OFFSET.messageSender),
    maxFeeRaw: BigInt(readBytes32(raw, BURN_BODY_OFFSET.maxFee)),
    feeExecutedRaw: BigInt(readBytes32(raw, BURN_BODY_OFFSET.feeExecuted)),
    expirationBlockRaw: BigInt(
      readBytes32(raw, BURN_BODY_OFFSET.expirationBlock),
    ),
    hookData,
    forwardRecipient: hookData
      ? (decodeStellarForwardHook(hookData) ?? null)
      : null,
  };
}

/**
 * Decodes a CCTP V2 burn message into its header and body fields. Every message this SDK
 * produces or completes is a burn message, so the body is decoded as one; a message whose
 * body is not a burn body is rejected by the length check rather than misread.
 */
export function decodeCctpMessage(message: string): CctpBurnMessage {
  const raw = hexToBuffer(message);
  if (raw.length < V2_BURN_MESSAGE_MINIMUM_LENGTH) {
    throw new CctpMessageDecodeError(
      `CCTP message is ${raw.length} bytes, shorter than the ${V2_BURN_MESSAGE_MINIMUM_LENGTH}-byte V2 burn message minimum`,
    );
  }

  const hookBytes = raw.subarray(BODY_OFFSET.hookData);
  const hookData =
    hookBytes.length > 0
      ? (`0x${hookBytes.toString("hex")}` as `0x${string}`)
      : null;

  return {
    version: raw.readUInt32BE(HEADER_OFFSET.version),
    sourceDomain: raw.readUInt32BE(HEADER_OFFSET.sourceDomain),
    destinationDomain: raw.readUInt32BE(HEADER_OFFSET.destinationDomain),
    nonce: readBytes32(raw, HEADER_OFFSET.nonce),
    sender: readBytes32(raw, HEADER_OFFSET.sender),
    recipient: readBytes32(raw, HEADER_OFFSET.recipient),
    destinationCaller: readBytes32(raw, HEADER_OFFSET.destinationCaller),
    minFinalityThreshold: raw.readUInt32BE(HEADER_OFFSET.minFinalityThreshold),
    finalityThresholdExecuted: raw.readUInt32BE(
      HEADER_OFFSET.finalityThresholdExecuted,
    ),
    burnBodyVersion: raw.readUInt32BE(BODY_OFFSET.version),
    burnToken: readBytes32(raw, BODY_OFFSET.burnToken),
    mintRecipient: readBytes32(raw, BODY_OFFSET.mintRecipient),
    amountRaw: BigInt(readBytes32(raw, BODY_OFFSET.amount)),
    messageSender: readBytes32(raw, BODY_OFFSET.messageSender),
    maxFeeRaw: BigInt(readBytes32(raw, BODY_OFFSET.maxFee)),
    feeExecutedRaw: BigInt(readBytes32(raw, BODY_OFFSET.feeExecuted)),
    expirationBlockRaw: BigInt(readBytes32(raw, BODY_OFFSET.expirationBlock)),
    hookData,
    forwardRecipient: hookData
      ? (decodeStellarForwardHook(hookData) ?? null)
      : null,
  };
}
