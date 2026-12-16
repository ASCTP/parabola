import {
  type MetricInstrumentDefinition,
  PARABOLA_METRIC_DEFINITIONS,
} from "./observability.js";

export interface GrafanaDatasourceRef {
  readonly type: "prometheus";
  readonly uid: string;
}

export interface GrafanaGridPos {
  readonly h: number;
  readonly w: number;
  readonly x: number;
  readonly y: number;
}

export interface GrafanaTarget {
  readonly refId: string;
  readonly expr: string;
  readonly legendFormat?: string;
  readonly datasource?: GrafanaDatasourceRef;
}

export interface GrafanaFieldConfigDefaults {
  readonly unit?: string;
  readonly min?: number;
}

export interface GrafanaFieldConfig {
  readonly defaults: GrafanaFieldConfigDefaults;
  readonly overrides: readonly Record<string, unknown>[];
}

export type GrafanaPanelType = "timeseries" | "stat" | "barchart";

export interface GrafanaPanel {
  readonly id: number;
  readonly type: GrafanaPanelType;
  readonly title: string;
  readonly description?: string;
  readonly datasource: GrafanaDatasourceRef;
  readonly gridPos: GrafanaGridPos;
  readonly targets: readonly GrafanaTarget[];
  readonly fieldConfig: GrafanaFieldConfig;
}

export interface GrafanaDashboard {
  readonly uid: string;
  readonly title: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly timezone: "browser" | "utc";
  readonly schemaVersion: number;
  readonly version: number;
  readonly refresh: string;
  readonly editable: boolean;
  readonly time: {
    readonly from: string;
    readonly to: string;
  };
  readonly panels: readonly GrafanaPanel[];
}

export interface GrafanaDashboardArtifact {
  readonly filename: string;
  readonly dashboard: GrafanaDashboard;
}

export type AlertSeverity = "warning" | "critical";

export interface PrometheusAlertRule {
  readonly alert: string;
  readonly expr: string;
  readonly for: string;
  readonly labels: Readonly<{
    severity: AlertSeverity;
    service: string;
    component: string;
  }>;
  readonly annotations: Readonly<{
    summary: string;
    description: string;
  }>;
}

export interface PrometheusRuleGroup {
  readonly name: string;
  readonly interval?: string;
  readonly rules: readonly PrometheusAlertRule[];
}

export interface PrometheusRuleFile {
  readonly groups: readonly PrometheusRuleGroup[];
}

export interface ObservabilityValidationIssue {
  readonly source: string;
  readonly expr: string;
  readonly metric: string;
  readonly message: string;
}

export interface ObservabilityValidationResult {
  readonly valid: boolean;
  readonly referencedMetrics: readonly string[];
  readonly issues: readonly ObservabilityValidationIssue[];
}

const PROMETHEUS_DATASOURCE: GrafanaDatasourceRef = {
  type: "prometheus",
  uid: "prometheus",
};

function timeseriesPanel(
  id: number,
  title: string,
  description: string,
  gridPos: GrafanaGridPos,
  targets: readonly GrafanaTarget[],
  unit?: string,
): GrafanaPanel {
  return {
    id,
    type: "timeseries",
    title,
    description,
    datasource: PROMETHEUS_DATASOURCE,
    gridPos,
    targets: targets.map((target) => ({
      ...target,
      datasource: PROMETHEUS_DATASOURCE,
    })),
    fieldConfig: {
      defaults: unit ? { unit } : {},
      overrides: [],
    },
  };
}

function statPanel(
  id: number,
  title: string,
  description: string,
  gridPos: GrafanaGridPos,
  targets: readonly GrafanaTarget[],
  unit?: string,
): GrafanaPanel {
  return {
    id,
    type: "stat",
    title,
    description,
    datasource: PROMETHEUS_DATASOURCE,
    gridPos,
    targets: targets.map((target) => ({
      ...target,
      datasource: PROMETHEUS_DATASOURCE,
    })),
    fieldConfig: {
      defaults: unit ? { unit, min: 0 } : { min: 0 },
      overrides: [],
    },
  };
}

