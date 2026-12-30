import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Network } from "./types.js";

export const DEFAULT_CONFIG_FILES = [
  "parabola.config.json",
  ".parabolarc.json",
] as const;

export type ConfigValueSource =
  | "default"
  | "config"
  | `profile:${string}`
  | "env"
  | "flag";

export interface ParabolaProfileConfig {
  network?: Network;
  store?: {
    dir?: string;
    cursorDir?: string;
    host?: string;
    port?: number;
    token?: string;
  };
  api?: {
    host?: string;
    port?: number;
    token?: string;
  };
  rpc?: {
    arc?: string;
    stellar?: string;
  };
  sync?: {
    arcStartBlock?: string;
    arcConfirmations?: number;
    arcReorgWindow?: string;
    stellarStartLedger?: number;
    intervalMs?: number;
    arcBurns?: boolean;
    arcMints?: boolean;
    stellarBurns?: boolean;
    stellarMints?: boolean;
  };
}

export interface ParabolaConfigFile extends ParabolaProfileConfig {
  profiles?: Record<string, ParabolaProfileConfig>;
}

export interface ResolvedCliConfig {
  configPath?: string;
  profile?: string;
  network: Network;
  store: {
    dir: string;
    cursorDir: string;
    host: string;
    port: number;
    token?: string;
  };
  api: {
    host: string;
    port: number;
    token?: string;
  };
  rpc: {
    arc?: string;
    stellar?: string;
  };
  sync: {
    arcStartBlock?: string;
    arcConfirmations: number;
    arcReorgWindow?: string;
    stellarStartLedger?: number;
    intervalMs: number;
    arcBurns: boolean;
    arcMints: boolean;
    stellarBurns: boolean;
    stellarMints: boolean;
  };
  sources: Record<string, ConfigValueSource>;
}

export class ConfigValidationError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(`Invalid configuration at "${path}": ${message}`);
    this.name = new.target.name;
    this.path = path;
  }
}

const ENV_REF_PATTERN = /^\$\{([A-Z0-9_]+)\}$/;
const ENV_INLINE_PATTERN = /\$\{([A-Z0-9_]+)\}/g;
const SECRET_KEY_PATTERN = /(token|secret|password|apikey|privatekey)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expandStringValue(
  raw: string,
  path: string,
  env: Record<string, string | undefined>,
  isSecret: boolean,
): string {
  if (isSecret && !ENV_REF_PATTERN.test(raw.trim())) {
    throw new ConfigValidationError(
      path,
      'literal secret values are not allowed; use an environment variable reference like "${PARABOLA_API_TOKEN}"',
    );
  }
  return raw.replace(ENV_INLINE_PATTERN, (_match, varName: string) => {
    const resolved = env[varName];
    if (resolved === undefined || resolved === "") {
      throw new ConfigValidationError(
        path,
        `referenced environment variable "${varName}" is not set`,
      );
    }
    return resolved;
  });
}

function validateString(
  value: unknown,
  path: string,
  env: Record<string, string | undefined>,
  isSecret = false,
): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ConfigValidationError(path, "must be a non-empty string");
  }
  return expandStringValue(value, path, env, isSecret);
}

function validateNonNegInt(
  value: unknown,
  path: string,
  env: Record<string, string | undefined>,
): number {
  let candidate = value;
  if (typeof value === "string") {
    const expanded = expandStringValue(value, path, env, false);
    candidate = Number(expanded);
  }
  if (
    typeof candidate !== "number" ||
    !Number.isInteger(candidate) ||
    candidate < 0
  ) {
    throw new ConfigValidationError(path, "must be a non-negative integer");
  }
  return candidate;
}

function validateBoolean(
  value: unknown,
  path: string,
  env: Record<string, string | undefined>,
): boolean {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    const expanded = expandStringValue(value, path, env, false);
    if (expanded === "true") return true;
    if (expanded === "false") return false;
  }
  throw new ConfigValidationError(path, "must be a boolean");
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  prefix: string,
): void {
  const set = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!set.has(key)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (SECRET_KEY_PATTERN.test(key)) {
        throw new ConfigValidationError(path, `unknown secret field "${key}"`);
      }
      throw new ConfigValidationError(path, `unknown field "${key}"`);
    }
  }
}

