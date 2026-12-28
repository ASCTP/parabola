import type { TransferPhase } from "../kernel/state.js";
import type { ChainId, Network, TransferMode } from "../types.js";
import { formatUsdcAmount, parseUsdcAmount } from "../utils/encoding.js";
import type {
  TransferRecord,
  TransferStore,
  TransferTimelineEntry,
} from "./contracts.js";
import { MAX_TRANSFER_PAGE_LIMIT, queryTransferStore } from "./query.js";

/** Stellar USDC has 7 decimals and Arc USDC 6, so every amount sums exactly at 7. */
const SUM_DECIMALS = 7;
const DEFAULT_STUCK_AFTER_MS = 60 * 60 * 1000;
const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Records created in `[start, end)`, in epoch ms. */
export interface SettlementReportPeriod {
  start: number;
  end: number;
  /** IANA zone the period was given in. Only echoed in the report. Defaults to `UTC`. */
  timeZone?: string;
}

export interface SettlementReportOptions {
  /** The time the report is built at, in epoch ms. Defaults to `Date.now()`. */
  now?: number;
  /** An in-flight transfer not updated for this long is stuck. Defaults to one hour. */
  stuckAfterMs?: number;
}

export type SettlementReportSpeed = TransferMode | "unknown";

interface RouteKey {
  from: ChainId;
  to: ChainId;
  network: Network;
  speed: SettlementReportSpeed;
}

/** One CSV row: transfers on a route and speed that are in `phase` at the period end. */
export interface SettlementReportGroup extends RouteKey {
  phase: TransferPhase;
  count: number;
  /** Sum of the records' `amount`, in USDC. */
  amount: string;
  /** Sum of the records' quoted `fee`, in USDC. */
  fee: string;
}

export interface SettlementDurationSummary {
  count: number;
  p50: number;
  p90: number;
  p99: number;
}

export interface SettlementRouteSummary extends RouteKey {
  count: number;
  amount: string;
  fee: string;
  settled: number;
  failed: number;
  inFlight: number;
  /** `settled / (settled + failed)`, or null when none of them ended. */
  successRatio: number | null;
  /** Completion durations of the settled transfers, in ms. Null when none settled. */
  durationMs: SettlementDurationSummary | null;
}

export interface SettlementInFlightTransfer {
  idempotencyKey: string;
  phase: TransferPhase;
  from: ChainId;
  to: ChainId;
  network: Network;
  amount: string;
  createdAt: string;
  updatedAt: string;
  stuck: boolean;
}

export interface SettlementReport {
  period: { start: string; end: string; timeZone: string };
  generatedAt: string;
  totals: Omit<SettlementRouteSummary, keyof RouteKey | "durationMs">;
  groups: SettlementReportGroup[];
  routes: SettlementRouteSummary[];
  inFlight: SettlementInFlightTransfer[];
}

/** The CSV columns, in order. The rows are `report.groups`. */
export const SETTLEMENT_REPORT_CSV_COLUMNS = [
  "from",
  "to",
  "network",
  "speed",
  "phase",
  "count",
  "amount",
  "fee",
] as const;

function assertTimeZone(timeZone: string): void {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw new RangeError(`Unknown time zone: ${timeZone}`);
  }
}

/** Wall-clock time in `timeZone` at `instant`, read back as if it were UTC. */
function wallClock(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);
  const part = (type: string) =>
    Number(parts.find((entry) => entry.type === type)?.value);
  return Date.UTC(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
    part("second"),
  );
}

/** The first instant of calendar day `day` (as a UTC date) in `timeZone`. */
function startOfDay(day: number, timeZone: string): number {
  // Two passes find midnight when the offset changes near it.
  let instant = day - (wallClock(day, timeZone) - day);
  instant = day - (wallClock(instant, timeZone) - instant);
  // Where midnight does not exist (a DST jump at 00:00), the day starts at the jump.
  while (wallClock(instant, timeZone) < day) {
    instant += 15 * 60 * 1000;
  }
  return instant;
}

