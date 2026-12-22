import type { Writable } from "node:stream";
import type { TransferRecord, TransferStore } from "../execution/contracts.js";
import {
  MAX_TRANSFER_PAGE_LIMIT,
  queryTransferRecords,
  type TransferPage,
  type TransferPageOptions,
  type TransferQuery,
} from "../execution/query.js";

export const SETTLEMENT_EXPORT_SCHEMA_VERSION = "1.0" as const;

export type ExportFormat = "ndjson" | "csv";

export const EXPORT_FORMATS: readonly ExportFormat[] = ["ndjson", "csv"];

/** Reads a format name from a flag or query parameter; throws a RangeError otherwise. */
export function parseExportFormat(value: string | undefined): ExportFormat {
  if (value === undefined || value === "") return "ndjson";
  if ((EXPORT_FORMATS as readonly string[]).includes(value)) {
    return value as ExportFormat;
  }
  throw new RangeError(
    `Invalid export format: ${value} (expected ndjson or csv)`,
  );
}

/** The HTTP content type for an export format. */
export function exportContentType(format: ExportFormat): string {
  return format === "csv"
    ? "text/csv; charset=utf-8"
    : "application/x-ndjson; charset=utf-8";
}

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
  /** Inclusive lower bound (epoch ms, Date or ISO string) on `createdAt`. */
  from?: number | Date | string;
  /** Inclusive upper bound (epoch ms, Date or ISO string) on `createdAt`. */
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
    throw new RangeError(`Invalid timestamp bound: "${String(value)}"`);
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
 * The `createdAt` filter for an export range. Throws a RangeError for a bound
 * that is not a time, or for `from` after `to`, so callers can reject the
 * request before any output is written.
 */
export function exportRange(
  from: number | Date | string | undefined,
  to: number | Date | string | undefined,
): TransferQuery {
  const fromMs = toEpochMs(from);
  const toMs = toEpochMs(to);
  if (fromMs !== undefined && toMs !== undefined && fromMs > toMs) {
    throw new RangeError("Export range is empty: from is after to");
  }
  return {
    ...(fromMs !== undefined ? { createdAfter: fromMs } : {}),
    ...(toMs !== undefined ? { createdBefore: toMs } : {}),
  };
}

/** Rows read from the store per page while exporting. */
const EXPORT_PAGE_LIMIT = MAX_TRANSFER_PAGE_LIMIT;

/**
 * Yields the transfers in `filter` a page at a time, oldest first. A store
 * with a native `query()` (#90) is paged through its own index and cursor, so
 * only one page is held at a time; an older store without one is listed once
 * and paged in memory.
 */
async function* transferPages(
  store: Pick<TransferStore, "list" | "query">,
  filter: TransferQuery,
): AsyncGenerator<TransferRecord[]> {
  const pageFor = async (
    page: TransferPageOptions,
  ): Promise<(options: TransferPageOptions) => Promise<TransferPage>> => {
    if (typeof store.query === "function") {
      const query = store.query.bind(store);
      return (options) => query(filter, options);
    }
    const all = await store.list();
    return async (options) => queryTransferRecords(all, filter, options);
  };
  const first: TransferPageOptions = { limit: EXPORT_PAGE_LIMIT, order: "asc" };
  const read = await pageFor(first);
  let cursor: string | undefined;
  do {
    const page = await read(cursor ? { ...first, cursor } : first);
    yield page.transfers;
    cursor = page.nextCursor;
  } while (cursor);
}

/**
 * Streams normalized settlement rows for the transfers created in
 * [`from`, `to`] from `store` to `options.output`, in NDJSON or CSV,
 * oldest first. It reads the store a page at a time and waits for the output
 * to drain, so neither the records nor the serialized output are held in
 * memory for the whole range.
 */
export async function exportTransfers(
  store: Pick<TransferStore, "list" | "query">,
  options: ExportTransfersOptions,
): Promise<ExportTransfersResult> {
  const filter = exportRange(options.from, options.to);

  if (options.format === "csv") {
    await writeChunk(
      options.output,
      `${SETTLEMENT_EXPORT_COLUMNS.join(",")}\n`,
    );
  }

  let rowCount = 0;
  for await (const records of transferPages(store, filter)) {
    for (const record of records) {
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
  }

  return {
    format: options.format,
    schemaVersion: SETTLEMENT_EXPORT_SCHEMA_VERSION,
    rowCount,
  };
}
