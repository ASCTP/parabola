import { InvalidStateTransitionError } from "./errors.js";

export type TransferPhase =
  | "awaiting_approval"
  | "planned"
  | "burning"
  | "burned"
  | "attesting"
  | "attested"
  | "minting"
  | "minted"
  | "pending"
  | "recoverable"
  | "failed";

export type TransferEvent =
  | { type: "BURN_STARTED" }
  | { type: "BURN_CONFIRMED" }
  | { type: "BURN_FAILED" }
  | { type: "ATTESTATION_STARTED" }
  | { type: "ATTESTATION_READY" }
  | { type: "MINT_STARTED" }
  | { type: "MINT_CONFIRMED" }
  | { type: "DEFERRED" }
  | { type: "RECOVERY_REQUIRED" }
  | { type: "APPROVAL_REQUESTED" }
  | { type: "APPROVAL_GRANTED" }
  | { type: "APPROVAL_REJECTED" }
  | { type: "APPROVAL_EXPIRED" };

export type TransferEventType = TransferEvent["type"];

const TRANSITIONS: Record<
  TransferPhase,
  Partial<Record<TransferEventType, TransferPhase>>
> = {
  awaiting_approval: {
    APPROVAL_GRANTED: "planned",
    APPROVAL_REJECTED: "failed",
    APPROVAL_EXPIRED: "failed",
  },
  // MINT_CONFIRMED from planned is accepted only as observed evidence of a
  // mint that already completed on the destination chain. The local burn record
  // may be missing after a crash, so the kernel records the mint it confirmed.
  planned: {
    APPROVAL_REQUESTED: "awaiting_approval",
    BURN_STARTED: "burning",
    BURN_CONFIRMED: "burned",
    BURN_FAILED: "failed",
    MINT_CONFIRMED: "minted",
  },
  burning: {
    BURN_CONFIRMED: "burned",
    BURN_FAILED: "failed",
    RECOVERY_REQUIRED: "recoverable",
    MINT_CONFIRMED: "minted",
  },
  burned: {
    ATTESTATION_STARTED: "attesting",
    RECOVERY_REQUIRED: "recoverable",
    MINT_CONFIRMED: "minted",
  },
  attesting: {
    ATTESTATION_READY: "attested",
    RECOVERY_REQUIRED: "recoverable",
    MINT_CONFIRMED: "minted",
  },
  attested: {
    MINT_STARTED: "minting",
    DEFERRED: "pending",
    RECOVERY_REQUIRED: "recoverable",
    MINT_CONFIRMED: "minted",
  },
  minting: {
    MINT_CONFIRMED: "minted",
    RECOVERY_REQUIRED: "recoverable",
  },
  minted: {},
  pending: {
    MINT_CONFIRMED: "minted",
  },
  recoverable: {
    ATTESTATION_STARTED: "attesting",
    MINT_CONFIRMED: "minted",
  },
  failed: {},
};

export function transition(
  phase: TransferPhase,
  event: TransferEvent,
): TransferPhase {
  const next = TRANSITIONS[phase][event.type];
  if (!next) {
    throw new InvalidStateTransitionError(phase, event.type);
  }
  return next;
}

export function isAcceptedTransition(
  from: TransferPhase,
  to: TransferPhase,
): boolean {
  return Object.values(TRANSITIONS[from]).includes(to);
}
