import { randomUUID } from "node:crypto";
import { transition } from "../kernel/state.js";
import { parseUsdcAmount } from "../utils/encoding.js";
import type { TransferRecord, TransferStore } from "./contracts.js";
import { queryTransferStore } from "./query.js";

/** When a transfer must wait for approvers, and how many it needs. */
export interface ApprovalRequirement {
  /** Distinct approvers needed. At least 1. */
  required: number;
  /** Only transfers of at least this amount need approval. Default: every transfer. */
  minAmount?: string;
  /** A pending request older than this fails as expired. Default: never. */
  expiresInMs?: number;
}

export interface TransferApproval {
  approver: string;
  decision: "approved" | "rejected";
  at: number;
  reason?: string;
}

export interface TransferApprovalState {
  status: "pending" | "approved" | "rejected" | "expired";
  required: number;
  requestedBy?: string;
  requestedAt: number;
  expiresAt?: number;
  approvals: TransferApproval[];
}

export type ApprovalErrorReason =
  | "not_found"
  | "not_awaiting_approval"
  | "self_approval"
  | "duplicate_approver"
  | "expired"
  | "busy";

export class ApprovalError extends Error {
  constructor(
    readonly reason: ApprovalErrorReason,
    readonly idempotencyKey: string,
    readonly record?: TransferRecord,
  ) {
    super(`Cannot decide approval for ${idempotencyKey}: ${reason}`);
    this.name = new.target.name;
  }
}

/** Thrown by execute when the transfer is held for approval. Retry the same key once approved. */
export class TransferAwaitingApprovalError extends Error {
  constructor(readonly record: TransferRecord) {
    super(
      `Transfer ${record.idempotencyKey} is awaiting approval (${approvedCount(record)} of ${record.approval?.required ?? 0})`,
    );
    this.name = new.target.name;
  }
}

export interface ApprovalDecisionInput {
  approver: string;
  reason?: string;
  now?: number;
}

const units = (amount: string) => parseUsdcAmount(amount, 18);

/** Identities match ignoring surrounding whitespace and letter case. */
const identityKey = (value: string) => value.trim().toLowerCase();

function approvedCount(record: TransferRecord): number {
  return (record.approval?.approvals ?? []).filter(
    (entry) => entry.decision === "approved",
  ).length;
}

export function assertApprovalRequirement(
  requirement: ApprovalRequirement,
): void {
  if (!Number.isSafeInteger(requirement.required) || requirement.required < 1) {
    throw new RangeError("approval.required must be a positive integer");
  }
  if (
    requirement.expiresInMs !== undefined &&
    (!Number.isSafeInteger(requirement.expiresInMs) ||
      requirement.expiresInMs <= 0)
  ) {
    throw new RangeError("approval.expiresInMs must be a positive integer");
  }
  if (requirement.minAmount !== undefined) {
    units(requirement.minAmount);
  }
}

export function needsApproval(
  requirement: ApprovalRequirement,
  amount: string,
): boolean {
  return (
    requirement.minAmount === undefined ||
    units(amount) >= units(requirement.minAmount)
  );
}

/** Moves a planned record to awaiting_approval. The caller persists it. */
export function requestApproval(
  record: TransferRecord,
  requirement: ApprovalRequirement,
  requestedBy: string | undefined,
  now = Date.now(),
): void {
  record.phase = transition(record.phase, { type: "APPROVAL_REQUESTED" });
  record.approval = {
    status: "pending",
    required: requirement.required,
    ...(requestedBy === undefined ? {} : { requestedBy }),
    requestedAt: now,
    ...(requirement.expiresInMs === undefined
      ? {}
      : { expiresAt: now + requirement.expiresInMs }),
    approvals: [],
  };
  record.updatedAt = now;
}

export function isApprovalExpired(
  record: TransferRecord,
  now: number,
): boolean {
  const expiresAt = record.approval?.expiresAt;
  return expiresAt !== undefined && now >= expiresAt;
}

/** Fails a pending request as expired. The caller persists it. */
export function expireApprovalRequest(
  record: TransferRecord,
  now: number,
): void {
  record.phase = transition(record.phase, { type: "APPROVAL_EXPIRED" });
  if (record.approval) {
    record.approval.status = "expired";
  }
  record.error = "Approval request expired";
  record.updatedAt = now;
}

