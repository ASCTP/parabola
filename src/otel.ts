import {
  extractTraceContext,
  formatTraceparent,
  injectTraceContext,
  redactErrorForSpan,
  redactSensitiveText,
  resolveParentContext,
  sanitizeSpanAttribute,
  sanitizeSpanAttributes,
  type SettlementSpan,
  type SettlementTracer,
  type SpanAttributes,
  type SpanAttributeValue,
  type TraceContext,
} from "./observability.js";

export {
  createOpenTelemetryMetrics,
  OpenTelemetryMetrics,
  PARABOLA_METRIC_DEFINITIONS,
  RECOMMENDED_HISTOGRAM_BOUNDARIES,
  type MetricInstrumentDefinition,
  type OpenTelemetryMetricsOptions,
  type OtelAttributes,
  type OtelCounter,
  type OtelHistogram,
  type OtelMeter,
  type OtelMetricAdvice,
  type OtelMetricOptions,
  type OtelObservableCallback,
  type OtelObservableGauge,
  type OtelObservableResult,
} from "./observability.js";

export interface OtelTraceState {
  serialize(): string;
}

export interface OtelSpanContext {
  traceId: string;
  spanId: string;
  traceFlags: number;
  isRemote?: boolean;
  traceState?: OtelTraceState | string;
}

export interface OtelSpanStatus {
  code: number;
  message?: string;
}

export interface OtelSpan {
  spanContext(): OtelSpanContext;
  setAttribute(key: string, value: SpanAttributeValue): unknown;
  setAttributes?(attributes: SpanAttributes): unknown;
  recordException(exception: unknown): unknown;
  setStatus?(status: OtelSpanStatus): unknown;
  end(): void;
}

export interface OtelSpanOptions {
  attributes?: SpanAttributes;
}

export interface OtelTracer {
  startSpan(
    name: string,
    options?: OtelSpanOptions,
    context?: unknown,
  ): OtelSpan;
}

export interface OpenTelemetryTracerOptions {
  /**
   * Builds an OpenTelemetry Context carrying the supplied parent span context.
   *
   * This is required whenever a span is started with a parent. The OpenTelemetry
   * SDK reads the parent through `Context.getValue()` using keys created by
   * `@opentelemetry/api`, so a plain object cannot stand in for a Context. This
   * package has no runtime dependency on that API, so the caller supplies the
   * factory. For `@opentelemetry/api`, pass:
   * `(parent) => trace.setSpanContext(context.active(), { ...parent, traceFlags: parent.traceFlags ?? 1, isRemote: true })`.
   *
   * Starting a child span without this factory throws a TypeError before the
   * span is created.
   */
  createParentContext?: (parent: TraceContext) => unknown;
}

const OTEL_SPAN_STATUS_ERROR = 2;

function toTraceContext(spanContext: OtelSpanContext): TraceContext {
  const rawState = spanContext.traceState;
  const traceState =
    typeof rawState === "string"
      ? rawState
      : rawState
        ? rawState.serialize()
        : undefined;
  return {
    traceId: spanContext.traceId,
    spanId: spanContext.spanId,
    traceFlags: spanContext.traceFlags,
    ...(traceState ? { traceState } : {}),
  };
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class OpenTelemetryTracer implements SettlementTracer {
  private readonly createParentContext?: (parent: TraceContext) => unknown;

  constructor(
    private readonly tracer: OtelTracer,
    options: OpenTelemetryTracerOptions = {},
  ) {
    this.createParentContext = options.createParentContext;
  }

  private parentContextFor(parent: TraceContext): unknown {
    if (!this.createParentContext) {
      throw new TypeError(
        "OpenTelemetryTracer needs createParentContext to link a child span to its parent; pass a factory that returns an OpenTelemetry Context carrying the parent span context",
      );
    }
    return this.createParentContext(parent);
  }

  startSpan(
    name: string,
    attributes?: SpanAttributes,
    parent?: TraceContext | SettlementSpan,
  ): SettlementSpan {
    const cleanAttributes = sanitizeSpanAttributes(attributes);
    const parentContext = resolveParentContext(parent);
    const otelParent = parentContext
      ? this.parentContextFor(parentContext)
      : undefined;
    const otelSpan =
      otelParent !== undefined
        ? this.tracer.startSpan(
            name,
            { attributes: cleanAttributes },
            otelParent,
          )
        : this.tracer.startSpan(name, { attributes: cleanAttributes });

    const context = toTraceContext(otelSpan.spanContext());
    let ended = false;

    return {
      context: { ...context },
      setAttribute(key, value) {
        if (ended) {
          return;
        }
        const safe = sanitizeSpanAttribute(key, value);
        if (safe !== undefined) {
          otelSpan.setAttribute(key, safe);
        }
      },
      recordError(error) {
        if (ended) {
          return;
        }
        otelSpan.recordException(redactErrorForSpan(error));
        otelSpan.setStatus?.({
          code: OTEL_SPAN_STATUS_ERROR,
          message: redactSensitiveText(formatErrorMessage(error)),
        });
      },
      end() {
        if (ended) {
          return;
        }
        ended = true;
        otelSpan.end();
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
}

export function createOpenTelemetryTracer(
  tracer: OtelTracer,
  options?: OpenTelemetryTracerOptions,
): OpenTelemetryTracer {
  return new OpenTelemetryTracer(tracer, options);
}
