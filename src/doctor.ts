import { randomUUID } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { privateKeyToAccount } from "viem/accounts";
import {
  ARC_DOMAIN,
  STELLAR_DOMAIN,
  arcConfig,
  stellarConfig,
} from "./constants.js";
import { irisBaseUrl } from "./iris/poll.js";
import type { Network } from "./types.js";
import { parseUsdcAmount } from "./utils/encoding.js";

export type DoctorStatus = "pass" | "warn" | "fail";

export interface DoctorCheckResult {
  id: string;
  status: DoctorStatus;
  summary: string;
  hint?: string;
  durationMs: number;
}

export interface DoctorReport {
  ok: boolean;
  status: DoctorStatus;
  exitCode: 0 | 1 | 2;
  network: Network;
  checks: DoctorCheckResult[];
}

export interface DoctorOptions {
  network?: Network;
  configPath?: string;
  storeDir?: string;
  storeUrl?: string;
  storeToken?: string;
  arcRpcUrl?: string;
  stellarRpcUrl?: string;
  stellarHorizonUrl?: string;
  irisUrl?: string;
  apiHost?: string;
  apiPort?: number;
  storeHost?: string;
  storePort?: number;
  timeoutMs?: number;
  minArcUsdc?: string;
  minStellarXlm?: string;
  minStellarUsdc?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
  checkPortFree?: (
    host: string,
    port: number,
    timeoutMs: number,
  ) => Promise<boolean>;
}

interface DoctorConfigFile {
  network?: unknown;
  storeDir?: unknown;
  storeUrl?: unknown;
  arcRpcUrl?: unknown;
  stellarRpcUrl?: unknown;
  stellarHorizonUrl?: unknown;
  irisUrl?: unknown;
  apiHost?: unknown;
  apiPort?: unknown;
  storeHost?: unknown;
  storePort?: unknown;
  timeoutMs?: unknown;
  minArcUsdc?: unknown;
  minStellarXlm?: unknown;
  minStellarUsdc?: unknown;
}

interface ResolvedDoctorConfig {
  network: Network;
  storeDir: string;
  storeUrl?: string;
  storeToken?: string;
  arcRpcUrl: string;
  stellarRpcUrl: string;
  stellarHorizonUrl: string;
  irisUrl: string;
  apiHost: string;
  apiPort: number;
  storeHost: string;
  storePort: number;
  timeoutMs: number;
  minArcUsdc: string;
  minStellarXlm: string;
  minStellarUsdc: string;
}

const DEFAULT_STORE_DIR = ".parabola/transfers";
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_API_PORT = 8787;
const DEFAULT_STORE_PORT = 8788;
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MIN_ARC_USDC = "1";
const DEFAULT_MIN_STELLAR_XLM = "2";
const DEFAULT_MIN_STELLAR_USDC = "1";

export const SUPPORTED_STORE_SCHEMA_VERSION = 1;

const KNOWN_CONFIG_KEYS = new Set([
  "network",
  "storeDir",
  "storeUrl",
  "arcRpcUrl",
  "stellarRpcUrl",
  "stellarHorizonUrl",
  "irisUrl",
  "apiHost",
  "apiPort",
  "storeHost",
  "storePort",
  "timeoutMs",
  "minArcUsdc",
  "minStellarXlm",
  "minStellarUsdc",
]);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function collectSecrets(
  env: NodeJS.ProcessEnv,
  options: DoctorOptions,
): string[] {
  const candidates = [
    env.ARC_PRIVATE_KEY,
    env.STELLAR_SECRET_KEY,
    env.PARABOLA_API_TOKEN,
    env.PARABOLA_STORE_TOKEN,
    options.storeToken,
  ];
  const secrets: string[] = [];
  for (const value of candidates) {
    if (typeof value === "string" && value.trim().length > 0) {
      secrets.push(value);
      const trimmed = value.trim();
      if (trimmed !== value) {
        secrets.push(trimmed);
      }
    }
  }
  return secrets;
}

function redactSecrets(text: string, secrets: string[]): string {
  let result = text;
  for (const secret of secrets) {
    if (secret.length > 0 && result.includes(secret)) {
      result = result.split(secret).join("[REDACTED]");
    }
  }
  return result;
}

function sanitizeUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
    }
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return raw;
  }
}

function ensureTrailingSlash(url: string): string {
  return url.endsWith("/") ? url : `${url}/`;
}

