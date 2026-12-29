import { rpc } from "@stellar/stellar-sdk";
import { custom, http, type HttpTransportConfig, type Transport } from "viem";
import type { SettlementMetrics } from "./observability.js";

export type RpcUrlInput = string | readonly string[];

export interface RpcEndpointError {
  url: string;
  error: unknown;
}

export class RpcPoolExhaustedError extends Error {
  readonly errors: readonly RpcEndpointError[];

  constructor(errors: readonly RpcEndpointError[]) {
    const summary = errors
      .map(
        ({ url, error }) =>
          `${url}: ${error instanceof Error ? error.message : String(error)}`,
      )
      .join("; ");
    super(`All RPC endpoints failed (${errors.length}): ${summary}`);
    this.name = new.target.name;
    this.errors = errors;
  }
}

export class RpcQuorumError extends Error {
  readonly quorum: number;
  readonly responses: ReadonlyArray<{ url: string; value: unknown }>;

  constructor(
    quorum: number,
    responses: ReadonlyArray<{ url: string; value: unknown }>,
  ) {
    super(
      `RPC quorum of ${quorum} was not reached across ${responses.length} responding endpoint(s)`,
    );
    this.name = new.target.name;
    this.quorum = quorum;
    this.responses = responses;
  }
}

export interface RpcEndpointHealth {
  url: string;
  healthy: boolean;
  successes: number;
  failures: number;
  consecutiveFailures: number;
  latencyMs: number;
  cooldownUntil: number;
}

export interface RpcPoolOptions {
  /** Cooldown duration in ms after hitting failureThreshold (default: 30_000). */
  cooldownMs?: number;
  /** Consecutive failures before an endpoint enters cooldown (default: 2). */
  failureThreshold?: number;
  /** Default quorum required for agreement (default: 1). */
  quorum?: number;
  /** Optional probe callback to test unhealthy endpoints for recovery. */
  probe?: (url: string) => Promise<void>;
  /** Optional interval in ms for background probing of unhealthy endpoints. */
  probeIntervalMs?: number;
  /** Optional metrics sink. */
  metrics?: SettlementMetrics;
  /** Optional chain label for metrics (e.g. "arc" or "stellar"). */
  chain?: string;
  /** Optional clock returning ms (default: Date.now). */
  now?: () => number;
  /** Optional fetch implementation for JSON-RPC transport calls. */
  fetch?: typeof globalThis.fetch;
  /** Optional Stellar server factory (useful for testing). */
  createStellarServer?: (url: string) => PooledStellarReader;
}

export interface RpcExecuteOptions<T = unknown> {
  quorum?: number;
  equals?: (a: T, b: T) => boolean;
}

export interface PooledStellarReader {
  getLatestLedger: rpc.Server["getLatestLedger"];
  getLedgers: rpc.Server["getLedgers"];
  getEvents: rpc.Server["getEvents"];
  getTransaction: rpc.Server["getTransaction"];
  getAccount: rpc.Server["getAccount"];
  prepareTransaction: rpc.Server["prepareTransaction"];
  sendTransaction: rpc.Server["sendTransaction"];
  simulateTransaction: rpc.Server["simulateTransaction"];
}

export interface RpcPool {
  readonly urls: readonly string[];
  execute<T>(
    operation: (url: string) => Promise<T>,
    options?: RpcExecuteOptions<T>,
  ): Promise<T>;
  viemTransport(options?: {
    quorum?: number;
    quorumMethods?: readonly string[];
  }): Transport;
  stellarReader(options?: { quorum?: number }): PooledStellarReader;
  health(): RpcEndpointHealth[];
  probeUnhealthy(): Promise<void>;
  close(): void;
}

const DEFAULT_COOLDOWN_MS = 30_000;
const DEFAULT_FAILURE_THRESHOLD = 2;
const DEFAULT_EWMA_ALPHA = 0.3;

interface EndpointState {
  url: string;
  successes: number;
  failures: number;
  consecutiveFailures: number;
  latencyMs: number;
  hasLatency: boolean;
  cooldownUntil: number;
}

