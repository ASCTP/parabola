import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApiServer } from "../src/api.js";
import { type CliIo, main } from "../src/cli.js";
import type { TransferRecord } from "../src/execution/contracts.js";
import { FileTransferStore } from "../src/execution/file-store.js";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import {
  buildSettlementReport,
  formatSettlementReportCsv,
  SETTLEMENT_REPORT_CSV_COLUMNS,
  type SettlementReport,
  settlementReportPeriod,
} from "../src/execution/report.js";
import { MemoryIndexerCursorStore } from "../src/indexer/cursor.js";

const STELLAR_RECIPIENT =
  "GCY3PLGZQZWVKQELW7GCHQVLVZGRMGI5R4HODX6QZM7ETJSPHBFVJPY2";
const ARC_RECIPIENT = `0x${"c".repeat(40)}`;
const HOUR = 60 * 60 * 1000;

// 1 Dec 2026 in Lagos (UTC+1) runs from 30 Nov 23:00 UTC to 1 Dec 23:00 UTC.
const LAGOS_DAY = settlementReportPeriod(
  "2026-12-01",
  "2026-12-01",
  "Africa/Lagos",
);
const START = Date.parse("2026-11-30T23:00:00.000Z");
const END = Date.parse("2026-12-01T23:00:00.000Z");
const NOW = END + 2 * HOUR;

function record(
  key: string,
  overrides: Partial<TransferRecord> & Pick<TransferRecord, "phase">,
): TransferRecord {
  const from = overrides.from ?? "arc";
  const createdAt = overrides.createdAt ?? START + HOUR;
  // Records start in `planned` and move to their phase once, shortly after creation,
  // so their phase at the period end is the phase they hold now.
  const history =
    overrides.phase === "planned"
      ? {}
      : {
          timeline: [
            {
              from: "planned" as const,
              to: overrides.phase,
              timestamp: createdAt + 1,
              source: "executor" as const,
            },
          ],
        };
  return {
    schemaVersion: 2,
    idempotencyKey: key,
    from,
    to: from === "arc" ? "stellar" : "arc",
    network: "mainnet",
    amount: "1",
    recipient: from === "arc" ? STELLAR_RECIPIENT : ARC_RECIPIENT,
    createdAt,
    updatedAt: NOW,
    ...history,
    ...overrides,
  };
}

const FIXTURES: TransferRecord[] = [
  // Created exactly at the Lagos midnight that starts the period.
  record("fast-1", {
    phase: "minted",
    transferMode: "fast",
    amount: "10.5",
    fee: "0.001365",
    createdAt: START,
    durationMs: 15_000,
  }),
  record("fast-2", {
    phase: "minted",
    transferMode: "fast",
    amount: "0.000001",
    fee: "0.000001",
    durationMs: 20_000,
  }),
  record("fast-3", {
    phase: "failed",
    transferMode: "fast",
    amount: "3",
    fee: "0.00039",
  }),
  // 7-decimal Stellar amounts sum exactly beside 6-decimal Arc ones.
  record("std-1", {
    phase: "minted",
    from: "stellar",
    transferMode: "standard",
    amount: "1.0000001",
    fee: "0",
    durationMs: 900_000,
  }),
  record("stuck-old", {
    phase: "burning",
    transferMode: "standard",
    amount: "2",
    updatedAt: NOW - 2 * HOUR,
  }),
  record("stuck-recoverable", {
    phase: "recoverable",
    from: "stellar",
    transferMode: "standard",
    amount: "4.25",
  }),
  record("planned", { phase: "planned", amount: "5" }),
  record("testnet", {
    phase: "minted",
    network: "testnet",
    transferMode: "fast",
    amount: "7",
    fee: "0.0091",
    durationMs: 30_000,
  }),
  // Outside the period on both edges.
  record("before", { phase: "minted", createdAt: START - 1, amount: "100" }),
  record("at-end", { phase: "minted", createdAt: END, amount: "100" }),
];

