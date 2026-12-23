import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildNpmPurl,
  generateSbom,
  normalizeLicenses,
  validateSbom,
  // @ts-expect-error the SBOM script is plain JavaScript without declarations
} from "../scripts/generate-sbom.mjs";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("CycloneDX SBOM generator", () => {
  it("generates a valid CycloneDX 1.5 SBOM for production dependencies only", () => {
    const sbom = generateSbom({
      timestamp: "2026-01-01T00:00:00.000Z",
    });

    expect(sbom.bomFormat).toBe("CycloneDX");
    expect(sbom.specVersion).toBe("1.5");
    expect(sbom.version).toBe(1);
    expect(sbom.metadata.component.name).toBe("@asctp/parabola");
    expect(sbom.components.length).toBeGreaterThan(0);
    expect(validateSbom(sbom)).toEqual([]);

    const names = new Set(sbom.components.map((c: { name: string }) => c.name));
    // Direct production dependencies must be present
    expect(names.has("viem")).toBe(true);
    expect(names.has("@stellar/stellar-sdk")).toBe(true);

    // Development dependencies must be excluded
    expect(names.has("vitest")).toBe(false);
    expect(names.has("tsup")).toBe(false);
    expect(names.has("@biomejs/biome")).toBe(false);
    expect(names.has("typescript")).toBe(false);
  });

  it("encodes scoped and unscoped npm Package URLs correctly", () => {
    expect(buildNpmPurl("@asctp/parabola", "0.5.0")).toBe(
      "pkg:npm/%40asctp/parabola@0.5.0",
    );
    expect(buildNpmPurl("viem", "2.21.0")).toBe("pkg:npm/viem@2.21.0");
  });

  it("normalizes single SPDX IDs, expressions, and legacy license arrays", () => {
    expect(normalizeLicenses({ license: "MIT" })).toEqual([
      { license: { id: "MIT" } },
    ]);
    expect(normalizeLicenses({ license: "(MIT OR Apache-2.0)" })).toEqual([
      { expression: "(MIT OR Apache-2.0)" },
    ]);
    expect(normalizeLicenses({ licenses: [{ type: "ISC" }] })).toEqual([
      { license: { id: "ISC" } },
    ]);
    expect(normalizeLicenses({})).toEqual([]);
  });

  it("fails cleanly when a production dependency has no declared license", () => {
    const dir = mkdtempSync(join(tmpdir(), "parabola-sbom-test-"));
    tempDirs.push(dir);

    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: "fixture-app",
        version: "1.0.0",
        license: "MIT",
        dependencies: {
          "unlicensed-pkg": "1.0.0",
        },
      }),
    );

    const depDir = join(dir, "node_modules", "unlicensed-pkg");
    mkdirSync(depDir, { recursive: true });
    writeFileSync(
      join(depDir, "package.json"),
      JSON.stringify({
        name: "unlicensed-pkg",
        version: "1.0.0",
      }),
    );

    expect(() => generateSbom({ rootDir: dir, checkLicenses: true })).toThrow(
      /missing a declared license.*unlicensed-pkg@1\.0\.0/i,
    );
  });
});
