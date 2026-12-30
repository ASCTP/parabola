import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  MAX_SOLANA_COMPUTE_UNITS,
  SolanaMintMismatchError,
  computeUnitLimitWithHeadroom,
  decodeCctpV2BurnMessage,
  encodeSolanaReceiveMessageInstruction,
  verifySolanaMintMessage,
} from "../src/solana/receive-message.js";

function buildSyntheticCctpV2BurnMessage(opts: {
  sourceDomain: number;
  destinationDomain: number;
  nonceHex: string;
  burnTokenHex: string;
  mintRecipientHex: string;
  amount: bigint;
}): `0x${string}` {
  const buf = Buffer.alloc(148 + 132);
  buf.writeUInt32BE(1, 0); // CCTP V2 message version
  buf.writeUInt32BE(opts.sourceDomain, 4);
  buf.writeUInt32BE(opts.destinationDomain, 8);
  Buffer.from(opts.nonceHex, "hex").copy(buf, 12);

  const bodyOffset = 148;
  buf.writeUInt32BE(1, bodyOffset); // BurnMessageV2 version
  Buffer.from(opts.burnTokenHex, "hex").copy(buf, bodyOffset + 4);
  Buffer.from(opts.mintRecipientHex, "hex").copy(buf, bodyOffset + 36);
  const amountHex = opts.amount.toString(16).padStart(64, "0");
  Buffer.from(amountHex, "hex").copy(buf, bodyOffset + 68);

  return `0x${buf.toString("hex")}`;
}

describe("solana receive_message helpers", () => {
  const nonceHex = "11".repeat(32);
  const burnTokenHex = "22".repeat(32);
  const recipientHex = "33".repeat(32);

  it("decodes a CCTP V2 burn message and verifies matching transfer parameters", () => {
    const messageHex = buildSyntheticCctpV2BurnMessage({
      sourceDomain: 26,
      destinationDomain: 5,
      nonceHex,
      burnTokenHex,
      mintRecipientHex: recipientHex,
      amount: 42_500_000n,
    });

    const decoded = decodeCctpV2BurnMessage(messageHex);
    expect(decoded.sourceDomain).toBe(26);
    expect(decoded.destinationDomain).toBe(5);
    expect(decoded.nonce).toBe(`0x${nonceHex}`);
    expect(decoded.mintRecipient).toBe(`0x${recipientHex}`);
    expect(decoded.amount).toBe(42_500_000n);

    expect(() =>
      verifySolanaMintMessage(decoded, {
        sourceDomain: 26,
        destinationDomain: 5,
        mintRecipient: `0x${recipientHex}`,
        amount: 42_500_000n,
      }),
    ).not.toThrow();
  });

  it("raises SolanaMintMismatchError when recipient, domain, or amount disagrees", () => {
    const decoded = decodeCctpV2BurnMessage(
      buildSyntheticCctpV2BurnMessage({
        sourceDomain: 26,
        destinationDomain: 5,
        nonceHex,
        burnTokenHex,
        mintRecipientHex: recipientHex,
        amount: 10_000_000n,
      }),
    );

    expect(() =>
      verifySolanaMintMessage(decoded, {
        sourceDomain: 26,
        destinationDomain: 5,
        mintRecipient: `0x${"44".repeat(32)}`,
        amount: 10_000_000n,
      }),
    ).toThrow(SolanaMintMismatchError);

    expect(() =>
      verifySolanaMintMessage(decoded, {
        sourceDomain: 26,
        destinationDomain: 5,
        mintRecipient: `0x${recipientHex}`,
        amount: 99_000_000n,
      }),
    ).toThrow(SolanaMintMismatchError);
  });

  it("encodes Anchor receive_message instruction bytes with discriminator and length-prefixed payloads", () => {
    const msg = "0xdeadbeef" as const;
    const att = "0xcafebabe0102" as const;
    const data = encodeSolanaReceiveMessageInstruction(msg, att);
    const expectedDisc = createHash("sha256")
      .update("global:receive_message", "utf8")
      .digest()
      .subarray(0, 8);

    const view = Buffer.from(data);
    expect(view.subarray(0, 8)).toEqual(expectedDisc);
    expect(view.readUInt32LE(8)).toBe(4);
    expect(view.subarray(12, 16).toString("hex")).toBe("deadbeef");
    expect(view.readUInt32LE(16)).toBe(6);
    expect(view.subarray(20, 26).toString("hex")).toBe("cafebabe0102");
  });

  it("adds compute-unit headroom and clamps to Solana's transaction cap", () => {
    expect(computeUnitLimitWithHeadroom(180_000, 50_000)).toBe(230_000);
    expect(computeUnitLimitWithHeadroom(1_380_000, 50_000)).toBe(
      MAX_SOLANA_COMPUTE_UNITS,
    );
  });
});
