import { describe, expect, it } from "vitest";
import {
  createOpenTelemetryMetrics,
  JsonLogger,
  MemoryLogger,
  MemoryMetrics,
  noopMetrics,
  OpenTelemetryMetrics,
  type OtelAttributes,
  type OtelMeter,
  type OtelMetricOptions,
  type OtelObservableCallback,
  PARABOLA_METRIC_DEFINITIONS,
  RECOMMENDED_HISTOGRAM_BOUNDARIES,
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
  it("writes one JSON object per event", () => {
    const lines: string[] = [];
    const logger = new JsonLogger((line) => lines.push(line));

    logger.log({
      level: "info",
      event: "transfer.started",
      timestamp: 1,
      fields: { idempotencyKey: "order-1", amount: 10n },
    });

    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toEqual({
      level: "info",
      event: "transfer.started",
      timestamp: 1,
      fields: { idempotencyKey: "order-1", amount: "10" },
    });
  });

  it("keeps structured records in memory", () => {
    const logger = new MemoryLogger();
    const fields = { task: "arc-burns" };

    logger.log({
      level: "warn",
      event: "indexer.task.failed",
      timestamp: 1,
      fields,
    });
    fields.task = "arc-mints";

    const snapshot = logger.snapshot();
    expect(snapshot[0]?.fields).toEqual({ task: "arc-burns" });

    (snapshot[0]?.fields as Record<string, unknown>).task = "other";
    expect(logger.snapshot()[0]?.fields).toEqual({ task: "arc-burns" });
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
    metrics.counter("parabola_indexer_task_total", 1, {
      task: "arc-burns",
      status: "ok",
    });
    metrics.histogram("parabola_indexer_task_duration_ms", 220, {
      task: "arc-burns",
    });
    metrics.counter("parabola_indexer_cycle_total", 1, { status: "ok" });
    metrics.histogram("parabola_indexer_cycle_duration_ms", 310);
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
    metrics.counter("parabola_webhook_replay_total", 1, {
      endpoint_id: "orders",
    });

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
    expect(fake.counterAdds).toHaveLength(12);
    expect(fake.counterAdds[0]).toEqual({
      name: "parabola_api_requests_total",
      value: 1,
      attributes: { method: "GET", route: "/health", status: "200" },
    });
    expect(fake.counterAdds[2]).toEqual({
      name: "parabola_store_requests_total",
      value: 1,
      attributes: { method: "GET", route: "/transfers", status: "200" },
    });
    expect(fake.histogramRecords).toHaveLength(6);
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
