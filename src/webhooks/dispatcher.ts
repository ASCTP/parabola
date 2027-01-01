import { randomUUID } from "node:crypto";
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
  REDACTED_VALUE,
  runInSpan,
  type SettlementLogger,
  type SettlementMetrics,
  type SettlementTracer,
  type SpanAttributes,
  transferTraceId,
  type TraceContext,
} from "../observability.js";
import { type AuditLog, defaultCliActor } from "../execution/audit.js";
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
import { webhookEndpointSecrets, webhookSigningSecrets } from "./secrets.js";
import { signWebhookPayloadWithSecrets } from "./signature.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_BASE_DELAY_MS = 1_000;
const DEFAULT_MAX_DELAY_MS = 60_000;
const DEFAULT_BATCH_SIZE = 100;
const DEFAULT_CLAIM_LEASE_MS = 300_000;
const DEFAULT_CONCURRENCY = 1;
const DEFAULT_ADAPTIVE_FAILURE_THRESHOLD = 3;
const DEFAULT_USER_AGENT = "parabola-webhooks/0.4";

export interface WebhookEndpointRateLimit {
  maxDeliveries: number;
  windowMs: number;
}

export interface WebhookAdaptiveBackoffOptions {
  failureThreshold?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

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
  concurrency?: number;
  perEndpointConcurrency?: number;
  perEndpointRateLimit?: WebhookEndpointRateLimit;
  adaptiveBackoff?: WebhookAdaptiveBackoffOptions;
  maxAttemptLogEntries?: number;
  maxResponseBodyChars?: number;
  metrics?: SettlementMetrics;
  logger?: SettlementLogger;
  errorReporter?: ErrorReporter;
  tracer?: SettlementTracer;
  now?: () => number;
  userAgent?: string;
  /** Receives `webhook.redeliver` entries for successful redeliveries. */
  auditLog?: AuditLog;
  /** Default actor for audit entries when `redeliver` is called without one. */
  actor?: string;
  /**
   * How long a delivery claimed through the store's `claimDue` stays leased
   * to this dispatcher (default 5 minutes). A delivery not finished in time
   * is claimed again by another dispatcher, so this must exceed `timeoutMs`.
   * Ignored for stores without `claimDue`.
   */
  claimLeaseMs?: number;
  /** Lease owner used with `claimDue` (default: a random id per dispatcher). */
  claimOwner?: string;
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

export function selectRoundRobinByEndpoint(
  deliveries: readonly WebhookDelivery[],
): WebhookDelivery[] {
  const queues = new Map<string, WebhookDelivery[]>();
  for (const delivery of deliveries) {
    let queue = queues.get(delivery.endpointId);
    if (!queue) {
      queue = [];
      queues.set(delivery.endpointId, queue);
    }
    queue.push(delivery);
  }

  const ordered: WebhookDelivery[] = [];
  const active = [...queues.values()];
  let index = 0;
  while (active.length > 0) {
    const queue = active[index] as WebhookDelivery[];
    const next = queue.shift();
    if (next) {
      ordered.push(next);
    }
    if (queue.length === 0) {
      active.splice(index, 1);
      if (active.length > 0) {
        index %= active.length;
      }
    } else {
      index = (index + 1) % active.length;
    }
  }
  return ordered;
}

export function webhookDeliveryId(eventId: string, endpointId: string): string {
  if (eventId === "" || endpointId === "") {
    throw new RangeError("Webhook event id and endpoint id must not be empty");
  }
  return `${eventId.length}:${eventId}:${endpointId}`;
}

function redactEndpointSecrets(
  text: string,
  endpoint: WebhookEndpoint,
): string {
  const values = [
    endpoint.secret,
    ...(endpoint.secrets ?? []).map((s) => s.value),
  ];
  let redacted = text;
  for (const value of values) {
    if (value.length > 0) {
      redacted = redacted.split(value).join(REDACTED_VALUE);
    }
  }
  return redacted;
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
  private readonly concurrency: number;
  private readonly perEndpointConcurrency: number;
  private readonly perEndpointRateLimit?: WebhookEndpointRateLimit;
  private readonly adaptiveBackoff?: {
    failureThreshold: number;
    baseDelayMs: number;
    maxDelayMs: number;
  };
  private readonly maxAttemptLogEntries: number;
  private readonly maxResponseBodyChars: number;
  private readonly metrics?: SettlementMetrics;
  private readonly logger?: SettlementLogger;
  private readonly errorReporter?: ErrorReporter;
  private readonly tracer?: SettlementTracer;
  private readonly now: () => number;
  private readonly userAgent: string;
  private readonly auditLog?: AuditLog;
  private readonly actor?: string;
  private readonly claimLeaseMs: number;
  private readonly claimOwner: string;
  private readonly endpointSendTimestamps = new Map<string, number[]>();
  private readonly endpointFailureCount = new Map<string, number>();
  private readonly endpointCooldownUntil = new Map<string, number>();
  private inFlightCount = 0;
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
    this.concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
    this.perEndpointConcurrency =
      options.perEndpointConcurrency ?? this.concurrency;
    this.perEndpointRateLimit = options.perEndpointRateLimit;
    this.adaptiveBackoff = options.adaptiveBackoff
      ? {
          failureThreshold:
            options.adaptiveBackoff.failureThreshold ??
            DEFAULT_ADAPTIVE_FAILURE_THRESHOLD,
          baseDelayMs: options.adaptiveBackoff.baseDelayMs ?? this.baseDelayMs,
          maxDelayMs: options.adaptiveBackoff.maxDelayMs ?? this.maxDelayMs,
        }
      : undefined;
    this.maxAttemptLogEntries =
      options.maxAttemptLogEntries ?? DEFAULT_MAX_ATTEMPT_LOG_ENTRIES;
    this.maxResponseBodyChars =
      options.maxResponseBodyChars ?? DEFAULT_MAX_RESPONSE_BODY_CHARS;
    this.metrics = options.metrics;
    this.logger = options.logger;
    this.auditLog = options.auditLog;
    this.actor = options.actor;
    this.errorReporter = options.errorReporter;
    this.tracer = options.tracer;
    this.now = options.now ?? Date.now;
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;

    assertPositiveInteger("timeoutMs", this.timeoutMs);
    assertPositiveInteger("maxAttempts", this.maxAttempts);
    assertPositiveInteger("baseDelayMs", this.baseDelayMs);
    assertPositiveInteger("maxDelayMs", this.maxDelayMs);
    assertPositiveInteger("batchSize", this.batchSize);
    assertPositiveInteger("concurrency", this.concurrency);
    assertPositiveInteger(
      "perEndpointConcurrency",
      this.perEndpointConcurrency,
    );
    if (this.perEndpointRateLimit) {
      assertPositiveInteger(
        "perEndpointRateLimit.maxDeliveries",
        this.perEndpointRateLimit.maxDeliveries,
      );
      assertPositiveInteger(
        "perEndpointRateLimit.windowMs",
        this.perEndpointRateLimit.windowMs,
      );
    }
    if (this.adaptiveBackoff) {
      assertPositiveInteger(
        "adaptiveBackoff.failureThreshold",
        this.adaptiveBackoff.failureThreshold,
      );
      assertPositiveInteger(
        "adaptiveBackoff.baseDelayMs",
        this.adaptiveBackoff.baseDelayMs,
      );
      assertPositiveInteger(
        "adaptiveBackoff.maxDelayMs",
        this.adaptiveBackoff.maxDelayMs,
      );
    }
    assertPositiveInteger("maxAttemptLogEntries", this.maxAttemptLogEntries);
    assertPositiveInteger("maxResponseBodyChars", this.maxResponseBodyChars);
    this.claimLeaseMs = options.claimLeaseMs ?? DEFAULT_CLAIM_LEASE_MS;
    this.claimOwner = options.claimOwner ?? `dispatcher-${randomUUID()}`;
    if (this.store.claimDue) {
      assertPositiveInteger("claimLeaseMs", this.claimLeaseMs);
      if (this.claimLeaseMs <= this.timeoutMs) {
        throw new RangeError("claimLeaseMs must be greater than timeoutMs");
      }
      if (this.claimOwner.trim() === "") {
        throw new RangeError("claimOwner must not be empty");
      }
    }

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

  private isRateLimited(endpointId: string, now: number): boolean {
    if (!this.perEndpointRateLimit) {
      return false;
    }
    const cutoff = now - this.perEndpointRateLimit.windowMs;
    const timestamps = (
      this.endpointSendTimestamps.get(endpointId) ?? []
    ).filter((ts) => ts > cutoff);
    this.endpointSendTimestamps.set(endpointId, timestamps);
    return timestamps.length >= this.perEndpointRateLimit.maxDeliveries;
  }

  private recordRateLimitSlot(endpointId: string, now: number): void {
    if (!this.perEndpointRateLimit) {
      return;
    }
    const cutoff = now - this.perEndpointRateLimit.windowMs;
    const timestamps = (
      this.endpointSendTimestamps.get(endpointId) ?? []
    ).filter((ts) => ts > cutoff);
    timestamps.push(now);
    this.endpointSendTimestamps.set(endpointId, timestamps);
  }

  private isInAdaptiveCooldown(endpointId: string, now: number): boolean {
    if (!this.adaptiveBackoff) {
      return false;
    }
    const until = this.endpointCooldownUntil.get(endpointId);
    if (until === undefined) {
      return false;
    }
    if (now >= until) {
      this.endpointCooldownUntil.delete(endpointId);
      return false;
    }
    return true;
  }

  private updateAdaptiveState(
    endpointId: string,
    outcome: DeliveryOutcome,
    now: number,
  ): void {
    if (!this.adaptiveBackoff) {
      return;
    }
    if (outcome === "delivered") {
      this.endpointFailureCount.delete(endpointId);
      this.endpointCooldownUntil.delete(endpointId);
      return;
    }
    const failures = (this.endpointFailureCount.get(endpointId) ?? 0) + 1;
    this.endpointFailureCount.set(endpointId, failures);
    if (failures >= this.adaptiveBackoff.failureThreshold) {
      const exponent = failures - this.adaptiveBackoff.failureThreshold;
      const delay = Math.min(
        this.adaptiveBackoff.maxDelayMs,
        this.adaptiveBackoff.baseDelayMs * 2 ** exponent,
      );
      this.endpointCooldownUntil.set(endpointId, now + delay);
    }
  }

  private async runDispatch(now: number): Promise<WebhookDispatchResult> {
    const startedAt = this.now();
    // A store with claimDue hands each delivery to one dispatcher at a time.
    const claimDue = this.store.claimDue?.bind(this.store);
    const due = claimDue
      ? await claimDue(now, this.batchSize, this.claimOwner, this.claimLeaseMs)
      : await this.store.listDue(now, this.batchSize);
    const throttled: WebhookDelivery[] = [];

    const queueDepth = new Map<string, number>();
    for (const delivery of due) {
      queueDepth.set(
        delivery.endpointId,
        (queueDepth.get(delivery.endpointId) ?? 0) + 1,
      );
    }
    for (const [endpointId, depth] of queueDepth.entries()) {
      this.metrics?.gauge("parabola_webhook_queue_depth", depth, {
        endpoint_id: endpointId,
      });
    }

    const pending = selectRoundRobinByEndpoint(due);
    const deliveries: WebhookDeliveryResult[] = [];
    const endpointActive = new Map<string, number>();
    const running = new Set<Promise<void>>();

    const pickNextIndex = (): number => {
      const currentNow = this.now();
      for (let i = 0; i < pending.length; i += 1) {
        const candidate = pending[i] as WebhookDelivery;
        const ep = candidate.endpointId;
        if (this.isInAdaptiveCooldown(ep, currentNow)) {
          throttled.push(...pending.splice(i, 1));
          i -= 1;
          this.metrics?.counter("parabola_webhook_throttled_total", 1, {
            endpoint_id: ep,
            reason: "adaptive_backoff",
          });
          continue;
        }
        if (this.isRateLimited(ep, currentNow)) {
          throttled.push(...pending.splice(i, 1));
          i -= 1;
          this.metrics?.counter("parabola_webhook_throttled_total", 1, {
            endpoint_id: ep,
            reason: "rate_limit",
          });
          continue;
        }
        if ((endpointActive.get(ep) ?? 0) >= this.perEndpointConcurrency) {
          continue;
        }
        return i;
      }
      return -1;
    };

    while (pending.length > 0 || running.size > 0) {
      while (running.size < this.concurrency && pending.length > 0) {
        const nextIndex = pickNextIndex();
        if (nextIndex === -1) {
          break;
        }
        const delivery = pending.splice(nextIndex, 1)[0] as WebhookDelivery;
        const ep = delivery.endpointId;
        this.recordRateLimitSlot(ep, this.now());
        endpointActive.set(ep, (endpointActive.get(ep) ?? 0) + 1);
        this.inFlightCount += 1;
        this.metrics?.gauge("parabola_webhook_in_flight", this.inFlightCount);

        let task: Promise<void>;
        task = this.deliver(delivery, claimDue !== undefined)
          .then((result) => {
            deliveries.push(result);
          })
          .finally(() => {
            const activeCount = (endpointActive.get(ep) ?? 1) - 1;
            if (activeCount <= 0) {
              endpointActive.delete(ep);
            } else {
              endpointActive.set(ep, activeCount);
            }
            this.inFlightCount -= 1;
            this.metrics?.gauge(
              "parabola_webhook_in_flight",
              this.inFlightCount,
            );
            running.delete(task);
          });
        running.add(task);
      }

      if (running.size === 0) {
        break;
      }
      await Promise.race(running);
    }

    // Throttled deliveries stay due; hand claimed ones back so they are not
    // held until their lease runs out.
    if (claimDue) {
      for (const delivery of throttled) {
        await this.store.put({ ...delivery, status: "pending" });
      }
    }

    return {
      startedAt,
      finishedAt: this.now(),
      deliveries,
    };
  }

  private async deliver(
    delivery: WebhookDelivery,
    claimed = false,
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

    // A delivery claimed through claimDue is already marked delivering.
    if (delivery.status !== (claimed ? "delivering" : "pending")) {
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
    // The newest active secret signs in `v1`; secrets still in their rotation overlap add theirs.
    const signingSecrets = webhookSigningSecrets(endpoint, startedAt);
    const signature = signWebhookPayloadWithSecrets(
      signingSecrets,
      timestamp,
      payload,
    );
    const secrets = [
      ...webhookEndpointSecrets(endpoint).map((secret) => secret.value),
      signature,
    ];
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
            keyId: signingSecrets[0]?.id,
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
          delivery.lastError = redactEndpointSecrets(
            result.error ?? `Transport ${transportName} failed`,
            endpoint,
          );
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
          delivery.lastError = redactEndpointSecrets(message, endpoint);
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
    this.updateAdaptiveState(delivery.endpointId, outcome, delivery.updatedAt);
    const transferKey = transferKeyFromEvent(delivery.event);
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