function validateHttpUrl(value: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Invalid ${label} URL: ${value}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label} must use http or https protocol`);
  }
  return value;
}

function validatePort(value: unknown, label: string): number {
  const num = typeof value === "string" ? Number(value) : value;
  if (
    typeof num !== "number" ||
    !Number.isInteger(num) ||
    num < 1 ||
    num > 65_535
  ) {
    throw new Error(`${label} must be an integer between 1 and 65535`);
  }
  return num;
}

function validateTimeout(value: unknown): number {
  const num = typeof value === "string" ? Number(value) : value;
  if (typeof num !== "number" || !Number.isInteger(num) || num <= 0) {
    throw new Error("timeoutMs must be a positive integer");
  }
  return num;
}

function validateDecimalAmount(
  value: unknown,
  decimals: number,
  label: string,
): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} must be a decimal string`);
  }
  const trimmed = value.trim();
  if (trimmed === "0" || /^0\.0+$/.test(trimmed)) {
    return trimmed;
  }
  parseUsdcAmount(trimmed, decimals);
  return trimmed;
}

function parseAmountOrZero(amount: string, decimals: number): bigint {
  const trimmed = amount.trim();
  if (trimmed === "0" || /^0\.0+$/.test(trimmed)) {
    return 0n;
  }
  return parseUsdcAmount(trimmed, decimals);
}

function formatScaled(raw: bigint, decimals: number): string {
  const divisor = 10n ** BigInt(decimals);
  const whole = raw / divisor;
  const frac = (raw % divisor)
    .toString()
    .padStart(decimals, "0")
    .replace(/0+$/, "");
  return frac.length > 0 ? `${whole}.${frac}` : whole.toString();
}

async function fetchWithTimeout(
  fetchImpl: typeof globalThis.fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`Timed out after ${timeoutMs}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function defaultCheckPortFree(
  host: string,
  port: number,
  timeoutMs: number,
): Promise<boolean> {
  return await new Promise<boolean>((resolve, reject) => {
    const server = createServer();
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      server.close();
      reject(new Error(`Timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const finish = (cb: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      cb();
    };

    server.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        finish(() => resolve(false));
        return;
      }
      finish(() => reject(err));
    });

    server.once("listening", () => {
      server.close(() => {
        finish(() => resolve(true));
      });
    });

    server.listen(port, host);
  });
}

async function timedCheck(
  id: string,
  fn: () => Promise<{ status: DoctorStatus; summary: string; hint?: string }>,
  secrets: string[],
): Promise<DoctorCheckResult> {
  const started = Date.now();
  try {
    const result = await fn();
    return {
      id,
      status: result.status,
      summary: redactSecrets(result.summary, secrets),
      ...(result.hint !== undefined
        ? { hint: redactSecrets(result.hint, secrets) }
        : {}),
      durationMs: Date.now() - started,
    };
  } catch (error) {
    return {
      id,
      status: "fail",
      summary: redactSecrets(errorMessage(error), secrets),
      durationMs: Date.now() - started,
    };
  }
}

