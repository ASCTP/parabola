import { describe, expect, it } from "vitest";
import { InvalidStateTransitionError } from "../../src/kernel/errors.js";
import { transition, type TransferPhase } from "../../src/kernel/state.js";

describe("transfer state machine", () => {
  it("walks the successful transfer path", () => {
    let phase: TransferPhase = "planned";
    phase = transition(phase, { type: "BURN_STARTED" });
    expect(phase).toBe("burning");
    phase = transition(phase, { type: "BURN_CONFIRMED" });
    expect(phase).toBe("burned");
    phase = transition(phase, { type: "ATTESTATION_STARTED" });
    expect(phase).toBe("attesting");
    phase = transition(phase, { type: "ATTESTATION_READY" });
    expect(phase).toBe("attested");
    phase = transition(phase, { type: "MINT_STARTED" });
    expect(phase).toBe("minting");
    phase = transition(phase, { type: "MINT_CONFIRMED" });
    expect(phase).toBe("minted");
  });

  it("defers an attested transfer when there is no destination signer", () => {
    const phase = transition("attested", { type: "DEFERRED" });
    expect(phase).toBe("pending");
  });

  it("marks a post-burn failure recoverable", () => {
    expect(transition("attesting", { type: "RECOVERY_REQUIRED" })).toBe(
      "recoverable",
    );
    expect(transition("attested", { type: "RECOVERY_REQUIRED" })).toBe(
      "recoverable",
    );
    expect(transition("minting", { type: "RECOVERY_REQUIRED" })).toBe(
      "recoverable",
    );
  });

  it("marks a burn submission timeout recoverable", () => {
    expect(transition("burning", { type: "RECOVERY_REQUIRED" })).toBe(
      "recoverable",
    );
    expect(() => transition("planned", { type: "RECOVERY_REQUIRED" })).toThrow(
      InvalidStateTransitionError,
    );
  });

  it("resumes a recoverable transfer by re-attesting the burn", () => {
    expect(transition("recoverable", { type: "ATTESTATION_STARTED" })).toBe(
      "attesting",
    );
    expect(transition("recoverable", { type: "MINT_CONFIRMED" })).toBe(
      "minted",
    );
    expect(() => transition("recoverable", { type: "MINT_STARTED" })).toThrow(
      InvalidStateTransitionError,
    );
    expect(() => transition("pending", { type: "RECOVERY_REQUIRED" })).toThrow(
      InvalidStateTransitionError,
    );
  });

  it("accepts observed burn evidence for a planned transfer", () => {
    expect(transition("planned", { type: "BURN_CONFIRMED" })).toBe("burned");
    expect(transition("planned", { type: "MINT_CONFIRMED" })).toBe("minted");
    expect(() => transition("planned", { type: "MINT_STARTED" })).toThrow(
      InvalidStateTransitionError,
    );
  });

  it("accepts mint evidence for a burning transfer", () => {
    expect(transition("burning", { type: "MINT_CONFIRMED" })).toBe("minted");
    expect(() => transition("burning", { type: "MINT_STARTED" })).toThrow(
      InvalidStateTransitionError,
    );
  });

  it("accepts mint evidence for a burned transfer", () => {
    expect(transition("burned", { type: "MINT_CONFIRMED" })).toBe("minted");
    expect(() => transition("burned", { type: "MINT_STARTED" })).toThrow(
      InvalidStateTransitionError,
    );
  });

  it("accepts mint evidence for an attesting transfer", () => {
    expect(transition("attesting", { type: "MINT_CONFIRMED" })).toBe("minted");
    expect(() => transition("attesting", { type: "MINT_STARTED" })).toThrow(
      InvalidStateTransitionError,
    );
  });

  it("accepts mint evidence for an attested transfer", () => {
    expect(transition("attested", { type: "MINT_CONFIRMED" })).toBe("minted");
    expect(() => transition("attested", { type: "BURN_STARTED" })).toThrow(
      InvalidStateTransitionError,
    );
  });

  it("completes a pending transfer once mint evidence is observed", () => {
    expect(transition("pending", { type: "MINT_CONFIRMED" })).toBe("minted");
    expect(() => transition("pending", { type: "MINT_STARTED" })).toThrow(
      InvalidStateTransitionError,
    );
  });

  it("marks a pre-burn failure failed", () => {
    expect(transition("planned", { type: "BURN_FAILED" })).toBe("failed");
    expect(transition("burning", { type: "BURN_FAILED" })).toBe("failed");
  });

  it("rejects an invalid transition with the phase and event", () => {
    let caught: unknown;
    try {
      transition("planned", { type: "MINT_STARTED" });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(InvalidStateTransitionError);
    expect(caught).toMatchObject({
      code: "INVALID_STATE_TRANSITION",
      from: "planned",
      event: "MINT_STARTED",
    });
  });

  it("treats terminal phases as terminal", () => {
    expect(() => transition("minted", { type: "MINT_CONFIRMED" })).toThrow(
      InvalidStateTransitionError,
    );
    expect(() => transition("failed", { type: "BURN_STARTED" })).toThrow(
      InvalidStateTransitionError,
    );
    expect(() => transition("recoverable", { type: "MINT_STARTED" })).toThrow(
      InvalidStateTransitionError,
    );
  });

  it("holds a planned transfer for approval and releases it", () => {
    expect(transition("planned", { type: "APPROVAL_REQUESTED" })).toBe(
      "awaiting_approval",
    );
    expect(transition("awaiting_approval", { type: "APPROVAL_GRANTED" })).toBe(
      "planned",
    );
    expect(transition("awaiting_approval", { type: "APPROVAL_REJECTED" })).toBe(
      "failed",
    );
    expect(transition("awaiting_approval", { type: "APPROVAL_EXPIRED" })).toBe(
      "failed",
    );
  });

  it.each([
    ["awaiting_approval", "BURN_STARTED"],
    ["awaiting_approval", "APPROVAL_REQUESTED"],
    ["burning", "APPROVAL_REQUESTED"],
    ["planned", "APPROVAL_GRANTED"],
    ["planned", "APPROVAL_REJECTED"],
    ["failed", "APPROVAL_GRANTED"],
    ["minted", "APPROVAL_EXPIRED"],
  ] as const)("rejects %s on %s", (phase, type) => {
    expect(() => transition(phase, { type })).toThrow(
      InvalidStateTransitionError,
    );
  });
});
