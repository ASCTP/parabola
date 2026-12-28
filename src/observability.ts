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
export * from "./observability-assets.js";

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
  transferDurationMs: [
    1_000, 2_500, 5_000, 10_000, 30_000, 60_000, 120_000, 300_000, 600_000,
    1_800_000,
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
  parabola_api_sse_connections_active: {
    name: "parabola_api_sse_connections_active",
    kind: "gauge",
    unit: "{connection}",
    description:
      "Current number of open Server-Sent Events connections on the operations API.",
  },
  parabola_api_sse_connections_total: {
    name: "parabola_api_sse_connections_total",
    kind: "counter",
    unit: "{connection}",
    description:
      "Total Server-Sent Events connection lifecycle transitions by outcome.",
    labels: ["outcome"],
  },
  parabola_api_sse_events_sent_total: {
    name: "parabola_api_sse_events_sent_total",
    kind: "counter",
    unit: "{event}",
    description:
      "Total Server-Sent Events delivered to connected clients by event type.",
    labels: ["event_type"],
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
  parabola_probe_check_ok: {
    name: "parabola_probe_check_ok",
    kind: "gauge",
    unit: "1",
    description:
      "Whether a readiness dependency check passed (1) or failed (0).",
    labels: ["check", "required"],
  },
  parabola_probe_check_duration_ms: {
    name: "parabola_probe_check_duration_ms",
    kind: "gauge",
    unit: "ms",
    description: "Duration of the latest readiness dependency check run.",
    labels: ["check", "required"],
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
  parabola_indexer_stream_state: {
    name: "parabola_indexer_stream_state",
    kind: "gauge",
    unit: "1",
    description:
      "Current state of an indexer log subscription stream (1 when active, 0 otherwise).",
    labels: ["stream", "state"],
  },
  parabola_indexer_stream_events_total: {
    name: "parabola_indexer_stream_events_total",
    kind: "counter",
    unit: "{event}",
    description:
      "Total events processed by an indexer log subscription stream.",
    labels: ["stream", "outcome"],
  },
  parabola_indexer_stream_reconnects_total: {
    name: "parabola_indexer_stream_reconnects_total",
    kind: "counter",
    unit: "{reconnect}",
    description:
      "Total reconnect attempts made by an indexer log subscription stream.",
    labels: ["stream"],
  },
  parabola_indexer_stream_breaker_state: {
    name: "parabola_indexer_stream_breaker_state",
    kind: "gauge",
    unit: "{state}",
    description:
      "Circuit breaker state per indexer stream (0=closed, 1=half_open, 2=open).",
    labels: ["task"],
  },
  parabola_indexer_stream_consecutive_failures: {
    name: "parabola_indexer_stream_consecutive_failures",
    kind: "gauge",
    unit: "{failure}",
    description: "Consecutive failure count per supervised indexer stream.",
    labels: ["task"],
  },
  parabola_indexer_stream_backoff_ms: {
    name: "parabola_indexer_stream_backoff_ms",
    kind: "gauge",
    unit: "ms",
    description:
      "Current backoff or probe delay per supervised indexer stream.",
    labels: ["task"],
  },
  parabola_indexer_stream_skipped_total: {
    name: "parabola_indexer_stream_skipped_total",
    kind: "counter",
    unit: "{skip}",
    description:
      "Total indexer stream runs skipped due to backoff or an open circuit breaker.",
    labels: ["task", "reason"],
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
  parabola_webhook_attempt_latency_ms: {
    name: "parabola_webhook_attempt_latency_ms",
    kind: "histogram",
    unit: "ms",
    description:
      "Latency of individual outbound webhook delivery attempts by endpoint.",
    labels: ["endpoint_id", "outcome"],
    boundaries: RECOMMENDED_HISTOGRAM_BOUNDARIES.webhookDeliveryDurationMs,
  },
  parabola_webhook_replay_total: {
    name: "parabola_webhook_replay_total",
    kind: "counter",
    unit: "{replay}",
    description: "Total failed webhook deliveries replayed by operators.",
    labels: ["endpoint_id"],
  },
  parabola_api_key_requests_total: {
    name: "parabola_api_key_requests_total",
    kind: "counter",
    unit: "{request}",
    description:
      "Total API requests authenticated by a managed key, by key and route group.",
    labels: ["key_id", "route_group"],
  },
  parabola_retry_attempts_total: {
    name: "parabola_retry_attempts_total",
    kind: "counter",
    unit: "{attempt}",
    description:
      "Total retries of RPC and Iris reads after a transient failure, not counting first attempts.",
    labels: ["operation"],
  },
  parabola_retry_failures_total: {
    name: "parabola_retry_failures_total",
    kind: "counter",
    unit: "{failure}",
    description:
      "Total RPC and Iris reads that failed for good, by why retrying stopped.",
    labels: ["operation", "reason"],
  },
  parabola_policy_decisions_total: {
    name: "parabola_policy_decisions_total",
    kind: "counter",
    unit: "{decision}",
    description:
      "Total transfer policy decisions, by policy, outcome, and deciding rule.",
    labels: ["policy", "decision", "rule"],
  },
  parabola_transfer_protocol_fees_total: {
    name: "parabola_transfer_protocol_fees_total",
    kind: "counter",
    unit: "USDC",
    description: "Total CCTP protocol fees charged, from attested messages.",
    labels: ["chain"],
  },
  parabola_transfer_network_fees_total: {
    name: "parabola_transfer_network_fees_total",
    kind: "counter",
    unit: "{asset}",
    description:
      "Total network fees paid by burn and mint transactions, in the chain's fee asset.",
    labels: ["chain", "asset", "step"],
  },
  parabola_transfer_stuck_total: {
    name: "parabola_transfer_stuck_total",
    kind: "counter",
    unit: "{transfer}",
    description: "Total transfers newly detected as stuck.",
    labels: ["phase", "reason"],
  },
  parabola_transfer_quarantined_total: {
    name: "parabola_transfer_quarantined_total",
    kind: "counter",
    unit: "{transfer}",
    description:
      "Total transfers moved into quarantine after repeated failures.",
    labels: ["phase"],
  },
  parabola_webhook_in_flight: {
    name: "parabola_webhook_in_flight",
    kind: "gauge",
    unit: "{delivery}",
    description: "Number of outbound webhook deliveries currently in flight.",
  },
  parabola_webhook_queue_depth: {
    name: "parabola_webhook_queue_depth",
    kind: "gauge",
    unit: "{delivery}",
    description: "Number of due webhook deliveries queued per endpoint.",
    labels: ["endpoint_id"],
  },
  parabola_webhook_throttled_total: {
    name: "parabola_webhook_throttled_total",
    kind: "counter",
    unit: "{delivery}",
    description:
      "Total webhook deliveries deferred due to rate limits or adaptive backoff.",
    labels: ["endpoint_id", "reason"],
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

export const PROMETHEUS_CONTENT_TYPE =
  "text/plain; version=0.0.4; charset=utf-8";

/**
 * Default upper histogram bucket boundaries used when a metric has no custom
 * boundaries and is not listed in `PARABOLA_METRIC_DEFINITIONS`.
 */
export const DEFAULT_PROMETHEUS_HISTOGRAM_BUCKETS: readonly number[] = [
  1, 5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 30_000, 60_000,
];

export const DEFAULT_MAX_LABEL_VALUES = 100;
export const DEFAULT_MAX_SERIES_PER_METRIC = 1_000;
export const OVERFLOW_LABEL_VALUE = "__other__";

export interface RenderPrometheusOptions {
  /** Optional custom or overridden instrument metadata keyed by metric name. */
  definitions?: Readonly<Record<string, MetricInstrumentDefinition>>;
  /** Optional per-metric histogram bucket boundaries overriding definitions and defaults. */
  buckets?: Readonly<Record<string, readonly number[]>>;
  /** Default histogram bucket boundaries when neither `buckets` nor `definitions` specifies them. */
  defaultBuckets?: readonly number[];
}

export interface PrometheusMetricsOptions extends RenderPrometheusOptions {
  /** Maximum distinct label values tracked per `(metric, label)` pair before collapsing. Defaults to 100. */
  maxLabelValuesPerLabel?: number;
  /** Maximum distinct label combinations tracked per metric before collapsing. Defaults to 1000. */
  maxSeriesPerMetric?: number;
  /** Replacement label value used when a cardinality limit is exceeded. Defaults to `"__other__"`. */
  overflowLabelValue?: string;
}

export interface PrometheusCardinalityStats {
  overflowEvents: number;
  collapsedLabels: Record<string, number>;
}

interface HistogramAccumulator {
  boundaries: readonly number[];
  bucketCounts: number[];
  count: number;
  sum: number;
  labels?: MetricLabels;
}

interface ScalarAccumulator {
  value: number;
  labels?: MetricLabels;
}

function sanitizeMetricName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9_:]/g, "_");
  return /^[a-zA-Z_:]/.test(cleaned) ? cleaned : `_${cleaned}`;
}

function sanitizeLabelName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9_]/g, "_");
  return /^[a-zA-Z_]/.test(cleaned) ? cleaned : `_${cleaned}`;
}

