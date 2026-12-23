import { randomUUID } from "node:crypto";
import { serializeInboxEvent, type InboxEvent } from "../indexer/inbox.js";
import type { InboxWebhookEvent } from "./contracts.js";

export interface InboxWebhookEventOptions {
  id?: string;
  createdAt?: number;
}

export function inboxWebhookEvent(
  entry: InboxEvent,
  options: InboxWebhookEventOptions = {},
): InboxWebhookEvent {
  const id = options.id ?? randomUUID();
  if (id === "") {
    throw new RangeError("Webhook event id must not be empty");
  }
  const createdAt = options.createdAt ?? Date.now();
  if (!Number.isFinite(createdAt)) {
    throw new RangeError("Webhook event createdAt must be finite");
  }

  return {
    id,
    type: "inbox.event.recorded",
    createdAt,
    data: serializeInboxEvent(entry),
  };
}
