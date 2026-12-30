import { describe, expect, it } from "vitest";
import {
  clearRegisteredLogSecrets,
  createOpenTelemetryMetrics,
  createPrometheusMetrics,
  DEFAULT_PROMETHEUS_HISTOGRAM_BUCKETS,
  isKnownLogEvent,
  JsonLogger,
  MemoryLogger,
  MemoryMetrics,
  noopMetrics,
  OpenTelemetryMetrics,
  type OtelAttributes,
  type OtelMeter,
  type OtelMetricOptions,
  type OtelObservableCallback,
  PARABOLA_LOG_EVENTS,
  PARABOLA_METRIC_DEFINITIONS,
  PROMETHEUS_CONTENT_TYPE,
  PrometheusMetrics,
  RECOMMENDED_HISTOGRAM_BOUNDARIES,
  REDACTED_VALUE,
  registerLogSecret,
  renderPrometheus,
  transferTraceId,
} from "../src/observability.js";

describe("memory metrics", () => {
  it("records counters, gauges, and histograms", () => {
    const metrics = new MemoryMetrics();

    metrics.counter("requests");
    metrics.counter("requests", 2, { route: "/health" });
    metrics.gauge("inflight", 3);
    metrics.histogram("latency_ms", 12, { route: "/health" });

    expect(metrics.snapshot()).toMatchObject([
      { name: "requests", kind: "counter", value: 1 },
      {
        name: "requests",
        kind: "counter",
        value: 2,
        labels: { route: "/health" },
      },
      { name: "inflight", kind: "gauge", value: 3 },
      {
        name: "latency_ms",
        kind: "histogram",
        value: 12,
        labels: { route: "/health" },
      },
    ]);
  });

  it("copies labels so later mutations do not leak", () => {
    const metrics = new MemoryMetrics();
    const labels = { route: "/health" };

    metrics.counter("requests", 1, labels);
    labels.route = "/transfers";

    const snapshot = metrics.snapshot();
    expect(snapshot[0]?.labels).toEqual({ route: "/health" });

    (snapshot[0]?.labels as Record<string, string>).route = "/other";
    expect(metrics.snapshot()[0]?.labels).toEqual({ route: "/health" });
  });

  it("resets recorded samples", () => {
    const metrics = new MemoryMetrics();
    metrics.counter("requests");
    metrics.reset();

    expect(metrics.snapshot()).toEqual([]);
  });
});

