import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  collectProductionTree,
  evaluateDependencyPolicy,
  isLicenseAllowed,
  parsePnpmLock,
  // @ts-expect-error check-dependency-policy.mjs is plain JavaScript without declarations
} from "../scripts/check-dependency-policy.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const BASE_POLICY = {
  maxDirectDependencies: 2,
  maxTotalProductionDependencies: 10,
  allowedLicenses: ["MIT", "Apache-2.0", "ISC"],
  bannedPackages: ["evil-pkg", "event-stream"],
  approvedInstallScripts: ["approved-native"],
};

const FIXTURE_LOCK = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      sdk-a:
        specifier: ^1.0.0
        version: 1.0.0

packages:

  sdk-a@1.0.0:
    resolution: {integrity: sha512-aaa}

  dep-b@2.0.0:
    resolution: {integrity: sha512-bbb}

  evil-pkg@3.0.0:
    resolution: {integrity: sha512-ccc}

  git-dep@1.0.0:
    resolution: {tarball: https://evil.example.com/pkg.tgz}

  build-dep@1.0.0:
    resolution: {integrity: sha512-ddd}
    requiresBuild: true

snapshots:

  sdk-a@1.0.0:
    dependencies:
      dep-b: 2.0.0

  dep-b@2.0.0:
    dependencies:
      evil-pkg: 3.0.0
      git-dep: 1.0.0
      build-dep: 1.0.0

  evil-pkg@3.0.0: {}
  git-dep@1.0.0: {}
  build-dep@1.0.0: {}
`;

describe("dependency policy checks", () => {
  it("passes on the current repository lockfile and policy", () => {
    const lockText = readFileSync(join(ROOT, "pnpm-lock.yaml"), "utf8");
    const policy = JSON.parse(
      readFileSync(join(ROOT, "dependency-policy.json"), "utf8"),
    );
    const parsed = parsePnpmLock(lockText);
    const tree = collectProductionTree(parsed);

    const report = evaluateDependencyPolicy({
      tree,
      directCount: parsed.directDeps.length,
      policy,
    });

    expect(report.ok).toBe(true);
    expect(report.directCount).toBe(2);
    expect(report.totalCount).toBeLessThanOrEqual(
      policy.maxTotalProductionDependencies,
    );
  });

  it("detects banned packages, non-registry sources, unapproved install scripts, and disallowed licenses with chains", () => {
    const parsed = parsePnpmLock(FIXTURE_LOCK);
    const tree = collectProductionTree(parsed);

    const licenses = new Map([
      ["sdk-a@1.0.0", "MIT"],
      ["dep-b@2.0.0", "GPL-3.0-only"],
      ["evil-pkg@3.0.0", "MIT"],
      ["git-dep@1.0.0", "MIT"],
      ["build-dep@1.0.0", "Apache-2.0"],
    ]);

    const report = evaluateDependencyPolicy({
      tree,
      directCount: parsed.directDeps.length,
      policy: BASE_POLICY,
      licensesByPackage: licenses,
    });

    expect(report.ok).toBe(false);
    const rules = report.violations.map((v: { rule: string }) => v.rule);
    expect(rules).toEqual(
      expect.arrayContaining([
        "license",
        "bannedPackage",
        "registryOnly",
        "installScripts",
      ]),
    );

    const bannedViolation = report.violations.find(
      (v: { rule: string }) => v.rule === "bannedPackage",
    );
    expect(bannedViolation.package).toBe("evil-pkg@3.0.0");
    expect(bannedViolation.chain).toEqual([
      "@asctp/parabola",
      "sdk-a@1.0.0",
      "dep-b@2.0.0",
      "evil-pkg@3.0.0",
    ]);
  });

  it("enforces direct and total production dependency count limits", () => {
    const parsed = parsePnpmLock(FIXTURE_LOCK);
    const tree = collectProductionTree(parsed);

    const report = evaluateDependencyPolicy({
      tree,
      directCount: 3,
      policy: {
        ...BASE_POLICY,
        maxDirectDependencies: 2,
        maxTotalProductionDependencies: 2,
      },
    });

    expect(report.ok).toBe(false);
    const rules = report.violations.map((v: { rule: string }) => v.rule);
    expect(rules).toContain("maxDirectDependencies");
    expect(rules).toContain("maxTotalProductionDependencies");
  });

  it("evaluates SPDX OR/AND license expressions correctly", () => {
    const allowed = new Set(["MIT", "Apache-2.0"]);
    expect(isLicenseAllowed("MIT", allowed)).toBe(true);
    expect(isLicenseAllowed("(MIT OR GPL-3.0)", allowed)).toBe(true);
    expect(isLicenseAllowed("(MIT AND Apache-2.0)", allowed)).toBe(true);
    expect(isLicenseAllowed("(MIT AND GPL-3.0)", allowed)).toBe(false);
    expect(isLicenseAllowed("AGPL-3.0", allowed)).toBe(false);
  });
});