function escapeHelpText(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
}

function escapeLabelValue(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/"/g, '\\"');
}

function formatPrometheusNumber(value: number): string {
  if (Number.isNaN(value)) {
    return "NaN";
  }
  if (value === Number.POSITIVE_INFINITY) {
    return "+Inf";
  }
  if (value === Number.NEGATIVE_INFINITY) {
    return "-Inf";
  }
  return String(value);
}

function formatLabelSet(
  labels: MetricLabels | undefined,
  extra?: readonly [string, string],
): string {
  const entries: Array<[string, string]> = [];
  if (labels) {
    for (const [key, value] of Object.entries(labels)) {
      const sanitized = sanitizeLabelName(key);
      if (extra && sanitized === extra[0]) {
        continue;
      }
      entries.push([sanitized, value]);
    }
    entries.sort(([left], [right]) => left.localeCompare(right));
  }
  if (extra) {
    entries.push([extra[0], extra[1]]);
  }
  if (entries.length === 0) {
    return "";
  }
  const rendered = entries
    .map(([key, value]) => `${key}="${escapeLabelValue(value)}"`)
    .join(",");
  return `{${rendered}}`;
}

function normalizeBoundaries(boundaries: readonly number[]): number[] {
  const finite = boundaries.filter((b) => Number.isFinite(b));
  const unique = Array.from(new Set(finite)).sort((a, b) => a - b);
  return unique;
}

