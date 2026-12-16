import { createHash } from "node:crypto";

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

export type SettlementLogComponent =
  | "api"
  | "store-server"
  | "worker"
  | "indexer"
  | "dispatcher"
  | "executor"
  | "reconciler"
  | "runtime"
  | (string & {});

export interface LogEventDefinition {
  readonly event: string;
  readonly component: SettlementLogComponent;
  readonly level: SettlementLogLevel;
  readonly description: string;
}

export const PARABOLA_LOG_EVENTS = {
  "api.request.completed": {
    event: "api.request.completed",
    component: "api",
    level: "info",
    description: "An HTTP request to the operations API completed.",
  },
  "api.request.failed": {
    event: "api.request.failed",
    component: "api",
    level: "error",
    description: "An HTTP request to the operations API failed with an error.",
  },
  "store.request.completed": {
    event: "store.request.completed",
    component: "store-server",
    level: "info",
    description: "An HTTP request to the remote store server completed.",
  },
  "store.request.failed": {
    event: "store.request.failed",
    component: "store-server",
    level: "error",
    description:
      "An HTTP request to the remote store server failed with an error.",
  },
  "worker.task.completed": {
    event: "worker.task.completed",
    component: "worker",
    level: "info",
    description: "An indexer worker task completed successfully.",
  },
  "worker.task.failed": {
    event: "worker.task.failed",
    component: "worker",
    level: "error",
    description: "An indexer worker task failed with an error.",
  },
  "worker.cycle.completed": {
    event: "worker.cycle.completed",
    component: "worker",
    level: "info",
    description: "An indexer worker cycle finished all configured tasks.",
  },
  "webhook.delivery.enqueued": {
    event: "webhook.delivery.enqueued",
    component: "dispatcher",
    level: "info",
    description: "A webhook delivery was enqueued for outbound dispatch.",
  },
  "webhook.delivery.delivered": {
    event: "webhook.delivery.delivered",
    component: "dispatcher",
    level: "info",
    description: "A webhook delivery succeeded.",
  },
  "webhook.delivery.retry": {
    event: "webhook.delivery.retry",
    component: "dispatcher",
    level: "warn",
    description:
      "A webhook delivery attempt failed and was scheduled to retry.",
  },
  "webhook.delivery.failed": {
    event: "webhook.delivery.failed",
    component: "dispatcher",
    level: "error",
    description: "A webhook delivery failed terminally.",
  },
  "webhook.delivery.replayed": {
    event: "webhook.delivery.replayed",
    component: "dispatcher",
    level: "info",
    description: "A failed webhook delivery was reset for replay.",
  },
  "transfer.started": {
    event: "transfer.started",
    component: "executor",
    level: "info",
    description: "A durable transfer execution started.",
  },
  "transfer.completed": {
    event: "transfer.completed",
    component: "executor",
    level: "info",
    description: "A durable transfer execution completed.",
  },
  "transfer.failed": {
    event: "transfer.failed",
    component: "executor",
    level: "error",
    description: "A durable transfer execution failed.",
  },
  "transfer.reconciled": {
    event: "transfer.reconciled",
    component: "reconciler",
    level: "info",
    description: "A transfer record was updated from chain or Iris evidence.",
  },
  "indexer.sync.completed": {
    event: "indexer.sync.completed",
    component: "indexer",
    level: "info",
    description: "A chain indexer sync pass completed.",
  },
  "indexer.reorg.rewound": {
    event: "indexer.reorg.rewound",
    component: "indexer",
    level: "warn",
    description: "An indexer cursor was rewound after detecting a chain reorg.",
  },
} as const satisfies Record<string, LogEventDefinition>;

export type SettlementLogEventName = keyof typeof PARABOLA_LOG_EVENTS;

export function isKnownLogEvent(
  event: string,
): event is SettlementLogEventName {
  return Object.hasOwn(PARABOLA_LOG_EVENTS, event);
}

export interface SettlementLogRecord {
  time: string;
  level: SettlementLogLevel;
  component: SettlementLogComponent;
  event: string;
  message: string;
  transferKey?: string;
  traceId?: string;
  context?: Record<string, unknown>;
}

export interface SettlementLogInput {
  time?: string;
  /** @deprecated Prefer `time` (ISO-8601 string). Accepted for backwards compatibility. */
  timestamp?: number;
  level: SettlementLogLevel;
  component?: SettlementLogComponent;
  event: string;
  message?: string;
  transferKey?: string;
  traceId?: string;
  context?: Record<string, unknown>;
  /** @deprecated Prefer `context`. Accepted for backwards compatibility. */
  fields?: Record<string, unknown>;
}

