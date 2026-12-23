import type { SettlementRuntime } from "@asctp/parabola/runtime";
import type { TransferParams } from "@asctp/parabola";
import type {
  PayoutBatch,
  PayoutBatchStore,
  PayoutProgress,
  PayoutRow,
  PayoutRowRecord,
} from "./types.js";

export class PayoutBatchError extends Error {
  constructor(
    readonly code:
      | "not_found"
      | "invalid_transition"
      | "self_approval"
      | "invalid_batch",
    message: string,
  ) {
    super(message);
    this.name = "PayoutBatchError";
  }
}

/**
 * Batch ids are generated with the platform UUID generator rather than
 * `node:crypto`, so the same module runs in the browser demo and in Node.
 */
function newBatchId(): string {
  return globalThis.crypto.randomUUID();
}

/** Idempotency key for a row. Derived, so a retry can never pay twice. */
export function payoutIdempotencyKey(batchId: string, rowNumber: number) {
  return `payout:${batchId}:${rowNumber}`;
}

function toRowRecord(batchId: string, row: PayoutRow): PayoutRowRecord {
  return {
    rowNumber: row.rowNumber,
    from: row.from,
    to: row.to,
    amount: row.amount,
    recipient: row.recipient,
    speed: row.speed,
    network: row.network,
    idempotencyKey: payoutIdempotencyKey(batchId, row.rowNumber),
    status: "pending",
    updatedAt: Date.now(),
  };
}

export interface CreateBatchOptions {
  createdBy: string;
  rows: PayoutRow[];
  id?: string;
}

export async function createPayoutBatch(
  store: PayoutBatchStore,
  options: CreateBatchOptions,
): Promise<PayoutBatch> {
  if (options.rows.length === 0) {
    throw new PayoutBatchError("invalid_batch", "A batch needs at least one row");
  }
  const now = Date.now();
  const id = options.id ?? newBatchId();
  const batch: PayoutBatch = {
    id,
    state: "draft",
    createdBy: options.createdBy,
    createdAt: now,
    updatedAt: now,
    rows: options.rows.map((row) => toRowRecord(id, row)),
  };
  await store.put(batch);
  return batch;
}

export async function submitPayoutBatch(
  store: PayoutBatchStore,
  id: string,
): Promise<PayoutBatch> {
  const batch = await requireBatch(store, id);
  if (batch.state !== "draft") {
    throw new PayoutBatchError(
      "invalid_transition",
      `Batch ${id} is ${batch.state}, not draft`,
    );
  }
  batch.state = "pending_approval";
  batch.updatedAt = Date.now();
  await store.put(batch);
  return batch;
}

export async function approvePayoutBatch(
  store: PayoutBatchStore,
  id: string,
  approver: string,
): Promise<PayoutBatch> {
  const batch = await requireBatch(store, id);
  if (batch.state !== "pending_approval") {
    throw new PayoutBatchError(
      "invalid_transition",
      `Batch ${id} is ${batch.state}, not pending_approval`,
    );
  }
  if (approver === batch.createdBy) {
    throw new PayoutBatchError(
      "self_approval",
      "A batch must be approved by someone other than its creator",
    );
  }
  batch.state = "approved";
  batch.approvedBy = approver;
  batch.approvedAt = Date.now();
  batch.updatedAt = Date.now();
  await store.put(batch);
  return batch;
}

async function requireBatch(
  store: PayoutBatchStore,
  id: string,
): Promise<PayoutBatch> {
  const batch = await store.get(id);
  if (!batch) {
    throw new PayoutBatchError("not_found", `Batch ${id} was not found`);
  }
  return batch;
}

export interface ExecuteBatchOptions {
  /** Builds the transfer params for a row, including signers. */
  paramsFor: (row: PayoutRowRecord) => TransferParams;
  /** Max rows in flight at once. Default 4. */
  concurrency?: number;
  onProgress?: (progress: PayoutProgress) => void | Promise<void>;
}

export interface ExecuteBatchResult {
  batch: PayoutBatch;
  succeeded: number;
  failed: number;
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  const queue = [...items];
  const runners = Array.from(
    { length: Math.max(1, Math.min(limit, queue.length)) },
    async () => {
      for (;;) {
        const next = queue.shift();
        if (next === undefined) {
          return;
        }
        await worker(next);
      }
    },
  );
  await Promise.all(runners);
}

/**
 * Executes an approved batch through the durable runtime. Each row carries a
 * deterministic idempotency key, so re-running a crashed batch replays the
 * stored result for rows that already settled instead of paying again.
 */
export async function executePayoutBatch(
  runtime: Pick<SettlementRuntime, "execute">,
  store: PayoutBatchStore,
  id: string,
  options: ExecuteBatchOptions,
): Promise<ExecuteBatchResult> {
  const batch = await requireBatch(store, id);
  const hasFailedRows = batch.rows.some((row) => row.status === "failed");
  const resumable =
    batch.state === "approved" ||
    batch.state === "executing" ||
    (batch.state === "complete" && hasFailedRows);
  if (!resumable) {
    throw new PayoutBatchError(
      "invalid_transition",
      `Batch ${id} is ${batch.state}, not approved`,
    );
  }
  batch.state = "executing";
  batch.updatedAt = Date.now();
  await store.put(batch);

  const total = batch.rows.length;
  let completed = 0;

  const report = async (row: PayoutRowRecord) => {
    completed += 1;
    await options.onProgress?.({
      batchId: batch.id,
      rowNumber: row.rowNumber,
      status: row.status,
      completed,
      total,
    });
  };

  await runWithConcurrency(batch.rows, options.concurrency ?? 4, async (row) => {
    if (row.status === "succeeded") {
      await report(row);
      return;
    }
    row.status = "executing";
    row.updatedAt = Date.now();
    try {
      const outcome = await runtime.execute(options.paramsFor(row), {
        idempotencyKey: row.idempotencyKey,
      });
      row.status = "succeeded";
      row.burnTxHash = outcome.result.burnTxHash;
      row.mintTxHash = outcome.result.mintTxHash;
      row.fee = outcome.result.fee;
      delete row.error;
    } catch (err) {
      row.status = "failed";
      row.error = err instanceof Error ? err.message : String(err);
    }
    row.updatedAt = Date.now();
    await store.put(batch);
    await report(row);
  });

  const failed = batch.rows.filter((row) => row.status === "failed").length;
  batch.state = "complete";
  batch.updatedAt = Date.now();
  await store.put(batch);

  return { batch, succeeded: total - failed, failed };
}