async function loadConfig(
  options: DoctorOptions,
  env: NodeJS.ProcessEnv,
): Promise<{
  config?: ResolvedDoctorConfig;
  check: DoctorCheckResult;
  network: Network;
}> {
  const started = Date.now();
  const configPath = options.configPath ?? env.PARABOLA_CONFIG;
  let fileConfig: DoctorConfigFile = {};

  try {
    if (configPath !== undefined && configPath.trim() !== "") {
      let raw: string;
      try {
        raw = await readFile(configPath, "utf8");
      } catch (error) {
        throw new Error(
          `Could not read config file ${configPath}: ${errorMessage(error)}`,
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        throw new Error(
          `Invalid JSON in config file ${configPath}: ${errorMessage(error)}`,
        );
      }
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        throw new Error(`Config file ${configPath} must be a JSON object`);
      }
      for (const key of Object.keys(parsed)) {
        if (!KNOWN_CONFIG_KEYS.has(key)) {
          throw new Error(`Unknown config key "${key}" in ${configPath}`);
        }
      }
      fileConfig = parsed as DoctorConfigFile;
    }

    const rawNetwork =
      options.network ??
      fileConfig.network ??
      env.PARABOLA_NETWORK ??
      "mainnet";
    if (rawNetwork !== "mainnet" && rawNetwork !== "testnet") {
      throw new Error(`network must be "mainnet" or "testnet"`);
    }
    const network: Network = rawNetwork;

    const arcDefaults = arcConfig(network);
    const stellarDefaults = stellarConfig(network);

    const storeDir =
      options.storeDir ??
      (typeof fileConfig.storeDir === "string"
        ? fileConfig.storeDir
        : undefined) ??
      env.PARABOLA_STORE_DIR ??
      DEFAULT_STORE_DIR;

    const rawStoreUrl =
      options.storeUrl ??
      (typeof fileConfig.storeUrl === "string"
        ? fileConfig.storeUrl
        : undefined) ??
      env.PARABOLA_STORE_URL;
    const storeUrl =
      rawStoreUrl !== undefined && rawStoreUrl.trim() !== ""
        ? validateHttpUrl(rawStoreUrl.trim(), "storeUrl")
        : undefined;

    const arcRpcUrl = validateHttpUrl(
      options.arcRpcUrl ??
        (typeof fileConfig.arcRpcUrl === "string"
          ? fileConfig.arcRpcUrl
          : undefined) ??
        env.ARC_RPC_URL ??
        arcDefaults.rpcUrl,
      "arcRpcUrl",
    );

    const stellarRpcUrl = validateHttpUrl(
      options.stellarRpcUrl ??
        (typeof fileConfig.stellarRpcUrl === "string"
          ? fileConfig.stellarRpcUrl
          : undefined) ??
        env.STELLAR_RPC_URL ??
        stellarDefaults.sorobanRpcUrl,
      "stellarRpcUrl",
    );

    const stellarHorizonUrl = validateHttpUrl(
      options.stellarHorizonUrl ??
        (typeof fileConfig.stellarHorizonUrl === "string"
          ? fileConfig.stellarHorizonUrl
          : undefined) ??
        env.STELLAR_HORIZON_URL ??
        stellarDefaults.horizonUrl,
      "stellarHorizonUrl",
    );

    const irisUrl = ensureTrailingSlash(
      validateHttpUrl(
        options.irisUrl ??
          (typeof fileConfig.irisUrl === "string"
            ? fileConfig.irisUrl
            : undefined) ??
          env.IRIS_BASE_URL ??
          irisBaseUrl(network === "testnet"),
        "irisUrl",
      ),
    );

    const apiHost =
      options.apiHost ??
      (typeof fileConfig.apiHost === "string"
        ? fileConfig.apiHost
        : undefined) ??
      env.PARABOLA_API_HOST ??
      DEFAULT_HOST;
    const apiPort = validatePort(
      options.apiPort ??
        fileConfig.apiPort ??
        env.PARABOLA_API_PORT ??
        DEFAULT_API_PORT,
      "apiPort",
    );

    const storeHost =
      options.storeHost ??
      (typeof fileConfig.storeHost === "string"
        ? fileConfig.storeHost
        : undefined) ??
      env.PARABOLA_STORE_HOST ??
      DEFAULT_HOST;
    const storePort = validatePort(
      options.storePort ??
        fileConfig.storePort ??
        env.PARABOLA_STORE_PORT ??
        DEFAULT_STORE_PORT,
      "storePort",
    );

    const timeoutMs = validateTimeout(
      options.timeoutMs ??
        fileConfig.timeoutMs ??
        env.PARABOLA_DOCTOR_TIMEOUT_MS ??
        DEFAULT_TIMEOUT_MS,
    );

    const minArcUsdc = validateDecimalAmount(
      options.minArcUsdc ??
        fileConfig.minArcUsdc ??
        env.PARABOLA_MIN_ARC_USDC ??
        DEFAULT_MIN_ARC_USDC,
      arcDefaults.usdcDecimals,
      "minArcUsdc",
    );

    const minStellarXlm = validateDecimalAmount(
      options.minStellarXlm ??
        fileConfig.minStellarXlm ??
        env.PARABOLA_MIN_STELLAR_XLM ??
        DEFAULT_MIN_STELLAR_XLM,
      7,
      "minStellarXlm",
    );

    const minStellarUsdc = validateDecimalAmount(
      options.minStellarUsdc ??
        fileConfig.minStellarUsdc ??
        env.PARABOLA_MIN_STELLAR_USDC ??
        DEFAULT_MIN_STELLAR_USDC,
      stellarDefaults.usdcDecimals,
      "minStellarUsdc",
    );

    const storeToken = options.storeToken ?? env.PARABOLA_STORE_TOKEN;

    const resolved: ResolvedDoctorConfig = {
      network,
      storeDir,
      storeUrl,
      storeToken,
      arcRpcUrl,
      stellarRpcUrl,
      stellarHorizonUrl,
      irisUrl,
      apiHost,
      apiPort,
      storeHost,
      storePort,
      timeoutMs,
      minArcUsdc,
      minStellarXlm,
      minStellarUsdc,
    };

    const source = configPath ? ` from ${configPath}` : "";
    return {
      config: resolved,
      network,
      check: {
        id: "config",
        status: "pass",
        summary: `Configuration loaded${source} (network: ${network})`,
        durationMs: Date.now() - started,
      },
    };
  } catch (error) {
    const fallbackNetwork: Network =
      options.network === "testnet" ? "testnet" : "mainnet";
    return {
      network: fallbackNetwork,
      check: {
        id: "config",
        status: "fail",
        summary: `Configuration invalid: ${errorMessage(error)}`,
        hint: configPath
          ? `Fix ${configPath} or verify CLI flags and environment variables.`
          : "Verify CLI flags and environment variables.",
        durationMs: Date.now() - started,
      },
    };
  }
}