async function storeWith(records: readonly TransferRecord[]) {
  const store = new MemoryTransferStore();
  for (const entry of records) {
    await store.create(structuredClone(entry));
  }
  return store;
}

function sumRaw(values: readonly string[]): bigint {
  return values.reduce((total, value) => {
    const [whole, fraction = ""] = value.split(".");
    return total + BigInt(`${whole}${fraction.padEnd(7, "0")}`);
  }, 0n);
}

function csvRows(csv: string): Array<Record<string, string>> {
  const [header, ...lines] = csv.trimEnd().split("\n");
  const columns = (header ?? "").split(",");
  return lines.map((line) =>
    Object.fromEntries(line.split(",").map((cell, i) => [columns[i], cell])),
  );
}

describe("settlementReportPeriod", () => {
  it("starts and ends the period at midnight in the given zone", () => {
    expect(LAGOS_DAY).toEqual({
      start: START,
      end: END,
      timeZone: "Africa/Lagos",
    });
    expect(settlementReportPeriod("2026-12-01", "2026-12-31")).toEqual({
      start: Date.parse("2026-12-01T00:00:00.000Z"),
      end: Date.parse("2027-01-01T00:00:00.000Z"),
      timeZone: "UTC",
    });
  });

  it("follows daylight saving changes", () => {
    // New York springs forward on 8 Mar 2026, so that day is 23 hours long.
    const spring = settlementReportPeriod(
      "2026-03-08",
      "2026-03-08",
      "America/New_York",
    );
    expect(new Date(spring.start).toISOString()).toBe(
      "2026-03-08T05:00:00.000Z",
    );
    expect(spring.end - spring.start).toBe(23 * HOUR);
    // Santiago skips 00:00 to 01:00 on 6 Sep 2026, so that day starts at 01:00.
    const skipped = settlementReportPeriod(
      "2026-09-06",
      "2026-09-06",
      "America/Santiago",
    );
    expect(new Date(skipped.start).toISOString()).toBe(
      "2026-09-06T04:00:00.000Z",
    );
    expect(skipped.end - skipped.start).toBe(23 * HOUR);
  });

  it("rejects bad days, reversed ranges and unknown zones", () => {
    expect(() => settlementReportPeriod("2026-02-30", "2026-03-01")).toThrow(
      "from must be a date as YYYY-MM-DD",
    );
    expect(() => settlementReportPeriod("2026-03-01", "1 Mar")).toThrow(
      "to must be a date as YYYY-MM-DD",
    );
    expect(() => settlementReportPeriod("2026-03-02", "2026-03-01")).toThrow(
      "to must not be before from",
    );
    expect(() =>
      settlementReportPeriod("2026-03-01", "2026-03-01", "Mars/Olympus"),
    ).toThrow("Unknown time zone: Mars/Olympus");
  });
});

