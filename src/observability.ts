export {
  isUnexpectedError,
  MemoryErrorReporter,
  noopErrorReporter,
  REDACTED_VALUE,
  redactSensitiveString,
  redactSensitiveValue,
  reportUnexpectedError,
  scrubErrorContext,
  type CapturedErrorEvent,
  type ErrorReportContext,
  type ErrorReporter,
} from "./error-reporting.js";

export type MetricKind = "counter" | "gauge" | "histogram";

export type MetricLabels = Record<string, string>;

export interface MetricSample {
  name: string;
  kind: MetricKind;
  value: number;
  labels?: MetricLabels;
  timestamp: number;
}

export interface SettlementMetrics {
  counter(name: string, value?: number, labels?: MetricLabels): void;
  gauge(name: string, value: number, labels?: MetricLabels): void;
  histogram(name: string, value: number, labels?: MetricLabels): void;
}

function copyLabels(
  labels: MetricLabels | undefined,
): MetricLabels | undefined {
  return labels ? { ...labels } : undefined;
}

export class MemoryMetrics implements SettlementMetrics {
  private readonly recorded: MetricSample[] = [];

  counter(name: string, value = 1, labels?: MetricLabels): void {
    this.record(name, "counter", value, labels);
  }

  gauge(name: string, value: number, labels?: MetricLabels): void {
    this.record(name, "gauge", value, labels);
  }

  histogram(name: string, value: number, labels?: MetricLabels): void {
    this.record(name, "histogram", value, labels);
  }

  snapshot(): MetricSample[] {
    return this.recorded.map((sample) => ({
      ...sample,
      labels: copyLabels(sample.labels),
    }));
  }

  reset(): void {
    this.recorded.length = 0;
  }

  private record(
    name: string,
    kind: MetricKind,
    value: number,
    labels: MetricLabels | undefined,
  ): void {
    this.recorded.push({
      name,
      kind,
      value,
      labels: copyLabels(labels),
      timestamp: Date.now(),
    });
  }
}

export const noopMetrics: SettlementMetrics = {
  counter() {},
  gauge() {},
  histogram() {},
};

export type OtelAttributes = Record<string, string | number | boolean>;

export interface OtelMetricAdvice {
  explicitBucketBoundaries?: readonly number[];
}

export interface OtelMetricOptions {
  description?: string;
  unit?: string;
  advice?: OtelMetricAdvice;
}

export interface OtelCounter {
  add(value: number, attributes?: OtelAttributes): void;
}

export interface OtelHistogram {
  record(value: number, attributes?: OtelAttributes): void;
}

export interface OtelObservableResult {
  observe(value: number, attributes?: OtelAttributes): void;
}

export type OtelObservableCallback = (result: OtelObservableResult) => void;

export interface OtelObservableGauge {
  addCallback(callback: OtelObservableCallback): void;
  removeCallback?(callback: OtelObservableCallback): void;
}

export interface OtelMeter {
  createCounter(name: string, options?: OtelMetricOptions): OtelCounter;
  createHistogram(name: string, options?: OtelMetricOptions): OtelHistogram;
  createObservableGauge(
    name: string,
    options?: OtelMetricOptions,
  ): OtelObservableGauge;
}

export interface MetricInstrumentDefinition {
  readonly name: string;
  readonly kind: MetricKind;
  readonly unit: string;
  readonly description: string;
  readonly labels?: readonly string[];
  readonly boundaries?: readonly number[];
}

export const RECOMMENDED_HISTOGRAM_BOUNDARIES = {
  apiRequestDurationMs: [
    1, 5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000,
  ],
  storeRequestDurationMs: [
    1, 5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000,
  ],
  indexerTaskDurationMs: [
    5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 15_000, 30_000,
  ],
  indexerCycleDurationMs: [
    10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 15_000, 30_000, 60_000,
  ],
  webhookDeliveryDurationMs: [
    5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 30_000,
  ],
} as const;

export const PARABOLA_METRIC_DEFINITIONS: Readonly<
  Record<string, MetricInstrumentDefinition>
