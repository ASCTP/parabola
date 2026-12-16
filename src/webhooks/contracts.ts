import type { TransferRecord } from "../execution/contracts.js";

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
  id: string;
  url: string;
  /**
   * The newest active secret's value. With `secrets` set this is a read alias kept in step by
   * `WebhookEndpointManager`; a record stored before secrets had ids has only this.
   */
  secret: string;
  /** Every signing secret, oldest first. Absent on records stored before rotation existed. */
  secrets?: readonly WebhookSecret[];
  events?: readonly string[];
  enabled?: boolean;
}

export interface WebhookEvent<T = unknown> {
  id: string;
  type: string;
  createdAt: number;
  data: T;
}

export interface WebhookDelivery {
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
}

export interface WebhookHttpResponse {
  status: number;
  ok: boolean;
  headers: { get(name: string): string | null };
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

export type TransferWebhookEventType =
  | "transfer.updated"
  | "transfer.minted"
  | "transfer.pending"
  | "transfer.recoverable"
  | "transfer.failed";

export interface TransferWebhookEvent extends WebhookEvent<TransferRecord> {
  type: TransferWebhookEventType;
}