function resolveBoundaries(
  name: string,
  definitions: Readonly<Record<string, MetricInstrumentDefinition>>,
  options: RenderPrometheusOptions,
): number[] {
  const custom = options.buckets?.[name];
  if (custom && custom.length > 0) {
    return normalizeBoundaries(custom);
  }
  const defined = definitions[name]?.boundaries;
  if (defined && defined.length > 0) {
    return normalizeBoundaries(defined);
  }
  return normalizeBoundaries(
    options.defaultBuckets ?? DEFAULT_PROMETHEUS_HISTOGRAM_BUCKETS,
  );
}

function recordHistogramValue(acc: HistogramAccumulator, value: number): void {
  acc.count += 1;
  acc.sum += value;
  for (let i = 0; i < acc.boundaries.length; i += 1) {
    const boundary = acc.boundaries[i] as number;
    if (value <= boundary) {
      acc.bucketCounts[i] = (acc.bucketCounts[i] ?? 0) + 1;
    }
  }
}

interface MetricFamilyState {
  name: string;
  kind: MetricKind;
  scalars?: Map<string, ScalarAccumulator>;
  histograms?: Map<string, HistogramAccumulator>;
}

function renderFamilies(
  families: ReadonlyMap<string, MetricFamilyState>,
  definitions: Readonly<Record<string, MetricInstrumentDefinition>>,
): string {
  const sortedNames = Array.from(families.keys()).sort((a, b) =>
    a.localeCompare(b),
  );
  if (sortedNames.length === 0) {
    return "";
  }

  const lines: string[] = [];
  for (const rawName of sortedNames) {
    const family = families.get(rawName);
    if (!family) {
      continue;
    }
    const metricName = sanitizeMetricName(family.name);
    const definition = definitions[family.name];
    const help = definition?.description ?? `Metric ${family.name}.`;
    lines.push(`# HELP ${metricName} ${escapeHelpText(help)}`);
    lines.push(`# TYPE ${metricName} ${family.kind}`);

    if (family.kind === "histogram" && family.histograms) {
      const seriesKeys = Array.from(family.histograms.keys()).sort((a, b) =>
        a.localeCompare(b),
      );
      for (const seriesKey of seriesKeys) {
        const hist = family.histograms.get(seriesKey);
        if (!hist) {
          continue;
        }
        for (let i = 0; i < hist.boundaries.length; i += 1) {
          const le = formatPrometheusNumber(hist.boundaries[i] as number);
          const count = hist.bucketCounts[i] ?? 0;
          lines.push(
            `${metricName}_bucket${formatLabelSet(hist.labels, ["le", le])} ${count}`,
          );
        }
        lines.push(
          `${metricName}_bucket${formatLabelSet(hist.labels, ["le", "+Inf"])} ${hist.count}`,
        );
        lines.push(
          `${metricName}_sum${formatLabelSet(hist.labels)} ${formatPrometheusNumber(hist.sum)}`,
        );
        lines.push(
          `${metricName}_count${formatLabelSet(hist.labels)} ${hist.count}`,
        );
      }
    } else if (family.scalars) {
      const seriesKeys = Array.from(family.scalars.keys()).sort((a, b) =>
        a.localeCompare(b),
      );
      for (const seriesKey of seriesKeys) {
        const entry = family.scalars.get(seriesKey);
        if (!entry) {
          continue;
        }
        lines.push(
          `${metricName}${formatLabelSet(entry.labels)} ${formatPrometheusNumber(entry.value)}`,
        );
      }
    }
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Aggregate raw `MetricSample` records and format them in Prometheus text
 * exposition format 0.0.4.
 */
export function renderPrometheus(
  samples: readonly MetricSample[],
  options: RenderPrometheusOptions = {},
): string {
  const definitions = options.definitions
    ? { ...PARABOLA_METRIC_DEFINITIONS, ...options.definitions }
    : PARABOLA_METRIC_DEFINITIONS;
  const families = new Map<string, MetricFamilyState>();

  for (const sample of samples) {
    let family = families.get(sample.name);
    if (!family) {
      family = {
        name: sample.name,
        kind: sample.kind,
        scalars: sample.kind === "histogram" ? undefined : new Map(),
        histograms: sample.kind === "histogram" ? new Map() : undefined,
      };
      families.set(sample.name, family);
    }

    const key = labelSeriesKey(sample.labels);
    if (family.kind === "counter" && family.scalars) {
      const existing = family.scalars.get(key);
      if (existing) {
        existing.value += sample.value;
      } else {
        family.scalars.set(key, {
          value: sample.value,
          labels: copyLabels(sample.labels),
        });
      }
    } else if (family.kind === "gauge" && family.scalars) {
      family.scalars.set(key, {
        value: sample.value,
        labels: copyLabels(sample.labels),
      });
    } else if (family.kind === "histogram" && family.histograms) {
      let hist = family.histograms.get(key);
      if (!hist) {
        const boundaries = resolveBoundaries(sample.name, definitions, options);
        hist = {
          boundaries,
          bucketCounts: new Array<number>(boundaries.length).fill(0),
          count: 0,
          sum: 0,
          labels: copyLabels(sample.labels),
        };
        family.histograms.set(key, hist);
      }
      recordHistogramValue(hist, sample.value);
    }
  }

  return renderFamilies(families, definitions);
}

/**
 * In-place aggregating `SettlementMetrics` implementation with bounded label
 * cardinality and Prometheus text exposition output (`render()`).
 */
export class PrometheusMetrics implements SettlementMetrics {
  private readonly definitions: Readonly<
    Record<string, MetricInstrumentDefinition>
  >;
  private readonly maxLabelValuesPerLabel: number;
  private readonly maxSeriesPerMetric: number;
  private readonly overflowLabelValue: string;
  private readonly options: RenderPrometheusOptions;
  private readonly families = new Map<string, MetricFamilyState>();
  private readonly seenLabelValues = new Map<string, Set<string>>();
  private overflowEvents = 0;
  private readonly collapsedLabels = new Map<string, number>();

  constructor(options: PrometheusMetricsOptions = {}) {
    if (
      options.maxLabelValuesPerLabel !== undefined &&
      (!Number.isInteger(options.maxLabelValuesPerLabel) ||
        options.maxLabelValuesPerLabel < 1)
    ) {
      throw new RangeError("maxLabelValuesPerLabel must be a positive integer");
    }
    if (
      options.maxSeriesPerMetric !== undefined &&
      (!Number.isInteger(options.maxSeriesPerMetric) ||
        options.maxSeriesPerMetric < 1)
    ) {
      throw new RangeError("maxSeriesPerMetric must be a positive integer");
    }
    this.options = options;
    this.definitions = options.definitions
      ? { ...PARABOLA_METRIC_DEFINITIONS, ...options.definitions }
      : PARABOLA_METRIC_DEFINITIONS;
    this.maxLabelValuesPerLabel =
      options.maxLabelValuesPerLabel ?? DEFAULT_MAX_LABEL_VALUES;
    this.maxSeriesPerMetric =
      options.maxSeriesPerMetric ?? DEFAULT_MAX_SERIES_PER_METRIC;
    this.overflowLabelValue =
      options.overflowLabelValue ?? OVERFLOW_LABEL_VALUE;
  }

  counter(name: string, value = 1, labels?: MetricLabels): void {
    const family = this.getOrCreateFamily(name, "counter");
    if (!family.scalars) {
      return;
    }
    const bounded = this.boundLabels(name, labels, family.scalars);
    const key = labelSeriesKey(bounded);
    const existing = family.scalars.get(key);
    if (existing) {
      existing.value += value;
    } else {
      family.scalars.set(key, { value, labels: bounded });
    }
  }

  gauge(name: string, value: number, labels?: MetricLabels): void {
    const family = this.getOrCreateFamily(name, "gauge");
    if (!family.scalars) {
      return;
    }
    const bounded = this.boundLabels(name, labels, family.scalars);
    const key = labelSeriesKey(bounded);
    family.scalars.set(key, { value, labels: bounded });
  }

  histogram(name: string, value: number, labels?: MetricLabels): void {
    const family = this.getOrCreateFamily(name, "histogram");
    if (!family.histograms) {
      return;
    }
    const bounded = this.boundLabels(name, labels, family.histograms);
    const key = labelSeriesKey(bounded);
    let hist = family.histograms.get(key);
    if (!hist) {
      const boundaries = resolveBoundaries(
        name,
        this.definitions,
        this.options,
      );
      hist = {
        boundaries,
        bucketCounts: new Array<number>(boundaries.length).fill(0),
        count: 0,
        sum: 0,
        labels: bounded,
      };
      family.histograms.set(key, hist);
    }
    recordHistogramValue(hist, value);
  }

  render(): string {
    if (this.overflowEvents === 0) {
      return renderFamilies(this.families, this.definitions);
    }
    const withOverflow = new Map(this.families);
    const overflowScalars = new Map<string, ScalarAccumulator>();
    for (const [compound, count] of this.collapsedLabels.entries()) {
      const separator = compound.indexOf(":");
      const metric = separator >= 0 ? compound.slice(0, separator) : compound;
      const label = separator >= 0 ? compound.slice(separator + 1) : "*";
      const labels: MetricLabels = { metric, label };
      overflowScalars.set(labelSeriesKey(labels), { value: count, labels });
    }
    withOverflow.set("parabola_metrics_cardinality_overflow_total", {
      name: "parabola_metrics_cardinality_overflow_total",
      kind: "counter",
      scalars: overflowScalars,
    });
    const definitions: Record<string, MetricInstrumentDefinition> = {
      ...this.definitions,
      parabola_metrics_cardinality_overflow_total: {
        name: "parabola_metrics_cardinality_overflow_total",
        kind: "counter",
        unit: "{event}",
        description:
          "Total metric recordings whose label values were collapsed due to cardinality limits.",
        labels: ["metric", "label"],
      },
    };
    return renderFamilies(withOverflow, definitions);
  }

  getCardinalityStats(): PrometheusCardinalityStats {
    const collapsedLabels: Record<string, number> = {};
    for (const [key, count] of this.collapsedLabels.entries()) {
      collapsedLabels[key] = count;
    }
    return {
      overflowEvents: this.overflowEvents,
      collapsedLabels,
    };
  }

  reset(): void {
    this.families.clear();
    this.seenLabelValues.clear();
    this.collapsedLabels.clear();
    this.overflowEvents = 0;
  }

  private getOrCreateFamily(name: string, kind: MetricKind): MetricFamilyState {
    const existing = this.families.get(name);
    if (existing) {
      return existing;
    }
    const created: MetricFamilyState = {
      name,
      kind,
      scalars: kind === "histogram" ? undefined : new Map(),
      histograms: kind === "histogram" ? new Map() : undefined,
    };
    this.families.set(name, created);
    return created;
  }

  private recordOverflow(metricName: string, labelName: string): void {
    this.overflowEvents += 1;
    const key = `${metricName}:${labelName}`;
    this.collapsedLabels.set(key, (this.collapsedLabels.get(key) ?? 0) + 1);
  }

  private boundLabels(
    metricName: string,
    labels: MetricLabels | undefined,
    seriesMap: ReadonlyMap<string, unknown>,
  ): MetricLabels | undefined {
    if (!labels) {
      return undefined;
    }
    const result: MetricLabels = {};
    for (const [labelName, rawValue] of Object.entries(labels)) {
      const trackerKey = `${metricName}\u0000${labelName}`;
      let seen = this.seenLabelValues.get(trackerKey);
      if (!seen) {
        seen = new Set<string>();
        this.seenLabelValues.set(trackerKey, seen);
      }
      if (seen.has(rawValue)) {
        result[labelName] = rawValue;
      } else if (seen.size < this.maxLabelValuesPerLabel) {
        seen.add(rawValue);
        result[labelName] = rawValue;
      } else {
        result[labelName] = this.overflowLabelValue;
        this.recordOverflow(metricName, labelName);
      }
    }

    const candidateKey = labelSeriesKey(result);
    if (
      !seriesMap.has(candidateKey) &&
      seriesMap.size >= this.maxSeriesPerMetric
    ) {
      const collapsed: MetricLabels = {};
      for (const labelName of Object.keys(result)) {
        collapsed[labelName] = this.overflowLabelValue;
      }
      this.recordOverflow(metricName, "*");
      return collapsed;
    }

    return result;
  }
}

export function createPrometheusMetrics(
  options?: PrometheusMetricsOptions,
): PrometheusMetrics {
  return new PrometheusMetrics(options);
}

/**
 * Render Prometheus text exposition from a `SettlementMetrics` instance when
 * supported (`PrometheusMetrics` or `MemoryMetrics`). Returns `undefined` when
 * metrics are not configured or cannot be scraped as Prometheus text.
 */
export function renderMetricsForScrape(
  metrics: SettlementMetrics | undefined,
): string | undefined {
  if (!metrics) {
    return undefined;
  }
  if (
    "render" in metrics &&
    typeof (metrics as { render?: unknown }).render === "function"
  ) {
    return (metrics as { render(): string }).render();
  }
  if (
    "snapshot" in metrics &&
    typeof (metrics as { snapshot?: unknown }).snapshot === "function"
  ) {
    return renderPrometheus((metrics as MemoryMetrics).snapshot());
  }
  return undefined;
}

export type SpanAttributeValue = string | number | boolean;

export type SpanAttributes = Record<string, SpanAttributeValue>;

export interface TraceContext {
  traceId: string;
  spanId: string;
  traceFlags?: number;
  traceState?: string;
}

export interface SettlementSpan {
  readonly context: TraceContext;
  setAttribute(key: string, value: SpanAttributeValue): void;
  recordError(error: unknown): void;
  end(): void;
  inject(headers: Record<string, string>): void;
  toTraceparent(): string;
}

export interface SettlementTracer {
  startSpan(
    name: string,
    attributes?: SpanAttributes,
    parent?: TraceContext | SettlementSpan,
  ): SettlementSpan;
  inject?(context: TraceContext, headers: Record<string, string>): void;
  extract?(
    headers: Record<string, string | undefined>,
  ): TraceContext | undefined;
}

export interface RecordedSpan {
  name: string;
  context: TraceContext;
  parentSpanId?: string;
  attributes: SpanAttributes;
  errors: string[];
  startedAt: number;
  endedAt?: number;
  ended: boolean;
}

const TRACE_ID_RE = /^[0-9a-f]{32}$/;
const SPAN_ID_RE = /^[0-9a-f]{16}$/;
const ZERO_TRACE_ID = "00000000000000000000000000000000";
const ZERO_SPAN_ID = "0000000000000000";
const TRACEPARENT_RE =
  /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

const SENSITIVE_KEY_RE =
  /(secret|private|password|passwd|token|authorization|cookie|signature|mnemonic|seed|api[_-]?key|signer)/i;
const ALLOWED_KEY_SUFFIX_RE = /idempotency[_-]?key$/i;
const STELLAR_SECRET_RE = /\bS[A-Z2-7]{55}\b/;
const BEARER_VALUE_RE = /^\s*bearer\s+\S+/i;

export function isValidTraceContext(
  context: TraceContext | undefined,
): context is TraceContext {
  if (!context) {
    return false;
  }
  const traceId = context.traceId.toLowerCase();
  const spanId = context.spanId.toLowerCase();
  return (
    TRACE_ID_RE.test(traceId) &&
    traceId !== ZERO_TRACE_ID &&
    SPAN_ID_RE.test(spanId) &&
    spanId !== ZERO_SPAN_ID
  );
}

export function formatTraceparent(context: TraceContext): string {
  if (!isValidTraceContext(context)) {
    return "";
  }
  const flags = (context.traceFlags ?? 1) & 0xff;
  const flagsHex = flags.toString(16).padStart(2, "0");
  return `00-${context.traceId.toLowerCase()}-${context.spanId.toLowerCase()}-${flagsHex}`;
}

export function parseTraceparent(header: string): TraceContext | undefined {
  const match = TRACEPARENT_RE.exec(header.trim().toLowerCase());
  if (!match) {
    return undefined;
  }
  const version = match[1] as string;
  const traceId = match[2] as string;
  const spanId = match[3] as string;
  const flagsHex = match[4] as string;
  if (
    version === "ff" ||
    traceId === ZERO_TRACE_ID ||
    spanId === ZERO_SPAN_ID
  ) {
    return undefined;
  }
  return {
    traceId,
    spanId,
    traceFlags: Number.parseInt(flagsHex, 16),
  };
}

export function injectTraceContext(
  context: TraceContext | undefined,
  headers: Record<string, string>,
): Record<string, string> {
  if (!isValidTraceContext(context)) {
    return headers;
  }
  const traceparent = formatTraceparent(context);
  if (traceparent) {
    headers.traceparent = traceparent;
  }
  if (context.traceState) {
    headers.tracestate = context.traceState;
  }
  return headers;
}

export function extractTraceContext(
  headers: Record<string, string | undefined>,
): TraceContext | undefined {
  let traceparent: string | undefined;
  let traceState: string | undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) {
      continue;
    }
    const lower = key.toLowerCase();
    if (lower === "traceparent") {
      traceparent = value;
    } else if (lower === "tracestate") {
      traceState = value;
    }
  }
  if (!traceparent) {
    return undefined;
  }
  const parsed = parseTraceparent(traceparent);
  if (!parsed) {
    return undefined;
  }
  return traceState ? { ...parsed, traceState } : parsed;
}

