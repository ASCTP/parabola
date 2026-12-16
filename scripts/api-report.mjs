#!/usr/bin/env node
// Generates and verifies API Extractor public API reports for every package
// entry point declared in package.json#exports.
//
// Usage:
//   node scripts/api-report.mjs --update
//   node scripts/api-report.mjs --check
//   node scripts/api-report.mjs --check-changelog [--base <git-ref>]

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Extractor, ExtractorConfig } from "@microsoft/api-extractor";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const REPORTS_DIR = join(ROOT, "api-reports");
const TEMP_DIR = join(ROOT, ".api-extractor-tmp");

export function entryNameForExport(exportKey) {
  return exportKey === "." ? "root" : exportKey.replace(/^\.\//, "");
}

export function reportFileNameForExport(exportKey) {
  return exportKey === "."
    ? "parabola.api.md"
    : `parabola-${exportKey.replace(/^\.\//, "").replaceAll("/", "-")}.api.md`;
}

export function loadEntryPoints(rootDir = ROOT) {
  const pkg = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8"));
  const exportsMap = pkg.exports ?? {};
  return Object.entries(exportsMap).map(([exportKey, target]) => {
    const name = entryNameForExport(exportKey);
    const reportFileName = reportFileNameForExport(exportKey);
    return {
      exportKey,
      name,
      typesPath: typeof target === "object" ? target.types : undefined,
      configPath: join(rootDir, "api-extractor", `${name}.json`),
      reportPath: join(rootDir, "api-reports", reportFileName),
      reportFileName,
    };
  });
}

export function checkChangelogForApiChanges({ changedFiles, changelogDiff }) {
  const changedReports = changedFiles.filter(
    (file) => file.startsWith("api-reports/") && file.endsWith(".api.md"),
  );
  if (changedReports.length === 0) {
    return { ok: true, changedReports: [] };
  }

  const changelogChanged = changedFiles.includes("CHANGELOG.md");
  const hasAddedLine = changelogDiff
    .split(/\r?\n/)
    .some(
      (line) =>
        line.startsWith("+") &&
        !line.startsWith("+++") &&
        line.slice(1).trim().length > 0,
    );

  if (!changelogChanged || !hasAddedLine) {
    return {
      ok: false,
      changedReports,
      reason:
        "Public API report(s) changed without an updated CHANGELOG.md entry under ## [Unreleased].",
    };
  }

  return { ok: true, changedReports };
}

function runExtractor({ localBuild }) {
  const entries = loadEntryPoints(ROOT);
  mkdirSync(REPORTS_DIR, { recursive: true });
  mkdirSync(TEMP_DIR, { recursive: true });

  const failures = [];

  try {
    for (const entry of entries) {
      if (!existsSync(entry.configPath)) {
        failures.push(
          `${entry.exportKey}: missing API Extractor config at ${entry.configPath}`,
        );
        continue;
      }

      const config = ExtractorConfig.loadFileAndPrepare(entry.configPath);
      const result = Extractor.invoke(config, {
        localBuild,
        showVerboseMessages: false,
      });

      if (!result.succeeded) {
        failures.push(
          `${entry.exportKey}: API Extractor failed (${result.errorCount} error(s), ${result.warningCount} warning(s))`,
        );
      } else if (!localBuild && result.apiReportChanged) {
        failures.push(
          `${entry.exportKey}: ${entry.reportFileName} is out of date. Run "pnpm build && pnpm api:update" and commit the updated report.`,
        );
      } else {
        console.log(
          `${localBuild ? "updated" : "ok     "} ${entry.exportKey} -> api-reports/${entry.reportFileName}`,
        );
      }
    }
  } finally {
    rmSync(TEMP_DIR, { recursive: true, force: true });
  }

  if (failures.length > 0) {
    console.error("\nAPI report check failed:");
    for (const failure of failures) {
      console.error(`  - ${failure}`);
    }
    process.exit(1);
  }
}

function runChangelogCheck(baseRef) {
  const diffRange = `${baseRef}...HEAD`;
  const changedRaw = execFileSync("git", ["diff", "--name-only", diffRange], {
    cwd: ROOT,
    encoding: "utf8",
  });
  const changedFiles = changedRaw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const changelogDiff = changedFiles.includes("CHANGELOG.md")
    ? execFileSync("git", ["diff", diffRange, "--", "CHANGELOG.md"], {
        cwd: ROOT,
        encoding: "utf8",
      })
    : "";

  const result = checkChangelogForApiChanges({ changedFiles, changelogDiff });
  if (!result.ok) {
    console.error(`error: ${result.reason}`);
    console.error("Changed reports:");
    for (const file of result.changedReports) {
      console.error(`  - ${file}`);
    }
    process.exit(1);
  }

  if (result.changedReports.length > 0) {
    console.log(
      `ok: ${result.changedReports.length} API report(s) changed with a matching CHANGELOG.md update.`,
    );
  } else {
    console.log("ok: no public API report changes detected.");
  }
}

const isMain =
  process.argv[1] &&
  fileURLToPath(import.meta.url).toLowerCase() ===
    process.argv[1].toLowerCase();

if (isMain) {
  const args = process.argv.slice(2);
  if (args.includes("--update")) {
    runExtractor({ localBuild: true });
  } else if (args.includes("--check")) {
    runExtractor({ localBuild: false });
  } else if (args.includes("--check-changelog")) {
    const baseIdx = args.indexOf("--base");
    const baseRef =
      baseIdx !== -1 && args[baseIdx + 1] ? args[baseIdx + 1] : "origin/main";
    runChangelogCheck(baseRef);
  } else {
    console.error(
      "Usage: node scripts/api-report.mjs --update | --check | --check-changelog [--base <ref>]",
    );
    process.exit(2);
  }
}