describe("logging", () => {
  it("writes one standardized JSON object per event", () => {
    const lines: string[] = [];
    const logger = new JsonLogger((line) => lines.push(line));

    logger.log({
      time: "2026-01-01T00:00:00.000Z",
      level: "info",
      component: "executor",
      event: "transfer.started",
      message: "Transfer order-1 started",
      transferKey: "order-1",
      context: { idempotencyKey: "order-1", amount: 10n },
    });

    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toEqual({
      time: "2026-01-01T00:00:00.000Z",
      level: "info",
      component: "executor",
      event: "transfer.started",
      message: "Transfer order-1 started",
      transferKey: "order-1",
      traceId: transferTraceId("order-1"),
      context: { idempotencyKey: "order-1", amount: "10" },
    });
  });

  it("normalizes legacy timestamp and fields inputs for backwards compatibility", () => {
    const lines: string[] = [];
    const logger = new JsonLogger({ sink: (line) => lines.push(line) });

    logger.log({
      level: "info",
      event: "transfer.started",
      timestamp: 0,
      fields: { amount: 10n },
    });

    expect(JSON.parse(lines[0] as string)).toEqual({
      time: "1970-01-01T00:00:00.000Z",
      level: "info",
      component: "runtime",
      event: "transfer.started",
      message: "transfer.started",
      context: { amount: "10" },
    });
  });

  it("keeps structured records in memory and clones context defensively", () => {
    const logger = new MemoryLogger();
    const context = { task: "arc-burns" };

    logger.log({
      time: "2026-01-01T00:00:00.000Z",
      level: "warn",
      component: "worker",
      event: "worker.task.failed",
      message: "Task failed",
      context,
    });
    context.task = "arc-mints";

    const snapshot = logger.snapshot();
    expect(snapshot[0]?.context).toEqual({ task: "arc-burns" });

    (snapshot[0]?.context as Record<string, unknown>).task = "other";
    expect(logger.snapshot()[0]?.context).toEqual({ task: "arc-burns" });

    logger.reset();
    expect(logger.snapshot()).toEqual([]);
  });

  it("redacts sensitive keys and registered secrets by default in JsonLogger", () => {
    clearRegisteredLogSecrets();
    const unregister = registerLogSecret("super-secret-api-token");
    try {
      const lines: string[] = [];
      const logger = new JsonLogger((line) => lines.push(line), {
        redactor: {
          extraKeyPatterns: ["customHeader"],
          extraValuePatterns: [/sk_live_[a-zA-Z0-9]+/],
        },
      });

      logger.log({
        level: "info",
        component: "api",
        event: "api.request.completed",
        message: "Auth header super-secret-api-token and sk_live_abc123",
        context: {
          authorization: "Bearer xyz",
          privateKey: "0xdeadbeef",
          signature: "sig-123",
          webhookSecret: "whsec_123",
          customHeader: "sensitive-value",
          nested: { token: "tok-1", safe: "ok" },
        },
      });

      const parsed = JSON.parse(lines[0] as string);
      expect(parsed.message).toBe(
        `Auth header ${REDACTED_VALUE} and ${REDACTED_VALUE}`,
      );
      expect(parsed.context).toEqual({
        authorization: REDACTED_VALUE,
        privateKey: REDACTED_VALUE,
        signature: REDACTED_VALUE,
        webhookSecret: REDACTED_VALUE,
        customHeader: REDACTED_VALUE,
        nested: { token: REDACTED_VALUE, safe: "ok" },
      });
    } finally {
      unregister();
    }
  });

  it("validates documented event names against PARABOLA_LOG_EVENTS", () => {
    expect(isKnownLogEvent("api.request.completed")).toBe(true);
    expect(isKnownLogEvent("webhook.delivery.delivered")).toBe(true);
    expect(isKnownLogEvent("unknown.event.name")).toBe(false);
    expect(Object.keys(PARABOLA_LOG_EVENTS).length).toBeGreaterThan(0);
  });

  it("provides a no-op metrics implementation", () => {
    expect(() => {
      noopMetrics.counter("requests");
      noopMetrics.gauge("inflight", 1);
      noopMetrics.histogram("latency_ms", 1);
    }).not.toThrow();
  });
});

interface RecordedInstrument {
  kind: "counter" | "histogram" | "observableGauge";
  name: string;
  options?: OtelMetricOptions;
}

interface RecordedPoint {
  name: string;
  value: number;
  attributes?: OtelAttributes;
}

function createFakeMeter(): {
  meter: OtelMeter;
  instruments: RecordedInstrument[];
  counterAdds: RecordedPoint[];
  histogramRecords: RecordedPoint[];
  collectGauges(): RecordedPoint[];
  activeCallbacks(): number;
} {
  const instruments: RecordedInstrument[] = [];
  const counterAdds: RecordedPoint[] = [];
  const histogramRecords: RecordedPoint[] = [];
  const callbacks = new Map<string, Set<OtelObservableCallback>>();

  const meter: OtelMeter = {
    createCounter(name, options) {
      instruments.push({ kind: "counter", name, options });
      return {
        add(value, attributes) {
          counterAdds.push({ name, value, attributes });
        },
      };
    },
    createHistogram(name, options) {
      instruments.push({ kind: "histogram", name, options });
      return {
        record(value, attributes) {
          histogramRecords.push({ name, value, attributes });
        },
      };
    },
    createObservableGauge(name, options) {
      instruments.push({ kind: "observableGauge", name, options });
      const registered = new Set<OtelObservableCallback>();
      callbacks.set(name, registered);
      return {
        addCallback(callback) {
          registered.add(callback);
        },
        removeCallback(callback) {
          registered.delete(callback);
        },
      };
    },
  };

  return {
    meter,
    instruments,
    counterAdds,
    histogramRecords,
    collectGauges() {
      const observations: RecordedPoint[] = [];
      for (const [name, set] of callbacks.entries()) {
        for (const callback of set) {
          callback({
            observe(value, attributes) {
              observations.push({ name, value, attributes });
            },
          });
        }
      }
      return observations;
    },
    activeCallbacks() {
      let total = 0;
      for (const set of callbacks.values()) {
        total += set.size;
      }
      return total;
    },
  };
}

