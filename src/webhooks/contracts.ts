import type { TransferRecord } from "../execution/contracts.js";
import type { SerializedInboxEvent } from "../indexer/inbox.js";
import type { CompactTimelineEntry } from "../execution/timeline.js";
import type { TraceContext } from "../observability.js";

export type WebhookDeliveryStatus =
  | "pending"
  | "delivering"
  | "delivered"
  | "failed";

export type WebhookSecretState = "active" | "retiring";

/** One signing secret of an endpoint. */
export interface WebhookSecret {
  /** Names the secret in the signature header: letters, digits, `_` and `-`, at most 64. */
  id: string;
  value: string;
  /** Milliseconds since the epoch. The newest active secret signs. */
  createdAt: number;
  state: WebhookSecretState;
  /** For a retiring secret: when it stops signing, in milliseconds since the epoch. */
  expiresAt?: number;
}

export interface WebhookEndpoint {
  /** Persisted record schema version. Missing values are treated as version 1. */
  schemaVersion?: number;
  id: string;
  url: string;
  /**
   * The newest active secret's value. With `secrets` set this is a read alias kept in step by
   * `WebhookEndpointManager`; a record stored before secrets had ids has only this.
   */
  secret: string;
  /** Every signing secret, oldest first. Absent on records stored before rotation existed. */
  secrets?: readonly WebhookSecret[];
  transport?: string;
  events?: readonly string[];
  enabled?: boolean;
  topic?: string;
  queueUrl?: string;
  signingKeyId?: string;
}

export interface WebhookEvent<T = unknown> {
  schemaVersion?: number;
  id: string;
  type: string;
  createdAt: number;
  data: T;
  traceContext?: TraceContext;
}

export type WebhookDeliveryAttemptOutcome = "delivered" | "retry" | "failed";

export interface WebhookDeliveryAttempt {
  attempt: number;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  outcome: WebhookDeliveryAttemptOutcome;
  responseStatus?: number;
  responseBody?: string;
  error?: string;
}

export interface WebhookDelivery {
  /** Persisted record schema version. Missing values are treated as version 1. */
  schemaVersion?: number;
  id: string;
  eventId: string;
  endpointId: string;
  url: string;
  status: WebhookDeliveryStatus;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: number;
  createdAt: number;
  updatedAt: number;
  deliveredAt?: number;
  responseStatus?: number;
  lastError?: string;
  attemptLog?: WebhookDeliveryAttempt[];
  traceContext?: TraceContext;
  event: WebhookEvent;
}

export interface WebhookEndpointStore {
  get(id: string): Promise<WebhookEndpoint | undefined>;
  list(): Promise<WebhookEndpoint[]>;
  create(endpoint: WebhookEndpoint): Promise<boolean>;
  put(endpoint: WebhookEndpoint): Promise<void>;
  delete(id: string): Promise<void>;
}

export interface WebhookDeliveryStore {
  get(id: string): Promise<WebhookDelivery | undefined>;
  list(): Promise<WebhookDelivery[]>;
  listDue(now: number, limit?: number): Promise<WebhookDelivery[]>;
  listFailed(limit?: number): Promise<WebhookDelivery[]>;
  create(delivery: WebhookDelivery): Promise<boolean>;
  put(delivery: WebhookDelivery): Promise<void>;
  delete(id: string): Promise<void>;
  /**
   * Optional. Atomically marks up to `limit` due deliveries `delivering`,
   * leased to `owner` for `leaseMs`, and returns them in due order. A
   * delivery whose lease has expired is due again. Stores that implement it
   * let several dispatchers share one queue without attempting a delivery
   * twice at once; `WebhookDispatcher` uses it when present and `listDue`
   * otherwise. Writing the delivery back with `put` ends the lease.
   */
  claimDue?(
    now: number,
    limit: number,
    owner: string,
    leaseMs: number,
  ): Promise<WebhookDelivery[]>;
}

export interface WebhookHttpResponse {
  status: number;
  ok: boolean;
  headers: { get(name: string): string | null };
  text?: () => Promise<string>;
}

export interface WebhookHttpRequest {
  method: "POST";
  headers: Record<string, string>;
  body: string;
  signal?: AbortSignal;
}

export type WebhookFetch = (
  url: string,
  request: WebhookHttpRequest,
) => Promise<WebhookHttpResponse>;

export interface WebhookTransportMessage {
  delivery: WebhookDelivery;
  endpoint: WebhookEndpoint;
  payload: string;
  timestamp: number;
  signature: string;
  keyId?: string;
  headers: Record<string, string>;
  signal?: AbortSignal;
}

export interface WebhookTransportResult {
  ok: boolean;
  retryable?: boolean;
  statusCode?: number;
  responseBody?: string;
  error?: string;
  retryDelayMs?: number;
  metadata?: Record<string, string>;
}

export type WebhookDestinationValidator = (
  destination: string,
  endpointId?: string,
) => void;

export interface WebhookTransport {
  readonly name: string;
  validateDestination?: WebhookDestinationValidator;
  send(message: WebhookTransportMessage): Promise<WebhookTransportResult>;
}

export type WebhookTransportRegistry = Readonly<
  Record<string, WebhookTransport>
>;

export type TransferWebhookEventType =
  | "transfer.updated"
  | "transfer.minted"
  | "transfer.pending"
  | "transfer.recoverable"
  | "transfer.failed"
  | "transfer.approval_requested"
  | "transfer.approved"
  | "transfer.stuck"
  | "transfer.quarantined";

export type TransferWebhookData = Omit<
  TransferRecord,
  | "timeline"
  | "timelineTruncated"
  | "timelineOmittedCount"
  | "timelineTruncationNote"
> & {
  timeline?: CompactTimelineEntry[];
  timelineTruncated?: boolean;
  timelineOmittedCount?: number;
  timelineTruncationNote?: string;
};

export interface TransferWebhookEvent
  extends WebhookEvent<TransferWebhookData> {
  schemaVersion: number;
  type: TransferWebhookEventType;
}

export type InboxWebhookEventType = "inbox.event.recorded";

export interface InboxWebhookEvent extends WebhookEvent<SerializedInboxEvent> {
  type: InboxWebhookEventType;
}
