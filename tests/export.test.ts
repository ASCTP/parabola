import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import type { TransferRecord } from "../src/execution/contracts.js";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import {
  MAX_TRANSFER_PAGE_LIMIT,
  queryTransferRecords,
  type TransferPageOptions,
  type TransferQuery,
} from "../src/execution/query.js";
import {
  SETTLEMENT_EXPORT_COLUMNS,
  SETTLEMENT_EXPORT_SCHEMA_VERSION,
  escapeCsvCell,
  exportContentType,
  exportRange,
  exportTransfers,
  parseExportFormat,
} from "../src/export/index.js";

function collectWritable(highWaterMark = 64): {
  stream: Writable;
  getText: () => string;
} {
  const chunks: Buffer[] = [];
  const stream = new Writable({
    highWaterMark,
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      callback();
    },
  });
  return {
    stream,
    getText: () => Buffer.concat(chunks).toString("utf8"),
  };
}

function makeRecord(
  id: string,
  overrides: Partial<TransferRecord> = {},
): TransferRecord {
  return {
    idempotencyKey: id,
    phase: "minted",
    from: "arc",
    to: "stellar",
    network: "testnet",
    amount: "50.00",
    fee: "0.05",
    transferMode: "fast",
    recipient: "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7",
    burnTxHash: "0xabc",
    mintTxHash: "stellar_tx_1",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_005_000,
    ...overrides,
  };
}

describe("settlement export", () => {
  it("streams NDJSON matching the committed JSON schema and filters by time range", async () => {
    const store = new MemoryTransferStore();
    await store.create(
      makeRecord("tx-old", {
        createdAt: 1_700_000_001_000,
        updatedAt: 1_700_000_009_000,
      }),
    );
    await store.create(
      makeRecord("tx-in", {
        createdAt: 1_700_000_005_000,
        updatedAt: 1_700_000_010_000,
      }),
    );
    await store.create(
      makeRecord("tx-new", {
        createdAt: 1_700_000_010_000,
        updatedAt: 1_700_000_012_000,
      }),
    );

    const sink = collectWritable();
    const res = await exportTransfers(store, {
      format: "ndjson",
      output: sink.stream,
      from: 1_700_000_002_000,
      to: 1_700_000_008_000,
    });

    expect(res).toEqual({
      format: "ndjson",
      schemaVersion: SETTLEMENT_EXPORT_SCHEMA_VERSION,
      rowCount: 1,
    });

    const lines = sink.getText().trim().split("\n");
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0] ?? "") as Record<string, unknown>;

    const schema = JSON.parse(
      readFileSync(
        resolve("docs/schemas/settlement-export.v1.schema.json"),
        "utf8",
      ),
    ) as { required: string[]; properties: Record<string, unknown> };

    expect(Object.keys(parsed).sort()).toEqual([...schema.required].sort());
    expect(parsed.schemaVersion).toBe("1.0");
    expect(parsed.idempotencyKey).toBe("tx-in");
    expect(parsed.route).toBe("arc->stellar");
    expect(parsed.durationMs).toBe(5000);
  });

  it("escapes CSV cells with commas, quotes, and newlines per RFC 4180", async () => {
    expect(escapeCsvCell('hello, "world"\nline2')).toBe(
      '"hello, ""world""\nline2"',
    );

    const store = new MemoryTransferStore();
    await store.create(
      makeRecord("tx-err", {
        phase: "failed",
        error: 'rpc failed: "timeout", retry\nlater',
      }),
    );

    const sink = collectWritable();
    const res = await exportTransfers(store, {
      format: "csv",
      output: sink.stream,
    });
    expect(res.rowCount).toBe(1);
    const csv = sink.getText();
    expect(csv.startsWith(`${SETTLEMENT_EXPORT_COLUMNS.join(",")}\n`)).toBe(
      true,
    );
    expect(csv).toContain('"rpc failed: ""timeout"", retry\nlater"');
  });

  it("streams 500 rows with small highWaterMark backpressure without buffering", async () => {
    const store = new MemoryTransferStore();
    for (let i = 0; i < 500; i++) {
      await store.create(
        makeRecord(`tx-${i}`, {
          createdAt: 1_700_000_000_000 + i,
          updatedAt: 1_700_000_000_500 + i,
        }),
      );
    }

    const sink = collectWritable(16);
    const res = await exportTransfers(store, {
      format: "ndjson",
      output: sink.stream,
    });
    expect(res.rowCount).toBe(500);
    expect(sink.getText().trim().split("\n")).toHaveLength(500);
  });
});

