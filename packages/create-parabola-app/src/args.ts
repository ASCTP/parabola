import type {
  NetworkName,
  ScaffoldOptions,
  StoreKind,
  TemplateName,
} from "./types.js";

export const TEMPLATES: readonly TemplateName[] = ["backend", "next", "worker"];
export const STORES: readonly StoreKind[] = ["file", "postgres"];
export const NETWORKS: readonly NetworkName[] = ["testnet", "mainnet"];

export const DEFAULT_TEMPLATE: TemplateName = "backend";
export const DEFAULT_STORE: StoreKind = "file";
export const DEFAULT_NETWORK: NetworkName = "testnet";
export const DEFAULT_TARGET_DIR = "parabola-app";

export function parseTemplate(value: string): TemplateName {
  if (value === "backend" || value === "next" || value === "worker") {
    return value;
  }
  throw new Error(
    `Invalid template "${value}". Expected one of: ${TEMPLATES.join(", ")}`,
  );
}

export function parseStore(value: string): StoreKind {
  if (value === "file" || value === "postgres") {
    return value;
  }
  throw new Error(
    `Invalid store "${value}". Expected one of: ${STORES.join(", ")}`,
  );
}

export function parseNetwork(value: string): NetworkName {
  if (value === "testnet" || value === "mainnet") {
    return value;
  }
  throw new Error(
    `Invalid network "${value}". Expected one of: ${NETWORKS.join(", ")}`,
  );
}

export interface ParsedCliArgs {
  targetDir?: string;
  template?: TemplateName;
  store?: StoreKind;
  network?: NetworkName;
  force: boolean;
  help: boolean;
  yes: boolean;
}

const VALUE_FLAGS = new Set(["template", "store", "network", "dir", "target"]);
const BOOLEAN_FLAGS = new Set(["force", "help", "yes"]);
const SHORT_FLAGS: Record<string, string> = {
  h: "help",
  y: "yes",
  f: "force",
  t: "template",
  s: "store",
  n: "network",
  d: "dir",
};

function splitOption(raw: string): { name: string; inline?: string } {
  const equals = raw.indexOf("=");
  if (equals === -1) {
    return { name: raw };
  }
  return { name: raw.slice(0, equals), inline: raw.slice(equals + 1) };
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const parsed: ParsedCliArgs = {
    force: false,
    help: false,
    yes: false,
  };
  const positionals: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg === "-h" || arg === "--help") {
      parsed.help = true;
      continue;
    }
    if (arg === "-y" || arg === "--yes") {
      parsed.yes = true;
      continue;
    }
    if (arg === "-f" || arg === "--force") {
      parsed.force = true;
      continue;
    }
    if (!arg.startsWith("-") || arg === "-") {
      positionals.push(arg);
      continue;
    }

    const rawName = arg.startsWith("--") ? arg.slice(2) : arg.slice(1);
    if (rawName === "") {
      throw new Error("Invalid empty option");
    }
    const { name: rawKey, inline } = splitOption(rawName);
    const name = arg.startsWith("--")
      ? rawKey
      : (SHORT_FLAGS[rawKey] ?? rawKey);

    if (BOOLEAN_FLAGS.has(name)) {
      if (inline !== undefined) {
        throw new Error(`Option --${name} does not take a value`);
      }
      if (name === "force") parsed.force = true;
      if (name === "help") parsed.help = true;
      if (name === "yes") parsed.yes = true;
      continue;
    }

    if (!VALUE_FLAGS.has(name)) {
      throw new Error(`Unknown option: --${name}`);
    }

    const value =
      inline ??
      (() => {
        const next = argv[index + 1];
        if (next === undefined || next.startsWith("-")) {
          throw new Error(`Option --${name} requires a value`);
        }
        index += 1;
        return next;
      })();
    if (value.trim() === "") {
      throw new Error(`Option --${name} requires a value`);
    }

    if (name === "template") parsed.template = parseTemplate(value);
    if (name === "store") parsed.store = parseStore(value);
    if (name === "network") parsed.network = parseNetwork(value);
    if (name === "dir" || name === "target") {
      if (parsed.targetDir !== undefined) {
        throw new Error("Target directory was specified more than once");
      }
      parsed.targetDir = value;
    }
  }

  if (positionals.length > 1) {
    throw new Error(`Unexpected argument: ${positionals[1]}`);
  }
  const positional = positionals[0];
  if (positional !== undefined) {
    if (parsed.targetDir !== undefined) {
      throw new Error(
        "Specify the target directory either positionally or with --dir, not both",
      );
    }
    parsed.targetDir = positional;
  }

  return parsed;
}

export interface ResolvedOptions extends ScaffoldOptions {
  force: boolean;
}

export function resolveOptions(
  parsed: ParsedCliArgs,
  answers: {
    template?: TemplateName;
    store?: StoreKind;
    network?: NetworkName;
  } = {},
): ResolvedOptions {
  const targetDir = parsed.targetDir ?? DEFAULT_TARGET_DIR;
  const template = parsed.template ?? answers.template ?? DEFAULT_TEMPLATE;
  const store = parsed.store ?? answers.store ?? DEFAULT_STORE;
  const network = parsed.network ?? answers.network ?? DEFAULT_NETWORK;
  return {
    targetDir,
    template,
    store,
    network,
    force: parsed.force,
  };
}
