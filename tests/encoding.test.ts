import { describe, it, expect } from "vitest";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import {
  stellarAddressToBytes32,
  bytes32ToStellarAddress,
  encodeStellarForwardHook,
  evmAddressToBytes32,
  parseUsdcAmount,
  formatUsdcAmount,
  convertPrecision,
} from "../src/utils/encoding.js";

describe("stellarAddressToBytes32 / bytes32ToStellarAddress", () => {
  it("round-trips a Stellar ed25519 public key through bytes32", () => {
    const keypair = Keypair.random();
    const address = keypair.publicKey();

    const bytes32 = stellarAddressToBytes32(address);
    expect(bytes32).toMatch(/^0x[0-9a-f]{64}$/);

    const roundTripped = bytes32ToStellarAddress(bytes32);
    expect(roundTripped).toBe(address);
  });

  it("encodes a Stellar contract (CctpForwarder) strkey without throwing", () => {
    const raw = Buffer.alloc(32, 7);
    const contractAddress = StrKey.encodeContract(raw);

    const bytes32 = stellarAddressToBytes32(contractAddress);
    expect(bytes32).toBe(`0x${raw.toString("hex")}`);
  });

  it("throws on an invalid Stellar address", () => {
    expect(() => stellarAddressToBytes32("not-a-stellar-address")).toThrow(
      /Invalid Stellar address/,
    );
  });
});

describe("encodeStellarForwardHook", () => {
  it("encodes a G... recipient into the CctpForwarder hook payload format", () => {
    const keypair = Keypair.random();
    const recipient = keypair.publicKey();

    const hook = encodeStellarForwardHook(recipient);
    const bytes = Buffer.from(hook.slice(2), "hex");

    // 32-byte header (version at 24-27, strkey length at 28-31) + strkey utf8 bytes
    expect(bytes.length).toBe(32 + recipient.length);
    expect(bytes.readUInt32BE(24)).toBe(0); // version
    expect(bytes.readUInt32BE(28)).toBe(recipient.length);
    expect(bytes.subarray(32).toString("utf8")).toBe(recipient);
  });

  // A malformed recipient here has nowhere else to fail loudly: mint_and_forward
  // would eventually reject it on-chain, but only after the source-chain burn has
  // already spent real funds. This must throw before that burn is ever submitted.
  it("throws on a malformed recipient instead of silently encoding garbage", () => {
    expect(() => encodeStellarForwardHook("not-a-stellar-address")).toThrow(
      /Invalid Stellar address/,
    );
    expect(() => encodeStellarForwardHook("GTRUNCATED")).toThrow(
      /Invalid Stellar address/,
    );
  });
});

describe("evmAddressToBytes32", () => {
  it("pads a valid 20-byte EVM address to 32 bytes", () => {
    const address = `0x${"1".repeat(39)}C`; // 40 hex chars, verified by construction
    expect(evmAddressToBytes32(address)).toBe(
      `0x000000000000000000000000${address.slice(2)}`,
    );
  });

  // Before this validation existed, viem's pad() would silently accept a truncated
  // or non-hex string and produce a syntactically valid but wrong bytes32 -- the
  // burn would then succeed toward an address nobody controls, funds unrecoverable.
  it("throws on a truncated address instead of silently padding it into a wrong one", () => {
    expect(() => evmAddressToBytes32("0x1234")).toThrow(/Invalid EVM address/);
  });

  it("throws on a non-hex string instead of silently encoding it", () => {
    expect(() => evmAddressToBytes32("not-a-hex-address")).toThrow(
      /Invalid EVM address/,
    );
  });

  it("throws on an address missing the 0x prefix", () => {
    expect(() =>
      evmAddressToBytes32("70997970C51812dc3A010C7d01b50e0d17dc79C"),
    ).toThrow(/Invalid EVM address/);
  });
});

describe("parseUsdcAmount / formatUsdcAmount", () => {
  it("parses whole amounts", () => {
    expect(parseUsdcAmount("10", 6)).toBe(10_000_000n);
  });

  it("parses fractional amounts at Arc's 6 decimals", () => {
    expect(parseUsdcAmount("10.50", 6)).toBe(10_500_000n);
  });

  it("parses fractional amounts at Stellar's 7 decimals", () => {
    expect(parseUsdcAmount("10.5000001", 7)).toBe(105_000_001n);
  });

  it("rejects excess precision", () => {
    expect(() => parseUsdcAmount("10.1234567", 6)).toThrow(/more precision/);
  });

  it("rejects malformed amounts", () => {
    expect(() => parseUsdcAmount("abc", 6)).toThrow(/Invalid USDC amount/);
    expect(() => parseUsdcAmount("-1", 6)).toThrow(/Invalid USDC amount/);
  });

  it("formats raw subunits back into human-readable amounts", () => {
    expect(formatUsdcAmount(10_500_000n, 6)).toBe("10.5");
    expect(formatUsdcAmount(10_000_000n, 6)).toBe("10");
    expect(formatUsdcAmount(105_000_001n, 7)).toBe("10.5000001");
  });

  it("formats zero and whole amounts without a decimal point", () => {
    expect(formatUsdcAmount(0n, 6)).toBe("0");
    expect(formatUsdcAmount(0n, 7)).toBe("0");
    expect(formatUsdcAmount(-1_000_000n, 6)).toBe("-1");
    expect(formatUsdcAmount(-1_500_000n, 6)).toBe("-1.5");
  });

  it("trims only trailing zeros from the fraction", () => {
    expect(formatUsdcAmount(1_000_100n, 6)).toBe("1.0001");
    expect(formatUsdcAmount(1_100_000n, 6)).toBe("1.1");
    expect(formatUsdcAmount(1_000_000_000_000_000_000n, 6)).toBe(
      "1000000000000",
    );
    expect(formatUsdcAmount(1_000_000_000_000_000_001n, 6)).toBe(
      "1000000000000.000001",
    );
  });

  it("keeps the output for values with no decimals", () => {
    expect(formatUsdcAmount(7n, 0)).toBe("7");
    expect(formatUsdcAmount(1_000n, 0)).toBe("1000");
  });

  it("formats large values and long zero runs in linear time", () => {
    const large = 123_456_789_012_345_678_901_234_567_890n;
    expect(formatUsdcAmount(large, 6)).toBe("123456789012345678901234.56789");
    const zeros = 10n ** 5_000n;
    expect(formatUsdcAmount(zeros, 6)).toBe(`${10n ** 4_994n}`);
  });

  it("round-trips parse -> format", () => {
    const amounts = ["0.000001", "1234.56", "1", "999999.999999"];
    for (const amount of amounts) {
      expect(formatUsdcAmount(parseUsdcAmount(amount, 6), 6)).toBe(amount);
    }
  });
});

describe("convertPrecision", () => {
  it("converts Stellar's 7-decimal USDC down to Arc's 6-decimal USDC, truncating excess precision", () => {
    // 10.5000001 on Stellar (7 decimals) -> 10.500000 on Arc (6 decimals), truncated
    expect(convertPrecision(105_000_001n, 7, 6)).toBe(10_500_000n);
  });

  it("converts Arc's 6-decimal USDC up to Stellar's 7-decimal USDC", () => {
    expect(convertPrecision(10_500_000n, 6, 7)).toBe(105_000_000n);
  });

  it("is a no-op when decimals match", () => {
    expect(convertPrecision(123n, 6, 6)).toBe(123n);
  });
});
