import type { TransferResult } from "../types.js";
import type { TransferDurationQuery, TransferRecord } from "./contracts.js";

const DEFAULT_DURATION_LIMIT = 100;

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
