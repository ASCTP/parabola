import { describe, expect, it, vi } from "vitest";
import {
  approvePayoutBatch,
  createPayoutBatch,
  executePayoutBatch,
  MemoryPayoutBatchStore,
  PayoutBatchError,
  parsePayoutCsv,
  payoutIdempotencyKey,
  renderPayoutReport,
  submitPayoutBatch,
} from "../../demos/payouts/src/index.js";
import type { PayoutRowRecord } from "../../demos/payouts/src/types.js";
import type { TransferParams, TransferResult } from "../../src/types.js";

const RECIPIENT = "GCY3PLGZQZWVKQELW7GCHQVLVZGRMGI5R4HODX6QZM7ETJSPHBFVJPY2";

const CSV = [
  "from,to,amount,recipient,speed",
  `arc,stellar,10,${RECIPIENT},standard`,
  `arc,stellar,20,${RECIPIENT},fast`,
  `stellar,arc,30,${RECIPIENT},standard`,
].join("\n");

function paramsFor(row: PayoutRowRecord): TransferParams {
  return {
    from: row.from,
    to: row.to,
    amount: row.amount,
    recipient: row.recipient,
    speed: row.speed,
    network: row.network,
    signer: { walletClient: {} },
  } as unknown as TransferParams;
}

function result(overrides: Partial<TransferResult> = {}): TransferResult {
  return {
    status: "success",
    transferMode: "standard",
    burnTxHash: "burn-1",
    attestationHash: "0xattestation",
    mintTxHash: "mint-1",
    fee: "0.01",
    durationMs: 10,
    ...overrides,
  };
}

describe("parsePayoutCsv", () => {
  it("parses valid rows and keeps the CSV row number", () => {
    const report = parsePayoutCsv(CSV);
    expect(report.ok).toBe(true);
    expect(report.issues).toEqual([]);
    expect(report.rows.map((row) => row.rowNumber)).toEqual([1, 2, 3]);
    expect(report.rows[1]).toMatchObject({
      from: "arc",
      to: "stellar",
      amount: "20",
      speed: "fast",
      network: "mainnet",
    });
  });

  it("reports problems with the row number they came from", () => {
    const report = parsePayoutCsv(
      [
        "from,to,amount,recipient,speed",
        `arc,stellar,10,${RECIPIENT},standard`,
        `arc,arc,10,${RECIPIENT},standard`,
        `arc,stellar,-5,${RECIPIENT},standard`,
        `arc,stellar,10,,turbo`,
      ].join("\n"),
    );
    expect(report.ok).toBe(false);
    expect(report.rows).toHaveLength(1);
    expect(report.issues.map((issue) => [issue.rowNumber, issue.code])).toEqual(
      [
        [2, "same_chain"],
        [3, "invalid_amount"],
        [4, "missing_recipient"],
        [4, "invalid_speed"],
      ],
    );
  });

  it("rejects a CSV without the required columns", () => {
    const report = parsePayoutCsv("from,to,amount\narc,stellar,10");
    expect(report.ok).toBe(false);
    expect(report.issues[0]?.code).toBe("missing_columns");
  });

  it("rejects an empty CSV", () => {
    expect(parsePayoutCsv("").issues[0]?.code).toBe("empty_csv");
  });
});

describe("payout batch state machine", () => {
  it("moves draft -> pending_approval -> approved", async () => {
    const store = new MemoryPayoutBatchStore();
    const rows = parsePayoutCsv(CSV).rows;
    const draft = await createPayoutBatch(store, {
      createdBy: "alice",
      rows,
    });
    expect(draft.state).toBe("draft");

    const pending = await submitPayoutBatch(store, draft.id);
    expect(pending.state).toBe("pending_approval");

    const approved = await approvePayoutBatch(store, draft.id, "bob");
    expect(approved.state).toBe("approved");
    expect(approved.approvedBy).toBe("bob");
  });

  it("rejects self approval", async () => {
    const store = new MemoryPayoutBatchStore();
    const draft = await createPayoutBatch(store, {
      createdBy: "alice",
      rows: parsePayoutCsv(CSV).rows,
    });
    await submitPayoutBatch(store, draft.id);

    await expect(approvePayoutBatch(store, draft.id, "alice")).rejects.toThrow(
      PayoutBatchError,
    );
    const stored = await store.get(draft.id);
    expect(stored?.state).toBe("pending_approval");
  });

  it("refuses to approve a draft that was never submitted", async () => {
    const store = new MemoryPayoutBatchStore();
    const draft = await createPayoutBatch(store, {
      createdBy: "alice",
      rows: parsePayoutCsv(CSV).rows,
    });
    await expect(approvePayoutBatch(store, draft.id, "bob")).rejects.toThrow(
      /not pending_approval/,
    );
  });

  it("derives idempotency keys from the batch id and row number", async () => {
    const store = new MemoryPayoutBatchStore();
    const batch = await createPayoutBatch(store, {
      createdBy: "alice",
      rows: parsePayoutCsv(CSV).rows,
      id: "batch-1",
    });
    expect(batch.rows.map((row) => row.idempotencyKey)).toEqual([
      payoutIdempotencyKey("batch-1", 1),
      payoutIdempotencyKey("batch-1", 2),
      payoutIdempotencyKey("batch-1", 3),
    ]);
  });
});

