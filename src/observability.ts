import { randomBytes } from "node:crypto";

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

function randomHex(bytes: number): string {
  let hex = randomBytes(bytes).toString("hex");
  while (/^0+$/.test(hex)) {
    hex = randomBytes(bytes).toString("hex");
  }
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
        entry.errors.push(errorMessage(error));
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
