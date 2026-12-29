import type { SettlementMetrics } from "../observability.js";

/** How a read is retried. Every field is required once resolved; see `resolveRetryPolicy`. */
export interface RetryPolicy {
  /** Attempts including the first. 1 means no retry. */
  maxAttempts: number;
  /** Backoff before the second attempt. Doubles on each further attempt. */
  baseDelayMs: number;
  /** Upper bound on any single wait, including one asked for by Retry-After. */
  maxDelayMs: number;
  /** No retry starts once its wait would end past this budget, counted from the first attempt. */
  totalTimeoutMs: number;
  /** Upper bound on one attempt, from its request until the response is read. A stalled attempt is aborted and retried. */
  attemptTimeoutMs: number;
}

/** The `retry` transfer option: a partial policy merged over the defaults, or `false` to turn retries off. */
export type RetryOption = Partial<RetryPolicy> | false;

/** What the kernel hands an adapter so a read can retry and report it. */
export interface RetryContext {
  option?: RetryOption;
  metrics?: SettlementMetrics;
}

/** Default bound on one attempt. Long enough for a slow but healthy RPC or Iris response, short enough that a stalled connection is retried. */
export const DEFAULT_RETRY_ATTEMPT_TIMEOUT_MS = 10_000;

export const DEFAULT_RETRY_POLICY: Readonly<RetryPolicy> = Object.freeze({
  maxAttempts: 3,
  baseDelayMs: 500,
  maxDelayMs: 5_000,
  totalTimeoutMs: 30_000,
  attemptTimeoutMs: DEFAULT_RETRY_ATTEMPT_TIMEOUT_MS,
});

export interface RetryHooks {
  /** Label for the metrics. */
  operation: string;
  metrics?: SettlementMetrics;
  isRetryable?: (error: unknown) => boolean;
  now?: () => number;
  /** Returns a number in [0, 1). */
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const TRANSIENT_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "EPIPE",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
]);

function assertPolicyField(name: keyof RetryPolicy, value: number): void {
  const min = name === "maxAttempts" || name === "attemptTimeoutMs" ? 1 : 0;
  if (!Number.isInteger(value) || value < min) {
    throw new RangeError(
      `retry.${name} must be an integer of at least ${min}, got ${value}`,
    );
  }
}

export function resolveRetryPolicy(option?: RetryOption): RetryPolicy {
  if (option === false) {
    return { ...DEFAULT_RETRY_POLICY, maxAttempts: 1 };
  }
  const policy = { ...DEFAULT_RETRY_POLICY, ...option };
  for (const name of Object.keys(DEFAULT_RETRY_POLICY) as Array<
    keyof RetryPolicy
  >) {
    assertPolicyField(name, policy[name]);
  }
  return policy;
}

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/** Reads Retry-After as delta seconds or an HTTP date. */
export function retryAfterMs(
  response: { headers?: { get(name: string): string | null } },
  now: number,
): number | undefined {
  const raw = response.headers?.get("retry-after");
  if (!raw || raw.trim() === "") {
    return undefined;
  }
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1_000;
  }
  const date = Date.parse(raw);
  if (Number.isNaN(date)) {
    return undefined;
  }
  return Math.max(0, date - now);
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

/** The HTTP status an error carries, from fetch-style, axios-style or wrapped errors. */
function statusOf(error: unknown): number | undefined {
  for (const candidate of [
    field(error, "status"),
    field(field(error, "response"), "status"),
    field(field(error, "cause"), "status"),
  ]) {
    if (typeof candidate === "number") {
      return candidate;
    }
  }
  return undefined;
}

/**
 * True for failures a later attempt can fix: 408, 429 and 5xx responses, and connection
 * errors that never got a response. A 4xx or a contract error is a real answer and is
 * not retried.
 */
export function isTransientError(error: unknown): boolean {
  const status = statusOf(error);
  if (status !== undefined) {
    return isRetryableStatus(status);
  }
  for (const code of [
    field(error, "code"),
    field(field(error, "cause"), "code"),
  ]) {
    if (typeof code === "string" && TRANSIENT_ERROR_CODES.has(code)) {
      return true;
    }
  }
  return (
    (error instanceof TypeError && error.message === "fetch failed") ||
    field(error, "name") === "TimeoutError"
  );
}

function retryAfterOf(error: unknown): number | undefined {
  const value = field(error, "retryAfterMs");
  return typeof value === "number" && value >= 0 ? value : undefined;
}

function backoffMs(
  attempt: number,
  policy: RetryPolicy,
  random: () => number,
): number {
  const ceiling = Math.min(
    policy.maxDelayMs,
    policy.baseDelayMs * 2 ** (attempt - 1),
  );
  // Half fixed, half jittered: callers that fail together do not retry together, and
  // the wait never collapses to zero.
  return Math.round(ceiling / 2 + (ceiling / 2) * random());
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Runs `fn` until it succeeds, throws an error that is not transient, runs out of attempts,
 * or would wait past `totalTimeoutMs`. The last error is rethrown unchanged. Only use it
 * for reads: a send that timed out may have landed, so repeating it is not safe.
 */
export async function retry<T>(
  fn: (attempt: number, signal: AbortSignal) => Promise<T>,
  policy: RetryPolicy,
  hooks: RetryHooks,
): Promise<T> {
  const now = hooks.now ?? Date.now;
  const random = hooks.random ?? Math.random;
  const sleep = hooks.sleep ?? defaultSleep;
  const isRetryable = hooks.isRetryable ?? isTransientError;
  const labels = { operation: hooks.operation };
  const deadline = now() + policy.totalTimeoutMs;

  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn(attempt, AbortSignal.timeout(policy.attemptTimeoutMs));
    } catch (error) {
      let reason: string | undefined;
      let delay = 0;
      if (!isRetryable(error)) {
        reason = "not_retryable";
      } else if (attempt >= policy.maxAttempts) {
        reason = "exhausted";
      } else {
        delay = Math.min(
          policy.maxDelayMs,
          Math.max(
            backoffMs(attempt, policy, random),
            retryAfterOf(error) ?? 0,
          ),
        );
        if (now() + delay > deadline) {
          reason = "timeout";
        }
      }
      if (reason !== undefined) {
        hooks.metrics?.counter("parabola_retry_failures_total", 1, {
          ...labels,
          reason,
        });
        throw error;
      }
      hooks.metrics?.counter("parabola_retry_attempts_total", 1, labels);
      await sleep(delay);
    }
  }
}

/** A context only when there is something to carry, so call shapes stay unchanged otherwise. */
export function retryContext(
  option?: RetryOption,
  metrics?: SettlementMetrics,
): RetryContext | undefined {
  return option === undefined && metrics === undefined
    ? undefined
    : { option, metrics };
}

/** `retry` with the policy and metrics a caller passed through a RetryContext. */
export function retryRead<T>(
  operation: string,
  fn: (attempt: number, signal: AbortSignal) => Promise<T>,
  context: RetryContext = {},
  isRetryable: (error: unknown) => boolean = isTransientError,
): Promise<T> {
  return retry(fn, resolveRetryPolicy(context.option), {
    operation,
    metrics: context.metrics,
    isRetryable,
  });
}