async function checkStore(
  config: ResolvedDoctorConfig,
  fetchImpl: typeof globalThis.fetch,
): Promise<{ status: DoctorStatus; summary: string; hint?: string }> {
  if (config.storeUrl) {
    const base = config.storeUrl.replace(/\/$/, "");
    const safeBase = sanitizeUrl(base);

    let healthRes: Response;
    try {
      healthRes = await fetchWithTimeout(
        fetchImpl,
        `${base}/health`,
        { method: "GET" },
        config.timeoutMs,
      );
    } catch (error) {
      return {
        status: "fail",
        summary: `Remote store unreachable at ${safeBase}: ${errorMessage(error)}`,
        hint: "Start `parabola store` or verify --store-url / PARABOLA_STORE_URL.",
      };
    }

    if (!healthRes.ok) {
      return {
        status: "fail",
        summary: `Remote store health check failed with HTTP ${healthRes.status}`,
        hint: "Verify the store server is healthy and --store-url points to it.",
      };
    }

    const healthBody = (await healthRes.json().catch(() => ({}))) as {
      status?: unknown;
      schemaVersion?: unknown;
    };
    if (healthBody.status !== "ok") {
      return {
        status: "fail",
        summary: `Remote store reported unhealthy status at ${safeBase}`,
        hint: "Inspect the store server logs.",
      };
    }

    if (
      healthBody.schemaVersion !== undefined &&
      healthBody.schemaVersion !== SUPPORTED_STORE_SCHEMA_VERSION
    ) {
      return {
        status: "fail",
        summary: `Unsupported remote store schema version: ${String(healthBody.schemaVersion)} (supported: ${SUPPORTED_STORE_SCHEMA_VERSION})`,
        hint: "Upgrade Parabola or migrate the store server schema.",
      };
    }

    const headers: Record<string, string> = {};
    if (config.storeToken) {
      headers.authorization = `Bearer ${config.storeToken}`;
    }

    let listRes: Response;
    try {
      listRes = await fetchWithTimeout(
        fetchImpl,
        `${base}/transfers`,
        { method: "GET", headers },
        config.timeoutMs,
      );
    } catch (error) {
      return {
        status: "fail",
        summary: `Remote store transfers endpoint unreachable: ${errorMessage(error)}`,
        hint: "Verify network connectivity to the store server.",
      };
    }

    if (listRes.status === 401 || listRes.status === 403) {
      return {
        status: "fail",
        summary: `Remote store rejected authentication (HTTP ${listRes.status})`,
        hint: "Set PARABOLA_STORE_TOKEN or --store-token to match the store server.",
      };
    }
    if (!listRes.ok) {
      return {
        status: "fail",
        summary: `Remote store returned HTTP ${listRes.status} on /transfers`,
        hint: "Inspect the store server logs.",
      };
    }

    return {
      status: "pass",
      summary: `Remote store reachable at ${safeBase} (schema v${SUPPORTED_STORE_SCHEMA_VERSION})`,
    };
  }

  // Local file store check: ensure writable and schema version supported
  try {
    await mkdir(config.storeDir, { recursive: true });
    const probeFile = join(
      config.storeDir,
      `.doctor-probe-${process.pid}-${randomUUID()}.tmp`,
    );
    await writeFile(probeFile, "ok", "utf8");
    await unlink(probeFile);
  } catch (error) {
    return {
      status: "fail",
      summary: `Store directory ${config.storeDir} is not writable: ${errorMessage(error)}`,
      hint: `Grant write permissions to ${config.storeDir} or choose another --store-dir.`,
    };
  }

  const schemaPath = join(config.storeDir, "schema.json");
  try {
    const raw = await readFile(schemaPath, "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (parsed.version !== SUPPORTED_STORE_SCHEMA_VERSION) {
      return {
        status: "fail",
        summary: `Unsupported store schema version: ${String(parsed.version)} (supported: ${SUPPORTED_STORE_SCHEMA_VERSION})`,
        hint: "Upgrade Parabola or migrate the store directory.",
      };
    }
  } catch (error) {
    const nodeErr = error as NodeJS.ErrnoException;
    if (nodeErr.code !== "ENOENT") {
      return {
        status: "fail",
        summary: `Store schema metadata is unreadable: ${errorMessage(error)}`,
        hint: `Inspect or repair ${schemaPath}.`,
      };
    }
  }

  return {
    status: "pass",
    summary: `Local store writable at ${config.storeDir} (schema v${SUPPORTED_STORE_SCHEMA_VERSION})`,
  };
}

