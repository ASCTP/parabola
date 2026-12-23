import { describe, expect, it, vi } from "vitest";
import {
  ArcFeeCeilingExceededError,
  bumpArcGasFees,
  computeArcGasFees,
  submitArcWithReplacement,
} from "../src/chains/arc-gas.js";
import { SubmissionTimeoutError } from "../src/errors.js";

describe("Arc gas fee strategy and stuck transaction replacement", () => {
  it("computes default EIP-1559 fees and enforces maxTotalFee ceiling", () => {
    const fees = computeArcGasFees({
      baseFeePerGas: 10_000_000_000n,
      priorityFeePerGas: 2_000_000_000n,
      gasLimit: 100_000n,
    });
    expect(fees.maxPriorityFeePerGas).toBe(2_000_000_000n);
    expect(fees.maxFeePerGas).toBe(22_000_000_000n);
    expect(fees.estimatedTotalFee).toBe(2_200_000_000_000_000n);

    expect(() =>
      computeArcGasFees({
        baseFeePerGas: 10_000_000_000n,
        gasLimit: 100_000n,
        options: { maxTotalFee: 1_000_000_000_000n },
      }),
    ).toThrow(ArcFeeCeilingExceededError);

    expect(() =>
      bumpArcGasFees(fees, 100_000n, { maxTotalFee: 2_300_000_000_000_000n }),
    ).toThrow(ArcFeeCeilingExceededError);
  });

  it("replaces a stuck transaction with the same nonce and bumped fees", async () => {
    const sent: Array<{ nonce: number; maxFeePerGas: bigint }> = [];
    const onReplacement = vi.fn();

    let waitCalls = 0;
    const result = await submitArcWithReplacement({
      nonce: 7,
      baseFeePerGas: 10_000_000_000n,
      gasLimit: 100_000n,
      gas: { replacementTimeoutMs: 50, replacementBumpBps: 1_500 },
      sendTransaction: async ({ nonce, maxFeePerGas }) => {
        sent.push({ nonce, maxFeePerGas });
        return sent.length === 1 ? "0xorig" : "0xrepl";
      },
      waitForAnyReceipt: async (hashes) => {
        waitCalls += 1;
        return waitCalls === 1 ? undefined : hashes[1];
      },
      onReplacement,
    });

    expect(sent.length).toBe(2);
    expect(sent[0]?.nonce).toBe(7);
    expect(sent[1]?.nonce).toBe(7);
    expect((sent[1]?.maxFeePerGas ?? 0n) > (sent[0]?.maxFeePerGas ?? 0n)).toBe(
      true,
    );
    expect(onReplacement).toHaveBeenCalledWith({
      nonce: 7,
      originalHash: "0xorig",
      replacementHash: "0xrepl",
    });
    expect(result).toEqual({
      hash: "0xrepl",
      replaced: true,
      hashes: ["0xorig", "0xrepl"],
    });
  });

  it("throws SubmissionTimeoutError listing both hashes on double timeout", async () => {
    let calls = 0;
    await expect(
      submitArcWithReplacement({
        nonce: 9,
        baseFeePerGas: 10_000_000_000n,
        gasLimit: 100_000n,
        sendTransaction: async () => {
          calls += 1;
          return calls === 1 ? "0xhash1" : "0xhash2";
        },
        waitForAnyReceipt: async () => undefined,
      }),
    ).rejects.toMatchObject({
      name: SubmissionTimeoutError.name,
      message: expect.stringContaining("0xhash1, 0xhash2"),
    });
  });
});
