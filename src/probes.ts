import type { TransferStore } from "./execution/contracts.js";
import type { IndexerCursorStore } from "./indexer/cursor.js";
import type { SettlementMetrics } from "./observability.js";

export const DEFAULT_PROBE_TIMEOUT_MS = 2_000;
export const DEFAULT_PROBE_CACHE_TTL_MS = 2_000;

export interface ReadinessCheckOutcome {
  ok: boolean;
  /** Safe, non-sensitive summary for operators (e.g. "ok", "timed out", "unreachable"). */
  reason?: string;
}

export interface ReadinessCheck {
  /** Stable check name (e.g. "store", "rpc:arc", "iris", "indexer:arc-burns"). */
  name: string;
  /** When false, a failure is reported in `checks` without making `/readyz` return 503. Default true. */
  required?: boolean;
  /** Per-check timeout in milliseconds. Default 2000. */
  timeoutMs?: number;
  /** Probe function. Returning void/undefined or `{ ok: true }` marks the check passing. */
  check(
    signal: AbortSignal,
  ):
    | Promise<ReadinessCheckOutcome | undefined>
    | ReadinessCheckOutcome
    | undefined;
}

export interface ReadinessCheckResult {
  name: string;
  ok: boolean;
  required: boolean;
  durationMs: number;
  reason?: string;
}

export interface ReadinessReport {
  status: "ok" | "not_ready";
  checks: ReadinessCheckResult[];
}

export interface ReadinessProbeOptions {
  checks: readonly ReadinessCheck[];
  /** How long a readiness report is cached to prevent probe load amplification. Default 2000ms. */
  cacheTtlMs?: number;
  /** Default per-check timeout when a check does not specify `timeoutMs`. Default 2000ms. */
  defaultTimeoutMs?: number;
  /** Optional metrics sink for emitting per-check gauges. */
  metrics?: SettlementMetrics;
  /** Clock function for deterministic tests. Default `Date.now`. */
  now?: () => number;
}

export interface ReadinessProbeRunner {
  run(): Promise<ReadinessReport>;
  invalidate(): void;
}

const SENSITIVE_HINT =
  /(bearer\s+\S+|apikey=|api_key=|token=|secret=|password=|https?:\/\/[^/\s]+@)/i;

/**
 * Normalizes check failure messages so probe responses never leak URLs with
 * credentials, bearer tokens, or raw stack internals.
 */
function sanitizeReason(value: unknown, fallback = "check failed"): string {
  if (typeof value !== "string") {
    return fallback;
  }
  const trimmed = value.trim();
  if (!trimmed || SENSITIVE_HINT.test(trimmed)) {
    return fallback;
  }
  return trimmed.slice(0, 120);
}