function parseDay(value: string, option: string): number {
  const match = DAY_PATTERN.exec(value);
  const day = match
    ? Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
    : Number.NaN;
  if (!match || new Date(day).toISOString().slice(0, 10) !== value) {
    throw new RangeError(`${option} must be a date as YYYY-MM-DD`);
  }
  return day;
}

/**
 * The period from the start of day `from` to the end of day `to`, both inclusive, in
 * `timeZone` (default `UTC`). Days are `YYYY-MM-DD`.
 */
export function settlementReportPeriod(
  from: string,
  to: string,
  timeZone = "UTC",
): Required<SettlementReportPeriod> {
  assertTimeZone(timeZone);
  const first = parseDay(from, "from");
  const last = parseDay(to, "to");
  if (last < first) {
    throw new RangeError("to must not be before from");
  }
  return {
    start: startOfDay(first, timeZone),
    end: startOfDay(last + 24 * 60 * 60 * 1000, timeZone),
    timeZone,
  };
}

async function recordsCreatedIn(
  store: TransferStore,
  period: SettlementReportPeriod,
): Promise<TransferRecord[]> {
  const records: TransferRecord[] = [];
  let cursor: string | undefined;
  do {
    const page = await queryTransferStore(
      store,
      { createdAfter: period.start, createdBefore: period.end - 1 },
      {
        limit: MAX_TRANSFER_PAGE_LIMIT,
        ...(cursor === undefined ? {} : { cursor }),
      },
    );
    records.push(...page.transfers);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return records;
}

/**
 * The phase a record was in at `instant`, read from its timeline: the `to` of the last
 * entry at or before `instant`. Without such an entry, the phase is the `from` of the
 * first entry, or the record's own phase when no transition was ever recorded and the
 * record has not changed since `instant`. Throws when the history does not show the
 * phase, so a report never guesses it.
 */
function phaseAtInstant(
  record: TransferRecord,
  instant: number,
): TransferPhase {
  const entries = record.timeline ?? [];
  let latest: TransferTimelineEntry | undefined;
  for (const entry of entries) {
    if (
      entry.timestamp <= instant &&
      (latest === undefined || entry.timestamp >= latest.timestamp)
    ) {
      latest = entry;
    }
  }
  if (latest !== undefined) {
    return latest.to;
  }
  // A truncated timeline may have dropped the transitions before its first entry.
  if ((record.timelineOmittedCount ?? 0) === 0) {
    const first = entries[0];
    if (first !== undefined) {
      if (first.from !== undefined) {
        return first.from;
      }
    } else if (record.updatedAt <= instant || record.phase === "planned") {
      return record.phase;
    }
  }
  throw new Error(
    `Transfer ${record.idempotencyKey} has no phase history at ${new Date(instant).toISOString()}`,
  );
}

function sum(values: readonly string[]): string {
  let total = 0n;
  for (const value of values) {
    total += parseUsdcAmount(value, SUM_DECIMALS);
  }
  return formatUsdcAmount(total, SUM_DECIMALS);
}

/** Nearest-rank percentile of an ascending list. */
function percentile(sorted: readonly number[], p: number): number {
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0;
}

function speedOf(record: TransferRecord): SettlementReportSpeed {
  return record.transferMode ?? "unknown";
}

function durationOf(record: TransferRecord): number | undefined {
  return record.result?.durationMs ?? record.durationMs;
}

function compareKeys(a: readonly string[], b: readonly string[]): number {
  for (let i = 0; i < a.length; i++) {
    const order = (a[i] ?? "").localeCompare(b[i] ?? "");
    if (order !== 0) {
      return order;
    }
  }
  return 0;
}

function summarize(records: readonly TransferRecord[]) {
  const settled = records.filter((record) => record.phase === "minted");
  const failed = records.filter((record) => record.phase === "failed").length;
  const ended = settled.length + failed;
  const durations = settled
    .map(durationOf)
    .filter((value): value is number => value !== undefined)
    .sort((a, b) => a - b);
  return {
    count: records.length,
    amount: sum(records.map((record) => record.amount)),
    fee: sum(records.map((record) => record.fee ?? "0")),
    settled: settled.length,
    failed,
    inFlight: records.length - ended,
    successRatio: ended === 0 ? null : settled.length / ended,
    durationMs:
      durations.length === 0
        ? null
        : {
            count: durations.length,
            p50: percentile(durations, 50),
            p90: percentile(durations, 90),
            p99: percentile(durations, 99),
          },
  };
}

function groupBy<K extends readonly string[]>(
  records: readonly TransferRecord[],
  keyOf: (record: TransferRecord) => K,
): Array<[K, TransferRecord[]]> {
  const groups = new Map<string, [K, TransferRecord[]]>();
  for (const record of records) {
    const key = keyOf(record);
    const id = JSON.stringify(key);
    const group = groups.get(id) ?? [key, []];
    group[1].push(record);
    groups.set(id, group);
  }
  return [...groups.values()].sort(([a], [b]) => compareKeys(a, b));
}

/**
 * Summarizes the transfers created in `period` by route, network, speed and phase. Sums
 * are exact. `fee` is the quoted fee on each record. Each transfer's phase is the phase
 * at the end of the period, read from its timeline, so the report does not change with
 * the time it is run. `stuck` is judged at `now`.
 */
export async function buildSettlementReport(
  store: TransferStore,
  period: SettlementReportPeriod,
  options: SettlementReportOptions = {},
): Promise<SettlementReport> {
  if (
    !Number.isFinite(period.start) ||
    !Number.isFinite(period.end) ||
    period.end <= period.start
  ) {
    throw new RangeError("period.end must be after period.start");
  }
  const timeZone = period.timeZone ?? "UTC";
  assertTimeZone(timeZone);
  const now = options.now ?? Date.now();
  const stuckAfterMs = options.stuckAfterMs ?? DEFAULT_STUCK_AFTER_MS;
  const records = (await recordsCreatedIn(store, period)).map((record) => ({
    ...record,
    phase: phaseAtInstant(record, period.end),
  }));

  const groups = groupBy(
    records,
    (
      record,
    ): [ChainId, ChainId, Network, SettlementReportSpeed, TransferPhase] => [
      record.from,
      record.to,
      record.network,
      speedOf(record),
      record.phase,
    ],
  ).map(
    ([[from, to, network, speed, phase], members]): SettlementReportGroup => ({
      from,
      to,
      network,
      speed,
      phase,
      count: members.length,
      amount: sum(members.map((record) => record.amount)),
      fee: sum(members.map((record) => record.fee ?? "0")),
    }),
  );

  const routes = groupBy(
    records,
    (record): [ChainId, ChainId, Network, SettlementReportSpeed] => [
      record.from,
      record.to,
      record.network,
      speedOf(record),
    ],
  ).map(
    ([[from, to, network, speed], members]): SettlementRouteSummary => ({
      from,
      to,
      network,
      speed,
      ...summarize(members),
    }),
  );

  const inFlight = records
    .filter((record) => record.phase !== "minted" && record.phase !== "failed")
    .map((record) => ({
      idempotencyKey: record.idempotencyKey,
      phase: record.phase,
      from: record.from,
      to: record.to,
      network: record.network,
      amount: record.amount,
      createdAt: new Date(record.createdAt).toISOString(),
      updatedAt: new Date(record.updatedAt).toISOString(),
      stuck:
        record.phase === "recoverable" ||
        now - record.updatedAt >= stuckAfterMs,
    }));

  const { durationMs: _durations, ...totals } = summarize(records);
  return {
    period: {
      start: new Date(period.start).toISOString(),
      end: new Date(period.end).toISOString(),
      timeZone,
    },
    generatedAt: new Date(now).toISOString(),
    totals,
    groups,
    routes,
    inFlight,
  };
}

/** The report's groups as CSV, in `SETTLEMENT_REPORT_CSV_COLUMNS` order, with a header. */
export function formatSettlementReportCsv(report: SettlementReport): string {
  const rows = report.groups.map((group) =>
    SETTLEMENT_REPORT_CSV_COLUMNS.map((column) => String(group[column])).join(
      ",",
    ),
  );
  return `${[SETTLEMENT_REPORT_CSV_COLUMNS.join(","), ...rows].join("\n")}\n`;
}
