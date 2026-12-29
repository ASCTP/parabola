import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SPEC_VERSION = "1.5";
const BOM_FORMAT = "CycloneDX";

/**
 * Build a Package URL (purl) for an npm package.
 * Scoped packages encode `@` as `%40` per the purl-spec.
 */
export function buildNpmPurl(name, version) {
  const encodedName = name.startsWith("@")
    ? `%40${name.slice(1)}`
    : encodeURIComponent(name);
  return `pkg:npm/${encodedName}@${encodeURIComponent(version)}`;
}

/**
 * Normalize a package.json license field into CycloneDX 1.5 `licenses` entries.
 * Returns an empty array when no license is declared.
 */
export function normalizeLicenses(pkg) {
  if (typeof pkg.license === "string" && pkg.license.trim() !== "") {
    const raw = pkg.license.trim();
    if (/[()\s]/.test(raw)) {
      return [{ expression: raw }];
    }
    return [{ license: { id: raw } }];
  }
  if (
    pkg.license &&
    typeof pkg.license === "object" &&
    typeof pkg.license.type === "string" &&
    pkg.license.type.trim() !== ""
  ) {
    return [{ license: { id: pkg.license.type.trim() } }];
  }
  if (Array.isArray(pkg.licenses)) {
    const entries = [];
    for (const item of pkg.licenses) {
      if (typeof item === "string" && item.trim() !== "") {
        entries.push({ license: { id: item.trim() } });
      } else if (
        item &&
        typeof item === "object" &&
        typeof item.type === "string" &&
        item.type.trim() !== ""
      ) {
        entries.push({ license: { id: item.type.trim() } });
      }
    }
    return entries;
  }
  return [];
}

/**
 * Resolve a dependency's package.json path starting from `fromDir`.
 * Handles packages whose `exports` map does not expose `./package.json`.
 */
function resolvePackageJsonPath(fromDir, depName) {
  const fromPkg = join(fromDir, "package.json");
  try {
    const req = createRequire(fromPkg);
    return req.resolve(`${depName}/package.json`);
  } catch {
    // Fallback: walk ancestor node_modules directories directly
    let current = resolve(fromDir);
    while (true) {
      const candidate = join(current, "node_modules", depName, "package.json");
      if (existsSync(candidate)) {
        return candidate;
      }
      const parent = dirname(current);
      if (parent === current) {
        break;
      }
      current = parent;
    }
    return undefined;
  }
}

/**
 * Generate a CycloneDX 1.5 JSON SBOM for the production dependency tree of `rootDir`.
 */
export function generateSbom(options = {}) {
  const rootDir = resolve(options.rootDir ?? process.cwd());
  const checkLicenses = options.checkLicenses ?? true;
  const timestamp = options.timestamp ?? new Date().toISOString();

  const rootPkgPath = join(rootDir, "package.json");
  const rootPkg = JSON.parse(readFileSync(rootPkgPath, "utf8"));
  if (!rootPkg.name || !rootPkg.version) {
    throw new Error(
      `Root package.json at ${rootPkgPath} must have name and version`,
    );
  }

  const rootRef = buildNpmPurl(rootPkg.name, rootPkg.version);
  const componentsByRef = new Map();
  const dependencyGraph = new Map();
  const missingLicenses = [];
  const visitedDirs = new Set();

  function walk(pkgDir, pkg, parentRef) {
    const deps = Object.keys(pkg.dependencies ?? {});
    const optDeps = Object.keys(pkg.optionalDependencies ?? {});
    const childRefs = new Set();

    for (const depName of [...deps, ...optDeps]) {
      const isOptional = !deps.includes(depName);
      const depPkgPath = resolvePackageJsonPath(pkgDir, depName);
      if (!depPkgPath) {
        if (isOptional) {
          continue;
        }
        throw new Error(
          `Could not resolve production dependency "${depName}" from ${pkgDir}`,
        );
      }

      const depDir = realpathSync(dirname(depPkgPath));
      const depPkg = JSON.parse(readFileSync(depPkgPath, "utf8"));
      if (!depPkg.name || !depPkg.version) {
        throw new Error(
          `Resolved package at ${depPkgPath} is missing name or version`,
        );
      }

      const depRef = buildNpmPurl(depPkg.name, depPkg.version);
      childRefs.add(depRef);

      if (!componentsByRef.has(depRef)) {
        const licenses = normalizeLicenses(depPkg);
        if (licenses.length === 0) {
          missingLicenses.push(`${depPkg.name}@${depPkg.version}`);
        }
        const component = {
          type: "library",
          "bom-ref": depRef,
          name: depPkg.name,
          version: depPkg.version,
          purl: depRef,
          licenses,
        };
        if (
          typeof depPkg.description === "string" &&
          depPkg.description.trim() !== ""
        ) {
          component.description = depPkg.description.trim();
        }
        componentsByRef.set(depRef, component);
      }

      const visitKey = `${depRef}::${depDir}`;
      if (!visitedDirs.has(visitKey)) {
        visitedDirs.add(visitKey);
        walk(depDir, depPkg, depRef);
      }
    }

    const existing = dependencyGraph.get(parentRef) ?? new Set();
    for (const ref of childRefs) {
      existing.add(ref);
    }
    dependencyGraph.set(parentRef, existing);
  }

  walk(rootDir, rootPkg, rootRef);

  if (checkLicenses && missingLicenses.length > 0) {
    const list = [...new Set(missingLicenses)].sort().join(", ");
    throw new Error(
      `Production dependencies missing a declared license: ${list}`,
    );
  }

  const components = [...componentsByRef.values()].sort((a, b) =>
    a["bom-ref"].localeCompare(b["bom-ref"]),
  );

  const dependencies = [...dependencyGraph.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([ref, dependsOn]) => ({
      ref,
      dependsOn: [...dependsOn].sort(),
    }));

  const rootComponent = {
    type: "library",
    "bom-ref": rootRef,
    name: rootPkg.name,
    version: rootPkg.version,
    purl: rootRef,
    licenses: normalizeLicenses(rootPkg),
  };
  if (
    typeof rootPkg.description === "string" &&
    rootPkg.description.trim() !== ""
  ) {
    rootComponent.description = rootPkg.description.trim();
  }

  return {
    bomFormat: BOM_FORMAT,
    specVersion: SPEC_VERSION,
    version: 1,
    metadata: {
      timestamp,
      component: rootComponent,
    },
    components,
    dependencies,
  };
}

