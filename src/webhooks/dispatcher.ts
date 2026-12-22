import {
  appendAttemptLog,
  DEFAULT_MAX_ATTEMPT_LOG_ENTRIES,
  DEFAULT_MAX_RESPONSE_BODY_CHARS,
  sanitizeAttemptText,
} from "./attempt-history.js";
import {
  type ErrorReporter,
  reportUnexpectedError,
} from "../error-reporting.js";
import {
  injectTraceContext,
  isValidTraceContext,
  runInSpan,
  type SettlementLogger,
  type SettlementMetrics,
  type SettlementTracer,
  type SpanAttributes,
  type TraceContext,
} from "../observability.js";
import type {
  WebhookDelivery,
  WebhookDeliveryAttemptOutcome,
  WebhookDeliveryStatus,
  WebhookDeliveryStore,
  WebhookEndpoint,
  WebhookEndpointStore,
  WebhookEvent,
  WebhookFetch,
  WebhookTransport,
  WebhookTransportRegistry,
} from "./contracts.js";
import {
  assertWebhookEndpoint,
  assertWebhookEndpoints,
} from "./endpoint-validation.js";
import {
  InvalidWebhookEventError,
  WebhookConfigurationError,
  WebhookDeliveryNotFoundError,
  WebhookDeliveryStateError,
} from "./errors.js";
import {
  DEFAULT_WEBHOOK_TRANSPORT,
  defaultWebhookTransports,
} from "./http-transport.js";
import { signWebhookPayload } from "./signature.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_BASE_DELAY_MS = 1_000;
const DEFAULT_MAX_DELAY_MS = 60_000;
const DEFAULT_BATCH_SIZE = 100;
const DEFAULT_USER_AGENT = "parabola-webhooks/0.4";

export interface WebhookDispatcherOptions {
  endpoints?: readonly WebhookEndpoint[];
  endpointStore?: WebhookEndpointStore;
  store: WebhookDeliveryStore;
  transports?: WebhookTransportRegistry;
  http?: WebhookFetch;
  timeoutMs?: number;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  batchSize?: number;
  maxAttemptLogEntries?: number;
  maxResponseBodyChars?: number;
  metrics?: SettlementMetrics;
  logger?: SettlementLogger;
  errorReporter?: ErrorReporter;
  tracer?: SettlementTracer;
  now?: () => number;
  userAgent?: string;
}

export interface WebhookDeliveryResult {
  deliveryId: string;
  eventId: string;
  endpointId: string;
  status: WebhookDeliveryStatus;
  attempts: number;
  responseStatus?: number;
  error?: string;
}

export interface WebhookDispatchResult {
  startedAt: number;
  finishedAt: number;
  deliveries: WebhookDeliveryResult[];
}

