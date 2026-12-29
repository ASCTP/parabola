import { randomUUID } from "node:crypto";
import type { TransferPhase } from "../kernel/state.js";
import {
  runInSpan,
  type SettlementMetrics,
  type SettlementTracer,
  type SpanAttributes,
} from "../observability.js";
import type { TransferWebhookEvent } from "../webhooks/contracts.js";
import { transferWebhookEvent } from "../webhooks/transfer-event.js";
import type { TransferRecord, TransferStore } from "./contracts.js";
import {
  InvalidIdempotencyKeyError,
  TransferConflictError,
  TransferNotFoundError,
} from "./errors.js";
import { appendTimelineEntry } from "./timeline.js";

// A transfer awaiting approval waits for a person, so the timer does not flag it as stuck.
export type StuckPhase = Exclude<
  TransferPhase,
  "minted" | "failed" | "awaiting_approval"
>;

export type StuckThresholds = Partial<Record<StuckPhase, number>>;

export type StuckReason =
  | "no_lease_no_progress"
  | "repeated_failures"
  | "quarantined";

export const DEFAULT_STUCK_THRESHOLDS: Readonly<Record<StuckPhase, number>> = {
  planned: 5 * 60_000,
  burning: 10 * 60_000,
  burned: 15 * 60_000,
  attesting: 30 * 60_000,
  attested: 15 * 60_000,
  minting: 10 * 60_000,
  pending: 30 * 60_000,
  recoverable: 60 * 60_000,
};

export const DEFAULT_MAX_PHASE_ATTEMPTS = 5;

const DEFAULT_UNQUARANTINE_LEASE_MS = 60_000;
const PROBE_LEASE_MS = 1_000;

export interface StuckTransfer {
  record: TransferRecord;
  reason: StuckReason;
  ageMs: number;
  thresholdMs: number;
  attempts: number;
  lastError?: string;
}

export interface FindStuckTransfersOptions {
  thresholds?: StuckThresholds;
  maxPhaseAttempts?: number;
  metrics?: SettlementMetrics;
  onEvent?: (event: TransferWebhookEvent) => void | Promise<void>;
}

export interface RecordPhaseFailureOptions {
  phase?: TransferPhase;
  maxPhaseAttempts?: number;
  now?: number;
  metrics?: SettlementMetrics;
  onEvent?: (event: TransferWebhookEvent) => void | Promise<void>;
  tracer?: SettlementTracer;
}

export interface RecordPhaseFailureOutcome {
  record: TransferRecord;
  attempts: number;
  quarantined: boolean;
  transitionedToQuarantined: boolean;
}

export interface UnquarantineTransferOptions {
  owner?: string;
  leaseMs?: number;
  now?: number;
  tracer?: SettlementTracer;
}

export interface UnquarantineTransferOutcome {
  record: TransferRecord;
  cleared: boolean;
}

function isStuckPhase(phase: TransferPhase): phase is StuckPhase {
  return phase !== "minted" && phase !== "failed";
}