/**
 * Validate a CycloneDX 1.5 SBOM object for required fields and license declarations.
 */
export function validateSbom(sbom) {
  const errors = [];
  if (!sbom || typeof sbom !== "object") {
    return ["SBOM must be a JSON object"];
  }
  if (sbom.bomFormat !== BOM_FORMAT) {
    errors.push(`bomFormat must be "${BOM_FORMAT}"`);
  }
  if (sbom.specVersion !== SPEC_VERSION) {
    errors.push(`specVersion must be "${SPEC_VERSION}"`);
  }
  if (typeof sbom.version !== "number" || sbom.version < 1) {
    errors.push("version must be a positive integer");
  }
  if (!sbom.metadata?.component?.name || !sbom.metadata?.component?.version) {
    errors.push("metadata.component must include name and version");
  }
  if (!Array.isArray(sbom.components)) {
    errors.push("components must be an array");
  } else {
    for (const comp of sbom.components) {
      if (!comp.name || !comp.version || !comp.purl) {
        errors.push(
          `component missing name, version, or purl: ${JSON.stringify(comp)}`,
        );
      }
      if (!Array.isArray(comp.licenses) || comp.licenses.length === 0) {
        errors.push(
          `component ${comp.name}@${comp.version} has no declared license`,
        );
      }
    }
  }
  if (!Array.isArray(sbom.dependencies)) {
    errors.push("dependencies must be an array");
  }
  return errors;
}

function runCli(argv) {
  let outPath;
  let stdout = false;
  let checkOnly = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out") {
      outPath = argv[i + 1];
      if (!outPath) {
        throw new Error("--out requires a file path");
      }
      i += 1;
    } else if (arg === "--stdout") {
      stdout = true;
    } else if (arg === "--check") {
      checkOnly = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  const sbom = generateSbom({ checkLicenses: true });
  const errors = validateSbom(sbom);
  if (errors.length > 0) {
    throw new Error(`SBOM validation failed:\n- ${errors.join("\n- ")}`);
  }

  if (stdout) {
    process.stdout.write(`${JSON.stringify(sbom, null, 2)}\n`);
    return;
  }

  if (outPath || !checkOnly) {
    const target = resolve(outPath ?? "sbom.cdx.json");
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify(sbom, null, 2)}\n`, "utf8");
    process.stderr.write(
      `Generated CycloneDX ${SPEC_VERSION} SBOM (${sbom.components.length} production components) -> ${target}\n`,
    );
  } else {
    process.stderr.write(
      `Verified CycloneDX ${SPEC_VERSION} SBOM (${sbom.components.length} production components, all licenses declared)\n`,
    );
  }
}

const isMain =
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  try {
    runCli(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Error: ${message}\n`);
    process.exit(1);
  }
}
