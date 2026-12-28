# Batch payouts

A reference payout application: upload a CSV of transfers, validate and
simulate every row, require a second approver, then execute through the durable
runtime with per-row progress and a downloadable result report.

## Flow

1. **Upload** — `parsePayoutCsv()` reads `from,to,amount,recipient,speed[,network]`
   and reports every problem with the row number it came from.
2. **Review** — `simulatePayoutRows()` dry-runs each row through the settlement
   kernel's `simulateTransfer`, so signers, balances and destination readiness
   are checked without broadcasting.
3. **Approve** — a batch moves `draft → pending_approval → approved`. Approval
   by the creator is rejected.
4. **Execute** — `executePayoutBatch()` runs the approved batch through
   `SettlementRuntime.execute()` with a concurrency limit. Each row's
   idempotency key is `payout:<batchId>:<rowNumber>`, so a crashed run resumes
   without repeating any payout.
5. **Report** — `renderPayoutReport()` renders a CSV built straight from the
   stored row records.

## Layout

- `src/` — CSV parsing, validation, batch state machine, execution, report.
- `web/` — a small interface for upload, review, approval, status and download.

## Usage

```ts
import { createSettlementRuntime } from "@asctp/parabola/runtime";
import {
  approvePayoutBatch,
  createPayoutBatch,
  executePayoutBatch,
  MemoryPayoutBatchStore,
  parsePayoutCsv,
  renderPayoutReport,
  submitPayoutBatch,
} from "./src/index.js";

const store = new MemoryPayoutBatchStore();
const report = parsePayoutCsv(csvText);
if (!report.ok) throw new Error(JSON.stringify(report.issues));

const draft = await createPayoutBatch(store, {
  createdBy: "alice",
  rows: report.rows,
});
await submitPayoutBatch(store, draft.id);
await approvePayoutBatch(store, draft.id, "bob");

const runtime = createSettlementRuntime(transferStore);
const { batch } = await executePayoutBatch(runtime, store, draft.id, {
  paramsFor: (row) => ({ ...row, signer, options: { destinationSigner } }),
  concurrency: 4,
  onProgress: (event) => console.log(event),
});

console.log(renderPayoutReport(batch));
```
