import type { TransferPhase } from "../kernel/state.js";
import type {
  TransferRecord,
  TransferStore,
  TransferTimelineEntry,
  TransferTimelineEvidence,
  TransferTimelineSource,
} from "./contracts.js";

export const TRANSFER_RECORD_SCHEMA_VERSION = 2;
export const DEFAULT_MAX_TIMELINE_ENTRIES = 50;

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
  evidence: TransferTimelineEvidence | undefined,
): string | undefined {
  return (
    evidence?.mintTxHash ?? evidence?.attestationHash ?? evidence?.burnTxHash
  );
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
    const previousDropped =
      record.timelineTruncated && record.timelineTruncationNote
        ? Number(
            /\((\d+) earlier/.exec(record.timelineTruncationNote)?.[1] ?? "0",
          )
        : 0;
    const totalDropped = previousDropped + droppedNow;
    record.timeline = timeline.slice(-maxEntries);
    record.timelineTruncated = true;
    record.timelineTruncationNote = `Timeline truncated to the latest ${maxEntries} entries (${totalDropped} earlier transition(s) omitted)`;
  } else {
    record.timeline = timeline;
  }

  return entry;
}

export function compactTimeline(
  entries: readonly TransferTimelineEntry[] | undefined,
  maxEntries?: number,
): CompactTimelineEntry[] {
  if (!entries || entries.length === 0) {
    return [];
  }
  const slice =
    maxEntries !== undefined && maxEntries > 0
      ? entries.slice(-maxEntries)
      : entries;
  return slice.map((entry) => {
    const compact: CompactTimelineEntry = {
      to: entry.to,
      timestamp: entry.timestamp,
      source: entry.source,
    };
    if (entry.from !== undefined) {
      compact.from = entry.from;
    }
    const ref = primaryEvidenceRef(entry.evidence);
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
): Promise<{ total: number; migrated: number }> {
  const records = await store.list();
  let migrated = 0;
  for (const record of records) {
    if ((record.schemaVersion ?? 1) >= TRANSFER_RECORD_SCHEMA_VERSION) {
      continue;
    }
    await store.put(migrateTransferRecord(record));
    migrated += 1;
  }
  return { total: records.length, migrated };
}
