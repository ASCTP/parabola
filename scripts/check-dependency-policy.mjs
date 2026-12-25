#!/usr/bin/env node
// Checks the production dependency tree from pnpm-lock.yaml against
// dependency-policy.json: license allowlist, banned packages, direct/total
// counts, install scripts, and registry-only resolution.
//
// Usage:
//   node scripts/check-dependency-policy.mjs [--policy <path>] [--print-stats]

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");

function unquote(value) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function splitPackageKey(key) {
  const clean = key.replace(/\([^)]*\)/g, "");
  const atIndex = clean.lastIndexOf("@");
  if (atIndex <= 0) {
    return { name: clean, version: "" };
  }
  return {
    name: clean.slice(0, atIndex),
    version: clean.slice(atIndex + 1),
  };
}

export function parsePnpmLock(yamlText) {
  const lines = yamlText.split(/\r?\n/);
  let section = "";
  let currentImporter = "";
  let importerSub = "";
  let currentDepName = "";
  let currentPkgKey = "";
  let currentSnapKey = "";
  let snapSub = "";

  const directDeps = [];
  const packages = new Map();
  const snapshots = new Map();

  for (const rawLine of lines) {
    if (rawLine.trim() === "" || rawLine.trim().startsWith("#")) {
      continue;
    }

    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = rawLine.trim();

    if (indent === 0) {
      section = trimmed.replace(/:$/, "");
      currentImporter = "";
      importerSub = "";
      currentDepName = "";
      currentPkgKey = "";
      currentSnapKey = "";
      snapSub = "";
      continue;
    }

    if (section === "importers") {
      if (indent === 2 && trimmed.endsWith(":")) {
        currentImporter = unquote(trimmed.slice(0, -1));
        importerSub = "";
        currentDepName = "";
      } else if (
        currentImporter === "." &&
        indent === 4 &&
        trimmed.endsWith(":")
      ) {
        importerSub = trimmed.slice(0, -1);
        currentDepName = "";
      } else if (
        currentImporter === "." &&
        importerSub === "dependencies" &&
        indent === 6 &&
        trimmed.endsWith(":")
      ) {
        currentDepName = unquote(trimmed.slice(0, -1));
      } else if (
        currentImporter === "." &&
        importerSub === "dependencies" &&
        currentDepName !== "" &&
        indent === 8 &&
        trimmed.startsWith("version:")
      ) {
        const version = unquote(trimmed.slice("version:".length));
        directDeps.push({ name: currentDepName, version });
      }
      continue;
    }

    if (section === "packages") {
      if (indent === 2 && trimmed.endsWith(":")) {
        currentPkgKey = unquote(trimmed.slice(0, -1));
        const { name, version } = splitPackageKey(currentPkgKey);
        packages.set(currentPkgKey, {
          key: currentPkgKey,
          name,
          version,
          resolution: {},
          requiresBuild: false,
        });
      } else if (currentPkgKey !== "") {
        const entry = packages.get(currentPkgKey);
        if (trimmed.startsWith("resolution:")) {
          const rest = trimmed.slice("resolution:".length).trim();
          const tarballMatch = /tarball:\s*([^,}]+)/.exec(rest);
          const typeMatch = /type:\s*([^,}]+)/.exec(rest);
          const integrityMatch = /integrity:\s*([^,}]+)/.exec(rest);
          if (tarballMatch) entry.resolution.tarball = unquote(tarballMatch[1]);
          if (typeMatch) entry.resolution.type = unquote(typeMatch[1]);
          if (integrityMatch)
            entry.resolution.integrity = unquote(integrityMatch[1]);
        } else if (trimmed.startsWith("tarball:")) {
          entry.resolution.tarball = unquote(trimmed.slice("tarball:".length));
        } else if (trimmed.startsWith("type:")) {
          entry.resolution.type = unquote(trimmed.slice("type:".length));
        } else if (trimmed.startsWith("requiresBuild:")) {
          entry.requiresBuild =
            trimmed.slice("requiresBuild:".length).trim() === "true";
        }
      }
      continue;
    }

    if (section === "snapshots") {
      if (indent === 2 && trimmed.endsWith(":")) {
        currentSnapKey = unquote(trimmed.slice(0, -1));
        snapSub = "";
        const { name, version } = splitPackageKey(currentSnapKey);
        snapshots.set(currentSnapKey, {
          snapKey: currentSnapKey,
          pkgKey: `${name}@${version}`,
          name,
          version,
          dependencies: {},
        });
      } else if (currentSnapKey !== "") {
        const entry = snapshots.get(currentSnapKey);
        if (indent === 4 && trimmed.endsWith(":")) {
          snapSub = trimmed.slice(0, -1);
        } else if (
          indent === 6 &&
          (snapSub === "dependencies" || snapSub === "optionalDependencies")
        ) {
          const sep = trimmed.indexOf(":");
          if (sep > 0) {
            const depName = unquote(trimmed.slice(0, sep));
            const depVer = unquote(trimmed.slice(sep + 1));
            entry.dependencies[depName] = depVer;
          }
        }
      }
    }
  }

  return { directDeps, packages, snapshots };
}