function assertPositiveFinite(value: number, label: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive finite number`);
  }
  return value;
}

function assertValidMaxAttempts(value: number): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError("maxPhaseAttempts must be a positive integer");
  }
  return value;
}

export function resolveStuckThresholds(
  overrides?: StuckThresholds,
): Record<StuckPhase, number> {
  const resolved: Record<StuckPhase, number> = { ...DEFAULT_STUCK_THRESHOLDS };
  if (!overrides) {
    return resolved;
  }
  for (const [phase, threshold] of Object.entries(overrides)) {
    if (threshold === undefined) {
      continue;
    }
    if (!isStuckPhase(phase as TransferPhase)) {
      throw new RangeError(`Unsupported stuck threshold phase: ${phase}`);
    }
    resolved[phase as StuckPhase] = assertPositiveFinite(
      threshold,
      `Threshold for phase ${phase}`,
    );
  }
  return resolved;
}

function isFindOptions(
  value: StuckThresholds | FindStuckTransfersOptions | undefined,
): value is FindStuckTransfersOptions {
  if (!value) {
    return false;
  }
  return (
    "thresholds" in value ||
    "maxPhaseAttempts" in value ||
    "metrics" in value ||
    "onEvent" in value
  );
}

function errorToMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function quarantineSpanAttributes(
  record: TransferRecord,
  extra?: SpanAttributes,
): SpanAttributes {
  const attributes: SpanAttributes = {
    "parabola.route": `${record.from}->${record.to}`,
    "parabola.from": record.from,
    "parabola.to": record.to,
    "parabola.network": record.network,
    "parabola.idempotency_key": record.idempotencyKey,
  };
  if (extra) {
    Object.assign(attributes, extra);
  }
  return attributes;
}

export function applyPhaseFailure(
  record: TransferRecord,
  error: unknown,
  options: {
    phase?: TransferPhase;
    maxPhaseAttempts?: number;
    now?: number;
  } = {},
): { attempts: number; transitionedToQuarantined: boolean } {
  const phase = options.phase ?? record.phase;
  const maxPhaseAttempts = assertValidMaxAttempts(
    options.maxPhaseAttempts ?? DEFAULT_MAX_PHASE_ATTEMPTS,
  );
  const now = options.now ?? Date.now();
  const message = errorToMessage(error);

  const attemptsMap: Partial<Record<TransferPhase, number>> = {
    ...record.phaseAttempts,
  };
  const attempts = (attemptsMap[phase] ?? 0) + 1;
  attemptsMap[phase] = attempts;
  record.phaseAttempts = attemptsMap;

  const lastErrorsMap: Partial<Record<TransferPhase, string>> = {
    ...record.phaseLastErrors,
  };
  lastErrorsMap[phase] = message;
  record.phaseLastErrors = lastErrorsMap;
  record.error = message;
  record.updatedAt = now;

  let transitionedToQuarantined = false;
  if (attempts >= maxPhaseAttempts && record.quarantined !== true) {
    record.quarantined = true;
    record.quarantinedAt = now;
    record.quarantineReason = `Exceeded ${maxPhaseAttempts} failed attempts in phase ${phase}: ${message}`;
    appendTimelineEntry(record, {
      to: record.phase,
      timestamp: now,
      source: "quarantine",
      note: record.quarantineReason,
    });
    transitionedToQuarantined = true;
  }

  return { attempts, transitionedToQuarantined };
}

export async function emitQuarantineTransition(
  record: TransferRecord,
  phase: TransferPhase,
  now: number,
  metrics?: SettlementMetrics,
  onEvent?: (event: TransferWebhookEvent) => void | Promise<void>,
  tracer?: SettlementTracer,
): Promise<void> {
  await runInSpan(
    tracer,
    "parabola.transfer.quarantine",
    quarantineSpanAttributes(record, {
      "parabola.phase": phase,
      "parabola.attempts": record.phaseAttempts?.[phase] ?? 0,
    }),
    record.traceContext,
    async () => {
      metrics?.counter("parabola_transfer_quarantined_total", 1, { phase });
      if (onEvent) {
        await onEvent(
          transferWebhookEvent(record, {
            type: "transfer.quarantined",
            createdAt: now,
          }),
        );
      }
    },
  );
}

export async function recordPhaseFailure(
  store: TransferStore,
  idempotencyKey: string,
  error: unknown,
  options: RecordPhaseFailureOptions = {},
): Promise<RecordPhaseFailureOutcome> {
  const trimmedKey = idempotencyKey.trim();
  if (!trimmedKey) {
    throw new InvalidIdempotencyKeyError();
  }
  const now = options.now ?? Date.now();
  const record = await store.get(trimmedKey);
  if (!record) {
    throw new TransferNotFoundError(trimmedKey);
  }

  const phase = options.phase ?? record.phase;
  const { attempts, transitionedToQuarantined } = applyPhaseFailure(
    record,
    error,
    {
      phase,
      maxPhaseAttempts: options.maxPhaseAttempts,
      now,
    },
  );

  await store.put(record);

  if (transitionedToQuarantined) {
    await emitQuarantineTransition(
      record,
      phase,
      now,
      options.metrics,
      options.onEvent,
      options.tracer,
    );
  }

  return {
    record,
    attempts,
    quarantined: record.quarantined === true,
    transitionedToQuarantined,
  };
}

export async function findStuckTransfers(
  store: TransferStore,
  now: number = Date.now(),
  thresholdsOrOptions?: StuckThresholds | FindStuckTransfersOptions,
): Promise<StuckTransfer[]> {
  if (!Number.isFinite(now)) {
    throw new RangeError("now must be a finite timestamp");
  }

  const options: FindStuckTransfersOptions = isFindOptions(thresholdsOrOptions)
    ? thresholdsOrOptions
    : { thresholds: thresholdsOrOptions };
  const thresholds = resolveStuckThresholds(options.thresholds);
  const maxPhaseAttempts = assertValidMaxAttempts(
    options.maxPhaseAttempts ?? DEFAULT_MAX_PHASE_ATTEMPTS,
  );

  const records = await store.list();
  const stuck: StuckTransfer[] = [];

  for (const record of records) {
    if (!isStuckPhase(record.phase)) {
      continue;
    }

    const thresholdMs = thresholds[record.phase];
    const ageMs = Math.max(0, now - record.updatedAt);
    const attempts = record.phaseAttempts?.[record.phase] ?? 0;

    let reason: StuckReason | undefined;
    if (record.quarantined === true) {
      reason = "quarantined";
    } else if (attempts >= maxPhaseAttempts) {
      reason = "repeated_failures";
    } else if (ageMs >= thresholdMs) {
      reason = "no_lease_no_progress";
    }

    if (reason === undefined) {
      continue;
    }

    const probeOwner = `stuck-probe-${randomUUID()}`;
    const claim = await store.claim(
      record.idempotencyKey,
      probeOwner,
      PROBE_LEASE_MS,
    );
    if (claim.status === "busy") {
      continue;
    }

    let current = claim.record ?? record;
    try {
      const shouldNotify =
        current.stuckNotifiedAt === undefined &&
        (options.metrics !== undefined || options.onEvent !== undefined);

      if (shouldNotify) {
        current = {
          ...current,
          stuckNotifiedAt: now,
        };
        await store.put(current);
        options.metrics?.counter("parabola_transfer_stuck_total", 1, {
          phase: current.phase,
          reason,
        });
        if (options.onEvent) {
          await options.onEvent(
            transferWebhookEvent(current, {
              type: "transfer.stuck",
              createdAt: now,
            }),
          );
        }
      }
    } finally {
      await store
        .release(record.idempotencyKey, probeOwner)
        .catch(() => undefined);
    }

    const lastError = current.phaseLastErrors?.[current.phase] ?? current.error;
    stuck.push({
      record: current,
      reason,
      ageMs,
      thresholdMs,
      attempts,
      ...(lastError !== undefined ? { lastError } : {}),
    });
  }

  return stuck;
}

export async function unquarantineTransfer(
  store: TransferStore,
  idempotencyKey: string,
  options: UnquarantineTransferOptions = {},
): Promise<UnquarantineTransferOutcome> {
  const trimmedKey = idempotencyKey.trim();
  if (!trimmedKey) {
    throw new InvalidIdempotencyKeyError();
  }

  const owner = options.owner ?? randomUUID();
  const leaseMs = options.leaseMs ?? DEFAULT_UNQUARANTINE_LEASE_MS;
  const now = options.now ?? Date.now();

  const claim = await store.claim(trimmedKey, owner, leaseMs);
  if (claim.status === "busy") {
    const busyRecord = claim.record ?? (await store.get(trimmedKey));
    if (!busyRecord) {
      throw new TransferNotFoundError(trimmedKey);
    }
    throw new TransferConflictError("in_progress", busyRecord);
  }

  try {
    const record = claim.record;
    if (!record) {
      throw new TransferNotFoundError(trimmedKey);
    }

    const wasQuarantined = record.quarantined === true;
    delete record.quarantined;
    delete record.quarantinedAt;
    delete record.quarantineReason;
    delete record.stuckNotifiedAt;

    if (record.phaseAttempts) {
      const nextAttempts = { ...record.phaseAttempts };
      nextAttempts[record.phase] = 0;
      record.phaseAttempts = nextAttempts;
    }
    if (record.phaseLastErrors && record.phase in record.phaseLastErrors) {
      const nextErrors = { ...record.phaseLastErrors };
      delete nextErrors[record.phase];
      record.phaseLastErrors = nextErrors;
    }

    if (wasQuarantined) {
      record.updatedAt = now;
      appendTimelineEntry(record, {
        to: record.phase,
        timestamp: now,
        source: "quarantine",
        note: "Quarantine cleared",
      });
      await runInSpan(
        options.tracer,
        "parabola.transfer.unquarantine",
        quarantineSpanAttributes(record, { "parabola.phase": record.phase }),
        record.traceContext,
        async () => {
          await store.put(record);
        },
      );
    }

    return { record, cleared: wasQuarantined };
  } finally {
    await store.release(trimmedKey, owner).catch(() => undefined);
  }
}
