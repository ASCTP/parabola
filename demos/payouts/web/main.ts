import {
  approvePayoutBatch,
  createPayoutBatch,
  executePayoutBatch,
  MemoryPayoutBatchStore,
  parsePayoutCsv,
  renderPayoutReport,
  submitPayoutBatch,
  type PayoutBatch,
  type PayoutValidationReport,
} from "../src/index.js";

const store = new MemoryPayoutBatchStore();

const csvInput = document.querySelector<HTMLInputElement>("#csv");
const reportEl = document.querySelector<HTMLDivElement>("#report");
const approverInput = document.querySelector<HTMLInputElement>("#approver");
const approveButton = document.querySelector<HTMLButtonElement>("#approve");
const approvalStatus = document.querySelector<HTMLParagraphElement>(
  "#approval-status",
);
const executeButton = document.querySelector<HTMLButtonElement>("#execute");
const progressEl = document.querySelector<HTMLProgressElement>("#progress");
const progressLabel =
  document.querySelector<HTMLParagraphElement>("#progress-label");
const downloadButton =
  document.querySelector<HTMLButtonElement>("#download");

let validation: PayoutValidationReport | undefined;
let batch: PayoutBatch | undefined;

function renderReport(report: PayoutValidationReport): void {
  if (!reportEl) {
    return;
  }
  reportEl.textContent = "";
  const summary = document.createElement("p");
  summary.textContent = `${report.rows.length} valid row(s), ${report.issues.length} issue(s)`;
  reportEl.append(summary);
  for (const issue of report.issues) {
    const line = document.createElement("div");
    line.className = "issue";
    line.textContent = `row ${issue.rowNumber}: ${issue.code} — ${issue.message}`;
    reportEl.append(line);
  }
}

csvInput?.addEventListener("change", async () => {
  const file = csvInput.files?.[0];
  if (!file) {
    return;
  }
  validation = parsePayoutCsv(await file.text());
  renderReport(validation);
  if (!validation.ok) {
    return;
  }
  batch = await createPayoutBatch(store, {
    createdBy: "uploader@example.com",
    rows: validation.rows,
  });
  batch = await submitPayoutBatch(store, batch.id);
  if (approveButton) {
    approveButton.disabled = false;
  }
});

approveButton?.addEventListener("click", async () => {
  if (!batch) {
    return;
  }
  const approver = approverInput?.value.trim() ?? "";
  try {
    batch = await approvePayoutBatch(store, batch.id, approver);
    if (approvalStatus) {
      approvalStatus.textContent = `Approved by ${approver}`;
    }
    if (executeButton) {
      executeButton.disabled = false;
    }
  } catch (err) {
    if (approvalStatus) {
      approvalStatus.textContent =
        err instanceof Error ? err.message : String(err);
    }
  }
});

executeButton?.addEventListener("click", async () => {
  if (!batch) {
    return;
  }
  const runtime = {
    execute: async () => {
      throw new Error(
        "Wire a SettlementRuntime with signers before executing in the browser",
      );
    },
  };
  const result = await executePayoutBatch(runtime, store, batch.id, {
    paramsFor: () => {
      throw new Error("paramsFor must supply signers for each row");
    },
    onProgress: (progress) => {
      if (progressEl) {
        progressEl.max = progress.total;
        progressEl.value = progress.completed;
      }
      if (progressLabel) {
        progressLabel.textContent = `row ${progress.rowNumber}: ${progress.status} (${progress.completed}/${progress.total})`;
      }
    },
  });
  batch = result.batch;
  if (downloadButton) {
    downloadButton.disabled = false;
  }
});

downloadButton?.addEventListener("click", () => {
  if (!batch) {
    return;
  }
  const blob = new Blob([renderPayoutReport(batch)], { type: "text/csv" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `payout-report-${batch.id}.csv`;
  link.click();
  URL.revokeObjectURL(url);
});
