import {
  redactSensitiveValue,
  type RedactionOptions,
} from "./error-reporting.js";
import type {
  LegacySettlementLogRecord,
  SettlementLogEntry,
  SettlementLogger,
  SettlementLogRecord,
} from "./observability.js";

/** Every event name Parabola emits. A new emitter adds its name here and to the README table. */
export const PARABOLA_LOG_EVENTS = {
  "auth.failed": "A request presented a missing or unknown bearer token.",
  "auth.blocked":
    "A request was refused because its address failed too many times.",
  "api.request.completed":
    "An operations API request that named a transfer, or that failed, completed.",
  "store.request.completed":
    "A store server request that named a transfer, or that failed, completed.",
  "indexer.stream.state": "An Arc log watcher changed state.",
  "indexer.task.failed":
    "An indexer worker task or stream threw. The worker retries it.",
  "indexer.transfer.reconciled":
    "A chain event was matched to a transfer and its record was updated.",
  "webhook.delivery.enqueued": "A delivery was stored for an endpoint.",
  "webhook.delivery.delivered": "The endpoint accepted a delivery.",
  "webhook.delivery.retry":
    "A delivery attempt failed and another one is scheduled.",
  "webhook.delivery.failed":
    "A delivery failed for good and waits for a manual replay.",
  "webhook.delivery.replayed": "A failed delivery was queued again.",
} as const;

export type SettlementLogEvent = keyof typeof PARABOLA_LOG_EVENTS;

/** Puts an entry in the log schema, in field order, and masks every secret in it. */
export function redactLogEntry(
  entry: SettlementLogEntry | LegacySettlementLogRecord,
  options?: RedactionOptions,
): SettlementLogEntry & { time: number } {
  const input: Partial<SettlementLogRecord> = entry;
  return redactSensitiveValue(
    {
      time: input.time ?? input.timestamp ?? Date.now(),
      level: input.level,
      component: input.component ?? "app",
      event: input.event,
      message: input.message ?? input.event,
      transferKey: input.transferKey,
      traceId: input.traceId,
      context: input.context ?? input.fields,
    },
    new WeakSet(),
    options,
  ) as SettlementLogEntry & { time: number };
}

/** A redacted entry that also answers to the field names loggers read before the schema. */
export function toLogRecord(
  entry: SettlementLogEntry | LegacySettlementLogRecord,
  options?: RedactionOptions,
): SettlementLogRecord {
  const record = redactLogEntry(entry, options);
  return { ...record, timestamp: record.time, fields: record.context };
}

/**
 * How every component logs. The event name is checked against the catalog at compile time, and the
 * record is redacted before any logger sees it, so a custom logger is covered as well.
 */
export function emitLog(
  logger: SettlementLogger | undefined,
  entry: SettlementLogEntry & { event: SettlementLogEvent },
): void {
  if (!logger) {
    return;
  }
  try {
    logger.log(toLogRecord(entry));
  } catch {
    // A failing log sink must never affect the operation it describes.
  }
}
