import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { sendJson } from "./http-json.js";
import type { SettlementMetrics } from "./observability.js";

export type RateLimitRouteGroup = "read" | "operate";

export interface RateLimitRule {
  /** Number of requests refilled per interval. */
  requests: number;
  /** Refill interval in milliseconds. */
  intervalMs: number;
  /** Maximum burst capacity. Defaults to `requests`. */
  burst?: number;
}

export interface RateLimitOptions {
  /** Rate limit for read (`GET`/`HEAD`) routes. */
  read?: RateLimitRule;
  /** Rate limit for mutating (`POST`/`PUT`/`DELETE`/`PATCH`) routes. */
  operate?: RateLimitRule;
  /** Maximum tracked identities before oldest-entry eviction. Default: 10_000. */
  maxIdentities?: number;
  /** Extract caller identity from a request. Defaults to authenticated caller or remote IP. */
  identity?: (request: IncomingMessage) => string;
  /** Clock source returning milliseconds. Default: `Date.now`. */
  now?: () => number;
}

export interface RateLimitDecision {
  allowed: boolean;
  group: RateLimitRouteGroup;
  limit: number;
  remaining: number;
  resetSeconds: number;
  retryAfterSeconds: number;
}

const DEFAULT_MAX_IDENTITIES = 10_000;

interface NormalizedRule {
  requests: number;
  intervalMs: number;
  capacity: number;
  refillRatePerMs: number;
}

interface BucketState {
  tokens: number;
  lastRefillAt: number;
}

function normalizeRule(
  rule: RateLimitRule | undefined,
  label: string,
): NormalizedRule | undefined {
  if (!rule) {
    return undefined;
  }
  if (!Number.isFinite(rule.requests) || rule.requests <= 0) {
    throw new RangeError(`${label}.requests must be a positive finite number`);
  }
  if (!Number.isFinite(rule.intervalMs) || rule.intervalMs <= 0) {
    throw new RangeError(
      `${label}.intervalMs must be a positive finite number`,
    );
  }
  const capacity = rule.burst ?? rule.requests;
  if (!Number.isFinite(capacity) || capacity <= 0) {
    throw new RangeError(`${label}.burst must be a positive finite number`);
  }
  return {
    requests: rule.requests,
    intervalMs: rule.intervalMs,
    capacity,
    refillRatePerMs: rule.requests / rule.intervalMs,
  };
}

export function routeGroupForMethod(
  method: string | undefined,
): RateLimitRouteGroup {
  const normalized = (method ?? "GET").toUpperCase();
  return normalized === "GET" || normalized === "HEAD" ? "read" : "operate";
}

export function defaultRateLimitIdentity(request: IncomingMessage): string {
  const auth = request.headers.authorization;
  if (typeof auth === "string") {
    const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
    if (match?.[1]) {
      const fingerprint = createHash("sha256")
        .update(match[1])
        .digest("hex")
        .slice(0, 16);
      return `caller:${fingerprint}`;
    }
  }
  return `ip:${request.socket?.remoteAddress ?? "unknown"}`;
}

export class RateLimiter {
  private readonly readRule: NormalizedRule | undefined;
  private readonly operateRule: NormalizedRule | undefined;
  private readonly maxIdentities: number;
  private readonly identityFn: (request: IncomingMessage) => string;
  private readonly now: () => number;
  private readonly buckets = new Map<string, BucketState>();

  constructor(options: RateLimitOptions) {
    this.readRule = normalizeRule(options.read, "rateLimit.read");
    this.operateRule = normalizeRule(options.operate, "rateLimit.operate");
    const maxIdentities = options.maxIdentities ?? DEFAULT_MAX_IDENTITIES;
    if (!Number.isInteger(maxIdentities) || maxIdentities < 1) {
      throw new RangeError(
        "rateLimit.maxIdentities must be a positive integer",
      );
    }
    this.maxIdentities = maxIdentities;
    this.identityFn = options.identity ?? defaultRateLimitIdentity;
    this.now = options.now ?? (() => Date.now());
  }

  get trackedIdentities(): number {
    return this.buckets.size;
  }

  consume(
    identity: string,
    group: RateLimitRouteGroup,
  ): RateLimitDecision | undefined {
    const rule = group === "read" ? this.readRule : this.operateRule;
    if (!rule) {
      return undefined;
    }

    const now = this.now();
    const key = `${group}:${identity}`;
    let bucket = this.buckets.get(key);

    if (bucket) {
      // Refresh LRU position
      this.buckets.delete(key);
      const elapsed = Math.max(0, now - bucket.lastRefillAt);
      bucket.tokens = Math.min(
        rule.capacity,
        bucket.tokens + elapsed * rule.refillRatePerMs,
      );
      bucket.lastRefillAt = now;
    } else {
      if (this.buckets.size >= this.maxIdentities) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey !== undefined) {
          this.buckets.delete(oldestKey);
        }
      }
      bucket = {
        tokens: rule.capacity,
        lastRefillAt: now,
      };
    }

    this.buckets.set(key, bucket);

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      const remaining = Math.floor(bucket.tokens);
      const deficitToFull = Math.max(0, rule.capacity - bucket.tokens);
      const resetSeconds = Math.ceil(
        deficitToFull / rule.refillRatePerMs / 1_000,
      );
      return {
        allowed: true,
        group,
        limit: rule.capacity,
        remaining,
        resetSeconds,
        retryAfterSeconds: 0,
      };
    }

    const deficitForOne = 1 - bucket.tokens;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil(deficitForOne / rule.refillRatePerMs / 1_000),
    );
    const deficitToFull = Math.max(0, rule.capacity - bucket.tokens);
    const resetSeconds = Math.max(
      retryAfterSeconds,
      Math.ceil(deficitToFull / rule.refillRatePerMs / 1_000),
    );
    return {
      allowed: false,
      group,
      limit: rule.capacity,
      remaining: 0,
      resetSeconds,
      retryAfterSeconds,
    };
  }

  checkRequest(
    request: IncomingMessage,
    response: ServerResponse,
    metrics?: SettlementMetrics,
  ): boolean {
    const group = routeGroupForMethod(request.method);
    const identity = this.identityFn(request);
    const decision = this.consume(identity, group);
    if (!decision) {
      return true;
    }

    response.setHeader("RateLimit-Limit", String(decision.limit));
    response.setHeader("RateLimit-Remaining", String(decision.remaining));
    response.setHeader("RateLimit-Reset", String(decision.resetSeconds));

    if (!decision.allowed) {
      response.setHeader("Retry-After", String(decision.retryAfterSeconds));
      metrics?.counter("parabola_rate_limit_rejected_total", 1, {
        route_group: group,
      });
      sendJson(response, 429, { error: "Too many requests" });
      return false;
    }

    return true;
  }
}

export function createRateLimiter(options: RateLimitOptions): RateLimiter {
  return new RateLimiter(options);
}