describe("buildSettlementReport phase at the period end", () => {
  // Created inside the period and moved to `burning` before the period ends.
  const inFlightAtEnd = {
    phase: "burning" as const,
    createdAt: START + 2 * HOUR,
    timeline: [
      {
        from: "planned" as const,
        to: "burning" as const,
        timestamp: START + 3 * HOUR,
        source: "executor" as const,
      },
    ],
  };

  it("counts a transfer minted after the period end as in flight", async () => {
    const mintedLater = record("minted-after-end", {
      ...inFlightAtEnd,
      phase: "minted",
      amount: "50",
      updatedAt: END + HOUR,
      timeline: [
        ...inFlightAtEnd.timeline,
        {
          from: "burning" as const,
          to: "minted" as const,
          timestamp: END + HOUR,
          source: "executor" as const,
        },
      ],
    });
    const built = await buildSettlementReport(
      await storeWith([...FIXTURES, mintedLater]),
      LAGOS_DAY,
      { now: NOW },
    );
    expect(built.totals.count).toBe(9);
    expect(built.totals.settled).toBe(4);
    expect(built.totals.inFlight).toBe(4);
    expect(built.inFlight).toContainEqual(
      expect.objectContaining({
        idempotencyKey: "minted-after-end",
        phase: "burning",
      }),
    );
  });

  it("counts a transfer minted before the period end as settled", async () => {
    const mintedEarlier = record("minted-before-end", {
      ...inFlightAtEnd,
      phase: "minted",
      amount: "50",
      updatedAt: END - HOUR,
      timeline: [
        ...inFlightAtEnd.timeline,
        {
          from: "burning" as const,
          to: "minted" as const,
          timestamp: END - HOUR,
          source: "executor" as const,
        },
      ],
    });
    const built = await buildSettlementReport(
      await storeWith([...FIXTURES, mintedEarlier]),
      LAGOS_DAY,
      { now: NOW },
    );
    expect(built.totals.count).toBe(9);
    expect(built.totals.settled).toBe(5);
    expect(built.totals.inFlight).toBe(3);
    expect(built.inFlight.map((entry) => entry.idempotencyKey)).not.toContain(
      "minted-before-end",
    );
  });

  it("gives the same figures whenever the report is run", async () => {
    const runOnFirst = await buildSettlementReport(
      await storeWith([...FIXTURES, record("transfer", inFlightAtEnd)]),
      LAGOS_DAY,
      { now: NOW },
    );
    const runOnThird = await buildSettlementReport(
      await storeWith([
        ...FIXTURES,
        record("transfer", {
          ...inFlightAtEnd,
          phase: "minted",
          updatedAt: END + 2 * 24 * HOUR,
          timeline: [
            ...inFlightAtEnd.timeline,
            {
              from: "burning" as const,
              to: "minted" as const,
              timestamp: END + 2 * 24 * HOUR,
              source: "executor" as const,
            },
          ],
        }),
      ]),
      LAGOS_DAY,
      { now: NOW + 2 * 24 * HOUR },
    );
    expect(runOnThird.totals).toEqual(runOnFirst.totals);
    expect(runOnThird.groups).toEqual(runOnFirst.groups);
    expect(runOnThird.routes).toEqual(runOnFirst.routes);
  });

  it("fails rather than guess a phase the history does not show", async () => {
    const untimed = record("untimed", {
      phase: "minted",
      updatedAt: END + HOUR,
      timeline: undefined,
    });
    await expect(
      buildSettlementReport(await storeWith([untimed]), LAGOS_DAY, {
        now: NOW,
      }),
    ).rejects.toThrow("Transfer untimed has no phase history");
  });
});