interface SectionSchema {
  strings?: readonly string[];
  secrets?: readonly string[];
  ints?: readonly string[];
  booleans?: readonly string[];
}

const SECTION_SCHEMAS: Record<string, SectionSchema> = {
  store: {
    strings: ["dir", "cursorDir", "host"],
    secrets: ["token"],
    ints: ["port"],
  },
  api: {
    strings: ["host"],
    secrets: ["token"],
    ints: ["port"],
  },
  rpc: {
    strings: ["arc", "stellar"],
  },
  sync: {
    strings: ["arcStartBlock", "arcReorgWindow"],
    ints: ["arcConfirmations", "stellarStartLedger", "intervalMs"],
    booleans: ["arcBurns", "arcMints", "stellarBurns", "stellarMints"],
  },
};

function validateSection(
  raw: unknown,
  schema: SectionSchema,
  prefix: string,
  env: Record<string, string | undefined>,
): Record<string, unknown> {
  if (!isRecord(raw)) {
    throw new ConfigValidationError(prefix, "must be an object");
  }
  const allowed = [
    ...(schema.strings ?? []),
    ...(schema.secrets ?? []),
    ...(schema.ints ?? []),
    ...(schema.booleans ?? []),
  ];
  assertAllowedKeys(raw, allowed, prefix);

  const out: Record<string, unknown> = {};
  for (const key of schema.strings ?? []) {
    if (raw[key] !== undefined) {
      out[key] = validateString(String(raw[key]), `${prefix}.${key}`, env);
    }
  }
  for (const key of schema.secrets ?? []) {
    if (raw[key] !== undefined) {
      out[key] = validateString(raw[key], `${prefix}.${key}`, env, true);
    }
  }
  for (const key of schema.ints ?? []) {
    if (raw[key] !== undefined) {
      out[key] = validateNonNegInt(raw[key], `${prefix}.${key}`, env);
    }
  }
  for (const key of schema.booleans ?? []) {
    if (raw[key] !== undefined) {
      out[key] = validateBoolean(raw[key], `${prefix}.${key}`, env);
    }
  }
  return out;
}

function validateProfileSection(
  raw: unknown,
  prefix: string,
  env: Record<string, string | undefined>,
  allowProfilesKey: boolean,
): ParabolaProfileConfig {
  if (!isRecord(raw)) {
    throw new ConfigValidationError(prefix || "$", "must be a JSON object");
  }
  const allowedTop = allowProfilesKey
    ? ["network", "store", "api", "rpc", "sync", "profiles"]
    : ["network", "store", "api", "rpc", "sync"];
  assertAllowedKeys(raw, allowedTop, prefix);

  const p = (key: string) => (prefix ? `${prefix}.${key}` : key);
  const out: ParabolaProfileConfig = {};

  if (raw.network !== undefined) {
    const net = validateString(raw.network, p("network"), env);
    if (net !== "mainnet" && net !== "testnet") {
      throw new ConfigValidationError(
        p("network"),
        'must be "mainnet" or "testnet"',
      );
    }
    out.network = net;
  }

  for (const [sectionName, schema] of Object.entries(SECTION_SCHEMAS)) {
    if (raw[sectionName] !== undefined) {
      (out as Record<string, unknown>)[sectionName] = validateSection(
        raw[sectionName],
        schema,
        p(sectionName),
        env,
      );
    }
  }

  return out;
}

