#!/usr/bin/env node
// Packs @asctp/parabola into a tarball, installs it into an isolated temp
// consumer directory, and runs scripts/runtime-smoke.mjs against the packed
// tarball under Node.js, Bun, or Deno.
//
// Usage: node scripts/pack-and-smoke.mjs [--runtime node|bun|deno]

import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");

function parseRuntime(argv) {
  const index = argv.indexOf("--runtime");
  const runtime = index !== -1 && argv[index + 1] ? argv[index + 1] : "node";
  if (runtime !== "node" && runtime !== "bun" && runtime !== "deno") {
    console.error(
      "Usage: node scripts/pack-and-smoke.mjs [--runtime node|bun|deno]",
    );
    process.exit(2);
  }
  return runtime;
}

function runCommand(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`${command} exited with status ${result.status ?? 1}`);
  }
}

const runtime = parseRuntime(process.argv.slice(2));
if (!existsSync(join(ROOT, "dist", "index.js"))) {
  console.error(
    "dist/index.js not found. Run `pnpm build` before running smoke:runtime.",
  );
  process.exit(1);
}

const stagingDir = mkdtempSync(join(tmpdir(), "parabola-pack-smoke-"));
const packDir = join(stagingDir, "pack");
const consumerDir = join(stagingDir, "consumer");

try {
  mkdirSync(packDir, { recursive: true });
  mkdirSync(consumerDir, { recursive: true });

  execFileSync("npm", ["pack", "--pack-destination", packDir], {
    cwd: ROOT,
    stdio: "inherit",
    shell: process.platform === "win32",
  });

  const tarballName = readdirSync(packDir).find((name) =>
    name.endsWith(".tgz"),
  );
  if (!tarballName) {
    throw new Error("npm pack did not produce a .tgz tarball");
  }
  const tarballPath = join(packDir, tarballName);

  writeFileSync(
    join(consumerDir, "package.json"),
    JSON.stringify(
      {
        name: "parabola-runtime-smoke-consumer",
        private: true,
        type: "module",
      },
      null,
      2,
    ),
    "utf8",
  );

  // Install the packed tarball so imports resolve through package.json#exports.
  if (runtime === "bun") {
    runCommand("bun", ["add", tarballPath], consumerDir);
  } else {
    runCommand(
      "npm",
      ["install", "--no-audit", "--no-fund", tarballPath],
      consumerDir,
    );
  }

  const smokeTarget = join(consumerDir, "runtime-smoke.mjs");
  copyFileSync(join(ROOT, "scripts", "runtime-smoke.mjs"), smokeTarget);

  if (runtime === "node") {
    runCommand("node", [smokeTarget], consumerDir);
  } else if (runtime === "bun") {
    runCommand("bun", [smokeTarget], consumerDir);
  } else {
    runCommand(
      "deno",
      [
        "run",
        "--allow-read",
        "--allow-write",
        "--allow-net",
        "--allow-env",
        "--node-modules-dir=manual",
        smokeTarget,
      ],
      consumerDir,
    );
  }
} finally {
  rmSync(stagingDir, { recursive: true, force: true });
}
