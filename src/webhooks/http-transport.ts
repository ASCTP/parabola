import type {
  WebhookFetch,
  WebhookTransport,
  WebhookTransportMessage,
  WebhookTransportResult,
} from "./contracts.js";
import { WebhookConfigurationError } from "./errors.js";

export const DEFAULT_WEBHOOK_TRANSPORT = "http";
const DEFAULT_HTTP_TIMEOUT_MS = 10_000;

export interface HttpWebhookTransportOptions {
  http?: WebhookFetch;
  timeoutMs?: number;
  now?: () => number;
}

export function assertHttpWebhookDestination(
  destination: string,
  endpointId?: string,
): void {
  let url: URL;
  try {
    url = new URL(destination);
  } catch {
    throw new WebhookConfigurationError(
      "Webhook endpoint url must be a valid URL",
      endpointId,
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new WebhookConfigurationError(
      "Webhook endpoint url must use http or https",
      endpointId,
    );
  }
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function retryAfterMs(
  response: { headers: { get(name: string): string | null } },
  now: number,
): number | undefined {
  const raw = response.headers.get("retry-after");
  if (!raw || raw.trim() === "") {
    return undefined;
  }
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1_000;
  }
  const date = Date.parse(raw);
  if (Number.isNaN(date)) {
    return undefined;
  }
  return Math.max(0, date - now);
}

export class HttpWebhookTransport implements WebhookTransport {
  readonly name = DEFAULT_WEBHOOK_TRANSPORT;
  readonly validateDestination = assertHttpWebhookDestination;
  private readonly http: WebhookFetch;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(options: HttpWebhookTransportOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new RangeError("timeoutMs must be a positive integer");
    }
    this.http = options.http ?? (globalThis.fetch as WebhookFetch);
    this.now = options.now ?? Date.now;
  }

  async send(
    message: WebhookTransportMessage,
  ): Promise<WebhookTransportResult> {
    const response = await this.http(message.endpoint.url, {
      method: "POST",
      headers: message.headers,
      body: message.payload,
      signal: message.signal ?? AbortSignal.timeout(this.timeoutMs),
    });

    if (response.ok) {
      return {
        ok: true,
        statusCode: response.status,
      };
    }

    const retryable = isRetryableStatus(response.status);
    const retryDelayMs = retryable
      ? retryAfterMs(response, this.now())
      : undefined;
    return {
      ok: false,
      retryable,
      statusCode: response.status,
      error: `HTTP ${response.status}`,
      retryDelayMs,
    };
  }
}

export function defaultWebhookTransports(
  options: HttpWebhookTransportOptions = {},
): Record<string, WebhookTransport> {
  return {
    [DEFAULT_WEBHOOK_TRANSPORT]: new HttpWebhookTransport(options),
  };
}