export interface SettlementLogger {
  log(record: SettlementLogInput): void;
}

export type LogSink = (line: string) => void;

/**
 * Derive a deterministic correlation identifier for a transfer key so logs
 * emitted by the API, store server, workers, indexers, and webhook dispatcher
 * share the same `traceId`.
 */
export function transferTraceId(transferKey: string): string {
  const hash = createHash("sha256")
    .update(`parabola:transfer:${transferKey}`)
    .digest("hex")
    .slice(0, 16);
  return `tr_${hash}`;
}

export const REDACTED_VALUE = "[REDACTED]";

export const DEFAULT_SENSITIVE_KEY_PATTERNS: readonly RegExp[] = [
  /secret/i,
  /token/i,
  /authorization/i,
  /private[_-]?key/i,
  /signature/i,
  /password/i,
  /api[_-]?key/i,
  /bearer/i,
  /cookie/i,
  /credential/i,
];

const registeredSecrets = new Set<string>();

/**
 * Register a process secret value so the centralized log redactor masks it
 * wherever it appears in log messages or context values.
 * Returns an unregister callback.
 */
export function registerLogSecret(secret: string | undefined): () => void {
  if (typeof secret !== "string" || secret.trim().length === 0) {
    return () => {};
  }
  registeredSecrets.add(secret);
  return () => {
    registeredSecrets.delete(secret);
  };
}

/** Remove all process-registered log secrets (intended for tests). */
export function clearRegisteredLogSecrets(): void {
  registeredSecrets.clear();
}

export interface LogRedactorOptions {
  /** Additional key names or patterns whose values should be masked. */
  extraKeyPatterns?: readonly (string | RegExp)[];
  /** Additional value patterns whose matches inside strings should be masked. */
  extraValuePatterns?: readonly RegExp[];
  /** Additional literal secret values to mask for this logger instance. */
  secrets?: readonly string[];
  /** Replacement string for masked values. Defaults to `"[REDACTED]"`. */
  replacement?: string;
}

function compileKeyPatterns(
  extra?: readonly (string | RegExp)[],
): readonly RegExp[] {
  if (!extra || extra.length === 0) {
    return DEFAULT_SENSITIVE_KEY_PATTERNS;
  }
  const compiled = extra.map((pattern) =>
    typeof pattern === "string"
      ? new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")
      : pattern,
  );
  return [...DEFAULT_SENSITIVE_KEY_PATTERNS, ...compiled];
}

function isSensitiveKey(key: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(key));
}

function redactString(
  input: string,
  secrets: readonly string[],
  valuePatterns: readonly RegExp[],
  replacement: string,
): string {
  let output = input;
  for (const secret of secrets) {
    if (secret.length > 0 && output.includes(secret)) {
      output = output.split(secret).join(replacement);
    }
  }
  for (const pattern of valuePatterns) {
    const flags = pattern.flags.includes("g")
      ? pattern.flags
      : `${pattern.flags}g`;
    output = output.replace(new RegExp(pattern.source, flags), replacement);
  }
  return output;
}

function collectSecrets(extra?: readonly string[]): string[] {
  const combined = new Set<string>(registeredSecrets);
  if (extra) {
    for (const secret of extra) {
      if (typeof secret === "string" && secret.trim().length > 0) {
        combined.add(secret);
      }
    }
  }
  // Sort longest first so longer secrets are replaced before shorter substrings.
  return [...combined].sort((a, b) => b.length - a.length);
}

function redactDeep(
  value: unknown,
  keyPatterns: readonly RegExp[],
  valuePatterns: readonly RegExp[],
  secrets: readonly string[],
  replacement: string,
  seen: WeakSet<object>,
): unknown {
  if (typeof value === "string") {
    return redactString(value, secrets, valuePatterns, replacement);
  }
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) =>
      redactDeep(item, keyPatterns, valuePatterns, secrets, replacement, seen),
    );
  }

  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message, secrets, valuePatterns, replacement),
    };
  }

  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (isSensitiveKey(key, keyPatterns)) {
      result[key] = replacement;
    } else {
      result[key] = redactDeep(
        entry,
        keyPatterns,
        valuePatterns,
        secrets,
        replacement,
        seen,
      );
    }
  }
  return result;
}

function cloneDeep(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => cloneDeep(item, seen));
  }
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    result[key] = cloneDeep(entry, seen);
  }
  return result;
}

