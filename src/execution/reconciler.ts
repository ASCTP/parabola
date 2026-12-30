import {
  type CostReader,
  mergeTransferCosts,
  readNetworkFee,
} from "../costs.js";
import { randomUUID } from "node:crypto";
import type { TransferEventSink } from "../events.js";
import type { TransferResult } from "../types.js";
import type {
  TransferRecord,
  TransferStore,
  TransferTimelineSource,
} from "./contracts.js";
import {
  InvalidIdempotencyKeyError,
  TransferConflictError,
  TransferEvidenceError,
  TransferNotFoundError,
  TransferPersistenceError,
} from "./errors.js";
import { resultFromRecord } from "./record.js";
import { throwIfAborted } from "../utils/abort.js";
import { appendTransitionEntry } from "./timeline.js";
import { type AuditLog, defaultCliActor } from "./audit.js";

const DEFAULT_LEASE_MS = 60_000;

export interface TransferEvidence {
  burnTxHash?: string;
  attestationHash?: string;
  mintTxHash?: string;
  /** Set when on-chain nonce state confirms the mint completed even if the mint tx hash is unknown. */
  alreadyMinted?: boolean;
}

export interface ReconcileTransferOptions {
  idempotencyKey: string;
  evidence: TransferEvidence;
  source?: TransferTimelineSource;
  owner?: string;
  leaseMs?: number;
  auditLog?: AuditLog;
  actor?: string;
  /** Reads the network fee of burn and mint transactions the record has no cost for yet. */
  costs?: CostReader;
  /** Checked once the lease is held and before anything is written. The lease is released. */
  signal?: AbortSignal;
}

export interface ReconcileTransferOutcome {
  record: TransferRecord;
  result?: TransferResult;
  changed: boolean;
}

function normalizedHash(
  idempotencyKey: string,
  field: string,
  value: string | undefined,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || value.trim() === "") {
    throw new TransferEvidenceError(
      idempotencyKey,
      `${field} must be a non-empty string`,
    );
  }
  return value.trim();
}

function normalizeEvidence(
  idempotencyKey: string,
  evidence: TransferEvidence,
): TransferEvidence {
  const burnTxHash = normalizedHash(
    idempotencyKey,
    "burnTxHash",
    evidence.burnTxHash,
  );
  const attestationHash = normalizedHash(
    idempotencyKey,
    "attestationHash",
    evidence.attestationHash,
  );
  const mintTxHash = normalizedHash(
    idempotencyKey,
    "mintTxHash",
    evidence.mintTxHash,
  );
  if (
    burnTxHash === undefined &&
    mintTxHash === undefined &&
    evidence.alreadyMinted !== true
  ) {
    throw new TransferEvidenceError(
      idempotencyKey,
      "a burn or mint transaction hash is required",
    );
  }
  return {
    burnTxHash,
    attestationHash,
    mintTxHash,
    alreadyMinted: evidence.alreadyMinted,
  };
}

function assertMatches(
  idempotencyKey: string,
  field: string,
  current: string | undefined,
  observed: string | undefined,
): void {
  if (current !== undefined && observed !== undefined && current !== observed) {
    throw new TransferEvidenceError(
      idempotencyKey,
      `${field} conflicts with the stored transfer`,
    );
  }
}

