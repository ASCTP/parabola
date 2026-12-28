import { randomUUID } from "node:crypto";
import { isAcceptedTransition, type TransferPhase } from "../kernel/state.js";
import {
  TRANSFER_RECORD_SCHEMA_VERSION,
  type TransferRecord,
  type TransferStore,
  type TransferTimelineEntry,
  type TransferTimelineEvidence,
  type TransferTimelineSource,
} from "./contracts.js";

export { TRANSFER_RECORD_SCHEMA_VERSION } from "./contracts.js";
export const DEFAULT_MAX_TIMELINE_ENTRIES = 50;
const DEFAULT_MIGRATION_LEASE_MS = 60_000;

export interface AppendTimelineOptions {
  from?: TransferPhase;
  to: TransferPhase;
  source: TransferTimelineSource;
  timestamp?: number;
  evidence?: TransferTimelineEvidence;
  note?: string;
  maxEntries?: number;
}

export interface CompactTimelineEntry {
  from?: TransferPhase;
  to: TransferPhase;
  timestamp: number;
  source: TransferTimelineSource;
  evidenceRef?: string;
  note?: string;
}

export interface MigrateTransferStoreOptions {
  owner?: string;
  leaseMs?: number;
}

export interface MigrateTransferStoreResult {
  total: number;
  migrated: number;
  skipped: number;
}

function cleanEvidence(
  evidence: TransferTimelineEvidence | undefined,
): TransferTimelineEvidence | undefined {
  if (!evidence) {
    return undefined;
  }
  const cleaned: TransferTimelineEvidence = {};
  if (evidence.burnTxHash) {
    cleaned.burnTxHash = evidence.burnTxHash;
  }
  if (evidence.attestationHash) {
    cleaned.attestationHash = evidence.attestationHash;
  }
  if (evidence.mintTxHash) {
    cleaned.mintTxHash = evidence.mintTxHash;
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

function primaryEvidenceRef(
  phase: TransferPhase,
  evidence: TransferTimelineEvidence | undefined,
): string | undefined {
  switch (phase) {
    case "minting":
    case "minted":
      return evidence?.mintTxHash;
    case "attesting":
    case "attested":
      return evidence?.attestationHash;
    default:
      return evidence?.burnTxHash;
  }
}

function formatTruncationNote(
  maxEntries: number,
  omittedCount: number,
): string {
  return `Timeline truncated to the latest ${maxEntries} entries (${omittedCount} earlier transition(s) omitted)`;
}

export function appendTimelineEntry(
  record: TransferRecord,
  options: AppendTimelineOptions,
): TransferTimelineEntry {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_TIMELINE_ENTRIES;
  if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
    throw new RangeError("maxEntries must be a positive integer");
  }

  const evidence = cleanEvidence(options.evidence);
  const entry: TransferTimelineEntry = {
    to: options.to,
    timestamp: options.timestamp ?? Date.now(),
    source: options.source,
  };
  if (options.from !== undefined) {
    entry.from = options.from;
  }
  if (evidence !== undefined) {
    entry.evidence = evidence;
  }
  if (options.note !== undefined && options.note !== "") {
    entry.note = options.note;
  }

  record.schemaVersion = TRANSFER_RECORD_SCHEMA_VERSION;
  const timeline = record.timeline ? [...record.timeline, entry] : [entry];
  if (timeline.length > maxEntries) {
    const droppedNow = timeline.length - maxEntries;
    const omittedCount = (record.timelineOmittedCount ?? 0) + droppedNow;
    record.timeline = timeline.slice(-maxEntries);
    record.timelineTruncated = true;
    record.timelineOmittedCount = omittedCount;
    record.timelineTruncationNote = formatTruncationNote(
      maxEntries,
      omittedCount,
    );
  } else {
    record.timeline = timeline;
  }

  return entry;
}

/**
 * Appends an entry only when the state machine accepts the `from` to `to`
 * edge. Self-transitions and edges the machine does not define are skipped,
 * so the timeline never records a phase change that could not have occurred.
 */
export function appendTransitionEntry(
  record: TransferRecord,
  options: AppendTimelineOptions & { from: TransferPhase },
): TransferTimelineEntry | undefined {
  if (
    options.from === options.to ||
    !isAcceptedTransition(options.from, options.to)
  ) {
    return undefined;
  }
  return appendTimelineEntry(record, options);
}

/** Throws a RangeError unless `maxEntries` is undefined or a positive integer. */
export function assertTimelineLimit(maxEntries: number | undefined): void {
  if (
    maxEntries !== undefined &&
    (!Number.isInteger(maxEntries) || maxEntries <= 0)
  ) {
    throw new RangeError("maxTimelineEntries must be a positive integer");
  }
}

export function compactTimeline(
  entries: readonly TransferTimelineEntry[] | undefined,
  maxEntries?: number,
): CompactTimelineEntry[] {
  assertTimelineLimit(maxEntries);
  if (!entries || entries.length === 0) {
    return [];
  }
  const slice = maxEntries !== undefined ? entries.slice(-maxEntries) : entries;
  return slice.map((entry) => {
    const compact: CompactTimelineEntry = {
      to: entry.to,
      timestamp: entry.timestamp,
      source: entry.source,
    };
    if (entry.from !== undefined) {
      compact.from = entry.from;
    }
    const ref = primaryEvidenceRef(entry.to, entry.evidence);
    if (ref !== undefined) {
      compact.evidenceRef = ref;
    }
    if (entry.note !== undefined) {
      compact.note = entry.note;
    }
    return compact;
  });
}

export function migrateTransferRecord(record: TransferRecord): TransferRecord {
  const migrated: TransferRecord = {
    ...record,
    schemaVersion: TRANSFER_RECORD_SCHEMA_VERSION,
  };
  if (record.result) {
    migrated.result = { ...record.result };
  }
  if (record.timeline) {
    migrated.timeline = record.timeline.map((entry) => ({
      ...entry,
      evidence: entry.evidence ? { ...entry.evidence } : undefined,
    }));
  }
  return migrated;
}

export async function migrateTransferStore(
  store: TransferStore,
  options: MigrateTransferStoreOptions = {},
): Promise<MigrateTransferStoreResult> {
  const owner = options.owner ?? `migration:${randomUUID()}`;
  const leaseMs = options.leaseMs ?? DEFAULT_MIGRATION_LEASE_MS;
  const records = await store.list();
  let migrated = 0;
  let skipped = 0;

  for (const listed of records) {
    if ((listed.schemaVersion ?? 1) >= TRANSFER_RECORD_SCHEMA_VERSION) {
      continue;
    }
    const claim = await store.claim(listed.idempotencyKey, owner, leaseMs);
    if (claim.status === "busy") {
      skipped += 1;
      continue;
    }
    try {
      const current = claim.record ?? (await store.get(listed.idempotencyKey));
      if (
        !current ||
        (current.schemaVersion ?? 1) >= TRANSFER_RECORD_SCHEMA_VERSION
      ) {
        continue;
      }
      await store.put(migrateTransferRecord(current));
      migrated += 1;
    } finally {
      try {
        await store.release(listed.idempotencyKey, owner);
      } catch {
        // Ignore lease release errors during migration cleanup.
      }
    }
  }

  return { total: records.length, migrated, skipped };
}
