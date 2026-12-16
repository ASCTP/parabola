import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  checkChangelogForApiChanges,
  entryNameForExport,
  loadEntryPoints,
  reportFileNameForExport,
  // @ts-expect-error the API report script is plain JavaScript without declarations
} from "../scripts/api-report.mjs";

describe("public API surface reports", () => {
  it("maps package.json exports to config and report filenames", () => {
    expect(entryNameForExport(".")).toBe("root");
    expect(entryNameForExport("./webhooks")).toBe("webhooks");
    expect(reportFileNameForExport(".")).toBe("parabola.api.md");
    expect(reportFileNameForExport("./webhooks")).toBe(
      "parabola-webhooks.api.md",
    );
  });

  it("has an API Extractor config and committed report for every package export", () => {
    const entries = loadEntryPoints();
    expect(entries.length).toBeGreaterThanOrEqual(9);

    for (const entry of entries) {
      expect(
        existsSync(entry.configPath),
        `missing config for ${entry.exportKey}`,
      ).toBe(true);
      expect(
        existsSync(entry.reportPath),
        `missing report for ${entry.exportKey}`,
      ).toBe(true);

      const content = readFileSync(entry.reportPath, "utf8");
      expect(content).toContain("## API Report File for");
    }
  });

  it("enforces a CHANGELOG.md entry whenever an API report changes", () => {
    expect(
      checkChangelogForApiChanges({
        changedFiles: ["src/index.ts"],
        changelogDiff: "",
      }),
    ).toEqual({ ok: true, changedReports: [] });

    const missingChangelog = checkChangelogForApiChanges({
      changedFiles: ["api-reports/parabola.api.md"],
      changelogDiff: "",
    });
    expect(missingChangelog.ok).toBe(false);
    expect(missingChangelog.changedReports).toEqual([
      "api-reports/parabola.api.md",
    ]);

    const withChangelog = checkChangelogForApiChanges({
      changedFiles: ["api-reports/parabola.api.md", "CHANGELOG.md"],
      changelogDiff: "@@ -10,0 +11 @@\n+- Added new export.",
    });
    expect(withChangelog.ok).toBe(true);
  });
});
