import type { Writable } from "node:stream";
import type { TransferRecord, TransferStore } from "../execution/contracts.js";

export const SETTLEMENT_EXPORT_SCHEMA_VERSION = "1.0" as const;

export type ExportFormat = "ndjson" | "csv";

export interface SettlementExportRow {
  schemaVersion: typeof SETTLEMENT_EXPORT_SCHEMA_VERSION;
  idempotencyKey: string;
  route: string;
  from: string;
  to: string;
  network: string;
  amount: string;
  fee: string;
  transferMode: string;
  recipient: string;
  sourceAddress: string;
  burnTxHash: string;
  attestationHash: string;
  mintTxHash: string;
  createdAt: string;
  updatedAt: string;
  durationMs: number;
  phase: string;
  error: string;
}

/** Fixed column order for CSV exports (covered by compatibility policy). */
export const SETTLEMENT_EXPORT_COLUMNS = [
  "schemaVersion",
  "idempotencyKey",
  "route",
  "from",
  "to",
  "network",
  "amount",
  "fee",
  "transferMode",
  "recipient",
  "sourceAddress",
  "burnTxHash",
  "attestationHash",
  "mintTxHash",
  "createdAt",
  "updatedAt",
  "durationMs",
  "phase",
  "error",
] as const satisfies readonly (keyof SettlementExportRow)[];

export interface ExportTransfersOptions {
  format: ExportFormat;
  output: Writable;
  /** Inclusive lower bound (epoch ms or ISO string) on `updatedAt`. */
  from?: number | Date | string;
  /** Inclusive upper bound (epoch ms or ISO string) on `updatedAt`. */
  to?: number | Date | string;
}

export interface ExportTransfersResult {
  format: ExportFormat;
  schemaVersion: typeof SETTLEMENT_EXPORT_SCHEMA_VERSION;
  rowCount: number;
}

function toEpochMs(
  value: number | Date | string | undefined,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number") return value;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid timestamp bound: "${String(value)}"`);
  }
  return ms;
}

/** Maps a `TransferRecord` to the versioned analytics export row. */
export function toSettlementExportRow(
  record: TransferRecord,
): SettlementExportRow {
  return {
    schemaVersion: SETTLEMENT_EXPORT_SCHEMA_VERSION,
    idempotencyKey: record.idempotencyKey,
    route: `${record.from}->${record.to}`,
    from: record.from,
    to: record.to,
    network: record.network,
    amount: record.amount,
    fee: record.fee ?? "",
    transferMode: record.transferMode ?? "",
    recipient: record.recipient,
    sourceAddress: record.sourceAddress ?? "",
    burnTxHash: record.burnTxHash ?? "",
    attestationHash: record.attestationHash ?? "",
    mintTxHash: record.mintTxHash ?? "",
    createdAt: new Date(record.createdAt).toISOString(),
    updatedAt: new Date(record.updatedAt).toISOString(),
    durationMs: Math.max(0, record.updatedAt - record.createdAt),
    phase: record.phase,
    error: record.error ?? "",
  };
}

/** Escapes a single CSV field per RFC 4180. */
export function escapeCsvCell(value: string | number): string {
  const str = String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

async function writeChunk(output: Writable, chunk: string): Promise<void> {
  if (output.write(chunk, "utf8")) return;
  await new Promise<void>((resolve, reject) => {
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      output.off("drain", onDrain);
      output.off("error", onError);
    };
    output.once("drain", onDrain);
    output.once("error", onError);
  });
}

/**
 * Streams normalized settlement rows from `store` to `options.output` in
 * NDJSON or CSV format without buffering the serialized output in memory.
 */
export async function exportTransfers(
  store: Pick<TransferStore, "list">,
  options: ExportTransfersOptions,
): Promise<ExportTransfersResult> {
  const fromMs = toEpochMs(options.from);
  const toMs = toEpochMs(options.to);
  const records = await store.list();

  if (options.format === "csv") {
    await writeChunk(
      options.output,
      `${SETTLEMENT_EXPORT_COLUMNS.join(",")}\n`,
    );
  }

  let rowCount = 0;
  for (const record of records) {
    if (fromMs !== undefined && record.updatedAt < fromMs) continue;
    if (toMs !== undefined && record.updatedAt > toMs) continue;

    const row = toSettlementExportRow(record);
    if (options.format === "ndjson") {
      await writeChunk(options.output, `${JSON.stringify(row)}\n`);
    } else {
      const line = SETTLEMENT_EXPORT_COLUMNS.map((col) =>
        escapeCsvCell(row[col]),
      ).join(",");
      await writeChunk(options.output, `${line}\n`);
    }
    rowCount++;
  }

  return {
    format: options.format,
    schemaVersion: SETTLEMENT_EXPORT_SCHEMA_VERSION,
    rowCount,
  };
}