export function discoverConfigFile(
  cwd: string = process.cwd(),
): string | undefined {
  for (const name of DEFAULT_CONFIG_FILES) {
    const candidate = join(cwd, name);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export async function loadCliConfig(
  options: {
    configPath?: string;
    profile?: string;
    cwd?: string;
    env?: Record<string, string | undefined>;
  } = {},
): Promise<ResolvedCliConfig> {
  const env = options.env ?? process.env;
  const profile = options.profile ?? env.PARABOLA_PROFILE;
  const resolvedPath =
    options.configPath ?? discoverConfigFile(options.cwd ?? process.cwd());

  const resolved: ResolvedCliConfig = {
    ...(resolvedPath ? { configPath: resolvedPath } : {}),
    ...(profile ? { profile } : {}),
    network: "mainnet",
    store: {
      dir: ".parabola/transfers",
      cursorDir: ".parabola/cursors",
      host: "127.0.0.1",
      port: 8788,
    },
    api: {
      host: "127.0.0.1",
      port: 8787,
    },
    rpc: {},
    sync: {
      arcConfirmations: 12,
      intervalMs: 15_000,
      arcBurns: true,
      arcMints: true,
      stellarBurns: true,
      stellarMints: true,
    },
    sources: {
      network: "default",
      "store.dir": "default",
      "store.cursorDir": "default",
      "store.host": "default",
      "store.port": "default",
      "api.host": "default",
      "api.port": "default",
      "sync.arcConfirmations": "default",
      "sync.intervalMs": "default",
      "sync.arcBurns": "default",
      "sync.arcMints": "default",
      "sync.stellarBurns": "default",
      "sync.stellarMints": "default",
    },
  };

  const applyLayer = (
    layer: ParabolaProfileConfig,
    source: ConfigValueSource,
  ) => {
    if (layer.network !== undefined) {
      resolved.network = layer.network;
      resolved.sources.network = source;
    }
    if (layer.store) {
      for (const [k, v] of Object.entries(layer.store)) {
        if (v !== undefined) {
          (resolved.store as Record<string, unknown>)[k] = v;
          resolved.sources[`store.${k}`] = source;
        }
      }
    }
    if (layer.api) {
      for (const [k, v] of Object.entries(layer.api)) {
        if (v !== undefined) {
          (resolved.api as Record<string, unknown>)[k] = v;
          resolved.sources[`api.${k}`] = source;
        }
      }
    }
    if (layer.rpc) {
      for (const [k, v] of Object.entries(layer.rpc)) {
        if (v !== undefined) {
          (resolved.rpc as Record<string, unknown>)[k] = v;
          resolved.sources[`rpc.${k}`] = source;
        }
      }
    }
    if (layer.sync) {
      for (const [k, v] of Object.entries(layer.sync)) {
        if (v !== undefined) {
          (resolved.sync as Record<string, unknown>)[k] = v;
          resolved.sources[`sync.${k}`] = source;
        }
      }
    }
  };

  if (resolvedPath) {
    let rawJson: unknown;
    try {
      const content = await readFile(resolvedPath, "utf8");
      rawJson = JSON.parse(content);
    } catch (err) {
      throw new ConfigValidationError(
        resolvedPath,
        err instanceof Error ? err.message : String(err),
      );
    }

    const rootLayer = validateProfileSection(rawJson, "", env, true);
    applyLayer(rootLayer, "config");

    const rawProfiles = (rawJson as Record<string, unknown>).profiles;
    if (rawProfiles !== undefined) {
      if (!isRecord(rawProfiles)) {
        throw new ConfigValidationError("profiles", "must be an object");
      }
      if (profile) {
        if (!(profile in rawProfiles)) {
          throw new ConfigValidationError(
            `profiles.${profile}`,
            `profile "${profile}" is not defined in ${resolvedPath}`,
          );
        }
        const profileLayer = validateProfileSection(
          rawProfiles[profile],
          `profiles.${profile}`,
          env,
          false,
        );
        applyLayer(profileLayer, `profile:${profile}`);
      }
    } else if (profile) {
      throw new ConfigValidationError(
        `profiles.${profile}`,
        `profile "${profile}" is not defined in ${resolvedPath}`,
      );
    }
  } else if (profile) {
    throw new ConfigValidationError(
      `profiles.${profile}`,
      `profile "${profile}" requested but no configuration file was found`,
    );
  }

  if (env.PARABOLA_API_TOKEN && resolved.api.token === undefined) {
    resolved.api.token = env.PARABOLA_API_TOKEN;
    resolved.sources["api.token"] = "env";
  }
  if (env.PARABOLA_STORE_TOKEN && resolved.store.token === undefined) {
    resolved.store.token = env.PARABOLA_STORE_TOKEN;
    resolved.sources["store.token"] = "env";
  }

  return resolved;
}

export function maskResolvedConfig(
  config: ResolvedCliConfig,
): ResolvedCliConfig {
  return {
    ...config,
    store: {
      ...config.store,
      ...(config.store.token !== undefined ? { token: "***" } : {}),
    },
    api: {
      ...config.api,
      ...(config.api.token !== undefined ? { token: "***" } : {}),
    },
    rpc: { ...config.rpc },
    sync: { ...config.sync },
    sources: { ...config.sources },
  };
}
