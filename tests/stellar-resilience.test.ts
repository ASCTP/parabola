import { describe, expect, it, vi } from "vitest";
import {
  StellarFeeCapExceededError,
  StellarRestoreError,
  computeStellarFeeWithHeadroom,
  submitSorobanWithResilience,
} from "../src/chains/stellar-resilience.js";

describe("Soroban archived entry restore, fee headroom, and bad-seq retry", () => {
  it("adds resource and inclusion fee headroom and enforces maxStellarFee cap", () => {
    const fee = computeStellarFeeWithHeadroom({
      simulatedResourceFee: 100_000,
      baseInclusionFee: 100,
      resourceHeadroomBps: 1_500,
      inclusionHeadroomStroops: 1_000,
      maxStellarFee: 200_000,
    });
    expect(fee.resourceFee).toBe(115_000);
    expect(fee.inclusionFee).toBe(1_100);
    expect(fee.totalFee).toBe(116_100);

    expect(() =>
      computeStellarFeeWithHeadroom({
        simulatedResourceFee: 100_000,
        maxStellarFee: 50_000,
      }),
    ).toThrow(StellarFeeCapExceededError);
  });

  it("restores archived entries when restorePreamble is returned, re-simulates, and submits", async () => {
    let simCount = 0;
    const submitRestore = vi.fn(async () => ({ hash: "restore_hash_1" }));
    const result = await submitSorobanWithResilience({
      simulate: async () => {
        simCount += 1;
        return simCount === 1
          ? {
              minResourceFee: 50_000,
              restorePreamble: {
                minResourceFee: 10_000,
                transactionData: "AAAA",
              },
            }
          : { minResourceFee: 60_000 };
      },
      submitRestore,
      buildAndSubmit: async () => ({ status: "PENDING", hash: "tx_ok_1" }),
      pollStatus: async (hash) => ({ status: "SUCCESS", hash }),
    });

    expect(submitRestore).toHaveBeenCalledTimes(1);
    expect(simCount).toBe(2);
    expect(result.restored).toBe(true);
    expect(result.hash).toBe("tx_ok_1");
  });

  it("throws StellarRestoreError if the restore transaction fails", async () => {
    await expect(
      submitSorobanWithResilience({
        simulate: async () => ({
          minResourceFee: 50_000,
          restorePreamble: { minResourceFee: 10_000, transactionData: "AAAA" },
        }),
        submitRestore: async () => ({ hash: "restore_bad" }),
        buildAndSubmit: async () => ({ status: "PENDING", hash: "unused" }),
        pollStatus: async () => ({
          status: "FAILED",
          resultCode: "txInsufficientFee",
        }),
      }),
    ).rejects.toBeInstanceOf(StellarRestoreError);
  });

  it("retries on txBadSeq and distinguishes NOT_FOUND, FAILED, and SUCCESS", async () => {
    let submitCalls = 0;
    let pollCalls = 0;
    const res = await submitSorobanWithResilience({
      simulate: async () => ({ minResourceFee: 20_000 }),
      submitRestore: async () => ({ hash: "unused" }),
      buildAndSubmit: async () => {
        submitCalls += 1;
        if (submitCalls === 1) {
          return { status: "ERROR", errorCode: "txBadSeq" };
        }
        return { status: "PENDING", hash: "tx_after_retry" };
      },
      pollStatus: async (hash) => {
        pollCalls += 1;
        if (pollCalls === 1) {
          return { status: "NOT_FOUND" };
        }
        return { status: "SUCCESS", hash };
      },
    });

    expect(res.attempts).toBe(2);
    expect(res.hash).toBe("tx_after_retry");

    await expect(
      submitSorobanWithResilience({
        simulate: async () => ({ minResourceFee: 20_000 }),
        submitRestore: async () => ({ hash: "unused" }),
        buildAndSubmit: async () => ({ status: "PENDING", hash: "tx_fail" }),
        pollStatus: async () => ({
          status: "FAILED",
          resultCode: "txBadAuth",
        }),
      }),
    ).rejects.toMatchObject({
      name: "StellarSubmissionFailedError",
      resultCode: "txBadAuth",
    });
  });
});