async function checkArcRpc(
  config: ResolvedDoctorConfig,
  fetchImpl: typeof globalThis.fetch,
): Promise<{ status: DoctorStatus; summary: string; hint?: string }> {
  const expectedChainId = arcConfig(config.network).chainId;
  let res: Response;
  try {
    res = await fetchWithTimeout(
      fetchImpl,
      config.arcRpcUrl,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "eth_chainId",
          params: [],
        }),
      },
      config.timeoutMs,
    );
  } catch (error) {
    return {
      status: "fail",
      summary: `Arc RPC unreachable: ${errorMessage(error)}`,
      hint: "Verify ARC_RPC_URL or --arc-rpc-url and network connectivity.",
    };
  }

  if (!res.ok) {
    return {
      status: "fail",
      summary: `Arc RPC returned HTTP ${res.status}`,
      hint: "Verify ARC_RPC_URL or --arc-rpc-url and RPC credentials.",
    };
  }

  const body = (await res.json().catch(() => ({}))) as {
    result?: unknown;
    error?: { message?: string };
  };
  if (body.error) {
    return {
      status: "fail",
      summary: `Arc RPC error: ${body.error.message ?? "unknown error"}`,
      hint: "Verify ARC_RPC_URL or --arc-rpc-url points to a healthy Arc JSON-RPC endpoint.",
    };
  }
  if (typeof body.result !== "string" || !body.result.startsWith("0x")) {
    return {
      status: "fail",
      summary: "Arc RPC returned an invalid eth_chainId response",
      hint: "Verify ARC_RPC_URL or --arc-rpc-url points to an EVM JSON-RPC endpoint.",
    };
  }

  const actualChainId = Number.parseInt(body.result, 16);
  if (actualChainId !== expectedChainId) {
    return {
      status: "fail",
      summary: `Arc RPC returned chainId ${actualChainId}, expected ${expectedChainId} for ${config.network}`,
      hint: `Point ARC_RPC_URL / --arc-rpc-url to an Arc ${config.network} endpoint or switch --network.`,
    };
  }

  return {
    status: "pass",
    summary: `Arc RPC healthy (chainId ${actualChainId})`,
  };
}