describe("buildSettlementReport", () => {
  async function report(): Promise<SettlementReport> {
    return buildSettlementReport(await storeWith(FIXTURES), LAGOS_DAY, {
      now: NOW,
    });
  }

  it("checks every figure against the fixture store", async () => {
    const built = await report();
    expect(built.period).toEqual({
      start: "2026-11-30T23:00:00.000Z",
      end: "2026-12-01T23:00:00.000Z",
      timeZone: "Africa/Lagos",
    });
    expect(built.generatedAt).toBe(new Date(NOW).toISOString());
    expect(built.totals).toEqual({
      count: 8,
      amount: "32.7500011",
      fee: "0.010856",
      settled: 4,
      failed: 1,
      inFlight: 3,
      successRatio: 0.8,
    });
    expect(built.groups).toEqual([
      {
        from: "arc",
        to: "stellar",
        network: "mainnet",
        speed: "fast",
        phase: "failed",
        count: 1,
        amount: "3",
        fee: "0.00039",
      },
      {
        from: "arc",
        to: "stellar",
        network: "mainnet",
        speed: "fast",
        phase: "minted",
        count: 2,
        amount: "10.500001",
        fee: "0.001366",
      },
      {
        from: "arc",
        to: "stellar",
        network: "mainnet",
        speed: "standard",
        phase: "burning",
        count: 1,
        amount: "2",
        fee: "0",
      },
      {
        from: "arc",
        to: "stellar",
        network: "mainnet",
        speed: "unknown",
        phase: "planned",
        count: 1,
        amount: "5",
        fee: "0",
      },
      {
        from: "arc",
        to: "stellar",
        network: "testnet",
        speed: "fast",
        phase: "minted",
        count: 1,
        amount: "7",
        fee: "0.0091",
      },
      {
        from: "stellar",
        to: "arc",
        network: "mainnet",
        speed: "standard",
        phase: "minted",
        count: 1,
        amount: "1.0000001",
        fee: "0",
      },
      {
        from: "stellar",
        to: "arc",
        network: "mainnet",
        speed: "standard",
        phase: "recoverable",
        count: 1,
        amount: "4.25",
        fee: "0",
      },
    ]);
    expect(built.routes[0]).toEqual({
      from: "arc",
      to: "stellar",
      network: "mainnet",
      speed: "fast",
      count: 3,
      amount: "13.500001",
      fee: "0.001756",
      settled: 2,
      failed: 1,
      inFlight: 0,
      successRatio: 2 / 3,
      durationMs: { count: 2, p50: 15_000, p90: 20_000, p99: 20_000 },
    });
    expect(
      built.routes.map((route) => [
        route.speed,
        route.network,
        route.successRatio,
        route.durationMs?.p50 ?? null,
      ]),
    ).toEqual([
      ["fast", "mainnet", 2 / 3, 15_000],
      ["standard", "mainnet", null, null],
      ["unknown", "mainnet", null, null],
      ["fast", "testnet", 1, 30_000],
      ["standard", "mainnet", 1, 900_000],
    ]);
    expect(
      built.inFlight.map((transfer) => [
        transfer.idempotencyKey,
        transfer.stuck,
      ]),
    ).toEqual([
      ["planned", false],
      ["stuck-old", true],
      ["stuck-recoverable", true],
    ]);
  });

  it("totals equal the sum of the exported CSV rows", async () => {
    const built = await report();
    const csv = formatSettlementReportCsv(built);
    expect(csv.split("\n")[0]).toBe(SETTLEMENT_REPORT_CSV_COLUMNS.join(","));
    expect(csv.split("\n")[0]).toBe(
      "from,to,network,speed,phase,count,amount,fee",
    );
    const rows = csvRows(csv);
    expect(rows).toHaveLength(built.groups.length);
    expect(rows.reduce((total, row) => total + Number(row.count), 0)).toBe(
      built.totals.count,
    );
    expect(sumRaw(rows.map((row) => row.amount ?? ""))).toBe(
      sumRaw([built.totals.amount]),
    );
    expect(sumRaw(rows.map((row) => row.fee ?? ""))).toBe(
      sumRaw([built.totals.fee]),
    );
  });

  it("reports an empty period with zero totals", async () => {
    const built = await buildSettlementReport(
      await storeWith(FIXTURES),
      settlementReportPeriod("2026-01-01", "2026-01-31"),
      { now: NOW },
    );
    expect(built.totals).toEqual({
      count: 0,
      amount: "0",
      fee: "0",
      settled: 0,
      failed: 0,
      inFlight: 0,
      successRatio: null,
    });
    expect(built.groups).toEqual([]);
    expect(built.routes).toEqual([]);
    expect(built.inFlight).toEqual([]);
    expect(formatSettlementReportCsv(built)).toBe(
      "from,to,network,speed,phase,count,amount,fee\n",
    );
  });

  it("counts a midnight record in the zone whose day it falls in", async () => {
    const store = await storeWith(FIXTURES);
    // fast-1 is at Lagos midnight, which is still 30 Nov in UTC.
    const utc = await buildSettlementReport(
      store,
      settlementReportPeriod("2026-12-01", "2026-12-01"),
      { now: NOW },
    );
    expect(utc.totals.count).toBe(8);
    expect(utc.groups.find((group) => group.phase === "minted")?.count).toBe(1);
    const nov30 = await buildSettlementReport(
      store,
      settlementReportPeriod("2026-11-30", "2026-11-30"),
      { now: NOW },
    );
    expect(nov30.totals).toMatchObject({ count: 2, amount: "110.5" });
  });

  it("reads every page of a large store", async () => {
    const many = Array.from({ length: 450 }, (_, i) =>
      record(`bulk-${i}`, {
        phase: "minted",
        transferMode: "standard",
        amount: "0.000001",
        fee: "0",
        createdAt: START + i,
      }),
    );
    const built = await buildSettlementReport(
      await storeWith(many),
      LAGOS_DAY,
      {
        now: NOW,
      },
    );
    expect(built.totals).toMatchObject({ count: 450, amount: "0.00045" });
  });

  it("rejects an empty or reversed period", async () => {
    const store = new MemoryTransferStore();
    await expect(
      buildSettlementReport(store, { start: 10, end: 10 }),
    ).rejects.toThrow("period.end must be after period.start");
  });
});