describe("OpenTelemetry metrics adapter", () => {
  it("maps known Parabola metrics with units, descriptions, and boundaries", () => {
    const fake = createFakeMeter();
    const metrics = createOpenTelemetryMetrics(fake.meter);

    metrics.counter("parabola_api_requests_total", 1, {
      method: "GET",
      route: "/health",
      status: "200",
    });
    metrics.counter("parabola_api_requests_total", 2, {
      method: "POST",
      route: "/sync/:chain/:kind",
      status: "200",
    });
    metrics.histogram("parabola_api_request_duration_ms", 18, {
      method: "GET",
      route: "/health",
      status: "200",
    });
    metrics.histogram("parabola_api_request_duration_ms", 42, {
      method: "POST",
      route: "/sync/:chain/:kind",
      status: "200",
    });
    metrics.gauge("parabola_api_sse_connections_active", 2);
    metrics.counter("parabola_api_sse_connections_total", 1, {
      outcome: "opened",
    });
    metrics.counter("parabola_api_sse_events_sent_total", 1, {
      event_type: "transfer.minted",
    });
    metrics.counter("parabola_store_requests_total", undefined, {
      method: "GET",
      route: "/transfers",
      status: "200",
    });
    metrics.histogram("parabola_store_request_duration_ms", 7, {
      method: "GET",
      route: "/transfers",
      status: "200",
    });
    metrics.gauge("parabola_store_client_circuit_breaker_state", 0);
    metrics.counter(
      "parabola_store_client_circuit_breaker_transitions_total",
      1,
      { from: "closed", to: "open" },
    );
    metrics.counter("parabola_store_client_retries_total", 1, {
      method: "GET",
    });
    metrics.counter("parabola_indexer_task_total", 1, {
      task: "arc-burns",
      status: "ok",
    });
    metrics.histogram("parabola_indexer_task_duration_ms", 220, {
      task: "arc-burns",
    });
    metrics.counter("parabola_indexer_cycle_total", 1, { status: "ok" });
    metrics.histogram("parabola_indexer_cycle_duration_ms", 310);
    metrics.gauge("parabola_indexer_stream_state", 1, {
      stream: "arc:testnet:burns",
      state: "connected",
    });
    metrics.counter("parabola_indexer_stream_events_total", 1, {
      stream: "arc:testnet:burns",
      outcome: "reconciled",
    });
    metrics.counter("parabola_indexer_stream_reconnects_total", 1, {
      stream: "arc:testnet:burns",
    });
    metrics.gauge("parabola_indexer_stream_breaker_state", 0, {
      task: "arc-burns",
    });
    metrics.gauge("parabola_indexer_stream_consecutive_failures", 0, {
      task: "arc-burns",
    });
    metrics.gauge("parabola_indexer_stream_backoff_ms", 0, {
      task: "arc-burns",
    });
    metrics.counter("parabola_indexer_stream_skipped_total", 1, {
      task: "arc-burns",
      reason: "backoff",
    });
    metrics.gauge("parabola_indexer_head_position", 105, {
      chain: "arc",
      kind: "burns",
      network: "mainnet",
    });
    metrics.gauge("parabola_indexer_cursor_position", 100, {
      chain: "arc",
      kind: "burns",
      network: "mainnet",
    });
    metrics.gauge("parabola_indexer_lag", 5, {
      chain: "arc",
      kind: "burns",
      network: "mainnet",
    });
    metrics.gauge("parabola_indexer_cursor_age_seconds", 2, {
      chain: "arc",
      kind: "burns",
      network: "mainnet",
    });
    metrics.counter("parabola_indexer_sync_cycles_total", 1, {
      chain: "arc",
      kind: "burns",
      network: "mainnet",
      status: "ok",
    });
    metrics.counter("parabola_indexer_sync_failures_total", 1, {
      chain: "arc",
      kind: "burns",
      network: "mainnet",
    });
    metrics.counter("parabola_indexer_events_total", 2, {
      chain: "arc",
      kind: "burns",
      network: "mainnet",
      outcome: "matched",
    });
    metrics.counter("parabola_webhook_enqueued_total", 1, {
      event_type: "transfer.minted",
      endpoint_id: "orders",
    });
    metrics.counter("parabola_webhook_delivery_attempt_total", 1, {
      outcome: "delivered",
    });
    metrics.counter("parabola_webhook_delivery_total", 1, {
      outcome: "delivered",
    });
    metrics.histogram("parabola_webhook_delivery_duration_ms", 95, {
      outcome: "delivered",
    });
    metrics.histogram("parabola_webhook_attempt_latency_ms", 95, {
      endpoint_id: "orders",
      outcome: "delivered",
    });
    metrics.counter("parabola_webhook_replay_total", 1, {
      endpoint_id: "orders",
    });
    metrics.counter("parabola_rpc_pool_requests_total", 1, {
      chain: "arc",
      endpoint: "https://rpc.example.com",
      outcome: "ok",
    });
    metrics.gauge("parabola_rpc_pool_healthy_endpoints", 2, {
      chain: "arc",
    });
    metrics.counter("parabola_rate_limit_rejected_total", 1, {
      route_group: "operate",
    });
    metrics.counter("parabola_transfers_total", 1, {
      outcome: "success",
      route: "arc->stellar",
      network: "mainnet",
      speed: "fast",
    });
    metrics.histogram("parabola_transfer_duration_seconds", 12.5, {
      outcome: "success",
      route: "arc->stellar",
      network: "mainnet",
      speed: "fast",
    });
    metrics.gauge("parabola_transfer_phase_age_seconds", 45, {
      phase: "attesting",
      route: "arc->stellar",
      network: "mainnet",
    });
    metrics.histogram("parabola_attestation_wait_seconds", 8.2, {
      route: "arc->stellar",
      network: "mainnet",
      speed: "fast",
    });
    metrics.counter("parabola_api_key_requests_total", 1, {
      key_id: "0123456789abcdef",
      route_group: "transfers",
    });
    metrics.counter("parabola_retry_attempts_total", 1, {
      operation: "iris.fees",
    });
    metrics.counter("parabola_retry_failures_total", 1, {
      operation: "iris.fees",
      reason: "exhausted",
    });
    metrics.counter("parabola_policy_decisions_total", 1, {
      policy: "treasury",
      decision: "denied",
      rule: "daily-cap",
    });
    metrics.counter("parabola_transfer_protocol_fees_total", 0.01, {
      chain: "arc",
    });
    metrics.counter("parabola_transfer_network_fees_total", 0.002, {
      chain: "stellar",
      asset: "XLM",
      step: "mint",
    });
    metrics.counter("parabola_transfer_stuck_total", 1, {
      phase: "attesting",
      reason: "no_lease_no_progress",
    });
    metrics.counter("parabola_transfer_quarantined_total", 1, {
      phase: "recoverable",
    });
    metrics.gauge("parabola_webhook_in_flight", 2);
    metrics.gauge("parabola_webhook_queue_depth", 5, {
      endpoint_id: "orders",
    });
    metrics.counter("parabola_webhook_throttled_total", 1, {
      endpoint_id: "orders",
      reason: "rate_limit",
    });
    metrics.gauge("parabola_probe_check_ok", 1, {
      check: "store",
      required: "true",
    });
    metrics.gauge("parabola_probe_check_duration_ms", 4, {
      check: "store",
      required: "true",
    });
    metrics.counter("parabola_reconcile_stale_records_total", 1, {
      status: "repaired",
    });
    metrics.histogram("parabola_reconcile_stale_sweep_duration_ms", 125);
    metrics.counter("parabola_transfers_archived_total", 1);
    metrics.counter("parabola_transfers_pruned_total", 1);

    expect(fake.instruments).toHaveLength(
      Object.keys(PARABOLA_METRIC_DEFINITIONS).length,
    );
    expect(fake.instruments[0]).toEqual({
      kind: "counter",
      name: "parabola_api_requests_total",
      options: {
        unit: "{request}",
        description:
          "Total HTTP requests handled by the Parabola operations API.",
      },
    });
    expect(fake.instruments[1]).toEqual({
      kind: "histogram",
      name: "parabola_api_request_duration_ms",
      options: {
        unit: "ms",
        description:
          "Duration of HTTP requests handled by the Parabola operations API.",
        advice: {
          explicitBucketBoundaries: [
            ...RECOMMENDED_HISTOGRAM_BOUNDARIES.apiRequestDurationMs,
          ],
        },
      },
    });
    expect(fake.counterAdds).toHaveLength(32);
    expect(fake.counterAdds[0]).toEqual({
      name: "parabola_api_requests_total",
      value: 1,
      attributes: { method: "GET", route: "/health", status: "200" },
    });
    expect(fake.counterAdds[4]).toEqual({
      name: "parabola_store_requests_total",
      value: 1,
      attributes: { method: "GET", route: "/transfers", status: "200" },
    });
    expect(fake.histogramRecords).toHaveLength(10);
    expect(fake.collectGauges()).toEqual([
      {
        name: "parabola_api_sse_connections_active",
        value: 2,
        attributes: undefined,
      },
      {
        name: "parabola_indexer_stream_state",
        value: 1,
        attributes: { stream: "arc:testnet:burns", state: "connected" },
      },
      {
        name: "parabola_indexer_stream_breaker_state",
        value: 0,
        attributes: { task: "arc-burns" },
      },
      {
        name: "parabola_indexer_stream_consecutive_failures",
        value: 0,
        attributes: { task: "arc-burns" },
      },
      {
        name: "parabola_indexer_stream_backoff_ms",
        value: 0,
        attributes: { task: "arc-burns" },
      },
      {
        name: "parabola_indexer_head_position",
        value: 105,
        attributes: { chain: "arc", kind: "burns", network: "mainnet" },
      },
      {
        name: "parabola_indexer_cursor_position",
        value: 100,
        attributes: { chain: "arc", kind: "burns", network: "mainnet" },
      },
      {
        name: "parabola_indexer_lag",
        value: 5,
        attributes: { chain: "arc", kind: "burns", network: "mainnet" },
      },
      {
        name: "parabola_indexer_cursor_age_seconds",
        value: 2,
        attributes: { chain: "arc", kind: "burns", network: "mainnet" },
      },
      {
        name: "parabola_rpc_pool_healthy_endpoints",
        value: 2,
        attributes: { chain: "arc" },
      },
      {
        name: "parabola_transfer_phase_age_seconds",
        value: 45,
        attributes: {
          phase: "attesting",
          route: "arc->stellar",
          network: "mainnet",
        },
      },
      {
        name: "parabola_webhook_in_flight",
        value: 2,
        attributes: undefined,
      },
      {
        name: "parabola_webhook_queue_depth",
        value: 5,
        attributes: { endpoint_id: "orders" },
      },
      {
        name: "parabola_probe_check_ok",
        value: 1,
        attributes: { check: "store", required: "true" },
      },
      {
        name: "parabola_probe_check_duration_ms",
        value: 4,
        attributes: { check: "store", required: "true" },
      },
    ]);
    metrics.dispose();
  });

  it("bridges gauge calls through observable gauges reporting latest values", () => {
    const fake = createFakeMeter();
    const metrics = new OpenTelemetryMetrics(fake.meter, {
      definitions: {
        parabola_inflight_transfers: {
          name: "parabola_inflight_transfers",
          kind: "gauge",
          unit: "{transfer}",
          description: "Transfers currently in progress.",
        },
      },
    });

    const mutableLabels = { network: "mainnet", chain: "arc" };
    metrics.gauge("parabola_inflight_transfers", 3, mutableLabels);
    mutableLabels.chain = "stellar";
    metrics.gauge("parabola_inflight_transfers", 7, {
      chain: "arc",
      network: "mainnet",
    });
    metrics.gauge("parabola_inflight_transfers", 2, {
      network: "testnet",
      chain: "stellar",
    });
    metrics.gauge("custom_unlabeled_gauge", 99);

    expect(fake.instruments).toEqual([
      {
        kind: "observableGauge",
        name: "parabola_inflight_transfers",
        options: {
          unit: "{transfer}",
          description: "Transfers currently in progress.",
        },
      },
      {
        kind: "observableGauge",
        name: "custom_unlabeled_gauge",
        options: undefined,
      },
    ]);

    expect(fake.collectGauges()).toEqual([
      {
        name: "parabola_inflight_transfers",
        value: 7,
        attributes: { chain: "arc", network: "mainnet" },
      },
      {
        name: "parabola_inflight_transfers",
        value: 2,
        attributes: { network: "testnet", chain: "stellar" },
      },
      {
        name: "custom_unlabeled_gauge",
        value: 99,
        attributes: undefined,
      },
    ]);

    expect(fake.activeCallbacks()).toBe(2);
    metrics.dispose();
    expect(fake.activeCallbacks()).toBe(0);
    expect(fake.collectGauges()).toEqual([]);
  });

  it("works with the real @opentelemetry/api package when installed", async () => {
    const packageName = "@opentelemetry/api";
    let otelApi: { metrics: { getMeter(name: string): OtelMeter } } | undefined;
    try {
      otelApi = (await import(packageName)) as {
        metrics: { getMeter(name: string): OtelMeter };
      };
    } catch {
      return;
    }

    const meter = otelApi.metrics.getMeter("@asctp/parabola");
    const adapter = createOpenTelemetryMetrics(meter);
    expect(() => {
      adapter.counter("parabola_api_requests_total", 1, {
        method: "GET",
        route: "/health",
        status: "200",
      });
      adapter.histogram("parabola_api_request_duration_ms", 12, {
        method: "GET",
        route: "/health",
        status: "200",
      });
      adapter.gauge("parabola_inflight_transfers", 1, { network: "testnet" });
      adapter.dispose();
    }).not.toThrow();
  });
});

