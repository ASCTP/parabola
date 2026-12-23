import type { TransferParams } from "@asctp/parabola";
import type { SettlementRuntime } from "@asctp/parabola/runtime";
import type { PayoutIssue, PayoutRow, PayoutValidationReport } from "./types.js";

export interface SimulatePayoutsOptions {
  /** Builds the transfer params for a row, including signers. */
  paramsFor: (row: PayoutRow) => TransferParams;
}

/**
 * Dry-runs every row through the settlement kernel before money moves. The
 * kernel's simulateTransfer checks signers, balances and destination
 * readiness without broadcasting, so problems surface with a row number.
 */
export async function simulatePayoutRows(
  kernel: Pick<SettlementRuntime, "simulateTransfer">,
  report: PayoutValidationReport,
  options: SimulatePayoutsOptions,
): Promise<PayoutValidationReport> {
  const issues: PayoutIssue[] = [...report.issues];

  for (const row of report.rows) {
    try {
      await kernel.simulateTransfer(options.paramsFor(row));
    } catch (err) {
      issues.push({
        rowNumber: row.rowNumber,
        code: "simulation_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  issues.sort((a, b) => a.rowNumber - b.rowNumber);
  return { rows: report.rows, issues, ok: issues.length === 0 };
}
