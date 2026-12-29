import type { TransferResult } from "../types.js";
import {
  TRANSFER_RECORD_SCHEMA_VERSION,
  type TransferDurationQuery,
  type TransferListQuery,
  type TransferRecord,
} from "./contracts.js";
import { validateTransferMetadata, validateTransferTags } from "./metadata.js";

const DEFAULT_DURATION_LIMIT = 100;

/**
 * Upgrade a stored record to the current schema. Legacy plain JSON records have no
 * schemaVersion, metadata, or tags; upgrading only adds the schema version and preserves
 * any caller metadata already present. Safe to call repeatedly.
 */
export function migrateTransferRecord(record: TransferRecord): TransferRecord {
  if (record.schemaVersion === TRANSFER_RECORD_SCHEMA_VERSION) {
    return record;
  }
  return {
    ...record,
    schemaVersion: TRANSFER_RECORD_SCHEMA_VERSION,
  };
}

export function matchesTransferQuery(
  record: TransferRecord,
  query: TransferListQuery,
): boolean {
  if (query.metadata !== undefined) {
    const metadata = validateTransferMetadata(query.metadata);
    for (const [key, value] of Object.entries(metadata ?? {})) {
      if (record.metadata?.[key] !== value) {
        return false;
      }
    }
  }
  if (query.tags !== undefined) {
    const tags = validateTransferTags(query.tags) ?? [];
    if (tags.length > 0) {
      const recordTags = new Set(record.tags ?? []);
      if (!tags.every((tag) => recordTags.has(tag))) {
        return false;
      }
    }
  }
  if (query.search !== undefined && query.search.trim() !== "") {
    if (query.search.length > 256) {
      throw new RangeError("search must be at most 256 characters");
    }
    const needle = query.search.trim().toLowerCase();
    const haystack = [
      record.idempotencyKey,
      record.phase,
      record.from,
      record.to,
      record.amount,
      record.recipient,
      record.sourceAddress,
      record.burnTxHash,
      record.attestationHash,
      record.mintTxHash,
      record.error,
      ...Object.entries(record.metadata ?? {}).flat(),
      ...(record.tags ?? []),
    ]
      .filter((value): value is string => value !== undefined)
      .join("\n")
      .toLowerCase();
    if (!haystack.includes(needle)) {
      return false;
    }
  }
  return true;
}

export function parseTransferListQuery(
  params: URLSearchParams,
): TransferListQuery {
  const metadataEntries: Record<string, string> = {};
  const tags: string[] = [];
  for (const [name, value] of params) {
    if (name.startsWith("metadata.")) {
      metadataEntries[name.slice("metadata.".length)] = value;
    } else if (name === "tag") {
      tags.push(value);
    }
  }
  const query: TransferListQuery = {};
  if (Object.keys(metadataEntries).length > 0) {
    validateTransferMetadata(metadataEntries);
    query.metadata = metadataEntries;
  }
  if (tags.length > 0) {
    validateTransferTags(tags);
    query.tags = tags;
  }
  const search = params.get("q");
  if (search !== null && search.trim() !== "") {
    query.search = search;
  }
  return query;
}

export function resultFromRecord(
  record: TransferRecord,
): TransferResult | undefined {
  if (record.result) {
    return record.result;
  }
  if (
    record.burnTxHash === undefined ||
    (record.phase !== "minted" && record.phase !== "pending")
  ) {
    return undefined;
  }
  return {
    status: record.phase === "minted" ? "success" : "pending",
    transferMode: record.transferMode ?? "standard",
    burnTxHash: record.burnTxHash,
    attestationHash: record.attestationHash ?? "",
    mintTxHash: record.mintTxHash ?? "",
    fee: record.fee ?? "0",
    durationMs:
      record.durationMs ?? Math.max(0, record.updatedAt - record.createdAt),
    ...(record.costs ? { costs: record.costs } : {}),
  };
}

/**
 * Extracts recent completion durations in milliseconds (newest first) from a
 * collection of transfer records matching the requested route, network, and speed.
 */
export function extractRecentDurations(
  records: readonly TransferRecord[],
  query: TransferDurationQuery,
): number[] {
  const limit = query.limit ?? DEFAULT_DURATION_LIMIT;
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new RangeError("Duration query limit must be a positive integer");
  }

  return [...records]
    .filter((record) => {
      if (record.phase !== "minted") {
        return false;
      }
      if (
        record.from !== query.from ||
        record.to !== query.to ||
        record.network !== query.network
      ) {
        return false;
      }
      const mode =
        record.transferMode ?? record.result?.transferMode ?? "standard";
      if (mode !== query.speed) {
        return false;
      }
      const durationMs = record.durationMs ?? record.result?.durationMs;
      return (
        typeof durationMs === "number" &&
        Number.isFinite(durationMs) &&
        durationMs >= 0
      );
    })
    .sort(
      (a, b) =>
        b.updatedAt - a.updatedAt ||
        b.createdAt - a.createdAt ||
        b.idempotencyKey.localeCompare(a.idempotencyKey),
    )
    .slice(0, limit)
    .map(
      (record) => record.durationMs ?? (record.result?.durationMs as number),
    );
}
