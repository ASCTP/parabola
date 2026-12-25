#!/usr/bin/env node
// Compares a current benchmark JSON report against a baseline report and exits
// non-zero if any benchmark regresses beyond the configured percentage tolerance.
//
// Usage:
//   node scripts/bench-compare.mjs --baseline <base.json> --current <curr.json> [--tolerance 25]

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function compareBenchmarks(
  baselineReport,
  currentReport,
  { tolerancePct = 25 } = {},
) {
  const baseByName = new Map(
    (baselineReport.benchmarks ?? []).map((entry) => [entry.name, entry]),
  );

  const rows = [];
  const regressions = [];

  for (const current of currentReport.benchmarks ?? []) {
    const base = baseByName.get(current.name);
    if (!base) {
      rows.push({
        name: current.name,
        baselineMs: null,
        currentMs: current.meanMs,
        deltaPct: null,
        status: "NEW",
      });
      continue;
    }

    const deltaPct =
      base.meanMs > 0
        ? ((current.meanMs - base.meanMs) / base.meanMs) * 100
        : 0;
    const isRegression = deltaPct > tolerancePct;
    const status = isRegression
      ? "REGRESSION"
      : deltaPct < -5
        ? "FASTER"
        : "OK";

    const row = {
      name: current.name,
      baselineMs: base.meanMs,
      currentMs: current.meanMs,
      deltaPct: Number(deltaPct.toFixed(2)),
      status,
    };
    rows.push(row);
    if (isRegression) {
      regressions.push(row);
    }
  }

  const lines = [
    `### Benchmark Comparison (tolerance: +${tolerancePct}%)`,
    "",
    "| Benchmark | Baseline (ms) | Current (ms) | Change | Status |",
    "| :--- | ---: | ---: | ---: | :---: |",
    ...rows.map((row) => {
      const baseCell =
        row.baselineMs === null ? "—" : row.baselineMs.toFixed(4);
      const changeCell =
        row.deltaPct === null
          ? "new"
          : `${row.deltaPct >= 0 ? "+" : ""}${row.deltaPct.toFixed(2)}%`;
      return `| \`${row.name}\` | ${baseCell} | ${row.currentMs.toFixed(4)} | ${changeCell} | ${row.status} |`;
    }),
  ];

  return {
    ok: regressions.length === 0,
    tolerancePct,
    rows,
    regressions,
    markdown: lines.join("\n"),
  };
}

const isMain =
  process.argv[1] &&
  fileURLToPath(import.meta.url).toLowerCase() ===
    process.argv[1].toLowerCase();

if (isMain) {
  const argv = process.argv.slice(2);
  const baseIdx = argv.indexOf("--baseline");
  const currIdx = argv.indexOf("--current");
  const tolIdx = argv.indexOf("--tolerance");

  const baselinePath = baseIdx !== -1 ? argv[baseIdx + 1] : undefined;
  const currentPath = currIdx !== -1 ? argv[currIdx + 1] : undefined;
  const tolerancePct = tolIdx !== -1 ? Number(argv[tolIdx + 1]) : 25;

  if (!baselinePath || !currentPath) {
    console.error(
      "Usage: node scripts/bench-compare.mjs --baseline <base.json> --current <curr.json> [--tolerance 25]",
    );
    process.exit(2);
  }

  const baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
  const current = JSON.parse(readFileSync(currentPath, "utf8"));
  const result = compareBenchmarks(baseline, current, { tolerancePct });

  console.log(result.markdown);
  if (!result.ok) {
    console.error(
      `\n${result.regressions.length} benchmark(s) regressed beyond +${tolerancePct}%.`,
    );
    process.exit(1);
  }
}