async function checkStellarRpc(
  config: ResolvedDoctorConfig,
  fetchImpl: typeof globalThis.fetch,
): Promise<{ status: DoctorStatus; summary: string; hint?: string }> {
  const expectedPassphrase = stellarConfig(config.network).networkPassphrase;
  let res: Response;
  try {
    res = await fetchWithTimeout(
      fetchImpl,
      config.stellarRpcUrl,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "getNetwork",
        }),
      },
      config.timeoutMs,
    );
  } catch (error) {
    return {
      status: "fail",
      summary: `Stellar RPC unreachable: ${errorMessage(error)}`,
      hint: "Verify STELLAR_RPC_URL or --stellar-rpc-url and network connectivity.",
    };
  }

  if (!res.ok) {
    return {
      status: "fail",
      summary: `Stellar RPC returned HTTP ${res.status}`,
      hint: "Verify STELLAR_RPC_URL or --stellar-rpc-url and RPC credentials.",
    };
  }

  const body = (await res.json().catch(() => ({}))) as {
    result?: { passphrase?: unknown };
    error?: { message?: string };
  };
  if (body.error) {
    return {
      status: "fail",
      summary: `Stellar RPC error: ${body.error.message ?? "unknown error"}`,
      hint: "Verify STELLAR_RPC_URL or --stellar-rpc-url points to a healthy Soroban RPC endpoint.",
    };
  }

  const passphrase = body.result?.passphrase;
  if (typeof passphrase !== "string") {
    return {
      status: "fail",
      summary: "Stellar RPC returned an invalid getNetwork response",
      hint: "Verify STELLAR_RPC_URL or --stellar-rpc-url points to a Soroban JSON-RPC endpoint.",
    };
  }

  if (passphrase !== expectedPassphrase) {
    return {
      status: "fail",
      summary: `Stellar RPC passphrase mismatch: got "${passphrase}", expected "${expectedPassphrase}"`,
      hint: `Point STELLAR_RPC_URL / --stellar-rpc-url to a Stellar ${config.network} endpoint or switch --network.`,
    };
  }

  return {
    status: "pass",
    summary: `Stellar RPC healthy (${config.network})`,
  };
}

async function checkIris(
  config: ResolvedDoctorConfig,
  fetchImpl: typeof globalThis.fetch,
): Promise<{ status: DoctorStatus; summary: string; hint?: string }> {
  const url = `${config.irisUrl}burn/USDC/fees/${ARC_DOMAIN}/${STELLAR_DOMAIN}`;
  let res: Response;
  try {
    res = await fetchWithTimeout(
      fetchImpl,
      url,
      { method: "GET" },
      config.timeoutMs,
    );
  } catch (error) {
    return {
      status: "fail",
      summary: `Iris unreachable on ${config.network}: ${errorMessage(error)}`,
      hint: "Verify outbound HTTPS access to Circle Iris or set --iris-url.",
    };
  }

  if (!res.ok) {
    return {
      status: "fail",
      summary: `Iris returned HTTP ${res.status} on ${config.network}`,
      hint: "Check Circle Iris status or verify --iris-url matches the chosen network.",
    };
  }

  const body = await res.json().catch(() => undefined);
  if (!Array.isArray(body)) {
    return {
      status: "fail",
      summary: "Iris returned an unexpected response payload",
      hint: "Verify --iris-url points to the Circle Iris v2 API.",
    };
  }

  return {
    status: "pass",
    summary: `Iris reachable on ${config.network}`,
  };
}

async function checkPort(
  label: string,
  flagName: string,
  host: string,
  port: number,
  timeoutMs: number,
  checkPortFree: (
    host: string,
    port: number,
    timeoutMs: number,
  ) => Promise<boolean>,
): Promise<{ status: DoctorStatus; summary: string; hint?: string }> {
  const free = await checkPortFree(host, port, timeoutMs);
  if (!free) {
    return {
      status: "fail",
      summary: `${label} port ${host}:${port} is already in use`,
      hint: `Stop the process listening on ${host}:${port} or pass a different ${flagName}.`,
    };
  }
  return {
    status: "pass",
    summary: `${label} port ${host}:${port} is free`,
  };
}

function encodeErc20BalanceOf(address: string): string {
  const clean = address.toLowerCase().replace(/^0x/, "").padStart(64, "0");
  return `0x70a08231${clean}`;
}