export function isSensitiveAttributeKey(key: string): boolean {
  if (ALLOWED_KEY_SUFFIX_RE.test(key)) {
    return false;
  }
  return SENSITIVE_KEY_RE.test(key);
}

function isSensitiveAttributeValue(value: SpanAttributeValue): boolean {
  if (typeof value !== "string") {
    return false;
  }
  return STELLAR_SECRET_RE.test(value) || BEARER_VALUE_RE.test(value);
}

export function sanitizeSpanAttribute(
  key: string,
  value: SpanAttributeValue,
): SpanAttributeValue | undefined {
  if (isSensitiveAttributeKey(key) || isSensitiveAttributeValue(value)) {
    return undefined;
  }
  return value;
}

export function sanitizeSpanAttributes(
  attributes: SpanAttributes | undefined,
): SpanAttributes {
  if (!attributes) {
    return {};
  }
  const clean: SpanAttributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    const safe = sanitizeSpanAttribute(key, value);
    if (safe !== undefined) {
      clean[key] = safe;
    }
  }
  return clean;
}

export function resolveParentContext(
  parent: TraceContext | SettlementSpan | undefined,
): TraceContext | undefined {
  if (!parent) {
    return undefined;
  }
  const candidate = "context" in parent ? parent.context : parent;
  return isValidTraceContext(candidate) ? { ...candidate } : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const URL_TEXT_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s'"<>]+/gi;
const URL_PARTS_RE = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)([^?#]*)(.*)$/i;
const LONG_PATH_SEGMENT_RE = /^[A-Za-z0-9_~-]{20,}$/;
const URL_SECRET_QUERY_RE =
  /([?&][a-z0-9_.-]*(?:key|token|secret|signature|auth|password)[a-z0-9_.-]*=)[^&#\s]*/gi;
const BEARER_TOKEN_TEXT_RE = /\b(bearer)\s+[A-Za-z0-9._~+/=-]+/gi;
const SECRET_ASSIGNMENT_TEXT_RE =
  /\b(api[_-]?key|token|secret|password|passwd|private[_-]?key|authorization)(["']?\s*[:=]\s*["']?)[^\s"',;&]+/gi;
const STELLAR_SECRET_TEXT_RE = /\bS[A-Z2-7]{55}\b/g;

function redactUrl(url: string): string {
  const parts = URL_PARTS_RE.exec(url);
  if (!parts) {
    return "[redacted]";
  }
  const [, scheme = "", authority = "", path = "", rest = ""] = parts;
  const userinfoEnd = authority.lastIndexOf("@");
  const host =
    userinfoEnd === -1
      ? authority
      : `[redacted]@${authority.slice(userinfoEnd + 1)}`;
  const safePath = path
    .split("/")
    .map((segment) =>
      LONG_PATH_SEGMENT_RE.test(segment) ? "[redacted]" : segment,
    )
    .join("/");
  const safeRest = rest.replace(URL_SECRET_QUERY_RE, "$1[redacted]");
  return `${scheme}${host}${safePath}${safeRest}`;
}

/**
 * Removes credentials from free text before it leaves the process in a span.
 * Covers URL userinfo, long path segments (such as provider API keys), secret
 * query parameters, bearer values, key/token assignments, and Stellar secret
 * seeds.
 */
export function redactSensitiveText(text: string): string {
  return text
    .replace(URL_TEXT_RE, redactUrl)
    .replace(BEARER_TOKEN_TEXT_RE, "$1 [redacted]")
    .replace(SECRET_ASSIGNMENT_TEXT_RE, "$1$2[redacted]")
    .replace(STELLAR_SECRET_TEXT_RE, "[redacted]");
}

/**
 * Returns a copy of an error whose message and stack are redacted, suitable for
 * `recordException`. The original error object is not modified.
 */
export function redactErrorForSpan(error: unknown): Error | string {
  if (error instanceof Error) {
    const redacted = new Error(redactSensitiveText(error.message));
    redacted.name = error.name;
    if (error.stack !== undefined) {
      redacted.stack = redactSensitiveText(error.stack);
    }
    return redacted;
  }
  return redactSensitiveText(String(error));
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  let hex = "";
  do {
    globalThis.crypto.getRandomValues(buf);
    hex = Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
  } while (/^0+$/.test(hex));
  return hex;
}

const NOOP_CONTEXT: TraceContext = Object.freeze({
  traceId: ZERO_TRACE_ID,
  spanId: ZERO_SPAN_ID,
  traceFlags: 0,
});

export const noopSpan: SettlementSpan = {
  context: NOOP_CONTEXT,
  setAttribute() {},
  recordError() {},
  end() {},
  inject() {},
  toTraceparent() {
    return "";
  },
};

export const noopTracer: SettlementTracer = {
  startSpan() {
    return noopSpan;
  },
  inject(context, headers) {
    injectTraceContext(context, headers);
  },
  extract(headers) {
    return extractTraceContext(headers);
  },
};

export class MemoryTracer implements SettlementTracer {
  private readonly recorded: RecordedSpan[] = [];

  startSpan(
    name: string,
    attributes?: SpanAttributes,
    parent?: TraceContext | SettlementSpan,
  ): SettlementSpan {
    const parentContext = resolveParentContext(parent);
    const context: TraceContext = {
      traceId: parentContext?.traceId ?? randomHex(16),
      spanId: randomHex(8),
      traceFlags: parentContext?.traceFlags ?? 1,
      ...(parentContext?.traceState
        ? { traceState: parentContext.traceState }
        : {}),
    };
    const entry: RecordedSpan = {
      name,
      context: { ...context },
      ...(parentContext ? { parentSpanId: parentContext.spanId } : {}),
      attributes: sanitizeSpanAttributes(attributes),
      errors: [],
      startedAt: Date.now(),
      ended: false,
    };
    this.recorded.push(entry);

    return {
      context: { ...context },
      setAttribute(key, value) {
        if (entry.ended) {
          return;
        }
        const safe = sanitizeSpanAttribute(key, value);
        if (safe !== undefined) {
          entry.attributes[key] = safe;
        }
      },
      recordError(error) {
        if (entry.ended) {
          return;
        }
        entry.errors.push(redactSensitiveText(errorMessage(error)));
      },
      end() {
        if (entry.ended) {
          return;
        }
        entry.ended = true;
        entry.endedAt = Date.now();
      },
      inject(headers) {
        injectTraceContext(context, headers);
      },
      toTraceparent() {
        return formatTraceparent(context);
      },
    };
  }

  inject(context: TraceContext, headers: Record<string, string>): void {
    injectTraceContext(context, headers);
  }

  extract(
    headers: Record<string, string | undefined>,
  ): TraceContext | undefined {
    return extractTraceContext(headers);
  }

  snapshot(): RecordedSpan[] {
    return this.recorded.map((span) => ({
      ...span,
      context: { ...span.context },
      attributes: { ...span.attributes },
      errors: [...span.errors],
    }));
  }

  reset(): void {
    this.recorded.length = 0;
  }
}

export async function runInSpan<T>(
  tracer: SettlementTracer | undefined,
  name: string,
  attributes: SpanAttributes | undefined,
  parent: TraceContext | SettlementSpan | undefined,
  fn: (span: SettlementSpan) => Promise<T>,
): Promise<T> {
  const activeTracer = tracer ?? noopTracer;
  const span = activeTracer.startSpan(name, attributes, parent);
  try {
    return await fn(span);
  } catch (err) {
    span.recordError(err);
    throw err;
  } finally {
    span.end();
  }
}
