#!/usr/bin/env node
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PARABOLA_GRAFANA_DASHBOARDS,
  PARABOLA_PROMETHEUS_ALERT_RULES,
  renderGrafanaDashboardJson,
  renderPrometheusAlertRulesYaml,
  validateObservabilityAssets,
} from "../dist/observability.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const checkMode = process.argv.includes("--check");

const validation = validateObservabilityAssets();
if (!validation.valid) {
  for (const issue of validation.issues) {
    console.error(`[observability] ${issue.message}`);
  }
  process.exit(1);
}

const outputs = [
  ...PARABOLA_GRAFANA_DASHBOARDS.map((artifact) => ({
    filePath: path.join(
      repoRoot,
      "deploy",
      "observability",
      "grafana",
      "dashboards",
      artifact.filename,
    ),
    content: renderGrafanaDashboardJson(artifact.dashboard),
  })),
  {
    filePath: path.join(
      repoRoot,
      "deploy",
      "observability",
      "prometheus",
      "alerts.yml",
    ),
    content: renderPrometheusAlertRulesYaml(PARABOLA_PROMETHEUS_ALERT_RULES),
  },
];

let drifted = false;

for (const output of outputs) {
  if (checkMode) {
    let existing = "";
    try {
      existing = await readFile(output.filePath, "utf8");
    } catch {
      console.error(
        `[observability] Missing generated file: ${path.relative(repoRoot, output.filePath)}`,
      );
      drifted = true;
      continue;
    }
    if (existing !== output.content) {
      console.error(
        `[observability] Out-of-date generated file: ${path.relative(repoRoot, output.filePath)}`,
      );
      drifted = true;
    }
  } else {
    await mkdir(path.dirname(output.filePath), { recursive: true });
    await writeFile(output.filePath, output.content, "utf8");
    console.log(
      `[observability] Wrote ${path.relative(repoRoot, output.filePath)}`,
    );
  }
}

if (checkMode && drifted) {
  console.error(
    "[observability] Run `pnpm build && pnpm generate:observability` to regenerate assets.",
  );
  process.exit(1);
}