export function reconcileRecord(
  record: TransferRecord,
  evidence: TransferEvidence,
  source: TransferTimelineSource,
): boolean {
  if (record.phase === "failed") {
    throw new TransferEvidenceError(
      record.idempotencyKey,
      "failed transfers are terminal",
    );
  }

  assertMatches(
    record.idempotencyKey,
    "burnTxHash",
    record.burnTxHash,
    evidence.burnTxHash,
  );
  assertMatches(
    record.idempotencyKey,
    "attestationHash",
    record.attestationHash,
    evidence.attestationHash,
  );
  assertMatches(
    record.idempotencyKey,
    "mintTxHash",
    record.mintTxHash,
    evidence.mintTxHash,
  );

  if (evidence.mintTxHash !== undefined || evidence.alreadyMinted === true) {
    if (record.burnTxHash === undefined && evidence.burnTxHash === undefined) {
      throw new TransferEvidenceError(
        record.idempotencyKey,
        "mint evidence requires a burn transaction hash",
      );
    }

    const previousPhase = record.phase;
    let changed = false;
    if (record.burnTxHash === undefined && evidence.burnTxHash !== undefined) {
      record.burnTxHash = evidence.burnTxHash;
      changed = true;
    }
    if (
      record.attestationHash === undefined &&
      evidence.attestationHash !== undefined
    ) {
      record.attestationHash = evidence.attestationHash;
      changed = true;
    }
    if (
      evidence.mintTxHash !== undefined &&
      record.mintTxHash !== evidence.mintTxHash
    ) {
      record.mintTxHash = evidence.mintTxHash;
      changed = true;
    }
    if (record.phase !== "minted") {
      record.phase = "minted";
      delete record.stuckNotifiedAt;
      changed = true;
    }
    if (record.error !== undefined) {
      delete record.error;
      changed = true;
    }

    if (changed) {
      const now = Date.now();
      record.updatedAt = now;
      delete record.result;
      record.result = resultFromRecord(record);
      appendTransitionEntry(record, {
        from: previousPhase,
        to: record.phase,
        timestamp: now,
        source,
        evidence,
      });
    }
    return changed;
  }

  if (evidence.burnTxHash === undefined) {
    return false;
  }

  const previousPhase = record.phase;
  let changed = false;
  if (record.burnTxHash === undefined) {
    record.burnTxHash = evidence.burnTxHash;
    changed = true;
  }
  if (
    record.attestationHash === undefined &&
    evidence.attestationHash !== undefined
  ) {
    record.attestationHash = evidence.attestationHash;
    changed = true;
  }

  if (record.phase === "planned" || record.phase === "burning") {
    record.phase = "burned";
    delete record.error;
    delete record.stuckNotifiedAt;
    changed = true;
  }

  if (changed) {
    const now = Date.now();
    record.updatedAt = now;
    delete record.result;
    record.result = resultFromRecord(record);
    appendTransitionEntry(record, {
      from: previousPhase,
      to: record.phase,
      timestamp: now,
      source,
      evidence,
    });
  }
  return changed;
}

async function addMissingNetworkFees(
  record: TransferRecord,
  reader: CostReader,
): Promise<boolean> {
  const steps = [
    { step: "burn" as const, chain: record.from, hash: record.burnTxHash },
    { step: "mint" as const, chain: record.to, hash: record.mintTxHash },
  ];
  let added = false;
  for (const { step, chain, hash } of steps) {
    const known = record.costs?.networkFees.some(
      (fee) => fee.step === step && fee.transactionHash === hash,
    );
    if (hash === undefined || known) {
      continue;
    }
    const fee = await readNetworkFee(reader, {
      step,
      chain,
      transactionHash: hash,
      network: record.network,
    });
    if (fee) {
      record.costs = mergeTransferCosts(record.costs, { networkFees: [fee] });
      added = true;
    }
  }
  if (added) {
    record.updatedAt = Date.now();
  }
  return added;
}

export async function reconcileTransfer(
  store: TransferStore,
  options: ReconcileTransferOptions,
  emit?: TransferEventSink,
): Promise<ReconcileTransferOutcome> {
  const idempotencyKey = options.idempotencyKey.trim();
  if (!idempotencyKey) {
    throw new InvalidIdempotencyKeyError();
  }
  const evidence = normalizeEvidence(idempotencyKey, options.evidence);
  const owner = options.owner ?? randomUUID();
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;

  const claim = await store.claim(idempotencyKey, owner, leaseMs);
  if (claim.status === "busy") {
    const record = claim.record ?? (await store.get(idempotencyKey));
    if (!record) {
      throw new TransferNotFoundError(idempotencyKey);
    }
    throw new TransferConflictError("in_progress", record);
  }

  try {
    const record = claim.record;
    if (!record) {
      throw new TransferNotFoundError(idempotencyKey);
    }
    throwIfAborted(options.signal, record.phase, record.burnTxHash);

    if (record.quarantined === true) {
      return { record, result: resultFromRecord(record), changed: false };
    }

    let changed = reconcileRecord(
      record,
      evidence,
      options.source ?? "reconciler",
    );
    if (options.costs && (await addMissingNetworkFees(record, options.costs))) {
      changed = true;
      delete record.result;
      record.result = resultFromRecord(record);
    }
    if (changed) {
      try {
        await store.put(record);
      } catch (err) {
        throw new TransferPersistenceError(
          "Failed to persist reconciled transfer state",
          record,
          record.result,
          { cause: err },
        );
      }
      await emit?.(record);
    }

    const outcome: ReconcileTransferOutcome = {
      record,
      result: resultFromRecord(record),
      changed,
    };
    if (options.auditLog) {
      await options.auditLog.append({
        action: "transfer.reconcile",
        actor: options.actor ?? defaultCliActor(),
        target: idempotencyKey,
        outcome: "ok",
        details: {
          changed,
          phase: record.phase,
          burnTxHash: evidence.burnTxHash,
          attestationHash: evidence.attestationHash,
          mintTxHash: evidence.mintTxHash,
        },
      });
    }
    return outcome;
  } finally {
    await store.release(idempotencyKey, owner).catch(() => undefined);
  }
}