export function normalizeLogRecord(
  input: SettlementLogInput,
): SettlementLogRecord {
  const time =
    input.time ??
    (input.timestamp !== undefined
      ? new Date(input.timestamp).toISOString()
      : new Date().toISOString());
  const transferKey = input.transferKey;
  const traceId =
    input.traceId ??
    (transferKey !== undefined ? transferTraceId(transferKey) : undefined);

  const mergedContext =
    input.context !== undefined || input.fields !== undefined
      ? {
          ...(input.fields ?? {}),
          ...(input.context ?? {}),
        }
      : undefined;

  const record: SettlementLogRecord = {
    time,
    level: input.level,
    component: input.component ?? "runtime",
    event: input.event,
    message: input.message ?? input.event,
  };
  if (transferKey !== undefined) {
    record.transferKey = transferKey;
  }
  if (traceId !== undefined) {
    record.traceId = traceId;
  }
  if (mergedContext !== undefined) {
    record.context = mergedContext;
  }
  return record;
}

export function redactLogRecord(
  record: SettlementLogRecord,
  options: LogRedactorOptions = {},
): SettlementLogRecord {
  const keyPatterns = compileKeyPatterns(options.extraKeyPatterns);
  const valuePatterns = options.extraValuePatterns ?? [];
  const secrets = collectSecrets(options.secrets);
  const replacement = options.replacement ?? REDACTED_VALUE;
  const seen = new WeakSet<object>();

  const redacted: SettlementLogRecord = {
    time: record.time,
    level: record.level,
    component: record.component,
    event: record.event,
    message: redactString(record.message, secrets, valuePatterns, replacement),
  };
  if (record.transferKey !== undefined) {
    redacted.transferKey = redactString(
      record.transferKey,
      secrets,
      valuePatterns,
      replacement,
    );
  }
  if (record.traceId !== undefined) {
    redacted.traceId = redactString(
      record.traceId,
      secrets,
      valuePatterns,
      replacement,
    );
  }
  if (record.context !== undefined) {
    redacted.context = redactDeep(
      record.context,
      keyPatterns,
      valuePatterns,
      secrets,
      replacement,
      seen,
    ) as Record<string, unknown>;
  }
  return redacted;
}

function jsonReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

export interface JsonLoggerOptions {
  /** Custom line sink. Defaults to `process.stdout.write`. */
  sink?: LogSink;
  /** Enable centralized secret redaction. Defaults to `true`. */
  redact?: boolean;
  /** Additional redaction patterns and per-logger secrets. */
  redactor?: LogRedactorOptions;
}

export class JsonLogger implements SettlementLogger {
  private readonly sink: LogSink;
  private readonly redact: boolean;
  private readonly redactorOptions: LogRedactorOptions;

  constructor(
    sinkOrOptions?: LogSink | JsonLoggerOptions,
    options?: Omit<JsonLoggerOptions, "sink">,
  ) {
    if (typeof sinkOrOptions === "function") {
      this.sink = sinkOrOptions;
      this.redact = options?.redact ?? true;
      this.redactorOptions = options?.redactor ?? {};
    } else {
      this.sink =
        sinkOrOptions?.sink ??
        ((line) => {
          process.stdout.write(`${line}\n`);
        });
      this.redact = sinkOrOptions?.redact ?? true;
      this.redactorOptions = sinkOrOptions?.redactor ?? {};
    }
  }

  log(record: SettlementLogInput): void {
    const normalized = normalizeLogRecord(record);
    const output = this.redact
      ? redactLogRecord(normalized, this.redactorOptions)
      : normalized;
    this.sink(JSON.stringify(output, jsonReplacer));
  }
}

export interface MemoryLoggerOptions {
  /** Enable centralized secret redaction. Defaults to `true`. */
  redact?: boolean;
  /** Additional redaction patterns and per-logger secrets. */
  redactor?: LogRedactorOptions;
}

export class MemoryLogger implements SettlementLogger {
  private readonly records: SettlementLogRecord[] = [];
  private readonly redact: boolean;
  private readonly redactorOptions: LogRedactorOptions;

  constructor(options: MemoryLoggerOptions = {}) {
    this.redact = options.redact ?? true;
    this.redactorOptions = options.redactor ?? {};
  }

  log(record: SettlementLogInput): void {
    const normalized = normalizeLogRecord(record);
    const stored = this.redact
      ? redactLogRecord(normalized, this.redactorOptions)
      : (cloneDeep(normalized) as SettlementLogRecord);
    this.records.push(stored);
  }

  snapshot(): SettlementLogRecord[] {
    return this.records.map(
      (record) => cloneDeep(record) as SettlementLogRecord,
    );
  }

  reset(): void {
    this.records.length = 0;
  }
}
