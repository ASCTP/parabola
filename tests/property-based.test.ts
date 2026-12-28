import { StrKey } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { fromRawAmount, toRawAmount } from "../src/utils/amount.js";
import {
  bytes32ToStellarAddress,
  decodeStellarForwardHook,
  encodeStellarForwardHook,
  evmAddressToBytes32,
  formatUsdcAmount,
  parseUsdcAmount,
  stellarAddressToBytes32,
} from "../src/utils/encoding.js";
import { decodeCctpBurnBody, decodeCctpMessage } from "../src/utils/message.js";

const DEFAULT_RUNS = Number(process.env.PARABOLA_PBT_RUNS ?? "200");
const BASE_SEED = Number(process.env.PARABOLA_PBT_SEED ?? "1511506142");

/** Deterministic PRNG (mulberry32) so any failure reproduces from the printed seed. */
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function randomInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function randomBytes(rng: () => number, length: number): Buffer {
  const buf = Buffer.alloc(length);
  for (let i = 0; i < length; i += 1) {
    buf[i] = Math.floor(rng() * 256);
  }
  return buf;
}

function randomBigInt(rng: () => number, maxBits: number): bigint {
  let value = 0n;
  const chunks = Math.ceil(maxBits / 16);
  for (let i = 0; i < chunks; i += 1) {
    value = (value << 16n) | BigInt(Math.floor(rng() * 65536));
  }
  const mask = (1n << BigInt(maxBits)) - 1n;
  return value & mask;
}