describe("report surfaces", () => {
  const cleanup: Array<() => Promise<void>> = [];
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((run) => run()));
  });

  it("serves the report as JSON and CSV over the API", async () => {
    const api = createApiServer({
      store: await storeWith(FIXTURES),
      cursorStore: new MemoryIndexerCursorStore(),
      host: "127.0.0.1",
      port: 0,
      token: "t".repeat(32),
    });
    cleanup.push(() => api.close());
    const { url } = await api.listen();
    const auth = { authorization: `Bearer ${"t".repeat(32)}` };
    const query = "from=2026-12-01&to=2026-12-01&tz=Africa%2FLagos";

    const json = await fetch(`${url}/reports/settlement?${query}`, {
      headers: auth,
    });
    expect(json.status).toBe(200);
    const body = (await json.json()) as SettlementReport;
    expect(body.totals.count).toBe(8);

    const csv = await fetch(`${url}/reports/settlement?${query}&format=csv`, {
      headers: auth,
    });
    expect(csv.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(csvRows(await csv.text())).toHaveLength(body.groups.length);

    const bad = await fetch(`${url}/reports/settlement?from=2026-12-01`, {
      headers: auth,
    });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({
      error: "to must be a date as YYYY-MM-DD",
    });
    const badFormat = await fetch(
      `${url}/reports/settlement?${query}&format=xml`,
      { headers: auth },
    );
    expect(badFormat.status).toBe(400);
  });

  it("prints the report from parabola report", async () => {
    const directory = await mkdtemp(join(tmpdir(), "parabola-report-"));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const store = new FileTransferStore(directory);
    for (const entry of FIXTURES) {
      await store.create(structuredClone(entry));
    }
    const run = async (...args: string[]) => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const io: CliIo = {
        stdout: { write: (chunk: string) => stdout.push(chunk) > 0 },
        stderr: { write: (chunk: string) => stderr.push(chunk) > 0 },
      };
      const code = await main(
        [
          "report",
          "--store-dir",
          directory,
          ...args,
          "--structured-exit-codes",
        ],
        io,
      );
      return { code, stdout: stdout.join(""), stderr: stderr.join("") };
    };
    const day = [
      "--from",
      "2026-12-01",
      "--to",
      "2026-12-01",
      "--tz",
      "Africa/Lagos",
    ];

    const csv = await run(...day, "--format", "csv");
    expect(csv.code).toBe(0);
    expect(csvRows(csv.stdout)).toHaveLength(7);

    const json = await run(...day, "--json");
    expect((JSON.parse(json.stdout) as SettlementReport).totals.count).toBe(8);

    const table = await run(...day);
    expect(table.stdout).toContain(
      "Transfers: 8, settled 4, failed 1, in flight 3",
    );
    expect(table.stdout).toContain("arc->stellar\tmainnet\tfast\t3\t13.500001");
    expect(table.stdout).toContain("stuck-recoverable\trecoverable");

    const badZone = await run(...day.slice(0, 4), "--tz", "Nowhere/Here");
    expect(badZone.code).toBe(2);
    expect(badZone.stderr).toContain("Unknown time zone");
    const badFormat = await run(...day, "--format", "xml");
    expect(badFormat.code).toBe(2);
  });
});