export function parseRpcUrls(
  input: RpcUrlInput | undefined,
  fallback?: string,
): string[] {
  const raw =
    input === undefined
      ? fallback !== undefined
        ? [fallback]
        : []
      : typeof input === "string"
        ? input.split(",")
        : [...input];

  const seen = new Set<string>();
  const urls: string[] = [];
  for (const entry of raw) {
    const trimmed = entry.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      urls.push(trimmed);
    }
  }
  return urls;
}

function canonicalSerialize(value: unknown): string {
  return JSON.stringify(value, (_key, entry) => {
    if (typeof entry === "bigint") {
      return `bigint:${entry.toString()}`;
    }
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(entry as Record<string, unknown>).sort()) {
        sorted[k] = (entry as Record<string, unknown>)[k];
      }
      return sorted;
    }
    return entry;
  });
}

function defaultEquals(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  return canonicalSerialize(a) === canonicalSerialize(b);
}

function endpointScore(state: EndpointState): {
  successRate: number;
  latencyMs: number;
} {
  // Bayesian-smoothed success rate so untested endpoints start neutral (0.5)
  const successRate =
    (state.successes + 1) / (state.successes + state.failures + 2);
  return {
    successRate,
    latencyMs: state.hasLatency ? state.latencyMs : 0,
  };
}

