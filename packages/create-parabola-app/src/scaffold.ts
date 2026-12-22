import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type {
  GeneratedFile,
  ScaffoldOptions,
  ScaffoldResult,
  TemplateName,
} from "./types.js";
import { parseNetwork, parseStore, parseTemplate } from "./args.js";
import { renderBackendTemplate } from "./templates/backend.js";
import { renderNextTemplate } from "./templates/next.js";
import { renderWorkerTemplate } from "./templates/worker.js";

export function renderTemplate(options: ScaffoldOptions): GeneratedFile[] {
  const template: TemplateName = parseTemplate(options.template);
  parseStore(options.store);
  parseNetwork(options.network);
  const files =
    template === "backend"
      ? renderBackendTemplate(options)
      : template === "next"
        ? renderNextTemplate(options)
        : renderWorkerTemplate(options);
  return Object.entries(files)
    .map(([path, contents]) => ({ path, contents }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

async function isExistingDirectory(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isDirectory();
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "ENOENT"
    ) {
      return false;
    }
    throw error;
  }
}

function safeDestination(targetDir: string, filePath: string): string {
  const destination = resolve(targetDir, filePath);
  const rel = relative(targetDir, destination);
  if (
    rel === "" ||
    rel.startsWith("..") ||
    isAbsolute(rel) ||
    rel.split(/[\\/]/).includes("..")
  ) {
    throw new Error(`Refusing to write outside target directory: ${filePath}`);
  }
  return destination;
}

export async function createParabolaApp(
  options: ScaffoldOptions,
): Promise<ScaffoldResult> {
  const targetDir = resolve(options.targetDir);
  const exists = await isExistingDirectory(targetDir);
  if (exists && !options.force) {
    const entries = await readdir(targetDir);
    if (entries.length > 0) {
      throw new Error(
        `Target directory is not empty: ${options.targetDir}. Use --force to overwrite generated files.`,
      );
    }
  }
  const files = renderTemplate(options);
  await mkdir(targetDir, { recursive: true });
  for (const file of files) {
    safeDestination(targetDir, file.path);
  }
  for (const file of files) {
    const destination = safeDestination(targetDir, file.path);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, file.contents, "utf8");
  }
  return {
    targetDir,
    template: options.template,
    store: options.store,
    network: options.network,
    files: files.map((file) => file.path),
  };
}
