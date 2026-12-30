import { createHash } from "node:crypto";

/** CCTP V2 message header length in bytes (up to messageBody). */
const CCTP_V2_HEADER_BYTES = 148;
/** Minimum CCTP V2 BurnMessageV2 body length (up to amount end at offset 132). */
const CCTP_V2_BURN_BODY_MIN_BYTES = 132;

export const DEFAULT_COMPUTE_UNIT_HEADROOM = 50_000;
export const MAX_SOLANA_COMPUTE_UNITS = 1_400_000;

export interface DecodedCctpV2BurnMessage {
  version: number;
  sourceDomain: number;
  destinationDomain: number;
  nonce: `0x${string}`;
  burnToken: `0x${string}`;
  mintRecipient: `0x${string}`;
  amount: bigint;
}

export interface ExpectedSolanaMint {
  sourceDomain: number;
  destinationDomain: number;
  mintRecipient: `0x${string}`;
  amount: bigint;
}

export class SolanaMintMismatchError extends Error {
  readonly field: keyof ExpectedSolanaMint;

  constructor(field: keyof ExpectedSolanaMint, detail: string) {
    super(`Solana CCTP burn message mismatch on ${field}: ${detail}`);
    this.name = "SolanaMintMismatchError";
    this.field = field;
  }
}

export class SolanaNonceAlreadyUsedError extends Error {
  readonly nonce: `0x${string}`;

  constructor(nonce: `0x${string}`) {
    super(`CCTP message nonce ${nonce} has already been received on Solana.`);
    this.name = "SolanaNonceAlreadyUsedError";
    this.nonce = nonce;
  }
}

function hexToBuffer(hex: `0x${string}`): Buffer {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error(`Invalid hex string: "${hex}"`);
  }
  return Buffer.from(clean, "hex");
}

function readUint256BE(buf: Buffer, offset: number): bigint {
  let value = 0n;
  for (let i = 0; i < 32; i++) {
    value = (value << 8n) | BigInt(buf[offset + i] ?? 0);
  }
  return value;
}

/**
 * Decodes the source/destination domains, 32-byte nonce, burn token, mint
 * recipient, and raw 6-decimal amount from a CCTP V2 message carrying a
 * BurnMessageV2 payload.
 */
export function decodeCctpV2BurnMessage(
  messageHex: `0x${string}`,
): DecodedCctpV2BurnMessage {
  const buf = hexToBuffer(messageHex);
  const minLen = CCTP_V2_HEADER_BYTES + CCTP_V2_BURN_BODY_MIN_BYTES;
  if (buf.length < minLen) {
    throw new Error(
      `CCTP V2 burn message too short (${buf.length} bytes, expected at least ${minLen})`,
    );
  }

  const version = buf.readUInt32BE(0);
  const sourceDomain = buf.readUInt32BE(4);
  const destinationDomain = buf.readUInt32BE(8);
  const nonce = `0x${buf.subarray(12, 44).toString("hex")}` as const;

  const body = buf.subarray(CCTP_V2_HEADER_BYTES);
  // BurnMessageV2 layout: version (4), burnToken (32), mintRecipient (32), amount (32)
  const burnToken = `0x${body.subarray(4, 36).toString("hex")}` as const;
  const mintRecipient = `0x${body.subarray(36, 68).toString("hex")}` as const;
  const amount = readUint256BE(body, 68);

  return {
    version,
    sourceDomain,
    destinationDomain,
    nonce,
    burnToken,
    mintRecipient,
    amount,
  };
}

/**
 * Verifies a decoded CCTP V2 burn message matches the expected transfer
 * parameters before building or submitting a Solana `receive_message` tx.
 */
export function verifySolanaMintMessage(
  decoded: DecodedCctpV2BurnMessage,
  expected: ExpectedSolanaMint,
): void {
  if (decoded.sourceDomain !== expected.sourceDomain) {
    throw new SolanaMintMismatchError(
      "sourceDomain",
      `expected ${expected.sourceDomain}, got ${decoded.sourceDomain}`,
    );
  }
  if (decoded.destinationDomain !== expected.destinationDomain) {
    throw new SolanaMintMismatchError(
      "destinationDomain",
      `expected ${expected.destinationDomain}, got ${decoded.destinationDomain}`,
    );
  }
  if (
    decoded.mintRecipient.toLowerCase() !== expected.mintRecipient.toLowerCase()
  ) {
    throw new SolanaMintMismatchError(
      "mintRecipient",
      `expected ${expected.mintRecipient}, got ${decoded.mintRecipient}`,
    );
  }
  if (decoded.amount !== expected.amount) {
    throw new SolanaMintMismatchError(
      "amount",
      `expected ${expected.amount}, got ${decoded.amount}`,
    );
  }
}

/**
 * Encodes Anchor instruction data for MessageTransmitterV2 `receive_message`:
 * 8-byte discriminator + Borsh `Vec<u8>` message + Borsh `Vec<u8>` attestation.
 */
export function encodeSolanaReceiveMessageInstruction(
  messageHex: `0x${string}`,
  attestationHex: `0x${string}`,
): Uint8Array {
  const message = hexToBuffer(messageHex);
  const attestation = hexToBuffer(attestationHex);
  if (message.length === 0) {
    throw new Error("CCTP message must not be empty");
  }
  if (attestation.length === 0) {
    throw new Error("CCTP attestation must not be empty");
  }

  const discriminator = createHash("sha256")
    .update("global:receive_message", "utf8")
    .digest()
    .subarray(0, 8);

  const out = Buffer.alloc(8 + 4 + message.length + 4 + attestation.length);
  let offset = 0;
  discriminator.copy(out, offset);
  offset += 8;
  out.writeUInt32LE(message.length, offset);
  offset += 4;
  message.copy(out, offset);
  offset += message.length;
  out.writeUInt32LE(attestation.length, offset);
  offset += 4;
  attestation.copy(out, offset);

  return new Uint8Array(out);
}

/**
 * Adds fixed headroom to a simulated compute-unit consumption figure while
 * clamping to Solana's per-transaction ceiling.
 */
export function computeUnitLimitWithHeadroom(
  simulatedUnits: number,
  headroom: number = DEFAULT_COMPUTE_UNIT_HEADROOM,
): number {
  if (!Number.isInteger(simulatedUnits) || simulatedUnits < 0) {
    throw new Error(`Invalid simulated compute units: ${simulatedUnits}`);
  }
  if (!Number.isInteger(headroom) || headroom < 0) {
    throw new Error(`Invalid compute unit headroom: ${headroom}`);
  }
  return Math.min(MAX_SOLANA_COMPUTE_UNITS, simulatedUnits + headroom);
}