function forAll(
  name: string,
  fn: (rng: () => number, iteration: number) => void,
  runs = DEFAULT_RUNS,
): void {
  const rng = createRng(BASE_SEED);
  for (let i = 0; i < runs; i += 1) {
    try {
      fn(rng, i);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Property "${name}" failed on iteration ${i} (PARABOLA_PBT_SEED=${BASE_SEED}): ${msg}`,
      );
    }
  }
}

describe("Property-based tests: amounts, encoding, message parsing, and fees", () => {
  it("parseUsdcAmount and formatUsdcAmount round-trip for 6 and 7 decimals", () => {
    forAll("amount-round-trip", (rng) => {
      const decimals = rng() < 0.5 ? 6 : 7;
      const raw = randomBigInt(rng, 50);
      const formatted = formatUsdcAmount(raw, decimals);
      const reparsed = parseUsdcAmount(formatted, decimals);
      expect(reparsed).toBe(raw);
    });
  });

  it("Arc (6-dec) and Stellar (7-dec) amount conversion preserves value and rejects excess precision", () => {
    forAll("chain-amount-conversion", (rng) => {
      const rawArc = randomBigInt(rng, 45);
      const human = fromRawAmount(rawArc, "arc");
      expect(toRawAmount(human, "arc")).toBe(rawArc);
      // 6-decimal amount converted to 7-decimal Stellar subunits scales by exactly 10x
      expect(toRawAmount(human, "stellar")).toBe(rawArc * 10n);

      // An amount with 7 non-zero decimal digits must be rejected for Arc (6 decimals)
      const extraDigit = randomInt(rng, 1, 9);
      const sevenDecimalAmount = `1.000000${extraDigit}`;
      expect(() => toRawAmount(sevenDecimalAmount, "arc")).toThrow();
    });
  });

  it("EVM and Stellar address encoders round-trip and reject invalid inputs", () => {
    forAll("address-encoding", (rng) => {
      // EVM 20-byte address -> bytes32 -> last 20 bytes match
      const evmBytes = randomBytes(rng, 20);
      const evmAddr = `0x${evmBytes.toString("hex")}`;
      const evmBytes32 = evmAddressToBytes32(evmAddr);
      expect(evmBytes32.length).toBe(66);
      expect(evmBytes32.slice(2, 26)).toBe("0".repeat(24));
      expect(evmBytes32.slice(26).toLowerCase()).toBe(evmBytes.toString("hex"));

      // Stellar Ed25519 public key -> bytes32 -> strkey round-trip
      const ed25519Key = randomBytes(rng, 32);
      const stellarAddr = StrKey.encodeEd25519PublicKey(ed25519Key);
      const stellarBytes32 = stellarAddressToBytes32(stellarAddr);
      expect(bytes32ToStellarAddress(stellarBytes32)).toBe(stellarAddr);

      // Stellar forward hook round-trip
      const hook = encodeStellarForwardHook(stellarAddr);
      expect(decodeStellarForwardHook(hook)).toBe(stellarAddr);
    });

    expect(() => stellarAddressToBytes32("NOT_A_STELLAR_KEY")).toThrow();
    expect(() => encodeStellarForwardHook("NOT_A_STELLAR_KEY")).toThrow();
    expect(() => evmAddressToBytes32("0x1234")).toThrow();
  });

  it("CCTP V2 message and burn body decoders round-trip valid layouts and reject truncations", () => {
    forAll("cctp-v2-message-decoder", (rng) => {
      const includeHook = rng() < 0.5;
      const stellarAddr = StrKey.encodeEd25519PublicKey(randomBytes(rng, 32));
      const hookBuf = includeHook
        ? Buffer.from(encodeStellarForwardHook(stellarAddr).slice(2), "hex")
        : Buffer.alloc(0);

      const sourceDomain = randomInt(rng, 0, 50);
      const destinationDomain = randomInt(rng, 0, 50);
      const amountRaw = randomBigInt(rng, 48);
      const maxFeeRaw = randomBigInt(rng, 32);
      const feeExecutedRaw = randomBigInt(rng, 32);

      const msg = Buffer.alloc(376 + hookBuf.length);
      msg.writeUInt32BE(1, 0);
      msg.writeUInt32BE(sourceDomain, 4);
      msg.writeUInt32BE(destinationDomain, 8);
      randomBytes(rng, 32).copy(msg, 12);
      randomBytes(rng, 32).copy(msg, 44);
      randomBytes(rng, 32).copy(msg, 76);
      randomBytes(rng, 32).copy(msg, 108);
      msg.writeUInt32BE(1000, 140);
      msg.writeUInt32BE(1000, 144);

      msg.writeUInt32BE(1, 148);
      randomBytes(rng, 32).copy(msg, 152);
      randomBytes(rng, 32).copy(msg, 184);
      msg.writeBigUInt64BE(amountRaw, 216 + 24);
      randomBytes(rng, 32).copy(msg, 248);
      msg.writeBigUInt64BE(maxFeeRaw, 280 + 24);
      msg.writeBigUInt64BE(feeExecutedRaw, 312 + 24);
      msg.writeBigUInt64BE(0n, 344 + 24);
      hookBuf.copy(msg, 376);

      const decoded = decodeCctpMessage(`0x${msg.toString("hex")}`);
      expect(decoded.sourceDomain).toBe(sourceDomain);
      expect(decoded.destinationDomain).toBe(destinationDomain);
      expect(decoded.amountRaw).toBe(amountRaw);
      expect(decoded.maxFeeRaw).toBe(maxFeeRaw);
      expect(decoded.feeExecutedRaw).toBe(feeExecutedRaw);
      expect(decoded.forwardRecipient).toBe(includeHook ? stellarAddr : null);

      // Burn body alone also decodes identically
      const bodyDecoded = decodeCctpBurnBody(
        `0x${msg.subarray(148).toString("hex")}`,
      );
      expect(bodyDecoded.amountRaw).toBe(amountRaw);
      expect(bodyDecoded.forwardRecipient).toBe(
        includeHook ? stellarAddr : null,
      );

      // Any truncation below 376 bytes must throw
      const cutLen = randomInt(rng, 0, 375);
      expect(() =>
        decodeCctpMessage(`0x${msg.subarray(0, cutLen).toString("hex")}`),
      ).toThrow();
    });
  });

  it("fast-transfer fee ceiling calculation is monotonic and bounded", () => {
    const computeFee = (amountRaw: bigint, bps: number): bigint =>
      bps === 0 ? 0n : (amountRaw * BigInt(bps) + 9_999n) / 10_000n;

    forAll("fee-bounds", (rng) => {
      const amount = randomBigInt(rng, 48);
      const bpsA = randomInt(rng, 0, 5_000);
      const bpsB = randomInt(rng, bpsA, 10_000);

      const feeZero = computeFee(amount, 0);
      const feeA = computeFee(amount, bpsA);
      const feeB = computeFee(amount, bpsB);

      expect(feeZero).toBe(0n);
      expect(feeA).toBeGreaterThanOrEqual(0n);
      expect(feeB).toBeGreaterThanOrEqual(feeA);
      expect(feeB).toBeLessThanOrEqual(amount);
    });
  });
});