export const PARABOLA_GRAFANA_DASHBOARDS: readonly GrafanaDashboardArtifact[] =
  [
    {
      filename: "parabola-transfers.json",
      dashboard: {
        uid: "parabola-transfers",
        title: "Parabola — Transfers & Settlement SLOs",
        description:
          "Transfer throughput, outcomes by route, duration percentiles by speed, phase occupancy, and stuck transfers.",
        tags: ["parabola", "transfers", "cctp", "observability"],
        timezone: "utc",
        schemaVersion: 39,
        version: 1,
        refresh: "30s",
        editable: true,
        time: {
          from: "now-1h",
          to: "now",
        },
        panels: [
          timeseriesPanel(
            1,
            "Transfer Throughput by Route & Outcome",
            "Rate of completed and failed transfers grouped by source chain, destination chain, and outcome.",
            { h: 8, w: 12, x: 0, y: 0 },
            [
              {
                refId: "A",
                expr: "sum by (from, to, outcome) (rate(parabola_transfers_total[5m]))",
                legendFormat: "{{from}} -> {{to}} ({{outcome}})",
              },
            ],
            "ops",
          ),
          timeseriesPanel(
            2,
            "Transfer Failure Ratio",
            "Share of transfers ending in a failed outcome over a 15-minute window.",
            { h: 8, w: 12, x: 12, y: 0 },
            [
              {
                refId: "A",
                expr: 'sum(rate(parabola_transfers_total{outcome="failed"}[15m])) / clamp_min(sum(rate(parabola_transfers_total[15m])), 1e-9)',
                legendFormat: "failure ratio",
              },
            ],
            "percentunit",
          ),
          timeseriesPanel(
            3,
            "Transfer Duration Percentiles by Speed",
            "p50, p95, and p99 end-to-end transfer duration grouped by speed tier.",
            { h: 8, w: 24, x: 0, y: 8 },
            [
              {
                refId: "A",
                expr: "histogram_quantile(0.50, sum by (le, speed) (rate(parabola_transfer_duration_ms_bucket[5m])))",
                legendFormat: "p50 ({{speed}})",
              },
              {
                refId: "B",
                expr: "histogram_quantile(0.95, sum by (le, speed) (rate(parabola_transfer_duration_ms_bucket[5m])))",
                legendFormat: "p95 ({{speed}})",
              },
              {
                refId: "C",
                expr: "histogram_quantile(0.99, sum by (le, speed) (rate(parabola_transfer_duration_ms_bucket[5m])))",
                legendFormat: "p99 ({{speed}})",
              },
            ],
            "ms",
          ),
          timeseriesPanel(
            4,
            "Transfer Phase Occupancy",
            "Current number of active transfers in each settlement lifecycle phase.",
            { h: 8, w: 16, x: 0, y: 16 },
            [
              {
                refId: "A",
                expr: "sum by (phase) (parabola_transfers_in_phase)",
                legendFormat: "{{phase}}",
              },
            ],
            "short",
          ),
          statPanel(
            5,
            "Stuck Transfers",
            "Transfers currently exceeding the stuck threshold across all phases.",
            { h: 8, w: 8, x: 16, y: 16 },
            [
              {
                refId: "A",
                expr: "sum(parabola_transfers_stuck)",
                legendFormat: "stuck",
              },
            ],
            "short",
          ),
        ],
      },
    },
    {
      filename: "parabola-operations.json",
      dashboard: {
        uid: "parabola-operations",
        title: "Parabola — Operations, Indexer & Webhooks",
        description:
          "Indexer lag per stream, worker cycles, webhook delivery success and retries, and API and store server request rates, errors, and latency.",
        tags: ["parabola", "operations", "indexer", "webhooks", "api"],
        timezone: "utc",
        schemaVersion: 39,
        version: 1,
        refresh: "30s",
        editable: true,
        time: {
          from: "now-1h",
          to: "now",
        },
        panels: [
          timeseriesPanel(
            1,
            "Indexer Lag per Stream",
            "Blocks or ledgers behind chain head for each indexed chain stream.",
            { h: 8, w: 12, x: 0, y: 0 },
            [
              {
                refId: "A",
                expr: "max by (chain, stream) (parabola_indexer_lag_blocks)",
                legendFormat: "{{chain}} / {{stream}}",
              },
            ],
            "short",
          ),
          timeseriesPanel(
            2,
            "Indexer Worker Cycles & Task Rate",
            "Rate of completed indexer worker cycles and individual tasks by status.",
            { h: 8, w: 12, x: 12, y: 0 },
            [
              {
                refId: "A",
                expr: "sum by (status) (rate(parabola_indexer_cycle_total[5m]))",
                legendFormat: "cycle ({{status}})",
              },
              {
                refId: "B",
                expr: "sum by (task, status) (rate(parabola_indexer_task_total[5m]))",
                legendFormat: "task {{task}} ({{status}})",
              },
            ],
            "ops",
          ),
          timeseriesPanel(
            3,
            "Webhook Delivery Outcomes & Retries",
            "Rate of outbound webhook deliveries by outcome (delivered, retry, failed) and operator replays.",
            { h: 8, w: 12, x: 0, y: 8 },
            [
              {
                refId: "A",
                expr: "sum by (outcome) (rate(parabola_webhook_delivery_total[5m]))",
                legendFormat: "delivery ({{outcome}})",
              },
              {
                refId: "B",
                expr: "sum by (outcome) (rate(parabola_webhook_delivery_attempt_total[5m]))",
                legendFormat: "attempt ({{outcome}})",
              },
              {
                refId: "C",
                expr: "sum(rate(parabola_webhook_replay_total[5m]))",
                legendFormat: "replays",
              },
            ],
            "ops",
          ),
          timeseriesPanel(
            4,
            "Webhook Delivery Latency (p95)",
            "95th percentile HTTP delivery attempt duration by outcome.",
            { h: 8, w: 12, x: 12, y: 8 },
            [
              {
                refId: "A",
                expr: "histogram_quantile(0.95, sum by (le, outcome) (rate(parabola_webhook_delivery_duration_ms_bucket[5m])))",
                legendFormat: "p95 ({{outcome}})",
              },
            ],
            "ms",
          ),
          timeseriesPanel(
            5,
            "API Server Request Rate & Errors",
            "Operations API HTTP request rate by route and status class.",
            { h: 8, w: 12, x: 0, y: 16 },
            [
              {
                refId: "A",
                expr: "sum by (route, status) (rate(parabola_api_requests_total[5m]))",
                legendFormat: "{{route}} ({{status}})",
              },
              {
                refId: "B",
                expr: 'sum(rate(parabola_api_requests_total{status=~"5.."}[5m]))',
                legendFormat: "5xx errors",
              },
            ],
            "reqps",
          ),
          timeseriesPanel(
            6,
            "API Server Request Latency (p50 / p95)",
            "Operations API HTTP request duration percentiles.",
            { h: 8, w: 12, x: 12, y: 16 },
            [
              {
                refId: "A",
                expr: "histogram_quantile(0.50, sum by (le, route) (rate(parabola_api_request_duration_ms_bucket[5m])))",
                legendFormat: "p50 {{route}}",
              },
              {
                refId: "B",
                expr: "histogram_quantile(0.95, sum by (le, route) (rate(parabola_api_request_duration_ms_bucket[5m])))",
                legendFormat: "p95 {{route}}",
              },
            ],
            "ms",
          ),
          timeseriesPanel(
            7,
            "Store Server Request Rate & Errors",
            "Remote store server HTTP request rate by route and 5xx error rate.",
            { h: 8, w: 12, x: 0, y: 24 },
            [
              {
                refId: "A",
                expr: "sum by (route, status) (rate(parabola_store_requests_total[5m]))",
                legendFormat: "{{route}} ({{status}})",
              },
              {
                refId: "B",
                expr: 'sum(rate(parabola_store_requests_total{status=~"5.."}[5m]))',
                legendFormat: "5xx errors",
              },
            ],
            "reqps",
          ),
          timeseriesPanel(
            8,
            "Store Server Request Latency (p50 / p95)",
            "Remote store server HTTP request duration percentiles.",
            { h: 8, w: 12, x: 12, y: 24 },
            [
              {
                refId: "A",
                expr: "histogram_quantile(0.50, sum by (le, route) (rate(parabola_store_request_duration_ms_bucket[5m])))",
                legendFormat: "p50 {{route}}",
              },
              {
                refId: "B",
                expr: "histogram_quantile(0.95, sum by (le, route) (rate(parabola_store_request_duration_ms_bucket[5m])))",
                legendFormat: "p95 {{route}}",
              },
            ],
            "ms",
          ),
        ],
      },
    },
  ];