async function runSingleCheck(
  check: ReadinessCheck,
  defaultTimeoutMs: number,
  now: () => number,
): Promise<ReadinessCheckResult> {
  const required = check.required ?? true;
  const timeoutMs = check.timeoutMs ?? defaultTimeoutMs;
  const startedAt = now();
  const controller = new AbortController();

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("timed out"));
    }, timeoutMs);
    timer.unref?.();
  });

  try {
    const raw = await Promise.race([
      Promise.resolve().then(() => check.check(controller.signal)),
      timeoutPromise,
    ]);
    const durationMs = Math.max(0, now() - startedAt);
    if (raw === undefined || raw.ok) {
      return {
        name: check.name,
        ok: true,
        required,
        durationMs,
        ...(raw?.reason ? { reason: sanitizeReason(raw.reason, "ok") } : {}),
      };
    }
    return {
      name: check.name,
      ok: false,
      required,
      durationMs,
      reason: sanitizeReason(raw.reason, "unhealthy"),
    };
  } catch (error) {
    const durationMs = Math.max(0, now() - startedAt);
    const reason =
      error instanceof Error && error.message === "timed out"
        ? "timed out"
        : "check failed";
    return {
      name: check.name,
      ok: false,
      required,
      durationMs,
      reason,
    };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export function createReadinessProbeRunner(
  options: ReadinessProbeOptions,
): ReadinessProbeRunner {
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_PROBE_CACHE_TTL_MS;
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const now = options.now ?? Date.now;

  let cached: { report: ReadinessReport; expiresAt: number } | undefined;
  let inflight: Promise<ReadinessReport> | undefined;

  const execute = async (): Promise<ReadinessReport> => {
    const results = await Promise.all(
      options.checks.map((c) => runSingleCheck(c, defaultTimeoutMs, now)),
    );
    const ready = results.every((result) => !result.required || result.ok);
    const report: ReadinessReport = {
      status: ready ? "ok" : "not_ready",
      checks: results,
    };

    for (const result of results) {
      const labels = {
        check: result.name,
        required: String(result.required),
      };
      options.metrics?.gauge(
        "parabola_probe_check_ok",
        result.ok ? 1 : 0,
        labels,
      );
      options.metrics?.gauge(
        "parabola_probe_check_duration_ms",
        result.durationMs,
        labels,
      );
    }

    if (cacheTtlMs > 0) {
      cached = { report, expiresAt: now() + cacheTtlMs };
    }
    return report;
  };

  return {
    async run(): Promise<ReadinessReport> {
      if (cached && now() < cached.expiresAt) {
        return cached.report;
      }
      if (!inflight) {
        inflight = execute().finally(() => {
          inflight = undefined;
        });
      }
      return inflight;
    },
    invalidate(): void {
      cached = undefined;
    },
  };
}

/** Cheap store readiness check using a single non-mutating key read. */
export function createStoreReadinessCheck(
  store: Pick<TransferStore, "get">,
  options: { name?: string; required?: boolean; timeoutMs?: number } = {},
): ReadinessCheck {
  return {
    name: options.name ?? "store",
    required: options.required ?? true,
    timeoutMs: options.timeoutMs,
    async check(): Promise<ReadinessCheckOutcome> {
      await store.get("__parabola_readyz_probe__");
      return { ok: true };
    },
  };
}

/** Lightweight JSON-RPC / HTTP reachability check for a configured chain RPC endpoint. */
export function createRpcReadinessCheck(
  name: string,
  rpcUrl: string,
  options: {
    method?: string;
    required?: boolean;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  } = {},
): ReadinessCheck {
  const fetchImpl = options.fetchImpl ?? fetch;
  const method = options.method ?? "eth_chainId";
  return {
    name,
    required: options.required ?? true,
    timeoutMs: options.timeoutMs,
    async check(signal): Promise<ReadinessCheckOutcome> {
      const res = await fetchImpl(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] }),
        signal,
      });
      if (!res.ok) {
        return { ok: false, reason: `HTTP ${res.status}` };
      }
      return { ok: true };
    },
  };
}

/** Lightweight reachability check for Circle's Iris API. */
export function createIrisReadinessCheck(
  irisBaseUrl = "https://iris-api.circle.com",
  options: {
    required?: boolean;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  } = {},
): ReadinessCheck {
  const fetchImpl = options.fetchImpl ?? fetch;
  const probeUrl = `${irisBaseUrl.replace(/\/+$/, "")}/v2/burn/USDC/fees/26/27`;
  return {
    name: "iris",
    required: options.required ?? true,
    timeoutMs: options.timeoutMs,
    async check(signal): Promise<ReadinessCheckOutcome> {
      const res = await fetchImpl(probeUrl, { method: "GET", signal });
      if (!res.ok) {
        return { ok: false, reason: `HTTP ${res.status}` };
      }
      return { ok: true };
    },
  };
}

/** Verifies that an indexer stream cursor exists and was updated within `maxAgeMs`. */
export function createIndexerFreshnessCheck(
  cursorStore: Pick<IndexerCursorStore, "get">,
  stream: string,
  maxAgeMs: number,
  options: {
    name?: string;
    required?: boolean;
    timeoutMs?: number;
    now?: () => number;
  } = {},
): ReadinessCheck {
  const now = options.now ?? Date.now;
  return {
    name: options.name ?? `indexer:${stream}`,
    required: options.required ?? true,
    timeoutMs: options.timeoutMs,
    async check(): Promise<ReadinessCheckOutcome> {
      const cursor = await cursorStore.get(stream);
      if (!cursor) {
        return { ok: false, reason: "cursor missing" };
      }
      const ageMs = Math.max(0, now() - cursor.updatedAt);
      if (ageMs > maxAgeMs) {
        return { ok: false, reason: "cursor stale" };
      }
      return { ok: true };
    },
  };
}

/** Verifies that the Node.js event loop can schedule and fire a turn promptly. */
export function checkEventLoopLiveness(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}