interface ParsedPromSample {
  name: string;
  labels: Record<string, string>;
  value: number;
}

interface ParsedPromFamily {
  name: string;
  help?: string;
  type?: string;
  samples: ParsedPromSample[];
}

/**
 * Strict Prometheus text exposition format 0.0.4 parser used to validate
 * generated output without external runtime dependencies.
 */
function parsePrometheusText(text: string): ParsedPromFamily[] {
  const families = new Map<string, ParsedPromFamily>();
  const ensureFamily = (name: string): ParsedPromFamily => {
    let existing = families.get(name);
    if (!existing) {
      existing = { name, samples: [] };
      families.set(name, existing);
    }
    return existing;
  };

  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (line === "") {
      continue;
    }
    if (line.startsWith("# HELP ")) {
      const rest = line.slice("# HELP ".length);
      const sep = rest.indexOf(" ");
      if (sep <= 0) {
        throw new Error(`Invalid HELP line: ${line}`);
      }
      const name = rest.slice(0, sep);
      ensureFamily(name).help = rest.slice(sep + 1);
      continue;
    }
    if (line.startsWith("# TYPE ")) {
      const match =
        /^# TYPE ([a-zA-Z_:][a-zA-Z0-9_:]*) (counter|gauge|histogram|summary|untyped)$/.exec(
          line,
        );
      if (!match) {
        throw new Error(`Invalid TYPE line: ${line}`);
      }
      ensureFamily(match[1] as string).type = match[2];
      continue;
    }
    if (line.startsWith("#")) {
      continue;
    }

    const sampleMatch =
      /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?\s+(\+Inf|-Inf|NaN|[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)$/.exec(
        line,
      );
    if (!sampleMatch) {
      throw new Error(`Invalid Prometheus sample line: ${line}`);
    }
    const metricName = sampleMatch[1] as string;
    const rawLabels = sampleMatch[2];
    const rawValue = sampleMatch[3] as string;
    const labels: Record<string, string> = {};

    if (rawLabels !== undefined && rawLabels.length > 0) {
      let i = 0;
      while (i < rawLabels.length) {
        const nameMatch = /^([a-zA-Z_][a-zA-Z0-9_]*)="/.exec(
          rawLabels.slice(i),
        );
        if (!nameMatch) {
          throw new Error(`Invalid label syntax in line: ${line}`);
        }
        const labelName = nameMatch[1] as string;
        i += nameMatch[0].length;
        let value = "";
        let closed = false;
        while (i < rawLabels.length) {
          const ch = rawLabels[i] as string;
          if (ch === "\\") {
            const next = rawLabels[i + 1];
            if (next === "\\") {
              value += "\\";
            } else if (next === '"') {
              value += '"';
            } else if (next === "n") {
              value += "\n";
            } else {
              throw new Error(`Invalid escape sequence \\${next} in ${line}`);
            }
            i += 2;
            continue;
          }
          if (ch === '"') {
            i += 1;
            closed = true;
            break;
          }
          if (ch === "\n") {
            throw new Error(`Unescaped newline in label value: ${line}`);
          }
          value += ch;
          i += 1;
        }
        if (!closed) {
          throw new Error(`Unterminated label string in line: ${line}`);
        }
        labels[labelName] = value;
        if (i < rawLabels.length) {
          if (rawLabels[i] !== ",") {
            throw new Error(`Expected comma between labels in line: ${line}`);
          }
          i += 1;
        }
      }
    }

    const baseName = metricName.replace(/_(bucket|sum|count)$/, "");
    const targetName = families.has(metricName) ? metricName : baseName;
    const numeric =
      rawValue === "+Inf"
        ? Number.POSITIVE_INFINITY
        : rawValue === "-Inf"
          ? Number.NEGATIVE_INFINITY
          : rawValue === "NaN"
            ? Number.NaN
            : Number(rawValue);
    ensureFamily(targetName).samples.push({
      name: metricName,
      labels,
      value: numeric,
    });
  }

  return Array.from(families.values());
}

