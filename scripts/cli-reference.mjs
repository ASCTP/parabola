// Writes the CLI reference page for the docs site from the command definitions in
// src/cli-commands.ts, the same source the CLI's parser and help read.
// Usage: node scripts/cli-reference.mjs <output.md>

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "tsup";

const output = process.argv[2];
if (!output) {
  throw new Error("Usage: node scripts/cli-reference.mjs <output.md>");
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(tmpdir(), "parabola-cli-reference-"));
try {
  await build({
    config: false,
    entry: { reference: join(root, "src/cli-reference.ts") },
    outDir,
    format: ["esm"],
    platform: "node",
    bundle: true,
    dts: false,
    silent: true,
    sourcemap: false,
    splitting: false,
  });
  const { renderCliReferenceMarkdown } = await import(
    pathToFileURL(join(outDir, "reference.js")).href
  );
  const page = `---\ntitle: "CLI reference"\noutline: [2, 3]\n---\n\n${renderCliReferenceMarkdown()}`;
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, page);
} finally {
  rmSync(outDir, { recursive: true, force: true });
}