// The transfer's own lease serializes deciders with each other and with execute.
async function withRecordLease(
  store: TransferStore,
  idempotencyKey: string,
  fn: (record: TransferRecord) => Promise<TransferRecord>,
): Promise<TransferRecord> {
  const owner = randomUUID();
  const claim = await store.claim(idempotencyKey, owner, 30_000);
  if (claim.status === "busy") {
    throw new ApprovalError("busy", idempotencyKey, claim.record);
  }
  try {
    const record = claim.record ?? (await store.get(idempotencyKey));
    if (!record) {
      throw new ApprovalError("not_found", idempotencyKey);
    }
    return await fn(record);
  } finally {
    await store.release(idempotencyKey, owner).catch(() => undefined);
  }
}

async function decide(
  store: TransferStore,
  idempotencyKey: string,
  input: ApprovalDecisionInput,
  decision: TransferApproval["decision"],
): Promise<TransferRecord> {
  const approver = input.approver.trim();
  if (approver === "") {
    throw new RangeError("approver must be a non-empty string");
  }
  return withRecordLease(store, idempotencyKey, async (record) => {
    const now = input.now ?? Date.now();
    const state = record.approval;
    if (record.phase !== "awaiting_approval" || !state) {
      throw new ApprovalError("not_awaiting_approval", idempotencyKey, record);
    }
    if (isApprovalExpired(record, now)) {
      expireApprovalRequest(record, now);
      await store.put(record);
      throw new ApprovalError("expired", idempotencyKey, record);
    }
    // The requester may withdraw their own request, but never approve it.
    const approverKey = identityKey(approver);
    if (
      decision === "approved" &&
      state.requestedBy !== undefined &&
      approverKey === identityKey(state.requestedBy)
    ) {
      throw new ApprovalError("self_approval", idempotencyKey, record);
    }
    if (
      state.approvals.some(
        (entry) => identityKey(entry.approver) === approverKey,
      )
    ) {
      throw new ApprovalError("duplicate_approver", idempotencyKey, record);
    }
    state.approvals.push({
      approver,
      decision,
      at: now,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
    });
    if (decision === "rejected") {
      record.phase = transition(record.phase, { type: "APPROVAL_REJECTED" });
      state.status = "rejected";
      record.error = `Rejected by ${approver}${input.reason ? `: ${input.reason}` : ""}`;
    } else if (approvedCount(record) >= state.required) {
      record.phase = transition(record.phase, { type: "APPROVAL_GRANTED" });
      state.status = "approved";
    }
    record.updatedAt = now;
    await store.put(record);
    return record;
  });
}

/** Records one approval. The record moves to planned once enough distinct approvers agree. */
export function approveTransfer(
  store: TransferStore,
  idempotencyKey: string,
  input: ApprovalDecisionInput,
): Promise<TransferRecord> {
  return decide(store, idempotencyKey, input, "approved");
}

/** Rejects the request. One rejection fails the transfer. */
export function rejectTransfer(
  store: TransferStore,
  idempotencyKey: string,
  input: ApprovalDecisionInput,
): Promise<TransferRecord> {
  return decide(store, idempotencyKey, input, "rejected");
}

export async function listPendingApprovals(
  store: TransferStore,
): Promise<TransferRecord[]> {
  const pending: TransferRecord[] = [];
  let cursor: string | undefined;
  do {
    const page = await queryTransferStore(
      store,
      { phase: "awaiting_approval" },
      { limit: 200, ...(cursor === undefined ? {} : { cursor }) },
    );
    pending.push(...page.transfers);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return pending;
}

/**
 * Fails every pending request past its expiry and returns the keys it expired. Meant for
 * a periodic sweeper. A record another process holds is skipped until the next run.
 */
export async function expireApprovals(
  store: TransferStore,
  now = Date.now(),
): Promise<string[]> {
  const expired: string[] = [];
  for (const candidate of await listPendingApprovals(store)) {
    if (!isApprovalExpired(candidate, now)) {
      continue;
    }
    try {
      await withRecordLease(store, candidate.idempotencyKey, async (record) => {
        if (
          record.phase === "awaiting_approval" &&
          isApprovalExpired(record, now)
        ) {
          expireApprovalRequest(record, now);
          await store.put(record);
          expired.push(record.idempotencyKey);
        }
        return record;
      });
    } catch (err) {
      if (!(err instanceof ApprovalError && err.reason === "busy")) {
        throw err;
      }
    }
  }
  return expired;
}