export function createRpcPool(
  input: RpcUrlInput,
  options: RpcPoolOptions = {},
): RpcPool {
  const urls = parseRpcUrls(input);
  if (urls.length === 0) {
    throw new RangeError("RPC pool requires at least one non-empty URL");
  }

  const cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  if (!Number.isFinite(cooldownMs) || cooldownMs < 0) {
    throw new RangeError("cooldownMs must be a non-negative finite number");
  }
  const failureThreshold =
    options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
  if (!Number.isInteger(failureThreshold) || failureThreshold < 1) {
    throw new RangeError("failureThreshold must be a positive integer");
  }
  const defaultQuorum = options.quorum ?? 1;
  if (!Number.isInteger(defaultQuorum) || defaultQuorum < 1) {
    throw new RangeError("quorum must be a positive integer");
  }

  const now = options.now ?? (() => Date.now());
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const chainLabel = options.chain ?? "default";

  const states: EndpointState[] = urls.map((url) => ({
    url,
    successes: 0,
    failures: 0,
    consecutiveFailures: 0,
    latencyMs: 0,
    hasLatency: false,
    cooldownUntil: 0,
  }));

  const emitHealthyGauge = () => {
    const currentNow = now();
    const healthyCount = states.filter(
      (s) => currentNow >= s.cooldownUntil,
    ).length;
    options.metrics?.gauge(
      "parabola_rpc_pool_healthy_endpoints",
      healthyCount,
      {
        chain: chainLabel,
      },
    );
  };

  const recordSuccess = (state: EndpointState, latencyMs: number) => {
    state.successes += 1;
    state.consecutiveFailures = 0;
    state.cooldownUntil = 0;
    state.latencyMs = state.hasLatency
      ? DEFAULT_EWMA_ALPHA * latencyMs +
        (1 - DEFAULT_EWMA_ALPHA) * state.latencyMs
      : latencyMs;
    state.hasLatency = true;
    options.metrics?.counter("parabola_rpc_pool_requests_total", 1, {
      chain: chainLabel,
      endpoint: state.url,
      outcome: "ok",
    });
    emitHealthyGauge();
  };

  const recordFailure = (state: EndpointState) => {
    state.failures += 1;
    state.consecutiveFailures += 1;
    if (state.consecutiveFailures >= failureThreshold) {
      state.cooldownUntil = now() + cooldownMs;
    }
    options.metrics?.counter("parabola_rpc_pool_requests_total", 1, {
      chain: chainLabel,
      endpoint: state.url,
      outcome: "error",
    });
    emitHealthyGauge();
  };

  const orderedStates = (): EndpointState[] => {
    const currentNow = now();
    const healthy: EndpointState[] = [];
    const cooling: EndpointState[] = [];
    for (const state of states) {
      if (currentNow >= state.cooldownUntil) {
        healthy.push(state);
      } else {
        cooling.push(state);
      }
    }

    healthy.sort((a, b) => {
      const scoreA = endpointScore(a);
      const scoreB = endpointScore(b);
      if (Math.abs(scoreB.successRate - scoreA.successRate) > 1e-9) {
        return scoreB.successRate - scoreA.successRate;
      }
      return scoreA.latencyMs - scoreB.latencyMs;
    });

    cooling.sort((a, b) => a.cooldownUntil - b.cooldownUntil);
    return healthy.length > 0 ? healthy : cooling;
  };

  async function execute<T>(
    operation: (url: string) => Promise<T>,
    execOptions: RpcExecuteOptions<T> = {},
  ): Promise<T> {
    const quorum = execOptions.quorum ?? defaultQuorum;
    if (!Number.isInteger(quorum) || quorum < 1) {
      throw new RangeError("quorum must be a positive integer");
    }
    const equals = execOptions.equals ?? defaultEquals;
    const candidates = orderedStates();

    if (quorum === 1) {
      const errors: RpcEndpointError[] = [];
      for (const state of candidates) {
        const startedAt = now();
        try {
          const result = await operation(state.url);
          recordSuccess(state, Math.max(0, now() - startedAt));
          return result;
        } catch (error) {
          recordFailure(state);
          errors.push({ url: state.url, error });
        }
      }
      throw new RpcPoolExhaustedError(errors);
    }

    // Quorum > 1: query candidates until `quorum` endpoints agree
    const responses: Array<{ url: string; value: T }> = [];
    const errors: RpcEndpointError[] = [];

    for (const state of candidates) {
      const startedAt = now();
      try {
        const value = await operation(state.url);
        recordSuccess(state, Math.max(0, now() - startedAt));
        responses.push({ url: state.url, value });

        let matchingCount = 0;
        for (const existing of responses) {
          if (equals(existing.value, value)) {
            matchingCount += 1;
          }
        }
        if (matchingCount >= quorum) {
          return value;
        }
      } catch (error) {
        recordFailure(state);
        errors.push({ url: state.url, error });
      }
    }

    if (responses.length === 0) {
      throw new RpcPoolExhaustedError(errors);
    }
    throw new RpcQuorumError(quorum, responses);
  }

  let jsonRpcId = 1;

  function viemTransport(
    transportOptions: {
      quorum?: number;
      quorumMethods?: readonly string[];
    } = {},
  ): Transport {
    const quorumMethodSet = transportOptions.quorumMethods
      ? new Set(transportOptions.quorumMethods)
      : undefined;

    return custom({
      request: async ({ method, params }) => {
        const useQuorum =
          quorumMethodSet !== undefined
            ? quorumMethodSet.has(method)
              ? (transportOptions.quorum ?? defaultQuorum)
              : 1
            : (transportOptions.quorum ?? defaultQuorum);

        return await execute(
          async (url) => {
            const id = jsonRpcId;
            jsonRpcId += 1;
            const response = await fetchImpl(url, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id,
                method,
                params: params ?? [],
              }),
            });
            if (!response.ok) {
              throw new Error(`RPC HTTP ${response.status} from ${url}`);
            }
            const body = (await response.json()) as {
              result?: unknown;
              error?: { code?: number; message?: string };
            };
            if (body.error) {
              throw new Error(
                body.error.message ?? `RPC error ${String(body.error.code)}`,
              );
            }
            return body.result;
          },
          { quorum: useQuorum },
        );
      },
    });
  }

  const stellarServers = new Map<string, PooledStellarReader>();
  const stellarServerFor = (url: string): PooledStellarReader => {
    let server = stellarServers.get(url);
    if (!server) {
      server = options.createStellarServer
        ? options.createStellarServer(url)
        : new rpc.Server(url);
      stellarServers.set(url, server);
    }
    return server;
  };

  function stellarReader(
    readerOptions: { quorum?: number } = {},
  ): PooledStellarReader {
    const readQuorum = readerOptions.quorum ?? defaultQuorum;
    return {
      getLatestLedger: () =>
        execute((url) => stellarServerFor(url).getLatestLedger(), {
          quorum: readQuorum,
        }),
      getLedgers: (params) =>
        execute((url) => stellarServerFor(url).getLedgers(params), {
          quorum: readQuorum,
        }),
      getEvents: (params) =>
        execute((url) => stellarServerFor(url).getEvents(params), {
          quorum: readQuorum,
        }),
      getTransaction: (hash) =>
        execute((url) => stellarServerFor(url).getTransaction(hash), {
          quorum: readQuorum,
        }),
      getAccount: (address) =>
        execute((url) => stellarServerFor(url).getAccount(address)),
      prepareTransaction: (tx) =>
        execute((url) => stellarServerFor(url).prepareTransaction(tx)),
      sendTransaction: (tx) =>
        execute((url) => stellarServerFor(url).sendTransaction(tx)),
      simulateTransaction: (tx, addlResources) =>
        execute((url) =>
          stellarServerFor(url).simulateTransaction(tx, addlResources),
        ),
    };
  }

  async function probeUnhealthy(): Promise<void> {
    if (!options.probe) {
      return;
    }
    const currentNow = now();
    const unhealthy = states.filter(
      (state) => currentNow < state.cooldownUntil,
    );
    await Promise.all(
      unhealthy.map(async (state) => {
        const startedAt = now();
        try {
          await options.probe?.(state.url);
          recordSuccess(state, Math.max(0, now() - startedAt));
        } catch {
          // Remain in cooldown until probe succeeds or cooldown expires
        }
      }),
    );
  }

  let probeTimer: ReturnType<typeof setInterval> | undefined;
  if (
    options.probe &&
    options.probeIntervalMs !== undefined &&
    options.probeIntervalMs > 0
  ) {
    probeTimer = setInterval(() => {
      void probeUnhealthy();
    }, options.probeIntervalMs);
    probeTimer.unref?.();
  }

  function health(): RpcEndpointHealth[] {
    const currentNow = now();
    return states.map((state) => ({
      url: state.url,
      healthy: currentNow >= state.cooldownUntil,
      successes: state.successes,
      failures: state.failures,
      consecutiveFailures: state.consecutiveFailures,
      latencyMs: state.latencyMs,
      cooldownUntil: state.cooldownUntil,
    }));
  }

  function close(): void {
    if (probeTimer !== undefined) {
      clearInterval(probeTimer);
      probeTimer = undefined;
    }
  }

  return {
    urls,
    execute,
    viemTransport,
    stellarReader,
    health,
    probeUnhealthy,
    close,
  };
}