async function checkArcSigner(
  rawKey: string,
  config: ResolvedDoctorConfig,
  fetchImpl: typeof globalThis.fetch,
): Promise<{ status: DoctorStatus; summary: string; hint?: string }> {
  const trimmed = rawKey.trim();
  let address: string;
  try {
    if (!/^0x[0-9a-fA-F]{64}$/.test(trimmed)) {
      throw new Error("invalid format");
    }
    address = privateKeyToAccount(trimmed as `0x${string}`).address;
  } catch {
    return {
      status: "fail",
      summary: "ARC_PRIVATE_KEY could not be parsed",
      hint: "Set ARC_PRIVATE_KEY to a valid 0x-prefixed 32-byte hex private key.",
    };
  }

  const arc = arcConfig(config.network);
  const rpcCall = async (
    method: string,
    params: unknown[],
  ): Promise<bigint> => {
    const res = await fetchWithTimeout(
      fetchImpl,
      config.arcRpcUrl,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      },
      config.timeoutMs,
    );
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const body = (await res.json()) as {
      result?: unknown;
      error?: { message?: string };
    };
    if (body.error) {
      throw new Error(body.error.message ?? "RPC error");
    }
    if (typeof body.result !== "string" || !body.result.startsWith("0x")) {
      throw new Error(`Invalid ${method} response`);
    }
    return BigInt(body.result);
  };

  let nativeRaw: bigint;
  let usdcRaw: bigint;
  try {
    [nativeRaw, usdcRaw] = await Promise.all([
      rpcCall("eth_getBalance", [address, "latest"]),
      rpcCall("eth_call", [
        { to: arc.usdc, data: encodeErc20BalanceOf(address) },
        "latest",
      ]),
    ]);
  } catch (error) {
    return {
      status: "fail",
      summary: `Could not query Arc signer ${address}: ${errorMessage(error)}`,
      hint: "Verify Arc RPC connectivity to check signer balances.",
    };
  }

  const minNativeRaw = parseAmountOrZero(config.minArcUsdc, 18);
  const minUsdcRaw = parseAmountOrZero(config.minArcUsdc, arc.usdcDecimals);

  if (nativeRaw < minNativeRaw || usdcRaw < minUsdcRaw) {
    return {
      status: "fail",
      summary: `Arc signer ${address} balance below minimum ${config.minArcUsdc} USDC (native: ${formatScaled(nativeRaw, 18)}, USDC: ${formatScaled(usdcRaw, arc.usdcDecimals)})`,
      hint: `Fund ${address} on Arc ${config.network} with at least ${config.minArcUsdc} USDC.`,
    };
  }

  return {
    status: "pass",
    summary: `Arc signer ${address} ready (native: ${formatScaled(nativeRaw, 18)} USDC, ERC-20: ${formatScaled(usdcRaw, arc.usdcDecimals)} USDC)`,
  };
}

async function checkStellarSigner(
  rawSecret: string,
  config: ResolvedDoctorConfig,
  fetchImpl: typeof globalThis.fetch,
): Promise<{ status: DoctorStatus; summary: string; hint?: string }> {
  let publicKey: string;
  try {
    publicKey = Keypair.fromSecret(rawSecret.trim()).publicKey();
  } catch {
    return {
      status: "fail",
      summary: "STELLAR_SECRET_KEY could not be parsed",
      hint: "Set STELLAR_SECRET_KEY to a valid Stellar secret key (S...).",
    };
  }

  const horizonBase = config.stellarHorizonUrl.replace(/\/$/, "");
  let res: Response;
  try {
    res = await fetchWithTimeout(
      fetchImpl,
      `${horizonBase}/accounts/${publicKey}`,
      { method: "GET" },
      config.timeoutMs,
    );
  } catch (error) {
    return {
      status: "fail",
      summary: `Could not query Stellar signer ${publicKey}: ${errorMessage(error)}`,
      hint: "Verify Stellar Horizon connectivity to check signer balances.",
    };
  }

  if (res.status === 404) {
    return {
      status: "fail",
      summary: `Stellar signer account ${publicKey} does not exist on ${config.network}`,
      hint: `Fund ${publicKey} with at least ${config.minStellarXlm} XLM to activate the account on Stellar ${config.network}.`,
    };
  }
  if (!res.ok) {
    return {
      status: "fail",
      summary: `Stellar Horizon returned HTTP ${res.status} for ${publicKey}`,
      hint: "Verify STELLAR_HORIZON_URL or --stellar-horizon-url.",
    };
  }

  const body = (await res.json().catch(() => ({}))) as {
    balances?: Array<{
      asset_type?: string;
      asset_code?: string;
      balance?: string;
    }>;
  };
  const balances = Array.isArray(body.balances) ? body.balances : [];
  const xlmEntry = balances.find((b) => b.asset_type === "native");
  const usdcEntry = balances.find((b) => b.asset_code === "USDC");

  const xlmBalance = xlmEntry?.balance ?? "0";
  const xlmRaw = parseAmountOrZero(xlmBalance, 7);
  const minXlmRaw = parseAmountOrZero(config.minStellarXlm, 7);

  if (!usdcEntry) {
    return {
      status: "fail",
      summary: `Stellar signer ${publicKey} has no USDC trustline (XLM: ${xlmBalance})`,
      hint: `Establish a USDC trustline and fund ${publicKey} with at least ${config.minStellarUsdc} USDC.`,
    };
  }

  const usdcBalance = usdcEntry.balance ?? "0";
  const usdcRaw = parseAmountOrZero(usdcBalance, 7);
  const minUsdcRaw = parseAmountOrZero(config.minStellarUsdc, 7);

  if (xlmRaw < minXlmRaw || usdcRaw < minUsdcRaw) {
    return {
      status: "fail",
      summary: `Stellar signer ${publicKey} balance below minimum (XLM: ${xlmBalance}/${config.minStellarXlm}, USDC: ${usdcBalance}/${config.minStellarUsdc})`,
      hint: `Fund ${publicKey} on Stellar ${config.network} with at least ${config.minStellarXlm} XLM and ${config.minStellarUsdc} USDC.`,
    };
  }

  return {
    status: "pass",
    summary: `Stellar signer ${publicKey} ready (XLM: ${xlmBalance}, USDC: ${usdcBalance})`,
  };
}

