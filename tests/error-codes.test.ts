import { describe, expect, it } from "vitest";
import {
  AttestationNotReadyError,
  IrisRequestError,
  PARABOLA_ERROR_CODES,
  SubmissionTimeoutError,
  TransferError,
  errorCode,
  isRetryable,
} from "../src/errors.js";
import {
  InvalidIdempotencyKeyError,
  TransferEvidenceError,
  TransferLeaseLostError,
  TransferNotFoundError,
} from "../src/execution/index.js";
import { InvalidStateTransitionError } from "../src/kernel/errors.js";

describe("Machine-readable error codes and retryability", () => {
  it("assigns unique codes across PARABOLA_ERROR_CODES", () => {
    const entries = Object.values(PARABOLA_ERROR_CODES);
    const codes = entries.map((e) => e.code);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it("classifies core SDK errors with stable codes and retryable flags", () => {
    const notReady = new AttestationNotReadyError("pending", "0xabc");
    expect(errorCode(notReady)).toBe("ATTESTATION_NOT_READY");
    expect(isRetryable(notReady)).toBe(true);

    const transferRetryable = new TransferError(
      "pending",
      "0xabc",
      undefined,
      "ATTESTATION_NOT_READY",
    );
    expect(errorCode(transferRetryable)).toBe("ATTESTATION_NOT_READY");
    expect(isRetryable(transferRetryable)).toBe(true);

    const transferFatal = new TransferError("reverted", "0xabc");
    expect(errorCode(transferFatal)).toBe("TRANSFER_FAILED");
    expect(isRetryable(transferFatal)).toBe(false);

    const iris503 = new IrisRequestError("unavailable", 503);
    expect(errorCode(iris503)).toBe("IRIS_REQUEST_FAILED");
    expect(isRetryable(iris503)).toBe(true);

    const iris400 = new IrisRequestError("bad request", 400);
    expect(errorCode(iris400)).toBe("IRIS_REQUEST_FAILED");
    expect(isRetryable(iris400)).toBe(false);

    const timeout = new SubmissionTimeoutError("timed out", "0xdef");
    expect(errorCode(timeout)).toBe("SUBMISSION_TIMEOUT");
    expect(isRetryable(timeout)).toBe(true);
  });

  it("classifies kernel and execution errors and handles unknown values safely", () => {
    expect(
      errorCode(new InvalidStateTransitionError("minted", "BURN_STARTED")),
    ).toBe("INVALID_STATE_TRANSITION");
    expect(
      isRetryable(new InvalidStateTransitionError("minted", "BURN_STARTED")),
    ).toBe(false);

    expect(errorCode(new InvalidIdempotencyKeyError())).toBe(
      "INVALID_IDEMPOTENCY_KEY",
    );
    expect(errorCode(new TransferNotFoundError("k1"))).toBe(
      "TRANSFER_NOT_FOUND",
    );
    expect(errorCode(new TransferEvidenceError("k1", "mismatch"))).toBe(
      "TRANSFER_EVIDENCE_CONFLICT",
    );
    expect(errorCode(new TransferLeaseLostError("k1"))).toBe(
      "TRANSFER_LEASE_LOST",
    );
    expect(isRetryable(new TransferLeaseLostError("k1"))).toBe(true);

    expect(errorCode(null)).toBeUndefined();
    expect(errorCode("boom")).toBeUndefined();
    expect(isRetryable(null)).toBe(false);
    expect(isRetryable(new Error("plain error"))).toBe(false);
  });
});