export function collectProductionTree(parsedLock) {
  const visited = new Map();
  const queue = [];

  for (const dep of parsedLock.directDeps) {
    const snapKey = `${dep.name}@${dep.version}`;
    const pkgKey = `${dep.name}@${splitPackageKey(snapKey).version}`;
    queue.push({
      snapKey,
      pkgKey,
      name: dep.name,
      version: dep.version,
      chain: ["@asctp/parabola", `${dep.name}@${dep.version}`],
    });
  }

  while (queue.length > 0) {
    const current = queue.shift();
    if (visited.has(current.pkgKey)) {
      continue;
    }
    const pkgMeta = parsedLock.packages.get(current.pkgKey) ?? {
      key: current.pkgKey,
      name: current.name,
      version: splitPackageKey(current.pkgKey).version,
      resolution: {},
      requiresBuild: false,
    };
    visited.set(current.pkgKey, {
      ...pkgMeta,
      rawVersion: current.version,
      chain: current.chain,
    });

    const snap =
      parsedLock.snapshots.get(current.snapKey) ??
      parsedLock.snapshots.get(current.pkgKey);
    if (!snap) continue;

    for (const [depName, depVer] of Object.entries(snap.dependencies)) {
      const nextSnapKey =
        depVer.includes("@") && !depVer.startsWith("http")
          ? depVer
          : `${depName}@${depVer}`;
      const nextPkgKey = `${depName}@${splitPackageKey(nextSnapKey).version}`;
      if (!visited.has(nextPkgKey)) {
        queue.push({
          snapKey: nextSnapKey,
          pkgKey: nextPkgKey,
          name: depName,
          version: depVer,
          chain: [...current.chain, `${depName}@${depVer}`],
        });
      }
    }
  }

  return [...visited.values()];
}

export function isLicenseAllowed(licenseExpr, allowedSet) {
  if (!licenseExpr || typeof licenseExpr !== "string") {
    return false;
  }
  const normalized = licenseExpr.trim().replace(/^\(|\)$/g, "");
  if (allowedSet.has(normalized)) {
    return true;
  }
  if (normalized.includes(" OR ")) {
    return normalized
      .split(" OR ")
      .some((part) => isLicenseAllowed(part, allowedSet));
  }
  if (normalized.includes(" AND ")) {
    return normalized
      .split(" AND ")
      .every((part) => isLicenseAllowed(part, allowedSet));
  }
  return false;
}

function isNonRegistryResolution(pkg) {
  const raw = pkg.rawVersion ?? pkg.version ?? "";
  if (
    /^(git\+|https?:\/\/|file:|link:|github:|gitlab:|bitbucket:)/i.test(raw)
  ) {
    return `non-registry version specifier "${raw}"`;
  }
  if (pkg.resolution?.type && pkg.resolution.type !== "registry") {
    return `non-registry resolution type "${pkg.resolution.type}"`;
  }
  if (
    pkg.resolution?.tarball &&
    !/^https:\/\/registry\.(npmjs\.org|yarnpkg\.com)\//i.test(
      pkg.resolution.tarball,
    )
  ) {
    return `non-registry tarball "${pkg.resolution.tarball}"`;
  }
  return undefined;
}

