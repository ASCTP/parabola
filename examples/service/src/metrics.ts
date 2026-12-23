import {
  PARABOLA_METRIC_DEFINITIONS,
  type MetricKind,
  type MetricLabels,
  type SettlementMetrics,
} from "@asctp/parabola/observability";

const DEFAULT_HISTOGRAM_BOUNDARIES = [
  1, 5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000,
];

interface Series {
  labels: MetricLabels;
  value: number;
}

interface HistogramSeries {
  labels: MetricLabels;
  boundaries: readonly number[];
  buckets: number[];
  sum: number;
  count: number;
}

function seriesKey(labels: MetricLabels | undefined): string {
  if (!labels) {
    return "";
  }
  return JSON.stringify(
    Object.entries(labels).sort(([left], [right]) => left.localeCompare(right)),
  );
}

function escapeLabelValue(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/"/g, '\\"');
}

function formatLabels(labels: MetricLabels): string {
  const entries = Object.entries(labels).sort(([left], [right]) =>
    left.localeCompare(right),
  );
  if (entries.length === 0) {
    return "";
  }
  const body = entries
    .map(([name, value]) => `${name}="${escapeLabelValue(value)}"`)
    .join(",");
  return `{${body}}`;
}

function formatNumber(value: number): string {
  if (Number.isInteger(value)) {
    return String(value);
  }
  return String(Number(value.toPrecision(12)));
}

export class PrometheusMetrics implements SettlementMetrics {
  private readonly counters = new Map<string, Map<string, Series>>();
  private readonly gauges = new Map<string, Map<string, Series>>();
  private readonly histograms = new Map<string, Map<string, HistogramSeries>>();

  counter(name: string, value = 1, labels?: MetricLabels): void {
    const series = this.seriesFor(this.counters, name, labels);
    series.value += value;
  }

  gauge(name: string, value: number, labels?: MetricLabels): void {
    const series = this.seriesFor(this.gauges, name, labels);
    series.value = value;
  }

  histogram(name: string, value: number, labels?: MetricLabels): void {
    let collection = this.histograms.get(name);
    if (!collection) {
      collection = new Map();
      this.histograms.set(name, collection);
    }
    const key = seriesKey(labels);
    let series = collection.get(key);
    if (!series) {
      const boundaries =
        PARABOLA_METRIC_DEFINITIONS[name]?.boundaries ??
        DEFAULT_HISTOGRAM_BOUNDARIES;
      series = {
        labels: { ...labels },
        boundaries,
        buckets: boundaries.map(() => 0),
        sum: 0,
        count: 0,
      };
      collection.set(key, series);
    }
    series.sum += value;
    series.count += 1;
    for (let index = 0; index < series.boundaries.length; index += 1) {
      if (value <= (series.boundaries[index] as number)) {
        series.buckets[index] = (series.buckets[index] ?? 0) + 1;
      }
    }
  }

  render(): string {
    const names = new Set<string>([
      ...this.counters.keys(),
      ...this.gauges.keys(),
      ...this.histograms.keys(),
    ]);
    const lines: string[] = [];
    for (const name of [...names].sort()) {
      const definition = PARABOLA_METRIC_DEFINITIONS[name];
      const kind: MetricKind =
        definition?.kind ??
        (this.counters.has(name)
          ? "counter"
          : this.gauges.has(name)
            ? "gauge"
            : "histogram");
      if (definition) {
        lines.push(`# HELP ${name} ${definition.description}`);
      }
      lines.push(`# TYPE ${name} ${kind}`);

      if (this.counters.has(name) || this.gauges.has(name)) {
        const collection = this.counters.get(name) ?? this.gauges.get(name);
        const entries = [...(collection?.entries() ?? [])].sort(([a], [b]) =>
          a.localeCompare(b),
        );
        for (const [, series] of entries) {
          lines.push(
            `${name}${formatLabels(series.labels)} ${formatNumber(series.value)}`,
          );
        }
        continue;
      }

      const collection = this.histograms.get(name);
      const entries = [...(collection?.entries() ?? [])].sort(([a], [b]) =>
        a.localeCompare(b),
      );
      for (const [, series] of entries) {
        for (let index = 0; index < series.boundaries.length; index += 1) {
          const labels = {
            ...series.labels,
            le: formatNumber(series.boundaries[index] as number),
          };
          lines.push(
            `${name}_bucket${formatLabels(labels)} ${series.buckets[index] ?? 0}`,
          );
        }
        lines.push(
          `${name}_bucket${formatLabels({ ...series.labels, le: "+Inf" })} ${series.count}`,
        );
        lines.push(
          `${name}_sum${formatLabels(series.labels)} ${formatNumber(series.sum)}`,
        );
        lines.push(
          `${name}_count${formatLabels(series.labels)} ${series.count}`,
        );
      }
    }
    return `${lines.join("\n")}\n`;
  }

  private seriesFor(
    registry: Map<string, Map<string, Series>>,
    name: string,
    labels: MetricLabels | undefined,
  ): Series {
    let collection = registry.get(name);
    if (!collection) {
      collection = new Map();
      registry.set(name, collection);
    }
    const key = seriesKey(labels);
    let series = collection.get(key);
    if (!series) {
      series = { labels: { ...labels }, value: 0 };
      collection.set(key, series);
    }
    return series;
  }
}