export const PARABOLA_PROMETHEUS_ALERT_RULES: PrometheusRuleFile = {
  groups: [
    {
      name: "parabola.settlement",
      interval: "30s",
      rules: [
        {
          alert: "ParabolaIndexerLagHigh",
          expr: "max by (chain, stream) (parabola_indexer_lag_blocks) > 100",
          for: "5m",
          labels: {
            severity: "warning",
            service: "parabola",
            component: "indexer",
          },
          annotations: {
            summary:
              "Indexer lag on {{ $labels.chain }}/{{ $labels.stream }} is high",
            description:
              "Stream {{ $labels.chain }}/{{ $labels.stream }} is {{ $value }} blocks behind chain head for more than 5 minutes.",
          },
        },
        {
          alert: "ParabolaStuckTransfers",
          expr: "sum by (phase) (parabola_transfers_stuck) > 0",
          for: "10m",
          labels: {
            severity: "critical",
            service: "parabola",
            component: "settlement",
          },
          annotations: {
            summary: "Stuck transfers detected in phase {{ $labels.phase }}",
            description:
              "{{ $value }} transfer(s) have been stuck in phase {{ $labels.phase }} for more than 10 minutes.",
          },
        },
        {
          alert: "ParabolaTransferFailureRatioHigh",
          expr: 'sum(rate(parabola_transfers_total{outcome="failed"}[15m])) / clamp_min(sum(rate(parabola_transfers_total[15m])), 1e-9) > 0.05 and sum(increase(parabola_transfers_total[15m])) >= 10',
          for: "5m",
          labels: {
            severity: "critical",
            service: "parabola",
            component: "settlement",
          },
          annotations: {
            summary: "Transfer failure ratio exceeds 5%",
            description:
              "Transfer failure ratio is {{ $value | humanizePercentage }} over the last 15 minutes.",
          },
        },
        {
          alert: "ParabolaWebhookDeadLetterGrowth",
          expr: 'increase(parabola_webhook_delivery_total{outcome="failed"}[15m]) > 0',
          for: "5m",
          labels: {
            severity: "warning",
            service: "parabola",
            component: "webhooks",
          },
          annotations: {
            summary: "Webhook dead-letter deliveries are growing",
            description:
              "{{ $value }} webhook deliveries reached terminal failure in the last 15 minutes.",
          },
        },
        {
          alert: "ParabolaStoreServerErrorsHigh",
          expr: 'sum(rate(parabola_store_requests_total{status=~"5.."}[5m])) / clamp_min(sum(rate(parabola_store_requests_total[5m])), 1e-9) > 0.01',
          for: "5m",
          labels: {
            severity: "critical",
            service: "parabola",
            component: "store-server",
          },
          annotations: {
            summary: "Remote store server 5xx error rate exceeds 1%",
            description:
              "Remote store server is returning 5xx responses on {{ $value | humanizePercentage }} of requests.",
          },
        },
        {
          alert: "ParabolaWorkerStoppedCycling",
          expr: "sum(increase(parabola_indexer_cycle_total[10m])) == 0",
          for: "5m",
          labels: {
            severity: "critical",
            service: "parabola",
            component: "worker",
          },
          annotations: {
            summary: "Indexer worker has stopped cycling",
            description:
              "No indexer worker cycles have completed in the last 10 minutes.",
          },
        },
      ],
    },
  ],
};

