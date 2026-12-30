import type { TransferResult } from "../types.js";
import type { TransferRecord } from "./contracts.js";
import type { TransferPolicyDecision } from "./policy.js";

export type TransferConflictReason =
  | "in_progress"
  | "recoverable"
  | "failed"
  | "quarantined"
  | "mismatch";

export class InvalidTransferMetadataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class InvalidIdempotencyKeyError extends Error {
  constructor() {
    super("idempotencyKey must be a non-empty string");
    this.name = new.target.name;
  }
}

export class TransferConflictError extends Error {
  readonly reason: TransferConflictReason;
  readonly record: TransferRecord;

  constructor(reason: TransferConflictReason, record: TransferRecord) {
    super(
      reason === "mismatch"
        ? `Transfer ${record.idempotencyKey} does not match the original request`
        : `Transfer ${record.idempotencyKey} is ${reason}`,
    );
    this.name = new.target.name;
    this.reason = reason;
    this.record = record;
  }
}

/** A transfer policy denied the transfer before the burn, so nothing was sent. */
export class PolicyDeniedError extends Error {
  constructor(
    readonly decision: TransferPolicyDecision,
    readonly record?: TransferRecord,
  ) {
    super(
      `Transfer policy ${decision.policyId} denied the transfer (rule ${decision.ruleId}): ${decision.reason}`,
    );
    this.name = new.target.name;
  }
}

export class TransferNotFoundError extends Error {
  readonly idempotencyKey: string;

  constructor(idempotencyKey: string) {
    super(`Transfer ${idempotencyKey} was not found`);
    this.name = new.target.name;
    this.idempotencyKey = idempotencyKey;
  }
}

export class TransferEvidenceError extends Error {
  readonly idempotencyKey: string;

  constructor(idempotencyKey: string, message: string) {
    super(`Transfer ${idempotencyKey} cannot be reconciled: ${message}`);
    this.name = new.target.name;
    this.idempotencyKey = idempotencyKey;
  }
}

export class TransferLeaseLostError extends Error {
  readonly idempotencyKey: string;

  constructor(idempotencyKey: string) {
    super(`Lease for transfer ${idempotencyKey} was lost`);
    this.name = new.target.name;
    this.idempotencyKey = idempotencyKey;
  }
}

export class StaleLeaseError extends Error {
  readonly idempotencyKey: string;
  readonly providedToken: number;
  readonly currentToken: number;

  constructor(
    idempotencyKey: string,
    providedToken: number,
    currentToken: number,
  ) {
    super(
      `Stale fencing token ${providedToken} for transfer ${idempotencyKey} (current token is ${currentToken})`,
    );
    this.name = new.target.name;
    this.idempotencyKey = idempotencyKey;
    this.providedToken = providedToken;
    this.currentToken = currentToken;
  }
}

export class TransferPersistenceError extends Error {
  readonly record: TransferRecord;
  readonly result?: TransferResult;

  constructor(
    message: string,
    record: TransferRecord,
    result?: TransferResult,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = new.target.name;
    this.record = record;
    this.result = result;
  }
}