/**
 * Returns a standard single-endpoint viem `http()` transport when a single URL is
 * configured (preserving exact single-URL behavior), or a health-scored pooled
 * transport when multiple URLs (or a comma-separated list) are provided. The optional
 * httpOptions apply to the single-URL http() transport only.
 */
export function arcTransportFor(
  rpcUrl: RpcUrlInput | undefined,
  fallbackUrl: string,
  httpOptions?: HttpTransportConfig,
): Transport {
  const urls = parseRpcUrls(rpcUrl, fallbackUrl);
  if (urls.length <= 1) {
    return http(urls[0] ?? fallbackUrl, httpOptions);
  }
  return createRpcPool(urls, { chain: "arc" }).viemTransport();
}

/**
 * Returns a standard single-endpoint `rpc.Server` when a single URL is configured
 * (preserving exact single-URL behavior), or a health-scored pooled Stellar reader
 * when multiple URLs (or a comma-separated list) are provided.
 */
export function stellarReaderFor(
  rpcUrl: RpcUrlInput | undefined,
  fallbackUrl: string,
): rpc.Server | PooledStellarReader {
  const urls = parseRpcUrls(rpcUrl, fallbackUrl);
  if (urls.length <= 1) {
    return new rpc.Server(urls[0] ?? fallbackUrl);
  }
  return createRpcPool(urls, { chain: "stellar" }).stellarReader();
}
