import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import type { TransferRecord } from "../src/execution/contracts.js";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import {
  SETTLEMENT_EXPORT_COLUMNS,
  SETTLEMENT_EXPORT_SCHEMA_VERSION,
  escapeCsvCell,
  exportTransfers,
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
    await store.create(makeRecord("tx-old", { updatedAt: 1_700_000_001_000 }));
    await store.create(makeRecord("tx-in", { updatedAt: 1_700_000_005_000 }));
    await store.create(makeRecord("tx-new", { updatedAt: 1_700_000_010_000 }));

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
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;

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
