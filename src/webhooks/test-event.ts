import { randomBytes, randomUUID } from "node:crypto";
import type {
  WebhookEndpoint,
  WebhookEvent,
  WebhookFetch,
} from "./contracts.js";
import {
  assertWebhookEndpoint,
  type WebhookEndpointValidationOptions,
} from "./endpoint-validation.js";
import { signWebhookPayload } from "./signature.js";

const DEFAULT_TEST_TIMEOUT_MS = 10_000;
const DEFAULT_USER_AGENT = "parabola-webhooks/0.5";

export const MASKED_WEBHOOK_SECRET = "********";

export interface MaskedWebhookEndpoint {
  id: string;
  url: string;
  secret: string;
  events?: readonly string[];
  enabled: boolean;
}

export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString("hex")}`;
}

export function maskWebhookEndpoint(
  endpoint: WebhookEndpoint,
): MaskedWebhookEndpoint {
  return {
    id: endpoint.id,
    url: endpoint.url,
    secret: MASKED_WEBHOOK_SECRET,
    ...(endpoint.events !== undefined ? { events: [...endpoint.events] } : {}),
    enabled: endpoint.enabled ?? true,
  };
}

export interface WebhookTestOptions {
  http?: WebhookFetch;
  timeoutMs?: number;
  now?: () => number;
  userAgent?: string;
  validation?: WebhookEndpointValidationOptions;
}

export interface WebhookTestResult {
  endpointId: string;
  eventId: string;
  ok: boolean;
  responseStatus?: number;
  durationMs: number;
  error?: string;
}

export async function sendWebhookTestEvent(
  endpoint: WebhookEndpoint,
  options: WebhookTestOptions = {},
): Promise<WebhookTestResult> {
  assertWebhookEndpoint(endpoint, options.validation);

  const now = options.now ?? Date.now;
  const http = options.http ?? (fetch as WebhookFetch);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS;
  const userAgent = options.userAgent ?? DEFAULT_USER_AGENT;

  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError("timeoutMs must be a positive integer");
  }

  const startedAt = now();
  const eventId = `evt_test_${randomUUID()}`;
  const event: WebhookEvent<{ endpointId: string; test: true }> = {
    id: eventId,
    type: "webhook.test",
    createdAt: startedAt,
    data: {
      endpointId: endpoint.id,
      test: true,
    },
  };

  const body = JSON.stringify(event);
  const timestamp = Math.floor(startedAt / 1_000);
  const signature = signWebhookPayload(endpoint.secret, timestamp, body);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "user-agent": userAgent,
    "x-parabola-event-id": event.id,
    "x-parabola-event-type": event.type,
    "x-parabola-delivery-id": `test:${event.id}:${endpoint.id}`,
    "x-parabola-attempt": "1",
    "x-parabola-timestamp": String(timestamp),
    "x-parabola-signature": signature,
  };

  try {
    const response = await http(endpoint.url, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const durationMs = Math.max(0, now() - startedAt);
    return {
      endpointId: endpoint.id,
      eventId,
      ok: response.ok,
      responseStatus: response.status,
      durationMs,
      ...(response.ok ? {} : { error: `HTTP ${response.status}` }),
    };
  } catch (error) {
    const durationMs = Math.max(0, now() - startedAt);
    return {
      endpointId: endpoint.id,
      eventId,
      ok: false,
      durationMs,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