describe("Prometheus exposition", () => {
  it("aggregates counters, gauges, and histograms in valid Prometheus 0.0.4 text format", () => {
    const memory = new MemoryMetrics();
    memory.counter("parabola_api_requests_total", 1, {
      method: "GET",
      route: "/health",
      status: "200",
    });
    memory.counter("parabola_api_requests_total", 2, {
      method: "GET",
      route: "/health",
      status: "200",
    });
    memory.gauge("custom_inflight", 5, { network: "testnet" });
    memory.gauge("custom_inflight", 2, { network: "testnet" });
    memory.histogram("custom_latency_ms", 4, { route: "/transfers" });
    memory.histogram("custom_latency_ms", 12, { route: "/transfers" });

    const text = renderPrometheus(memory.snapshot(), {
      buckets: { custom_latency_ms: [5, 10, 25] },
    });
    const families = parsePrometheusText(text);

    const counter = families.find(
      (f) => f.name === "parabola_api_requests_total",
    );
    expect(counter?.type).toBe("counter");
    expect(counter?.help).toBe(
      PARABOLA_METRIC_DEFINITIONS.parabola_api_requests_total?.description,
    );
    expect(counter?.samples).toEqual([
      {
        name: "parabola_api_requests_total",
        labels: { method: "GET", route: "/health", status: "200" },
        value: 3,
      },
    ]);

    const gauge = families.find((f) => f.name === "custom_inflight");
    expect(gauge?.type).toBe("gauge");
    expect(gauge?.samples).toEqual([
      {
        name: "custom_inflight",
        labels: { network: "testnet" },
        value: 2,
      },
    ]);

    const hist = families.find((f) => f.name === "custom_latency_ms");
    expect(hist?.type).toBe("histogram");
    expect(hist?.samples).toEqual([
      {
        name: "custom_latency_ms_bucket",
        labels: { route: "/transfers", le: "5" },
        value: 1,
      },
      {
        name: "custom_latency_ms_bucket",
        labels: { route: "/transfers", le: "10" },
        value: 1,
      },
      {
        name: "custom_latency_ms_bucket",
        labels: { route: "/transfers", le: "25" },
        value: 2,
      },
      {
        name: "custom_latency_ms_bucket",
        labels: { route: "/transfers", le: "+Inf" },
        value: 2,
      },
      {
        name: "custom_latency_ms_sum",
        labels: { route: "/transfers" },
        value: 16,
      },
      {
        name: "custom_latency_ms_count",
        labels: { route: "/transfers" },
        value: 2,
      },
    ]);
  });

  it("escapes quotes, backslashes, and newlines in label values cleanly", () => {
    const metrics = createPrometheusMetrics();
    const tricky = 'line1\n"quoted" \\ path\\to\\file';
    metrics.counter("parabola_test_events_total", 1, {
      detail: tricky,
    });

    const text = metrics.render();
    expect(text).toContain(
      'detail="line1\\n\\"quoted\\" \\\\ path\\\\to\\\\file"',
    );
    const families = parsePrometheusText(text);
    expect(families[0]?.samples[0]?.labels.detail).toBe(tricky);
  });

  it("enforces bounded label cardinality and reports overflow", () => {
    const metrics = new PrometheusMetrics({
      maxLabelValuesPerLabel: 2,
      overflowLabelValue: "__overflow__",
    });

    metrics.counter("parabola_route_hits_total", 1, { route: "/a" });
    metrics.counter("parabola_route_hits_total", 1, { route: "/b" });
    metrics.counter("parabola_route_hits_total", 1, { route: "/c" });
    metrics.counter("parabola_route_hits_total", 1, { route: "/d" });
    // Existing seen label still passes through without overflow
    metrics.counter("parabola_route_hits_total", 1, { route: "/a" });

    expect(metrics.getCardinalityStats()).toEqual({
      overflowEvents: 2,
      collapsedLabels: { "parabola_route_hits_total:route": 2 },
    });

    const families = parsePrometheusText(metrics.render());
    const hits = families.find((f) => f.name === "parabola_route_hits_total");
    expect(hits?.samples).toEqual([
      {
        name: "parabola_route_hits_total",
        labels: { route: "__overflow__" },
        value: 2,
      },
      {
        name: "parabola_route_hits_total",
        labels: { route: "/a" },
        value: 2,
      },
      {
        name: "parabola_route_hits_total",
        labels: { route: "/b" },
        value: 1,
      },
    ]);

    const overflow = families.find(
      (f) => f.name === "parabola_metrics_cardinality_overflow_total",
    );
    expect(overflow?.samples).toEqual([
      {
        name: "parabola_metrics_cardinality_overflow_total",
        labels: { metric: "parabola_route_hits_total", label: "route" },
        value: 2,
      },
    ]);

    metrics.reset();
    expect(metrics.render()).toBe("");
    expect(metrics.getCardinalityStats().overflowEvents).toBe(0);
  });

  it("uses default histogram boundaries for unknown histograms and validates limits", () => {
    const metrics = createPrometheusMetrics();
    metrics.histogram("unknown_duration_ms", 42);
    const families = parsePrometheusText(metrics.render());
    const bucketSamples =
      families[0]?.samples.filter((s) => s.name.endsWith("_bucket")) ?? [];
    expect(bucketSamples).toHaveLength(
      DEFAULT_PROMETHEUS_HISTOGRAM_BUCKETS.length + 1,
    );
    expect(PROMETHEUS_CONTENT_TYPE).toBe(
      "text/plain; version=0.0.4; charset=utf-8",
    );
    expect(() => new PrometheusMetrics({ maxLabelValuesPerLabel: 0 })).toThrow(
      RangeError,
    );
    expect(() => new PrometheusMetrics({ maxSeriesPerMetric: 0 })).toThrow(
      RangeError,
    );
  });
});
