import { randomUUID } from "node:crypto";
import type { TransferRecord } from "../execution/contracts.js";
import { assertTimelineLimit, compactTimeline } from "../execution/timeline.js";
import type {
  TransferWebhookData,
  TransferWebhookEvent,
  TransferWebhookEventType,
} from "./contracts.js";

import { WEBHOOK_EVENT_SCHEMA_VERSION } from "./schemas.js";

export interface TransferWebhookEventOptions {
  id?: string;
  type?: TransferWebhookEventType;
  createdAt?: number;
  schemaVersion?: number;
  /** Include a compact phase-transition timeline in the webhook payload. */
  includeTimeline?: boolean;
  /** Optional cap on the number of compact timeline entries included. */
  maxTimelineEntries?: number;
}

function typeForRecord(record: TransferRecord): TransferWebhookEventType {
  if (record.phase === "planned" && record.approval?.status === "approved") {
    return "transfer.approved";
  }
  switch (record.phase) {
    case "awaiting_approval":
      return "transfer.approval_requested";
    case "minted":
      return "transfer.minted";
    case "pending":
      return "transfer.pending";
    case "recoverable":
      return "transfer.recoverable";
    case "failed":
      return "transfer.failed";
    default:
      return "transfer.updated";
  }
}

export function transferWebhookEvent(
  record: TransferRecord,
  options: TransferWebhookEventOptions = {},
): TransferWebhookEvent {
  const id = options.id ?? randomUUID();
  if (id === "") {
    throw new RangeError("Webhook event id must not be empty");
  }
  const createdAt = options.createdAt ?? Date.now();
  if (!Number.isFinite(createdAt)) {
    throw new RangeError("Webhook event createdAt must be finite");
  }
  assertTimelineLimit(options.maxTimelineEntries);

  const {
    timeline: rawTimeline,
    timelineTruncated,
    timelineOmittedCount,
    timelineTruncationNote,
    ...rest
  } = record;
  const data: TransferWebhookData = {
    ...rest,
    metadata: record.metadata ? { ...record.metadata } : undefined,
    tags: record.tags ? [...record.tags] : undefined,
    result: record.result ? { ...record.result } : undefined,
    ...(record.traceContext
      ? { traceContext: { ...record.traceContext } }
      : {}),
  };
  if (options.includeTimeline) {
    data.timeline = compactTimeline(rawTimeline, options.maxTimelineEntries);
    const sliceDropped = (rawTimeline?.length ?? 0) - data.timeline.length;
    if (sliceDropped > 0) {
      const omitted = (timelineOmittedCount ?? 0) + sliceDropped;
      data.timelineTruncated = true;
      data.timelineOmittedCount = omitted;
      data.timelineTruncationNote = `Timeline limited to the latest ${data.timeline.length} entries (${omitted} earlier transition(s) omitted)`;
    } else if (timelineTruncated) {
      data.timelineTruncated = true;
      data.timelineOmittedCount = timelineOmittedCount;
      data.timelineTruncationNote = timelineTruncationNote;
    }
  }

  return {
    schemaVersion: options.schemaVersion ?? WEBHOOK_EVENT_SCHEMA_VERSION,
    id,
    type: options.type ?? typeForRecord(record),
    createdAt,
    ...(record.traceContext
      ? { traceContext: { ...record.traceContext } }
      : {}),
    data,
  };
}