> = {
  parabola_api_requests_total: {
    name: "parabola_api_requests_total",
    kind: "counter",
    unit: "{request}",
    description: "Total HTTP requests handled by the Parabola operations API.",
    labels: ["method", "route", "status"],
  },
  parabola_api_request_duration_ms: {
    name: "parabola_api_request_duration_ms",
    kind: "histogram",
    unit: "ms",
    description:
      "Duration of HTTP requests handled by the Parabola operations API.",
    labels: ["method", "route", "status"],
    boundaries: RECOMMENDED_HISTOGRAM_BOUNDARIES.apiRequestDurationMs,
  },
  parabola_store_requests_total: {
    name: "parabola_store_requests_total",
    kind: "counter",
    unit: "{request}",
    description:
      "Total HTTP requests handled by the Parabola remote store server.",
    labels: ["method", "route", "status"],
  },
  parabola_store_request_duration_ms: {
    name: "parabola_store_request_duration_ms",
    kind: "histogram",
    unit: "ms",
    description:
      "Duration of HTTP requests handled by the Parabola remote store server.",
    labels: ["method", "route", "status"],
    boundaries: RECOMMENDED_HISTOGRAM_BOUNDARIES.storeRequestDurationMs,
  },
  parabola_indexer_task_total: {
    name: "parabola_indexer_task_total",
    kind: "counter",
    unit: "{task}",
    description: "Total indexer worker tasks executed.",
    labels: ["task", "status"],
  },
  parabola_indexer_task_duration_ms: {
    name: "parabola_indexer_task_duration_ms",
    kind: "histogram",
    unit: "ms",
    description: "Duration of individual indexer worker tasks.",
    labels: ["task"],
    boundaries: RECOMMENDED_HISTOGRAM_BOUNDARIES.indexerTaskDurationMs,
  },
  parabola_indexer_cycle_total: {
    name: "parabola_indexer_cycle_total",
    kind: "counter",
    unit: "{cycle}",
    description: "Total indexer worker cycles completed.",
    labels: ["status"],
  },
  parabola_indexer_cycle_duration_ms: {
    name: "parabola_indexer_cycle_duration_ms",
    kind: "histogram",
    unit: "ms",
    description: "Duration of complete indexer worker cycles.",
    boundaries: RECOMMENDED_HISTOGRAM_BOUNDARIES.indexerCycleDurationMs,
  },
  parabola_indexer_head_position: {
    name: "parabola_indexer_head_position",
    kind: "gauge",
    unit: "{block}",
    description:
      "Latest observed chain head block or ledger for an indexer stream.",
    labels: ["chain", "kind", "network"],
  },
  parabola_indexer_cursor_position: {
    name: "parabola_indexer_cursor_position",
    kind: "gauge",
    unit: "{block}",
    description: "Latest persisted indexer cursor block or ledger position.",
    labels: ["chain", "kind", "network"],
  },
  parabola_indexer_lag: {
    name: "parabola_indexer_lag",
    kind: "gauge",
    unit: "{block}",
    description: "Blocks or ledgers behind chain head for an indexer stream.",
    labels: ["chain", "kind", "network"],
  },
  parabola_indexer_cursor_age_seconds: {
    name: "parabola_indexer_cursor_age_seconds",
    kind: "gauge",
    unit: "s",
    description: "Seconds elapsed since the indexer cursor was last updated.",
    labels: ["chain", "kind", "network"],
  },
  parabola_indexer_sync_cycles_total: {
    name: "parabola_indexer_sync_cycles_total",
    kind: "counter",
    unit: "{cycle}",
    description: "Total indexer stream sync cycles executed by status.",
    labels: ["chain", "kind", "network", "status"],
  },
  parabola_indexer_sync_failures_total: {
    name: "parabola_indexer_sync_failures_total",
    kind: "counter",
    unit: "{failure}",
    description: "Total failed indexer stream sync cycles.",
    labels: ["chain", "kind", "network"],
  },
  parabola_indexer_events_total: {
    name: "parabola_indexer_events_total",
    kind: "counter",
    unit: "{event}",
    description: "Total chain events processed by indexer outcome.",
    labels: ["chain", "kind", "network", "outcome"],
  },
  parabola_webhook_enqueued_total: {
    name: "parabola_webhook_enqueued_total",
    kind: "counter",
    unit: "{delivery}",
    description: "Total webhook deliveries enqueued for outbound dispatch.",
    labels: ["event_type", "endpoint_id"],
  },
  parabola_webhook_delivery_attempt_total: {
    name: "parabola_webhook_delivery_attempt_total",
    kind: "counter",
    unit: "{attempt}",
    description: "Total outbound webhook HTTP delivery attempts.",
    labels: ["outcome"],
  },
  parabola_webhook_delivery_total: {
    name: "parabola_webhook_delivery_total",
    kind: "counter",
    unit: "{delivery}",
    description: "Total webhook deliveries recorded by outcome.",
    labels: ["outcome"],
  },
  parabola_webhook_delivery_duration_ms: {
    name: "parabola_webhook_delivery_duration_ms",
    kind: "histogram",
    unit: "ms",
    description: "Duration of outbound webhook HTTP delivery attempts.",
    labels: ["outcome"],
    boundaries: RECOMMENDED_HISTOGRAM_BOUNDARIES.webhookDeliveryDurationMs,
  },
  parabola_webhook_replay_total: {
    name: "parabola_webhook_replay_total",
    kind: "counter",
    unit: "{replay}",
    description: "Total failed webhook deliveries replayed by operators.",
    labels: ["endpoint_id"],
  },
};

export interface OpenTelemetryMetricsOptions {
  /** Optional custom or overridden instrument metadata keyed by metric name. */
  definitions?: Readonly<Record<string, MetricInstrumentDefinition>>;
}

