import { toCsv } from "./csv.js";
import type { PayoutBatch } from "./types.js";

export const REPORT_COLUMNS = [
  "rowNumber",
  "idempotencyKey",
  "from",
  "to",
  "amount",
  "recipient",
  "speed",
  "network",
  "status",
  "burnTxHash",
  "mintTxHash",
  "fee",
  "error",
] as const;

/**
 * Renders the batch as a CSV result report. Every cell is read straight from
 * the stored row record, so the report and the store cannot drift apart.
 */
export function renderPayoutReport(batch: PayoutBatch): string {
  const rows: string[][] = [[...REPORT_COLUMNS]];
  for (const row of batch.rows) {
    rows.push([
      String(row.rowNumber),
      row.idempotencyKey,
      row.from,
      row.to,
      row.amount,
      row.recipient,
      row.speed,
      row.network,
      row.status,
      row.burnTxHash ?? "",
      row.mintTxHash ?? "",
      row.fee ?? "",
      row.error ?? "",
    ]);
  }
  return toCsv(rows);
}
