import { createHash } from "node:crypto";
import type { TransferRecord, TransferStore } from "./execution/contracts.js";
import type { ReconcileTransferOutcome } from "./execution/reconciler.js";
import { emitLog, type SettlementLogEvent } from "./logging.js";
import { isValidTraceContext, type SettlementLogger } from "./observability.js";

/** Enough of a record to name the transfer in a log. */
export type TransferReference = Pick<
  TransferRecord,
  "idempotencyKey" | "traceContext"
>;

/**
 * The log fields that tie an event to a transfer. `traceId` is the transfer's own trace when it has
 * one, so logs line up with its spans. Otherwise it is the first 32 hex characters of the SHA-256
 * of the key, which every process computes alike.
 */
export function transferLogFields(transfer: TransferReference): {
  transferKey: string;
  traceId: string;
} {
  const { idempotencyKey, traceContext } = transfer;
  return {
    transferKey: idempotencyKey,
    traceId: isValidTraceContext(traceContext)
      ? traceContext.traceId.toLowerCase()
      : createHash("sha256").update(idempotencyKey).digest("hex").slice(0, 32),
  };
}

/** Reads the record for its trace. Logging must not fail a request, so a read error keeps the key. */
export async function transferReference(
  store: Pick<TransferStore, "get">,
  idempotencyKey: string,
): Promise<TransferReference> {
  try {
    return (await store.get(idempotencyKey)) ?? { idempotencyKey };
  } catch {
    return { idempotencyKey };
  }
}

export interface RequestLog {
  component: string;
  event: SettlementLogEvent;
  method: string;
  route: string;
  status: number;
  durationMs: number;
  transfer?: TransferReference;
  traceId?: string;
  error?: unknown;
}

/** Logs a request that named a transfer or failed. Probes and list reads stay out of the log. */
export function logRequest(
  logger: SettlementLogger | undefined,
  request: RequestLog,
): void {
  const { component, event, transfer, traceId, error, ...context } = request;
  const { method, route, status } = context;
  // A failure after the headers were sent keeps its successful status.
  const failed = status >= 500 || (error !== undefined && status < 400);
  if (!transfer && !failed) {
    return;
  }
  const level = method === "GET" ? "debug" : "info";
  emitLog(logger, {
    level: failed ? "error" : status >= 400 ? "warn" : level,
    component,
    event,
    message: `${method} ${route} ${failed ? "failed" : "completed"} with ${status}`,
    ...(transfer ? transferLogFields(transfer) : { traceId }),
    context: {
      ...context,
      ...(error === undefined
        ? {}
        : { error: error instanceof Error ? error.message : String(error) }),
    },
  });
}

/** Logs each transfer an indexer run settled. `context` says which task or stream did it. */
export function logReconciled(
  logger: SettlementLogger | undefined,
  component: string,
  context: Record<string, unknown>,
  outcomes: readonly ReconcileTransferOutcome[],
): void {
  for (const { record } of outcomes) {
    emitLog(logger, {
      level: "info",
      component,
      event: "indexer.transfer.reconciled",
      message: `Transfer reconciled to ${record.phase}`,
      ...transferLogFields(record),
      context: {
        ...context,
        phase: record.phase,
        burnTxHash: record.burnTxHash,
        mintTxHash: record.mintTxHash,
      },
    });
  }
}