interface GaugeSeries {
  value: number;
  labels?: MetricLabels;
}

interface RegisteredGauge {
  instrument: OtelObservableGauge;
  callback: OtelObservableCallback;
  series: Map<string, GaugeSeries>;
}

function labelSeriesKey(labels: MetricLabels | undefined): string {
  if (!labels) {
    return "";
  }
  const entries = Object.entries(labels).sort(([left], [right]) =>
    left.localeCompare(right),
  );
  return JSON.stringify(entries);
}

function metricOptionsFor(
  definition: MetricInstrumentDefinition | undefined,
): OtelMetricOptions | undefined {
  if (!definition) {
    return undefined;
  }
  const options: OtelMetricOptions = {
    description: definition.description,
    unit: definition.unit,
  };
  if (definition.boundaries && definition.boundaries.length > 0) {
    options.advice = {
      explicitBucketBoundaries: [...definition.boundaries],
    };
  }
  return options;
}

export class OpenTelemetryMetrics implements SettlementMetrics {
  private readonly definitions: Readonly<
    Record<string, MetricInstrumentDefinition>
  >;
  private readonly counters = new Map<string, OtelCounter>();
  private readonly histograms = new Map<string, OtelHistogram>();
  private readonly gauges = new Map<string, RegisteredGauge>();

  constructor(
    private readonly meter: OtelMeter,
    options: OpenTelemetryMetricsOptions = {},
  ) {
    this.definitions = options.definitions
      ? { ...PARABOLA_METRIC_DEFINITIONS, ...options.definitions }
      : PARABOLA_METRIC_DEFINITIONS;
  }

  counter(name: string, value = 1, labels?: MetricLabels): void {
    const instrument = this.getCounter(name);
    instrument.add(value, copyLabels(labels));
  }

  histogram(name: string, value: number, labels?: MetricLabels): void {
    const instrument = this.getHistogram(name);
    instrument.record(value, copyLabels(labels));
  }

  gauge(name: string, value: number, labels?: MetricLabels): void {
    const entry = this.getGauge(name);
    entry.series.set(labelSeriesKey(labels), {
      value,
      labels: copyLabels(labels),
    });
  }

  dispose(): void {
    for (const entry of this.gauges.values()) {
      entry.instrument.removeCallback?.(entry.callback);
      entry.series.clear();
    }
    this.gauges.clear();
  }

  private getCounter(name: string): OtelCounter {
    const existing = this.counters.get(name);
    if (existing) {
      return existing;
    }
    const created = this.meter.createCounter(
      name,
      metricOptionsFor(this.definitions[name]),
    );
    this.counters.set(name, created);
    return created;
  }

  private getHistogram(name: string): OtelHistogram {
    const existing = this.histograms.get(name);
    if (existing) {
      return existing;
    }
    const created = this.meter.createHistogram(
      name,
      metricOptionsFor(this.definitions[name]),
    );
    this.histograms.set(name, created);
    return created;
  }

  private getGauge(name: string): RegisteredGauge {
    const existing = this.gauges.get(name);
    if (existing) {
      return existing;
    }
    const series = new Map<string, GaugeSeries>();
    const instrument = this.meter.createObservableGauge(
      name,
      metricOptionsFor(this.definitions[name]),
    );
    const callback: OtelObservableCallback = (result) => {
      for (const sample of series.values()) {
        result.observe(sample.value, copyLabels(sample.labels));
      }
    };
    instrument.addCallback(callback);
    const registered: RegisteredGauge = { instrument, callback, series };
    this.gauges.set(name, registered);
    return registered;
  }
}

export function createOpenTelemetryMetrics(
  meter: OtelMeter,
  options?: OpenTelemetryMetricsOptions,
): OpenTelemetryMetrics {
  return new OpenTelemetryMetrics(meter, options);
}

export type SettlementLogLevel = "debug" | "info" | "warn" | "error";

export interface SettlementLogRecord {
  level: SettlementLogLevel;
  event: string;
  timestamp: number;
  fields?: Record<string, unknown>;
}

export interface SettlementLogger {
  log(record: SettlementLogRecord): void;
}

export type LogSink = (line: string) => void;

function jsonReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

export class JsonLogger implements SettlementLogger {
  constructor(
    private readonly sink: LogSink = (line) => {
      process.stdout.write(`${line}\n`);
    },
  ) {}

  log(record: SettlementLogRecord): void {
    this.sink(JSON.stringify(record, jsonReplacer));
  }
}

export class MemoryLogger implements SettlementLogger {
  private readonly records: SettlementLogRecord[] = [];

  log(record: SettlementLogRecord): void {
    this.records.push({
      ...record,
      fields: record.fields ? { ...record.fields } : undefined,
    });
  }

  snapshot(): SettlementLogRecord[] {
    return this.records.map((record) => ({
      ...record,
      fields: record.fields ? { ...record.fields } : undefined,
    }));
  }

  reset(): void {
    this.records.length = 0;
  }
}