describe("executePayoutBatch", () => {
  async function approvedBatch(store: MemoryPayoutBatchStore) {
    const draft = await createPayoutBatch(store, {
      createdBy: "alice",
      rows: parsePayoutCsv(CSV).rows,
      id: "batch-1",
    });
    await submitPayoutBatch(store, draft.id);
    return approvePayoutBatch(store, draft.id, "bob");
  }

  it("executes every row with its derived idempotency key", async () => {
    const store = new MemoryPayoutBatchStore();
    await approvedBatch(store);
    const execute = vi.fn(
      async (
        _params: TransferParams,
        _options: { idempotencyKey: string },
      ) => ({
        record: {} as never,
        result: result(),
      }),
    );

    const outcome = await executePayoutBatch({ execute }, store, "batch-1", {
      paramsFor,
    });

    expect(outcome.succeeded).toBe(3);
    expect(outcome.failed).toBe(0);
    expect(outcome.batch.state).toBe("complete");
    expect(execute).toHaveBeenCalledTimes(3);
    expect(execute.mock.calls.map((call) => call[1].idempotencyKey)).toEqual([
      "payout:batch-1:1",
      "payout:batch-1:2",
      "payout:batch-1:3",
    ]);
  });

  it("resumes a crashed run without repeating any payout", async () => {
    const store = new MemoryPayoutBatchStore();
    await approvedBatch(store);

    const paid = new Set<string>();
    let crashed = false;
    const execute = vi.fn(
      async (_params: TransferParams, options: { idempotencyKey: string }) => {
        if (options.idempotencyKey === "payout:batch-1:2" && !crashed) {
          crashed = true;
          throw new Error("process crashed mid-batch");
        }
        paid.add(options.idempotencyKey);
        return { record: {} as never, result: result() };
      },
    );

    const first = await executePayoutBatch({ execute }, store, "batch-1", {
      paramsFor,
      concurrency: 1,
    });
    expect(first.failed).toBe(1);
    expect(paid.size).toBe(2);

    // The crashed run left the batch in "executing"; a restart resumes it.
    const stored = await store.get("batch-1");
    expect(stored?.state).toBe("complete");
    expect(stored?.rows[1]?.status).toBe("failed");

    const resumed = await executePayoutBatch({ execute }, store, "batch-1", {
      paramsFor,
      concurrency: 1,
    });
    expect(resumed.batch.state).toBe("complete");
    expect(resumed.failed).toBe(0);
    // Row 2 was retried, rows 1 and 3 were not paid a second time.
    expect(paid.size).toBe(3);
    expect(paid).toEqual(
      new Set(["payout:batch-1:1", "payout:batch-1:2", "payout:batch-1:3"]),
    );
  });

  it("reports progress per row", async () => {
    const store = new MemoryPayoutBatchStore();
    await approvedBatch(store);
    const progress: number[] = [];

    await executePayoutBatch(
      {
        execute: async () => ({ record: {} as never, result: result() }),
      },
      store,
      "batch-1",
      {
        paramsFor,
        concurrency: 1,
        onProgress: (event) => {
          progress.push(event.completed);
        },
      },
    );

    expect(progress).toEqual([1, 2, 3]);
  });

  it("refuses to execute a batch that was never approved", async () => {
    const store = new MemoryPayoutBatchStore();
    const draft = await createPayoutBatch(store, {
      createdBy: "alice",
      rows: parsePayoutCsv(CSV).rows,
    });
    await expect(
      executePayoutBatch(
        { execute: async () => ({ record: {} as never, result: result() }) },
        store,
        draft.id,
        { paramsFor },
      ),
    ).rejects.toThrow(/not approved/);
  });
});

describe("renderPayoutReport", () => {
  it("matches the stored records exactly", async () => {
    const store = new MemoryPayoutBatchStore();
    const draft = await createPayoutBatch(store, {
      createdBy: "alice",
      rows: parsePayoutCsv(CSV).rows,
      id: "batch-1",
    });
    await submitPayoutBatch(store, draft.id);
    await approvePayoutBatch(store, draft.id, "bob");

    const outcome = await executePayoutBatch(
      {
        execute: async (_params, options) => ({
          record: {} as never,
          result: result({
            burnTxHash: `burn-${options.idempotencyKey}`,
            mintTxHash: `mint-${options.idempotencyKey}`,
          }),
        }),
      },
      store,
      "batch-1",
      { paramsFor, concurrency: 1 },
    );

    const lines = renderPayoutReport(outcome.batch).trim().split("\n");
    const header = lines[0]?.split(",") ?? [];
    const stored = (await store.get("batch-1"))?.rows ?? [];

    expect(lines).toHaveLength(stored.length + 1);
    for (const [index, row] of stored.entries()) {
      const cells = lines[index + 1]?.split(",") ?? [];
      const record = Object.fromEntries(
        header.map((column, columnIndex) => [column, cells[columnIndex]]),
      );
      expect(record).toEqual({
        rowNumber: String(row.rowNumber),
        idempotencyKey: row.idempotencyKey,
        from: row.from,
        to: row.to,
        amount: row.amount,
        recipient: row.recipient,
        speed: row.speed,
        network: row.network,
        status: row.status,
        burnTxHash: row.burnTxHash ?? "",
        mintTxHash: row.mintTxHash ?? "",
        fee: row.fee ?? "",
        error: row.error ?? "",
      });
    }
  });
});
