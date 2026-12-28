import type { TransferStore } from "../execution/contracts.js";

export type AuditFindingCategory =
  | "unrecorded_burn"
  | "unrecorded_mint"
  | "missing_chain_burn"
  | "missing_chain_mint"
  | "amount_mismatch"
  | "recipient_mismatch";

export interface AuditFinding {
  category: AuditFindingCategory;
  idempotencyKey?: string;
  burnTxHash?: string;
  mintTxHash?: string;
  expected?: string;
  actual?: string;
}

export interface AuditBurnEvent {
  burnTxHash: string;
  amount: string;
  recipient: string;
  timestamp?: number;
}

export interface AuditMintEvent {
  mintTxHash: string;
  burnTxHash?: string;
  timestamp?: number;
}

export interface AuditSettlementOptions {
  burns: readonly AuditBurnEvent[];
  mints: readonly AuditMintEvent[];
  windowStartMs?: number;
  windowEndMs?: number;
  /** Tolerance in ms for recently updated in-flight transfers. Default: 300_000 (5 min). */
  inFlightToleranceMs?: number;
  now?: () => number;
}

export interface AuditSettlementReport {
  clean: boolean;
  recordsChecked: number;
  findings: AuditFinding[];
  counts: Record<AuditFindingCategory, number>;
}

const DEFAULT_IN_FLIGHT_TOLERANCE_MS = 300_000;

/**
 * Read-only reconciliation audit comparing stored transfer records against
 * observed on-chain burn and mint events over a time window to detect drift.
 */
export async function auditSettlement(
  store: Pick<TransferStore, "list">,
  options: AuditSettlementOptions,
): Promise<AuditSettlementReport> {
  const now = (options.now ?? (() => Date.now()))();
  const toleranceMs =
    options.inFlightToleranceMs ?? DEFAULT_IN_FLIGHT_TOLERANCE_MS;

  const allRecords = await store.list();
  const records = allRecords.filter((record) => {
    if (
      options.windowStartMs !== undefined &&
      record.createdAt < options.windowStartMs
    ) {
      return false;
    }
    if (
      options.windowEndMs !== undefined &&
      record.createdAt > options.windowEndMs
    ) {
      return false;
    }
    return true;
  });

  const burnsByHash = new Map<string, AuditBurnEvent>();
  for (const burn of options.burns) {
    burnsByHash.set(burn.burnTxHash, burn);
  }

  const mintsByHash = new Map<string, AuditMintEvent>();
  for (const mint of options.mints) {
    mintsByHash.set(mint.mintTxHash, mint);
  }

  const recordBurnHashes = new Set<string>();
  const recordMintHashes = new Set<string>();
  for (const record of allRecords) {
    if (record.burnTxHash) {
      recordBurnHashes.add(record.burnTxHash);
    }
    if (record.mintTxHash) {
      recordMintHashes.add(record.mintTxHash);
    }
  }
  const findings: AuditFinding[] = [];

  for (const record of records) {
    const inFlight = now - record.updatedAt < toleranceMs;

    if (record.burnTxHash) {
      const chainBurn = burnsByHash.get(record.burnTxHash);
      if (!chainBurn) {
        if (!inFlight) {
          findings.push({
            category: "missing_chain_burn",
            idempotencyKey: record.idempotencyKey,
            burnTxHash: record.burnTxHash,
          });
        }
      } else {
        if (chainBurn.amount !== record.amount) {
          findings.push({
            category: "amount_mismatch",
            idempotencyKey: record.idempotencyKey,
            burnTxHash: record.burnTxHash,
            expected: record.amount,
            actual: chainBurn.amount,
          });
        }
        if (chainBurn.recipient !== record.recipient) {
          findings.push({
            category: "recipient_mismatch",
            idempotencyKey: record.idempotencyKey,
            burnTxHash: record.burnTxHash,
            expected: record.recipient,
            actual: chainBurn.recipient,
          });
        }
      }
    }

    if (record.phase === "minted") {
      if (record.mintTxHash) {
        if (!mintsByHash.has(record.mintTxHash) && !inFlight) {
          findings.push({
            category: "missing_chain_mint",
            idempotencyKey: record.idempotencyKey,
            mintTxHash: record.mintTxHash,
          });
        }
      } else if (!inFlight) {
        findings.push({
          category: "missing_chain_mint",
          idempotencyKey: record.idempotencyKey,
        });
      }
    }
  }

  for (const burn of options.burns) {
    if (!recordBurnHashes.has(burn.burnTxHash)) {
      findings.push({
        category: "unrecorded_burn",
        burnTxHash: burn.burnTxHash,
        actual: burn.amount,
      });
    }
  }

  for (const mint of options.mints) {
    if (!recordMintHashes.has(mint.mintTxHash)) {
      findings.push({
        category: "unrecorded_mint",
        mintTxHash: mint.mintTxHash,
        burnTxHash: mint.burnTxHash,
      });
    }
  }

  const counts: Record<AuditFindingCategory, number> = {
    unrecorded_burn: 0,
    unrecorded_mint: 0,
    missing_chain_burn: 0,
    missing_chain_mint: 0,
    amount_mismatch: 0,
    recipient_mismatch: 0,
  };
  for (const finding of findings) {
    counts[finding.category] += 1;
  }

  return {
    clean: findings.length === 0,
    recordsChecked: records.length,
    findings,
    counts,
  };
}