const PARABOLA_METRIC_TOKEN_RE = /\b(parabola_[a-z0-9_]+)\b/g;
const HISTOGRAM_SUFFIX_RE = /_(bucket|sum|count)$/;

export function extractPromqlMetricNames(expr: string): string[] {
  const names = new Set<string>();
  for (const match of expr.matchAll(PARABOLA_METRIC_TOKEN_RE)) {
    const raw = match[1];
    if (raw) {
      names.add(raw.replace(HISTOGRAM_SUFFIX_RE, ""));
    }
  }
  return [...names].sort();
}

export function validateObservabilityAssets(
  catalog: Readonly<
    Record<string, MetricInstrumentDefinition>
  > = PARABOLA_METRIC_DEFINITIONS,
  dashboards: readonly GrafanaDashboardArtifact[] = PARABOLA_GRAFANA_DASHBOARDS,
  alertRules: PrometheusRuleFile = PARABOLA_PROMETHEUS_ALERT_RULES,
): ObservabilityValidationResult {
  const referenced = new Set<string>();
  const issues: ObservabilityValidationIssue[] = [];

  for (const artifact of dashboards) {
    for (const panel of artifact.dashboard.panels) {
      for (const target of panel.targets) {
        const metrics = extractPromqlMetricNames(target.expr);
        for (const metric of metrics) {
          referenced.add(metric);
          if (!Object.hasOwn(catalog, metric)) {
            issues.push({
              source: `dashboard:${artifact.filename}:panel:${panel.id}:${target.refId}`,
              expr: target.expr,
              metric,
              message: `Metric "${metric}" referenced by dashboard "${artifact.filename}" panel "${panel.title}" is not in the metric catalog.`,
            });
          }
        }
      }
    }
  }

  for (const group of alertRules.groups) {
    for (const rule of group.rules) {
      const metrics = extractPromqlMetricNames(rule.expr);
      for (const metric of metrics) {
        referenced.add(metric);
        if (!Object.hasOwn(catalog, metric)) {
          issues.push({
            source: `alert:${group.name}:${rule.alert}`,
            expr: rule.expr,
            metric,
            message: `Metric "${metric}" referenced by alert rule "${rule.alert}" is not in the metric catalog.`,
          });
        }
      }
    }
  }

  return {
    valid: issues.length === 0,
    referencedMetrics: [...referenced].sort(),
    issues,
  };
}

