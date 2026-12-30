import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { SettlementLogger, SettlementMetrics } from "../observability.js";
import type { TransferRecord, TransferStore } from "./contracts.js";

const MS_PER_DAY = 86_400_000;
const PRUNE_LEASE_MS = 30_000;

export interface ArchiveSink {
  write(records: readonly TransferRecord[]): Promise<void>;
}

export interface PrunePolicy {
  /** Delete terminal records whose updatedAt is older than this many days. */
  olderThanDays: number;
  /** Optional archive sink that must succeed before records are deleted. */
  archive?: ArchiveSink;
  /** When true, computes eligible records without archiving or deleting. */
  dryRun?: boolean;
  /** Reference timestamp in ms (default: Date.now()). */
  now?: number;
  /** Optional metrics sink. */
  metrics?: SettlementMetrics;
  /** Optional structured logger. */
  logger?: SettlementLogger;
}

export interface PruneSummary {
  scanned: number;
  eligible: number;
  archived: number;
  deleted: number;
  skippedNonTerminal: number;
  skippedTooNew: number;
  skippedLeased: number;
  dryRun: boolean;
  cutoffTimestamp: number;
}

export interface ImportArchiveSummary {
  imported: number;
  skipped: number;
}

export function createFunctionArchiveSink(
  fn: (records: readonly TransferRecord[]) => Promise<void> | void,
): ArchiveSink {
  return {
    async write(records) {
      await fn(records);
    },
  };
}

export function createDirectoryArchiveSink(directory: string): ArchiveSink {
  if (!directory || directory.trim() === "") {
    throw new RangeError("Archive directory must not be empty");
  }
  return {
    async write(records) {
      if (records.length === 0) {
        return;
      }
      await mkdir(directory, { recursive: true });
      const byDay = new Map<string, string[]>();
      for (const record of records) {
        const day = new Date(record.updatedAt).toISOString().slice(0, 10);
        const lines = byDay.get(day) ?? [];
        lines.push(JSON.stringify(record));
        byDay.set(day, lines);
      }
      for (const [day, lines] of byDay.entries()) {
        const filePath = join(directory, `transfers-${day}.ndjson`);
        await appendFile(filePath, `${lines.join("\n")}\n`, "utf8");
      }
    },
  };
}

export async function importArchivedTransfers(
  store: TransferStore,
  archivePath: string,
): Promise<ImportArchiveSummary> {
  const info = await stat(archivePath);
  const files: string[] = [];
  if (info.isDirectory()) {
    const entries = await readdir(archivePath);
    for (const entry of entries.sort()) {
      if (entry.endsWith(".ndjson")) {
        files.push(join(archivePath, entry));
      }
    }
  } else {
    files.push(archivePath);
  }

  let imported = 0;
  let skipped = 0;
  for (const file of files) {
    const raw = await readFile(file, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      const record = JSON.parse(trimmed) as TransferRecord;
      const created = await store.create(record);
      if (created) {
        imported += 1;
      } else {
        skipped += 1;
      }
    }
  }

  return { imported, skipped };
}

export async function pruneTransfers(
  store: TransferStore,
  policy: PrunePolicy,
): Promise<PruneSummary> {
  if (!Number.isFinite(policy.olderThanDays) || policy.olderThanDays < 0) {
    throw new RangeError("olderThanDays must be a non-negative finite number");
  }

  const now = policy.now ?? Date.now();
  const dryRun = policy.dryRun ?? false;
  const cutoffTimestamp = now - policy.olderThanDays * MS_PER_DAY;
  const owner = `prune-${randomUUID()}`;

  const all = await store.list();
  let skippedNonTerminal = 0;
  let skippedTooNew = 0;
  let skippedLeased = 0;
  const claimedRecords: TransferRecord[] = [];

  try {
    for (const record of all) {
      if (record.phase !== "minted" && record.phase !== "failed") {
        skippedNonTerminal += 1;
        continue;
      }
      if (record.updatedAt > cutoffTimestamp) {
        skippedTooNew += 1;
        continue;
      }

      const claim = await store.claim(
        record.idempotencyKey,
        owner,
        PRUNE_LEASE_MS,
      );
      if (claim.status === "busy") {
        skippedLeased += 1;
        continue;
      }
      claimedRecords.push(claim.record ?? record);
    }

    let archived = 0;
    let deleted = 0;

    if (!dryRun && claimedRecords.length > 0) {
      if (policy.archive) {
        await policy.archive.write(claimedRecords);
        archived = claimedRecords.length;
      }
      for (const record of claimedRecords) {
        await store.delete(record.idempotencyKey);
        deleted += 1;
      }
    }

    const summary: PruneSummary = {
      scanned: all.length,
      eligible: claimedRecords.length,
      archived,
      deleted,
      skippedNonTerminal,
      skippedTooNew,
      skippedLeased,
      dryRun,
      cutoffTimestamp,
    };

    if (archived > 0) {
      policy.metrics?.counter("parabola_transfers_archived_total", archived);
    }
    if (deleted > 0) {
      policy.metrics?.counter("parabola_transfers_pruned_total", deleted);
    }
    policy.logger?.log({
      level: "info",
      event: "transfers.pruned",
      timestamp: now,
      fields: { ...summary },
    });

    return summary;
  } finally {
    for (const record of claimedRecords) {
      await store.release(record.idempotencyKey, owner).catch(() => undefined);
    }
  }
}
