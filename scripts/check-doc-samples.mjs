import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/**
 * Extract fenced `ts` / `typescript` code blocks from a markdown document.
 * Blocks annotated with `ignore` or `partial` in their fence info string are
 * marked `skipped: true`.
 */
export function extractTsBlocks(markdown, filePath = "doc.md") {
  const lines = markdown.split(/\r?\n/);
  const blocks = [];
  let inBlock = false;
  let startLine = 0;
  let info = "";
  let buffer = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (!inBlock) {
      const open = /^```(ts|typescript)(?:\s+(.*))?$/.exec(line.trim());
      if (open) {
        inBlock = true;
        startLine = i + 2; // 1-based line number of first code line
        info = (open[2] ?? "").trim();
        buffer = [];
      }
    } else if (/^```\s*$/.test(line.trim())) {
      const skipped = /\b(ignore|partial)\b/i.test(info);
      blocks.push({
        file: filePath,
        startLine,
        info,
        skipped,
        code: buffer.join("\n"),
      });
      inBlock = false;
    } else {
      buffer.push(line);
    }
  }

  return blocks;
}

/**
 * Typecheck extracted TypeScript code blocks against the repository's strict
 * TypeScript compiler settings and `@asctp/parabola` type definitions.
 */
export function typecheckDocBlocks(blocks, options = {}) {
  const rootDir = resolve(options.rootDir ?? process.cwd());
  const workDir = mkdtempSync(join(tmpdir(), "parabola-doc-samples-"));

  try {
    const fileMap = new Map();
    const rootNames = [];
    let checked = 0;
    let skipped = 0;

    for (let i = 0; i < blocks.length; i += 1) {
      const block = blocks[i];
      if (block.skipped) {
        skipped += 1;
        continue;
      }
      checked += 1;
      const samplePath = join(workDir, `sample_${i}.ts`);
      // Wrap in an empty export if needed so each block is an isolated module
      const hasImportOrExport = /\b(import|export)\b/.test(block.code);
      const source = hasImportOrExport
        ? block.code
        : `${block.code}\nexport {};\n`;
      writeFileSync(samplePath, source, "utf8");
      rootNames.push(samplePath);
      fileMap.set(resolve(samplePath), block);
    }

    if (rootNames.length === 0) {
      return { checked: 0, skipped, diagnostics: [] };
    }

    const compilerOptions = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      baseUrl: rootDir,
      paths: {
        "@asctp/parabola": ["src/index.ts"],
        "@asctp/parabola/execution": ["src/execution/index.ts"],
        "@asctp/parabola/indexer": ["src/indexer/index.ts"],
        "@asctp/parabola/runtime": ["src/runtime.ts"],
        "@asctp/parabola/api": ["src/api.ts"],
        "@asctp/parabola/observability": ["src/observability.ts"],
        "@asctp/parabola/conformance": ["src/conformance/index.ts"],
        "@asctp/parabola/providers": ["src/providers/index.ts"],
        "@asctp/parabola/webhooks": ["src/webhooks/index.ts"],
      },
    };

    const program = ts.createProgram(rootNames, compilerOptions);
    const rawDiagnostics = ts.getPreEmitDiagnostics(program);
    const diagnostics = [];

    for (const diag of rawDiagnostics) {
      if (!diag.file) {
        continue;
      }
      const block = fileMap.get(resolve(diag.file.fileName));
      if (!block) {
        continue;
      }
      const pos =
        diag.start !== undefined
          ? diag.file.getLineAndCharacterOfPosition(diag.start)
          : { line: 0, character: 0 };
      diagnostics.push({
        file: block.file,
        line: block.startLine + pos.line,
        message: ts.flattenDiagnosticMessageText(diag.messageText, "\n"),
      });
    }

    return { checked, skipped, diagnostics };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

const isMain =
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const args = process.argv.slice(2);
  const files =
    args.length > 0
      ? args
      : ["README.md", "INTEGRATION.md"].filter((f) => existsSync(resolve(f)));

  const allBlocks = [];
  for (const file of files) {
    const content = readFileSync(resolve(file), "utf8");
    allBlocks.push(...extractTsBlocks(content, file));
  }

  const result = typecheckDocBlocks(allBlocks);
  if (result.diagnostics.length > 0) {
    for (const d of result.diagnostics) {
      process.stderr.write(`${d.file}:${d.line}: ${d.message}\n`);
    }
    process.exit(1);
  }
  process.stdout.write(
    `Typechecked ${result.checked} doc sample(s) (${result.skipped} skipped) with 0 errors.\n`,
  );
}