export function renderGrafanaDashboardJson(
  dashboard: GrafanaDashboard,
): string {
  return `${JSON.stringify(dashboard, null, 2)}\n`;
}

function yamlScalar(value: string): string {
  return JSON.stringify(value);
}

export function renderPrometheusAlertRulesYaml(
  ruleFile: PrometheusRuleFile = PARABOLA_PROMETHEUS_ALERT_RULES,
): string {
  const lines: string[] = [
    "# Generated from src/observability-assets.ts via scripts/generate-observability.mjs.",
    "# Do not edit by hand.",
    "groups:",
  ];

  for (const group of ruleFile.groups) {
    lines.push(`  - name: ${yamlScalar(group.name)}`);
    if (group.interval) {
      lines.push(`    interval: ${yamlScalar(group.interval)}`);
    }
    lines.push("    rules:");
    for (const rule of group.rules) {
      lines.push(`      - alert: ${yamlScalar(rule.alert)}`);
      lines.push(`        expr: ${yamlScalar(rule.expr)}`);
      lines.push(`        for: ${yamlScalar(rule.for)}`);
      lines.push("        labels:");
      for (const [key, value] of Object.entries(rule.labels)) {
        lines.push(`          ${key}: ${yamlScalar(value)}`);
      }
      lines.push("        annotations:");
      for (const [key, value] of Object.entries(rule.annotations)) {
        lines.push(`          ${key}: ${yamlScalar(value)}`);
      }
    }
  }

  return `${lines.join("\n")}\n`;
}