function summarizeReport(
  network: Network,
  checks: DoctorCheckResult[],
): DoctorReport {
  const hasFail = checks.some((c) => c.status === "fail");
  const hasWarn = checks.some((c) => c.status === "warn");
  const status: DoctorStatus = hasFail ? "fail" : hasWarn ? "warn" : "pass";
  const exitCode: 0 | 1 | 2 = hasFail ? 1 : hasWarn ? 2 : 0;
  return {
    ok: !hasFail,
    status,
    exitCode,
    network,
    checks,
  };
}

export async function runDoctor(
  options: DoctorOptions = {},
): Promise<DoctorReport> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const checkPortFree = options.checkPortFree ?? defaultCheckPortFree;
  const secrets = collectSecrets(env, options);

  const loaded = await loadConfig(options, env);
  const sanitizedConfigCheck: DoctorCheckResult = {
    ...loaded.check,
    summary: redactSecrets(loaded.check.summary, secrets),
    ...(loaded.check.hint !== undefined
      ? { hint: redactSecrets(loaded.check.hint, secrets) }
      : {}),
  };

  if (!loaded.config) {
    return summarizeReport(loaded.network, [sanitizedConfigCheck]);
  }

  const config = loaded.config;

  const tasks: Array<Promise<DoctorCheckResult>> = [
    timedCheck("store", () => checkStore(config, fetchImpl), secrets),
    timedCheck("rpc.arc", () => checkArcRpc(config, fetchImpl), secrets),
    timedCheck(
      "rpc.stellar",
      () => checkStellarRpc(config, fetchImpl),
      secrets,
    ),
    timedCheck("iris", () => checkIris(config, fetchImpl), secrets),
    timedCheck(
      "port.api",
      () =>
        checkPort(
          "API",
          "--api-port",
          config.apiHost,
          config.apiPort,
          config.timeoutMs,
          checkPortFree,
        ),
      secrets,
    ),
    timedCheck(
      "port.store",
      async () => {
        if (config.storeUrl) {
          return {
            status: "pass",
            summary: "Using remote store; local store port check skipped",
          };
        }
        return checkPort(
          "Store",
          "--store-port",
          config.storeHost,
          config.storePort,
          config.timeoutMs,
          checkPortFree,
        );
      },
      secrets,
    ),
  ];

  const arcKey = env.ARC_PRIVATE_KEY;
  if (arcKey !== undefined && arcKey.trim() !== "") {
    tasks.push(
      timedCheck(
        "signer.arc",
        () => checkArcSigner(arcKey, config, fetchImpl),
        secrets,
      ),
    );
  }

  const stellarSecret = env.STELLAR_SECRET_KEY;
  if (stellarSecret !== undefined && stellarSecret.trim() !== "") {
    tasks.push(
      timedCheck(
        "signer.stellar",
        () => checkStellarSigner(stellarSecret, config, fetchImpl),
        secrets,
      ),
    );
  }

  const results = await Promise.all(tasks);
  return summarizeReport(config.network, [sanitizedConfigCheck, ...results]);
}

export function formatDoctorReport(report: DoctorReport): string {
  return report.checks
    .map((check) => {
      const status = check.status.padEnd(4);
      const id = check.id.padEnd(14);
      const hint = check.hint ? ` | hint: ${check.hint}` : "";
      return `${status}  ${id}  ${check.summary}${hint}`;
    })
    .join("\n");
}