describe("settlement export reads the store a page at a time (#90)", () => {
  function records(count: number): TransferRecord[] {
    return Array.from({ length: count }, (_, i) =>
      makeRecord(`tx-${String(i).padStart(5, "0")}`, {
        createdAt: 1_700_000_000_000 + i,
        updatedAt: 1_700_000_000_500 + i,
      }),
    );
  }

  it("pages through the store's own query() and never lists the whole store", async () => {
    const all = records(450);
    const calls: { filter: TransferQuery; page: TransferPageOptions }[] = [];
    const store = {
      async list(): Promise<TransferRecord[]> {
        throw new Error("list() must not be called when query() exists");
      },
      async query(filter: TransferQuery = {}, page: TransferPageOptions = {}) {
        calls.push({ filter, page });
        return queryTransferRecords(all, filter, page);
      },
    };

    const sink = collectWritable();
    const res = await exportTransfers(store, {
      format: "ndjson",
      output: sink.stream,
    });

    expect(res.rowCount).toBe(450);
    expect(calls.map((call) => call.page.limit)).toEqual([
      MAX_TRANSFER_PAGE_LIMIT,
      MAX_TRANSFER_PAGE_LIMIT,
      MAX_TRANSFER_PAGE_LIMIT,
    ]);
    expect(calls[0]?.page.cursor).toBeUndefined();
    expect(calls[1]?.page.cursor).toEqual(expect.any(String));
    const keys = sink
      .getText()
      .trim()
      .split("\n")
      .map(
        (line) =>
          (JSON.parse(line) as { idempotencyKey: string }).idempotencyKey,
      );
    expect(keys).toEqual(all.map((record) => record.idempotencyKey));
  });

  it("passes the time range to query() as createdAt bounds", async () => {
    const all = records(10);
    let seen: TransferQuery | undefined;
    const store = {
      async list(): Promise<TransferRecord[]> {
        return all;
      },
      async query(filter: TransferQuery = {}, page: TransferPageOptions = {}) {
        seen = filter;
        return queryTransferRecords(all, filter, page);
      },
    };

    const sink = collectWritable();
    const res = await exportTransfers(store, {
      format: "csv",
      output: sink.stream,
      from: 1_700_000_000_002,
      to: new Date(1_700_000_000_004),
    });

    expect(seen).toEqual({
      createdAfter: 1_700_000_000_002,
      createdBefore: 1_700_000_000_004,
    });
    expect(res.rowCount).toBe(3);
    expect(sink.getText().trim().split("\n")).toHaveLength(4);
  });

  it("lists a store without query() once and pages it in memory", async () => {
    const all = records(250);
    let listCalls = 0;
    const store = {
      async list(): Promise<TransferRecord[]> {
        listCalls += 1;
        return all;
      },
    };

    const sink = collectWritable();
    const res = await exportTransfers(store, {
      format: "ndjson",
      output: sink.stream,
    });

    expect(res.rowCount).toBe(250);
    expect(listCalls).toBe(1);
  });

  it("rejects an empty or unreadable range before writing anything", async () => {
    const sink = collectWritable();
    await expect(
      exportTransfers(new MemoryTransferStore(), {
        format: "csv",
        output: sink.stream,
        from: "2026-02-01T00:00:00Z",
        to: "2026-01-01T00:00:00Z",
      }),
    ).rejects.toThrow(RangeError);
    expect(sink.getText()).toBe("");
    expect(() => exportRange("not a date", undefined)).toThrow(RangeError);
  });

  it("reads format names and content types", () => {
    expect(parseExportFormat(undefined)).toBe("ndjson");
    expect(parseExportFormat("csv")).toBe("csv");
    expect(() => parseExportFormat("xml")).toThrow(RangeError);
    expect(exportContentType("csv")).toMatch(/^text\/csv/);
    expect(exportContentType("ndjson")).toMatch(/^application\/x-ndjson/);
  });
});