type DeliveryOutcome = WebhookDeliveryAttemptOutcome;

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer`);
  }
}

function cloneEvent(event: WebhookEvent): WebhookEvent {
  return {
    ...event,
    ...(event.traceContext ? { traceContext: { ...event.traceContext } } : {}),
    data: structuredClone(event.data),
  };
}

function extractRecordTraceContext(data: unknown): TraceContext | undefined {
  if (!data || typeof data !== "object") {
    return undefined;
  }
  const candidate = (data as { traceContext?: TraceContext }).traceContext;
  return isValidTraceContext(candidate) ? { ...candidate } : undefined;
}

function extractTransferAttributes(data: unknown): SpanAttributes {
  if (!data || typeof data !== "object") {
    return {};
  }
  const record = data as Record<string, unknown>;
  const attributes: SpanAttributes = {};
  if (typeof record.from === "string" && typeof record.to === "string") {
    attributes["parabola.route"] = `${record.from}->${record.to}`;
  }
  if (typeof record.network === "string") {
    attributes["parabola.network"] = record.network;
  }
  if (typeof record.idempotencyKey === "string") {
    attributes["parabola.idempotency_key"] = record.idempotencyKey;
  }
  if (typeof record.burnTxHash === "string") {
    attributes["parabola.tx.burn"] = record.burnTxHash;
  }
  if (typeof record.mintTxHash === "string") {
    attributes["parabola.tx.mint"] = record.mintTxHash;
  }
  return attributes;
}

function acceptRetryDelay(
  retryDelayMs: number | undefined,
): number | undefined {
  return retryDelayMs !== undefined &&
    Number.isFinite(retryDelayMs) &&
    retryDelayMs >= 0
    ? retryDelayMs
    : undefined;
}

function sanitizeResponseBody(
  body: string | undefined,
  maxChars: number,
  secrets: readonly string[],
): string | undefined {
  if (body === undefined || body === "") {
    return undefined;
  }
  return sanitizeAttemptText(body, maxChars, secrets);
}

function resolveTransports(
  options: WebhookDispatcherOptions,
  timeoutMs: number,
  now: () => number,
  maxResponseBodyChars: number,
): WebhookTransportRegistry {
  const registry: Record<string, WebhookTransport> = defaultWebhookTransports({
    http: options.http ?? (fetch as WebhookFetch),
    timeoutMs,
    now,
    maxResponseBodyChars,
  });
  if (options.transports) {
    for (const [key, transport] of Object.entries(options.transports)) {
      if (key.trim() === "" || typeof transport?.send !== "function") {
        throw new WebhookConfigurationError(
          `Webhook transport ${key || "<empty>"} must provide a send function`,
        );
      }
      registry[key] = transport;
    }
  }
  return registry;
}

function endpointMap(
  endpoints: readonly WebhookEndpoint[],
  transports: WebhookTransportRegistry,
): Map<string, WebhookEndpoint> {
  assertWebhookEndpoints(endpoints, { transports });
  return new Map(endpoints.map((endpoint) => [endpoint.id, endpoint]));
}

function matchesEvent(endpoint: WebhookEndpoint, event: WebhookEvent): boolean {
  if (endpoint.enabled === false) {
    return false;
  }
  if (!endpoint.events) {
    return true;
  }
  return endpoint.events.includes("*") || endpoint.events.includes(event.type);
}

export function webhookDeliveryId(eventId: string, endpointId: string): string {
  if (eventId === "" || endpointId === "") {
    throw new RangeError("Webhook event id and endpoint id must not be empty");
  }
  return `${eventId.length}:${eventId}:${endpointId}`;
}

function transferKeyFromEvent(event: WebhookEvent): string | undefined {
  const data = event.data as Record<string, unknown> | undefined;
  if (
    data &&
    typeof data.idempotencyKey === "string" &&
    data.idempotencyKey.length > 0
  ) {
    return data.idempotencyKey;
  }
  return undefined;
}

export class WebhookDispatcher {
  private readonly endpoints: Map<string, WebhookEndpoint> | undefined;
  private readonly endpointStore: WebhookEndpointStore | undefined;
  private readonly store: WebhookDeliveryStore;
  private readonly transports: WebhookTransportRegistry;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly batchSize: number;
  private readonly maxAttemptLogEntries: number;
  private readonly maxResponseBodyChars: number;
  private readonly metrics?: SettlementMetrics;
  private readonly logger?: SettlementLogger;
  private readonly errorReporter?: ErrorReporter;
  private readonly tracer?: SettlementTracer;
  private readonly now: () => number;
  private readonly userAgent: string;
  private inFlight: Promise<WebhookDispatchResult> | undefined;

  constructor(options: WebhookDispatcherOptions) {
    if (
      (options.endpoints === undefined) ===
      (options.endpointStore === undefined)
    ) {
      throw new WebhookConfigurationError(
        "Provide either endpoints or endpointStore",
      );
    }
    this.store = options.store;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
    this.maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
    this.maxAttemptLogEntries =
      options.maxAttemptLogEntries ?? DEFAULT_MAX_ATTEMPT_LOG_ENTRIES;
    this.maxResponseBodyChars =
      options.maxResponseBodyChars ?? DEFAULT_MAX_RESPONSE_BODY_CHARS;
    this.metrics = options.metrics;
    this.logger = options.logger;
    this.errorReporter = options.errorReporter;
    this.tracer = options.tracer;
    this.now = options.now ?? Date.now;
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;

    assertPositiveInteger("timeoutMs", this.timeoutMs);
    assertPositiveInteger("maxAttempts", this.maxAttempts);
    assertPositiveInteger("baseDelayMs", this.baseDelayMs);
    assertPositiveInteger("maxDelayMs", this.maxDelayMs);
    assertPositiveInteger("batchSize", this.batchSize);
    assertPositiveInteger("maxAttemptLogEntries", this.maxAttemptLogEntries);
    assertPositiveInteger("maxResponseBodyChars", this.maxResponseBodyChars);

    this.transports = resolveTransports(
      options,
      this.timeoutMs,
      this.now,
      this.maxResponseBodyChars,
    );
    this.endpoints =
      options.endpoints === undefined
        ? undefined
        : endpointMap(options.endpoints, this.transports);
    this.endpointStore = options.endpointStore;
  }

  listEndpoints(): Promise<WebhookEndpoint[]> {
    return this.loadEndpoints();
  }

  listFailed(limit?: number): Promise<WebhookDelivery[]> {
    return this.store.listFailed(limit);
  }

  async redeliver(
    deliveryId: string,
    actor?: string,
  ): Promise<WebhookDelivery> {
    const delivery = await this.store.get(deliveryId);
    if (!delivery) {
      throw new WebhookDeliveryNotFoundError(deliveryId);
    }
    if (delivery.status !== "failed") {
      throw new WebhookDeliveryStateError(deliveryId, delivery.status);
    }

    const now = this.now();
    delivery.status = "pending";
    delivery.attempts = 0;
    delivery.nextAttemptAt = now;
    delivery.updatedAt = now;
    delete delivery.deliveredAt;
    delete delivery.responseStatus;
    delete delivery.lastError;
    await this.store.put(delivery);

    this.metrics?.counter("parabola_webhook_replay_total", 1, {
      endpoint_id: delivery.endpointId,
    });
    const transferKey = transferKeyFromEvent(delivery.event);
    this.logger?.log({
      time: new Date(now).toISOString(),
      level: "info",
      component: "dispatcher",
      event: "webhook.delivery.replayed",
      message: `Replayed webhook delivery ${delivery.id}`,
      transferKey,
      traceId: transferKey ? transferTraceId(transferKey) : undefined,
      context: {
        deliveryId: delivery.id,
        eventId: delivery.eventId,
        endpointId: delivery.endpointId,
      },
    });

    if (this.auditLog) {
      await this.auditLog.append({
        action: "webhook.redeliver",
        actor: actor ?? this.actor ?? defaultCliActor(),
        target: delivery.id,
        timestamp: now,
        outcome: "ok",
        details: {
          eventId: delivery.eventId,
          endpointId: delivery.endpointId,
        },
      });
    }

    return delivery;
  }

  private async loadEndpoints(): Promise<WebhookEndpoint[]> {
    if (this.endpoints) {
      return [...this.endpoints.values()];
    }
    const endpoints = (await this.endpointStore?.list()) ?? [];
    assertWebhookEndpoints(endpoints, {
      transports: this.transports,
      allowUnregisteredTransport: true,
    });
    return endpoints;
  }

  private async endpointFor(id: string): Promise<WebhookEndpoint | undefined> {
    if (this.endpoints) {
      return this.endpoints.get(id);
    }
    const endpoint = await this.endpointStore?.get(id);
    if (endpoint) {
      assertWebhookEndpoint(endpoint, {
        transports: this.transports,
        allowUnregisteredTransport: true,
      });
    }
    return endpoint;
  }

  async enqueue(event: WebhookEvent): Promise<WebhookDelivery[]> {
    if (typeof event.id !== "string" || event.id.trim() === "") {
      throw new InvalidWebhookEventError("Webhook event id must not be empty");
    }
    if (typeof event.type !== "string" || event.type.trim() === "") {
      throw new InvalidWebhookEventError(
        "Webhook event type must not be empty",
      );
    }
    if (!Number.isFinite(event.createdAt)) {
      throw new InvalidWebhookEventError(
        "Webhook event createdAt must be finite",
      );
    }

    const now = this.now();
    const created: WebhookDelivery[] = [];
    const endpoints = await this.loadEndpoints();

    for (const endpoint of endpoints) {
      if (!matchesEvent(endpoint, event)) {
        continue;
      }
      const traceContext =
        (isValidTraceContext(event.traceContext)
          ? { ...event.traceContext }
          : undefined) ?? extractRecordTraceContext(event.data);
      const delivery: WebhookDelivery = {
        id: webhookDeliveryId(event.id, endpoint.id),
        eventId: event.id,
        endpointId: endpoint.id,
        url: endpoint.url,
        status: "pending",
        attempts: 0,
        maxAttempts: this.maxAttempts,
        nextAttemptAt: now,
        createdAt: now,
        updatedAt: now,
        attemptLog: [],
        ...(traceContext ? { traceContext } : {}),
        event: cloneEvent(event),
      };
      if (!(await this.store.create(delivery))) {
        continue;
      }
      created.push(delivery);
      this.metrics?.counter("parabola_webhook_enqueued_total", 1, {
        event_type: event.type,
        endpoint_id: endpoint.id,
      });
      const transferKey = transferKeyFromEvent(event);
      this.logger?.log({
        time: new Date(now).toISOString(),
        level: "info",
        component: "dispatcher",
        event: "webhook.delivery.enqueued",
        message: `Enqueued webhook delivery ${delivery.id}`,
        transferKey,
        traceId: transferKey ? transferTraceId(transferKey) : undefined,
        context: {
          deliveryId: delivery.id,
          eventId: delivery.eventId,
          eventType: event.type,
          endpointId: endpoint.id,
        },
      });
    }

    return created;
  }

  dispatchDue(now = this.now()): Promise<WebhookDispatchResult> {
    if (this.inFlight) {
      return this.inFlight;
    }
    let run: Promise<WebhookDispatchResult>;
    run = this.runDispatch(now).finally(() => {
      if (this.inFlight === run) {
        this.inFlight = undefined;
      }
    });
    this.inFlight = run;
    return run;
  }

  private async runDispatch(now: number): Promise<WebhookDispatchResult> {
    const startedAt = this.now();
    const due = await this.store.listDue(now, this.batchSize);
    const deliveries: WebhookDeliveryResult[] = [];
    for (const delivery of due) {
      deliveries.push(await this.deliver(delivery));
    }
    return {
      startedAt,
      finishedAt: this.now(),
      deliveries,
    };
  }

  private async deliver(
    delivery: WebhookDelivery,
  ): Promise<WebhookDeliveryResult> {
    const endpoint = await this.endpointFor(delivery.endpointId);
    if (!endpoint || endpoint.enabled === false) {
      const finishedAt = this.now();
      delivery.status = "failed";
      delivery.attempts += 1;
      delivery.lastError = endpoint
        ? "Webhook endpoint is disabled"
        : "Webhook endpoint is no longer configured";
      delivery.updatedAt = finishedAt;
      delivery.attemptLog = appendAttemptLog(
        delivery.attemptLog,
        {
          attempt: delivery.attempts,
          startedAt: finishedAt,
          finishedAt,
          durationMs: 0,
          outcome: "failed",
          error: delivery.lastError,
        },
        this.maxAttemptLogEntries,
      );
      await this.store.put(delivery);
      this.recordOutcome(delivery, "failed", 0);
      return this.resultFor(delivery);
    }

    if (delivery.status !== "pending") {
      return this.resultFor(delivery);
    }

    const transportName = endpoint.transport ?? DEFAULT_WEBHOOK_TRANSPORT;
    const transport = Object.hasOwn(this.transports, transportName)
      ? this.transports[transportName]
      : undefined;
    if (!transport) {
      const finishedAt = this.now();
      delivery.status = "failed";
      delivery.attempts += 1;
      delivery.lastError = `Webhook transport ${transportName} is not registered`;
      delivery.updatedAt = finishedAt;
      delivery.attemptLog = appendAttemptLog(
        delivery.attemptLog,
        {
          attempt: delivery.attempts,
          startedAt: finishedAt,
          finishedAt,
          durationMs: 0,
          outcome: "failed",
          error: delivery.lastError,
        },
        this.maxAttemptLogEntries,
      );
      await this.store.put(delivery);
      this.recordOutcome(delivery, "failed", 0);
      return this.resultFor(delivery);
    }

    const startedAt = this.now();
    const attempt = delivery.attempts + 1;
    delivery.status = "delivering";
    delivery.attempts = attempt;

    const payload = JSON.stringify(delivery.event, (_key, value) =>
      typeof value === "bigint" ? value.toString() : value,
    );
    const timestamp = Math.floor(startedAt / 1_000);
    const signature = signWebhookPayload(endpoint.secret, timestamp, payload);
    const secrets = [endpoint.secret, signature];
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "user-agent": this.userAgent,
      "x-parabola-event-id": delivery.event.id,
      "x-parabola-event-type": delivery.event.type,
      "x-parabola-delivery-id": delivery.id,
      "x-parabola-attempt": String(attempt),
      "x-parabola-timestamp": String(timestamp),
      "x-parabola-signature": signature,
    };

    const parentContext =
      (isValidTraceContext(delivery.traceContext)
        ? delivery.traceContext
        : undefined) ??
      (isValidTraceContext(delivery.event.traceContext)
        ? delivery.event.traceContext
        : undefined) ??
      extractRecordTraceContext(delivery.event.data);

    return runInSpan(
      this.tracer,
      "parabola.webhook.deliver",
      {
        "parabola.webhook.delivery_id": delivery.id,
        "parabola.webhook.event_id": delivery.event.id,
        "parabola.webhook.event_type": delivery.event.type,
        "parabola.webhook.endpoint_id": delivery.endpointId,
        "parabola.webhook.attempt": attempt,
        ...extractTransferAttributes(delivery.event.data),
      },
      parentContext,
      async (span) => {
        if (span.toTraceparent()) {
          span.inject(headers);
        } else if (parentContext) {
          injectTraceContext(parentContext, headers);
        }

        try {
          const result = await transport.send({
            delivery,
            endpoint,
            payload,
            timestamp,
            signature,
            keyId: endpoint.signingKeyId,
            headers,
            signal: AbortSignal.timeout(this.timeoutMs),
          });
          const finishedAt = this.now();
          const duration = finishedAt - startedAt;
          const responseBody = sanitizeResponseBody(
            result.responseBody,
            this.maxResponseBodyChars,
            secrets,
          );

          if (result.statusCode !== undefined) {
            span.setAttribute("http.response.status_code", result.statusCode);
          }

          if (result.ok) {
            delivery.status = "delivered";
            if (result.statusCode !== undefined) {
              delivery.responseStatus = result.statusCode;
            }
            delivery.deliveredAt = finishedAt;
            delivery.updatedAt = finishedAt;
            delete delivery.lastError;
            delivery.attemptLog = appendAttemptLog(
              delivery.attemptLog,
              {
                attempt,
                startedAt,
                finishedAt,
                durationMs: duration,
                outcome: "delivered",
                ...(result.statusCode !== undefined
                  ? { responseStatus: result.statusCode }
                  : {}),
                ...(responseBody !== undefined ? { responseBody } : {}),
              },
              this.maxAttemptLogEntries,
            );
            await this.store.put(delivery);
            this.recordOutcome(delivery, "delivered", duration);
            return this.resultFor(delivery);
          }

          if (result.statusCode !== undefined) {
            delivery.responseStatus = result.statusCode;
          }
          delivery.lastError =
            result.error ?? `Transport ${transportName} failed`;
          span.recordError(new Error(delivery.lastError));
          const retry =
            result.retryable === true && attempt < delivery.maxAttempts;
          const outcome: DeliveryOutcome = retry ? "retry" : "failed";
          if (retry) {
            delivery.status = "pending";
            delivery.nextAttemptAt =
              finishedAt +
              this.retryDelay(attempt, acceptRetryDelay(result.retryDelayMs));
          } else {
            delivery.status = "failed";
          }
          delivery.updatedAt = finishedAt;
          delivery.attemptLog = appendAttemptLog(
            delivery.attemptLog,
            {
              attempt,
              startedAt,
              finishedAt,
              durationMs: duration,
              outcome,
              ...(result.statusCode !== undefined
                ? { responseStatus: result.statusCode }
                : {}),
              ...(responseBody !== undefined ? { responseBody } : {}),
              error: sanitizeAttemptText(
                delivery.lastError,
                this.maxResponseBodyChars,
                secrets,
              ),
            },
            this.maxAttemptLogEntries,
          );
          await this.store.put(delivery);
          this.recordOutcome(delivery, outcome, duration);
          return this.resultFor(delivery);
        } catch (err) {
          const finishedAt = this.now();
          const duration = finishedAt - startedAt;
          const message = err instanceof Error ? err.message : String(err);
          const eventData =
            delivery.event.data !== null &&
            typeof delivery.event.data === "object"
              ? (delivery.event.data as Record<string, unknown>)
              : undefined;
          reportUnexpectedError(this.errorReporter, err, {
            component: "webhook-dispatcher",
            phase: "deliver",
            transferKey:
              typeof eventData?.idempotencyKey === "string"
                ? eventData.idempotencyKey
                : undefined,
            extra: {
              deliveryId: delivery.id,
              endpointId: delivery.endpointId,
              eventId: delivery.event.id,
              attempt,
            },
          });
          span.recordError(err);
          delivery.lastError = message;
          const retry = attempt < delivery.maxAttempts;
          const outcome: DeliveryOutcome = retry ? "retry" : "failed";
          if (retry) {
            delivery.status = "pending";
            delivery.nextAttemptAt = finishedAt + this.retryDelay(attempt);
          } else {
            delivery.status = "failed";
          }
          delivery.updatedAt = finishedAt;
          delivery.attemptLog = appendAttemptLog(
            delivery.attemptLog,
            {
              attempt,
              startedAt,
              finishedAt,
              durationMs: duration,
              outcome,
              error: sanitizeAttemptText(
                message,
                this.maxResponseBodyChars,
                secrets,
              ),
            },
            this.maxAttemptLogEntries,
          );
          await this.store.put(delivery);
          this.recordOutcome(delivery, outcome, duration);
          return this.resultFor(delivery);
        }
      },
    );
  }

  private retryDelay(attempt: number, retryAfter?: number): number {
    const backoff = Math.min(
      this.maxDelayMs,
      this.baseDelayMs * 2 ** Math.max(0, attempt - 1),
    );
    return Math.min(this.maxDelayMs, Math.max(backoff, retryAfter ?? 0));
  }

  private recordOutcome(
    delivery: WebhookDelivery,
    outcome: DeliveryOutcome,
    duration: number,
  ): void {
    this.metrics?.counter("parabola_webhook_delivery_attempt_total", 1, {
      outcome,
    });
    this.metrics?.counter("parabola_webhook_delivery_total", 1, {
      outcome,
    });
    this.metrics?.histogram("parabola_webhook_delivery_duration_ms", duration, {
      outcome,
    });
    this.metrics?.histogram("parabola_webhook_attempt_latency_ms", duration, {
      endpoint_id: delivery.endpointId,
      outcome,
    });
    this.logger?.log({
      time: new Date(delivery.updatedAt).toISOString(),
      level:
        outcome === "failed" ? "error" : outcome === "retry" ? "warn" : "info",
      component: "dispatcher",
      event: `webhook.delivery.${outcome}`,
      message: `Webhook delivery ${delivery.id} ${outcome}`,
      transferKey,
      traceId: transferKey ? transferTraceId(transferKey) : undefined,
      context: {
        deliveryId: delivery.id,
        eventId: delivery.eventId,
        endpointId: delivery.endpointId,
        attempts: delivery.attempts,
        responseStatus: delivery.responseStatus,
        error: delivery.lastError,
      },
    });
  }

  private resultFor(delivery: WebhookDelivery): WebhookDeliveryResult {
    return {
      deliveryId: delivery.id,
      eventId: delivery.eventId,
      endpointId: delivery.endpointId,
      status: delivery.status,
      attempts: delivery.attempts,
      responseStatus: delivery.responseStatus,
      error: delivery.lastError,
    };
  }
}
