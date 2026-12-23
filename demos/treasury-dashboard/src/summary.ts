import type { TransferRecord } from "@asctp/parabola/execution";

/** The figures the dashboard shows, computed from transfer records. */
export interface RouteVolume {
  route: string;
  day: string;
  count: number;
  /** USDC, 6 decimals. */
  volume: string;
}

const units = (amount: string): bigint => {
  const [whole = "0", fraction = ""] = amount.split(".");
  return BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, "0").slice(0, 6));
};
const format = (value: bigint): string =>
  `${value / 1_000_000n}.${String(value % 1_000_000n).padStart(6, "0")}`;

/** Settled (minted) volume per route and UTC day, oldest first. */
export function settledVolume(records: readonly TransferRecord[]): RouteVolume[] {
  const totals = new Map<string, { count: number; units: bigint }>();
  for (const record of records) {
    if (record.phase !== "minted") continue;
    const day = new Date(record.updatedAt).toISOString().slice(0, 10);
    const key = `${day}|${record.from}->${record.to}`;
    const total = totals.get(key) ?? { count: 0, units: 0n };
    totals.set(key, { count: total.count + 1, units: total.units + units(record.amount) });
  }
  return [...totals.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, total]) => {
      const [day = "", route = ""] = key.split("|");
      return { day, route, count: total.count, volume: format(total.units) };
    });
}

/** Transfers not yet finished, oldest first. `stuck` once quiet for longer than `stuckAfterMs`. */
export function inFlight(
  records: readonly TransferRecord[],
  now: number,
  stuckAfterMs: number,
) {
  return records
    .filter((record) => record.phase !== "minted" && record.phase !== "failed")
    .map((record) => ({
      idempotencyKey: record.idempotencyKey,
      phase: record.phase,
      ageMs: now - record.createdAt,
      stuck: now - record.updatedAt > stuckAfterMs,
    }))
    .sort((a, b) => b.ageMs - a.ageMs);
}