export function evaluateDependencyPolicy({
  tree,
  directCount,
  policy,
  licensesByPackage = new Map(),
  installScriptsByPackage = new Map(),
}) {
  const violations = [];
  const allowedLicenses = new Set(policy.allowedLicenses ?? []);
  const banned = new Set(policy.bannedPackages ?? []);
  const approvedScripts = new Set(policy.approvedInstallScripts ?? []);

  if (
    typeof policy.maxDirectDependencies === "number" &&
    directCount > policy.maxDirectDependencies
  ) {
    violations.push({
      rule: "maxDirectDependencies",
      package: "@asctp/parabola",
      chain: ["@asctp/parabola"],
      message: `Direct production dependencies (${directCount}) exceed limit (${policy.maxDirectDependencies})`,
    });
  }

  if (
    typeof policy.maxTotalProductionDependencies === "number" &&
    tree.length > policy.maxTotalProductionDependencies
  ) {
    violations.push({
      rule: "maxTotalProductionDependencies",
      package: "@asctp/parabola",
      chain: ["@asctp/parabola"],
      message: `Total production dependencies (${tree.length}) exceed limit (${policy.maxTotalProductionDependencies})`,
    });
  }

  for (const pkg of tree) {
    if (banned.has(pkg.name)) {
      violations.push({
        rule: "bannedPackage",
        package: pkg.key,
        chain: pkg.chain,
        message: `Package "${pkg.name}" is on the banned list`,
      });
    }

    const nonRegistryReason = isNonRegistryResolution(pkg);
    if (nonRegistryReason) {
      violations.push({
        rule: "registryOnly",
        package: pkg.key,
        chain: pkg.chain,
        message: `Resolved from ${nonRegistryReason}`,
      });
    }

    const scripts = installScriptsByPackage.get(pkg.key) ?? [];
    const hasUnapprovedScript =
      (pkg.requiresBuild || scripts.length > 0) &&
      !approvedScripts.has(pkg.name);
    if (hasUnapprovedScript) {
      violations.push({
        rule: "installScripts",
        package: pkg.key,
        chain: pkg.chain,
        message: `Unapproved install script(s) in production dependency (${scripts.length > 0 ? scripts.join(", ") : "requiresBuild"})`,
      });
    }

    const license = licensesByPackage.get(pkg.key);
    if (license !== undefined && !isLicenseAllowed(license, allowedLicenses)) {
      violations.push({
        rule: "license",
        package: pkg.key,
        chain: pkg.chain,
        message: `License "${license}" is not in allowedLicenses`,
      });
    }
  }

  return {
    ok: violations.length === 0,
    directCount,
    totalCount: tree.length,
    violations,
  };
}

function readInstalledMetadata(rootDir, tree) {
  const licenses = new Map();
  const installScripts = new Map();
  const pnpmDir = join(rootDir, "node_modules", ".pnpm");
  if (!existsSync(pnpmDir)) {
    return { licenses, installScripts };
  }

  for (const pkg of tree) {
    const encoded = `${pkg.name.replace("/", "+")}@${pkg.version}`;
    const pkgJsonPath = join(
      pnpmDir,
      encoded,
      "node_modules",
      ...pkg.name.split("/"),
      "package.json",
    );
    if (!existsSync(pkgJsonPath)) {
      continue;
    }
    try {
      const manifest = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
      const license =
        typeof manifest.license === "string"
          ? manifest.license
          : typeof manifest.license?.type === "string"
            ? manifest.license.type
            : "UNKNOWN";
      licenses.set(pkg.key, license);

      const hooks = ["preinstall", "install", "postinstall"].filter(
        (hook) => typeof manifest.scripts?.[hook] === "string",
      );
      if (hooks.length > 0) {
        installScripts.set(pkg.key, hooks);
      }
    } catch {
      // ignore unreadable manifest
    }
  }
  return { licenses, installScripts };
}

const isMain =
  process.argv[1] &&
  fileURLToPath(import.meta.url).toLowerCase() ===
    process.argv[1].toLowerCase();

if (isMain) {
  const argv = process.argv.slice(2);
  const policyIdx = argv.indexOf("--policy");
  const policyPath =
    policyIdx !== -1 && argv[policyIdx + 1]
      ? argv[policyIdx + 1]
      : join(ROOT, "dependency-policy.json");

  const lockText = readFileSync(join(ROOT, "pnpm-lock.yaml"), "utf8");
  const policy = JSON.parse(readFileSync(policyPath, "utf8"));
  const parsed = parsePnpmLock(lockText);
  const tree = collectProductionTree(parsed);
  const { licenses, installScripts } = readInstalledMetadata(ROOT, tree);

  if (argv.includes("--print-stats")) {
    const uniqueLicenses = [...new Set(licenses.values())].sort();
    console.log(`Direct production deps: ${parsed.directDeps.length}`);
    console.log(`Total production deps:  ${tree.length}`);
    console.log(`Licenses found:         ${uniqueLicenses.join(", ")}`);
    console.log(
      `Install scripts:        ${[...installScripts.entries()].map(([k, v]) => `${k}(${v.join(",")})`).join(", ") || "none"}`,
    );
  }

  const report = evaluateDependencyPolicy({
    tree,
    directCount: parsed.directDeps.length,
    policy,
    licensesByPackage: licenses,
    installScriptsByPackage: installScripts,
  });

  if (!report.ok) {
    console.error(
      `Dependency policy check failed (${report.violations.length} violation(s)):`,
    );
    for (const v of report.violations) {
      console.error(`  - [${v.rule}] ${v.package}: ${v.message}`);
      console.error(`    introduced by: ${v.chain.join(" -> ")}`);
    }
    process.exit(1);
  }

  console.log(
    `ok: dependency policy passed (${report.directCount} direct, ${report.totalCount} total production packages).`,
  );
}
