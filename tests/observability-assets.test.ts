import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  PARABOLA_GRAFANA_DASHBOARDS,
  PARABOLA_METRIC_DEFINITIONS,
  PARABOLA_PROMETHEUS_ALERT_RULES,
  extractPromqlMetricNames,
  renderGrafanaDashboardJson,
  renderPrometheusAlertRulesYaml,
  validateObservabilityAssets,
} from "../src/observability.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

describe("observability dashboards and alert rules", () => {
  it("extracts base parabola metric names from PromQL expressions", () => {
    expect(
      extractPromqlMetricNames(
        "histogram_quantile(0.95, sum by (le, speed) (rate(parabola_transfer_duration_ms_bucket[5m])))",
      ),
    ).toEqual(["parabola_transfer_duration_ms"]);

    expect(
      extractPromqlMetricNames(
        'sum(rate(parabola_transfers_total{outcome="failed"}[15m])) / clamp_min(sum(rate(parabola_transfers_total[15m])), 1e-9)',
      ),
    ).toEqual(["parabola_transfers_total"]);
  });

  it("validates that every metric referenced in dashboards and alerts exists in PARABOLA_METRIC_DEFINITIONS", () => {
    const result = validateObservabilityAssets();
    expect(result.issues).toEqual([]);
    expect(result.valid).toBe(true);
    expect(result.referencedMetrics.length).toBeGreaterThan(0);

    for (const metric of result.referencedMetrics) {
      expect(PARABOLA_METRIC_DEFINITIONS[metric]).toBeDefined();
    }
  });

  it("fails validation when a referenced metric is removed from the catalog", () => {
    const { parabola_indexer_lag_blocks: _removed, ...partialCatalog } =
      PARABOLA_METRIC_DEFINITIONS;

    const result = validateObservabilityAssets(partialCatalog);
    expect(result.valid).toBe(false);
    expect(
      result.issues.some(
        (issue) => issue.metric === "parabola_indexer_lag_blocks",
      ),
    ).toBe(true);
  });

  it("fails validation when a referenced metric is renamed in the catalog", () => {
    const { parabola_transfers_stuck: stuck, ...rest } =
      PARABOLA_METRIC_DEFINITIONS;
    expect(stuck).toBeDefined();
    if (!stuck) {
      throw new Error("Expected parabola_transfers_stuck in catalog");
    }
    const renamedCatalog = {
      ...rest,
      parabola_transfers_stuck_renamed: {
        ...stuck,
        name: "parabola_transfers_stuck_renamed",
      },
    };

    const result = validateObservabilityAssets(renamedCatalog);
    expect(result.valid).toBe(false);
    expect(
      result.issues.some(
        (issue) => issue.metric === "parabola_transfers_stuck",
      ),
    ).toBe(true);
  });

  it("includes all required Grafana dashboards and panels", () => {
    const filenames = PARABOLA_GRAFANA_DASHBOARDS.map((d) => d.filename);
    expect(filenames).toEqual([
      "parabola-transfers.json",
      "parabola-operations.json",
    ]);

    for (const artifact of PARABOLA_GRAFANA_DASHBOARDS) {
      const { dashboard } = artifact;
      expect(dashboard.uid).toBeTruthy();
      expect(dashboard.title).toBeTruthy();
      expect(dashboard.schemaVersion).toBeGreaterThanOrEqual(36);
      expect(dashboard.panels.length).toBeGreaterThan(0);

      const panelIds = new Set<number>();
      for (const panel of dashboard.panels) {
        expect(panelIds.has(panel.id)).toBe(false);
        panelIds.add(panel.id);
        expect(panel.targets.length).toBeGreaterThan(0);
        for (const target of panel.targets) {
          expect(target.expr.trim().length).toBeGreaterThan(0);
        }
      }
    }
  });

  it("includes all required Prometheus alert rules", () => {
    const alertNames = PARABOLA_PROMETHEUS_ALERT_RULES.groups.flatMap((g) =>
      g.rules.map((r) => r.alert),
    );
    expect(alertNames).toEqual([
      "ParabolaIndexerLagHigh",
      "ParabolaStuckTransfers",
      "ParabolaTransferFailureRatioHigh",
      "ParabolaWebhookDeadLetterGrowth",
      "ParabolaStoreServerErrorsHigh",
      "ParabolaWorkerStoppedCycling",
    ]);

    const yaml = renderPrometheusAlertRulesYaml();
    expect(yaml).toContain("groups:");
    expect(yaml).toContain('alert: "ParabolaIndexerLagHigh"');
    expect(yaml).toContain('alert: "ParabolaWorkerStoppedCycling"');
  });

  it("matches the generated JSON and YAML files in deploy/observability/", async () => {
    for (const artifact of PARABOLA_GRAFANA_DASHBOARDS) {
      const filePath = path.join(
        repoRoot,
        "deploy",
        "observability",
        "grafana",
        "dashboards",
        artifact.filename,
      );
      const actual = await readFile(filePath, "utf8");
      expect(actual).toBe(renderGrafanaDashboardJson(artifact.dashboard));
    }

    const alertsPath = path.join(
      repoRoot,
      "deploy",
      "observability",
      "prometheus",
      "alerts.yml",
    );
    const actualAlerts = await readFile(alertsPath, "utf8");
    expect(actualAlerts).toBe(
      renderPrometheusAlertRulesYaml(PARABOLA_PROMETHEUS_ALERT_RULES),
    );
  });
});
