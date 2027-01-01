import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, constants } from "node:zlib";
import { build } from "tsup";

const packageJson = JSON.parse(readFileSync("package.json", "utf8"));
const budgets = JSON.parse(readFileSync("bundle-budgets.json", "utf8"));
const entrypoints = [
  { name: "root", source: "src/index.ts", subpath: "." },
  {
    name: "execution",
    source: "src/execution/index.ts",
    subpath: "./execution",
  },
  { name: "indexer", source: "src/indexer/index.ts", subpath: "./indexer" },
  { name: "runtime", source: "src/runtime.ts", subpath: "./runtime" },
  { name: "api", source: "src/api.ts", subpath: "./api" },
  {
    name: "api-client",
    source: "src/api-client.ts",
    subpath: "./api-client",
  },
  {
    name: "observability",
    source: "src/observability.ts",
    subpath: "./observability",
  },
  { name: "otel", source: "src/otel.ts", subpath: "./otel" },
  {
    name: "conformance",
    source: "src/conformance/index.ts",
    subpath: "./conformance",
  },
  {
    name: "providers",
    source: "src/providers/index.ts",
    subpath: "./providers",
  },
  { name: "webhooks", source: "src/webhooks/index.ts", subpath: "./webhooks" },
  { name: "redis", source: "src/redis/index.ts", subpath: "./redis" },
  {
    name: "dynamodb",
    source: "src/dynamodb/index.ts",
    subpath: "./dynamodb",
  },
  {
    name: "postgres",
    source: "src/postgres/index.ts",
    subpath: "./postgres",
  },
  { name: "cli", source: "src/cli-entry.ts", subpath: "bin.parabola" },
];

const exportSubpaths = Object.keys(packageJson.exports).sort();
const expectedSubpaths = entrypoints
  .filter((entry) => entry.subpath.startsWith("."))
  .map((entry) => entry.subpath)
  .sort();

if (JSON.stringify(exportSubpaths) !== JSON.stringify(expectedSubpaths)) {
  throw new Error(
    `Bundle audit entry points do not match package exports. Exports: ${exportSubpaths.join(", ")}; audited: ${expectedSubpaths.join(", ")}`,
  );
}

if (
  JSON.stringify(packageJson.sideEffects) !==
  JSON.stringify(["./dist/cli-entry.js"])
) {
  throw new Error(
    'package.json sideEffects must mark only "./dist/cli-entry.js" as side-effectful.',
  );
}

const temporaryDirectory = mkdtempSync(join(tmpdir(), "parabola-bundles-"));
const results = [];
const buildOptions = {
  bundle: true,
  dts: false,
  format: ["esm"],
  minify: true,
  noExternal: [/.*/],
  splitting: false,
  sourcemap: false,
  target: "es2022",
};

try {
  for (const entrypoint of entrypoints) {
    const outputDirectory = join(temporaryDirectory, entrypoint.name);
    mkdirSync(outputDirectory, { recursive: true });

    await build({
      ...buildOptions,
      entry: { bundle: entrypoint.source },
      outDir: outputDirectory,
      platform: "node",
    });

    const outputFile = join(outputDirectory, "bundle.js");
    if (!existsSync(outputFile)) {
      throw new Error(`Expected bundle output was not created: ${outputFile}`);
    }

    const compressedBytes = brotliCompressSync(readFileSync(outputFile), {
      params: { [constants.BROTLI_PARAM_QUALITY]: 5 },
    }).byteLength;
    const budget = budgets[entrypoint.name];

    if (typeof budget !== "number") {
      throw new Error(
        `Missing Brotli budget for entry point "${entrypoint.name}".`,
      );
    }

    results.push({
      name: entrypoint.name,
      subpath: entrypoint.subpath,
      compressedBytes,
      budget,
      passed: compressedBytes <= budget,
    });
  }

  const browserOutputDirectory = join(temporaryDirectory, "browser");
  await build({
    ...buildOptions,
    entry: { browser: "src/index.ts" },
    outDir: browserOutputDirectory,
    platform: "browser",
  });

  const browserBundle = join(browserOutputDirectory, "browser.js");
  if (!existsSync(browserBundle)) {
    throw new Error("Browser smoke bundle was not emitted.");
  }

  const nodeBuiltins = builtinModules
    .map((name) => name.replace(/^node:/, ""))
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const nodeImport = new RegExp(
    `(?:require\\(|from\\s*|import\\()\\s*["'](?:node:)?(?:${nodeBuiltins.join("|")})(?:/[^"']*)?["']`,
  );
  const nodeMatch = readFileSync(browserBundle, "utf8").match(nodeImport);
  if (nodeMatch) {
    throw new Error(
      `Browser smoke bundle imports a Node built-in: ${nodeMatch[0]}`,
    );
  }
} finally {
  rmSync(temporaryDirectory, { recursive: true, force: true });
}

const formatKiB = (bytes) => `${(bytes / 1024).toFixed(1)} KiB`;
const rows = results.map((result) => {
  const status = result.passed ? "PASS" : "FAIL";
  return `| ${result.subpath} | ${formatKiB(result.compressedBytes)} | ${formatKiB(result.budget)} | ${status} |`;
});
const report = [
  "## Bundle size audit",
  "",
  "| Entry point | Brotli size | Budget | Result |",
  "| --- | ---: | ---: | --- |",
  ...rows,
  "",
  "Browser smoke bundle: passed (root entry point, browser platform, dependencies bundled).",
].join("\n");

console.log(report);
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
}

const failures = results.filter((result) => !result.passed);
if (failures.length > 0) {
  throw new Error(
    `Bundle budgets exceeded: ${failures.map((result) => result.subpath).join(", ")}`,
  );
}
