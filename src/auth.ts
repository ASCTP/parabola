import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  type ApiKeyInfo,
  type ApiKeyStore,
  isApiKey,
  verifyApiKey,
} from "./api-keys.js";
import type { SettlementLogger } from "./observability.js";

export const DEFAULT_MIN_TOKEN_LENGTH = 32;
export const DEFAULT_AUTH_MAX_FAILED_ATTEMPTS = 5;
export const DEFAULT_AUTH_BASE_DELAY_MS = 100;
export const DEFAULT_AUTH_MAX_DELAY_MS = 2_000;
export const DEFAULT_AUTH_BLOCK_DURATION_MS = 300_000;
export const DEFAULT_AUTH_FAILURE_WINDOW_MS = 300_000;
export const DEFAULT_AUTH_MAX_TRACKED_ADDRESSES = 10_000;
export const DEFAULT_GENERATED_TOKEN_BYTES = 32;

export const DEFAULT_AUTH_OPTIONS = {
  minTokenLength: DEFAULT_MIN_TOKEN_LENGTH,
  maxFailedAttempts: DEFAULT_AUTH_MAX_FAILED_ATTEMPTS,
  baseDelayMs: DEFAULT_AUTH_BASE_DELAY_MS,
  maxDelayMs: DEFAULT_AUTH_MAX_DELAY_MS,
  blockDurationMs: DEFAULT_AUTH_BLOCK_DURATION_MS,
  failureWindowMs: DEFAULT_AUTH_FAILURE_WINDOW_MS,
  maxTrackedAddresses: DEFAULT_AUTH_MAX_TRACKED_ADDRESSES,
} as const;

export interface AuthOptions {
  /** Minimum accepted length for a configured bearer token. Default: 32. */
  minTokenLength?: number;
  /** Consecutive failed attempts from one address before blocking. Default: 5. */
  maxFailedAttempts?: number;
  /** Initial delay in ms after the first failure; doubles per failure up to maxDelayMs. Default: 100. */
  baseDelayMs?: number;
  /** Upper bound in ms for per-failure delay. Default: 2000. */
  maxDelayMs?: number;
  /** Duration in ms an address stays blocked after reaching maxFailedAttempts. Default: 300000. */
  blockDurationMs?: number;
  /** Window in ms after which prior failures for an address expire. Default: 300000. */
  failureWindowMs?: number;
  /** Maximum number of client addresses tracked in memory at once. Default: 10000. */
  maxTrackedAddresses?: number;
  /** Clock override for deterministic testing. Default: Date.now. */
  now?: () => number;
  /** Delay override for deterministic testing. */
  sleep?: (ms: number) => Promise<void>;
}

interface FailureEntry {
  failures: number;
  lastFailureAt: number;
  blockedUntil: number;
}

export type AuthCheckResult =
  /** `tokenIndex` is -1 and `apiKey` is set when a managed API key matched. */
  | { ok: true; tokenIndex: number; apiKey?: ApiKeyInfo }
  | { ok: false; status: 401; error: string }
  | { ok: false; status: 429; error: string; retryAfterSeconds: number };

/**
 * Constant-time token comparison. Both values are copied into zero-padded
 * buffers of the same length and compared with timingSafeEqual, so the
 * comparison does not stop at the first differing byte. The byte lengths are
 * compared separately, which keeps a shorter or longer token from matching a
 * padded one.
 */
export function compareTokens(presented: string, expected: string): boolean {
  const presentedBytes = Buffer.from(presented, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  const length = Math.max(presentedBytes.length, expectedBytes.length, 1);
  const left = Buffer.alloc(length);
  const right = Buffer.alloc(length);
  presentedBytes.copy(left);
  expectedBytes.copy(right);
  const sameBytes = timingSafeEqual(left, right);
  return sameBytes && presentedBytes.length === expectedBytes.length;
}

/**
 * Generates a cryptographically strong URL-safe bearer token.
 */
export function generateAuthToken(
  bytes: number = DEFAULT_GENERATED_TOKEN_BYTES,
): string {
  if (!Number.isInteger(bytes) || bytes < 24) {
    throw new RangeError(
      "Token entropy must be an integer of at least 24 bytes",
    );
  }
  return randomBytes(bytes).toString("base64url");
}

/**
 * Validates that a configured bearer token meets the minimum length policy.
 * Never includes the token value in the thrown error message.
 */
export function validateAuthToken(
  token: string,
  minTokenLength: number = DEFAULT_MIN_TOKEN_LENGTH,
): void {
  if (!Number.isInteger(minTokenLength) || minTokenLength < 1) {
    throw new RangeError("minTokenLength must be a positive integer");
  }
  if (token.length < minTokenLength) {
    throw new RangeError(
      `Configured bearer token is too short (${token.length} characters; minimum is ${minTokenLength}). Generate a strong token with: parabola token generate`,
    );
  }
}

export function extractBearerToken(
  authorization: string | undefined,
): string | undefined {
  if (authorization === undefined) {
    return undefined;
  }
  if (!authorization.startsWith("Bearer ")) {
    return undefined;
  }
  const token = authorization.slice("Bearer ".length);
  return token.length > 0 ? token : undefined;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function assertPositiveInt(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer`);
  }
}

function assertNonNegativeInt(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer`);
  }
}

export class BearerAuthGuard {
  private readonly expectedTokens: readonly string[];
  private readonly maxFailedAttempts: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly blockDurationMs: number;
  private readonly failureWindowMs: number;
  private readonly maxTrackedAddresses: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly logger?: SettlementLogger;
  private readonly entries = new Map<string, FailureEntry>();

  /**
   * Accepts one bearer token or a list of tokens. Every configured token must
   * meet the minimum length policy. A request matches when it presents any of
   * the configured tokens.
   */
  constructor(
    tokens: string | readonly string[],
    options: AuthOptions = {},
    logger?: SettlementLogger,
    private readonly apiKeys?: ApiKeyStore,
  ) {
    const minTokenLength = options.minTokenLength ?? DEFAULT_MIN_TOKEN_LENGTH;
    const unique = [...new Set(typeof tokens === "string" ? [tokens] : tokens)];
    if (unique.length === 0 && apiKeys === undefined) {
      throw new RangeError("At least one bearer token must be configured");
    }
    for (const token of unique) {
      validateAuthToken(token, minTokenLength);
    }

    this.expectedTokens = unique;
    this.maxFailedAttempts =
      options.maxFailedAttempts ?? DEFAULT_AUTH_MAX_FAILED_ATTEMPTS;
    this.baseDelayMs = options.baseDelayMs ?? DEFAULT_AUTH_BASE_DELAY_MS;
    this.maxDelayMs = options.maxDelayMs ?? DEFAULT_AUTH_MAX_DELAY_MS;
    this.blockDurationMs =
      options.blockDurationMs ?? DEFAULT_AUTH_BLOCK_DURATION_MS;
    this.failureWindowMs =
      options.failureWindowMs ?? DEFAULT_AUTH_FAILURE_WINDOW_MS;
    this.maxTrackedAddresses =
      options.maxTrackedAddresses ?? DEFAULT_AUTH_MAX_TRACKED_ADDRESSES;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultSleep;
    this.logger = logger;

    assertPositiveInt(this.maxFailedAttempts, "maxFailedAttempts");
    assertNonNegativeInt(this.baseDelayMs, "baseDelayMs");
    assertNonNegativeInt(this.maxDelayMs, "maxDelayMs");
    assertPositiveInt(this.blockDurationMs, "blockDurationMs");
    assertPositiveInt(this.failureWindowMs, "failureWindowMs");
    assertPositiveInt(this.maxTrackedAddresses, "maxTrackedAddresses");
  }

  get trackedAddressCount(): number {
    return this.entries.size;
  }

  async verify(
    address: string,
    authorization: string | undefined,
  ): Promise<AuthCheckResult> {
    const timestamp = this.now();
    const existing = this.getActiveEntry(address, timestamp);

    if (existing !== undefined && existing.blockedUntil > timestamp) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((existing.blockedUntil - timestamp) / 1000),
      );
      this.logger?.log({
        level: "warn",
        event: "auth.blocked",
        timestamp,
        fields: {
          address,
          failures: existing.failures,
          retryAfterSeconds,
        },
      });
      return {
        ok: false,
        status: 429,
        error: "Too many authentication failures",
        retryAfterSeconds,
      };
    }

    const presented = extractBearerToken(authorization);
    if (this.apiKeys && presented !== undefined && isApiKey(presented)) {
      const verified = await verifyApiKey(this.apiKeys, presented, timestamp);
      if (verified.ok) {
        this.entries.delete(address);
        return { ok: true, tokenIndex: -1, apiKey: verified.key };
      }
    }
    // Compare against every configured token, even after a match, so the
    // timing does not reveal which token (or how many) matched.
    let matchIndex = -1;
    this.expectedTokens.forEach((expected, index) => {
      const matched =
        compareTokens(presented ?? "", expected) && presented !== undefined;
      if (matched && matchIndex === -1) {
        matchIndex = index;
      }
    });

    if (matchIndex !== -1) {
      this.entries.delete(address);
      return { ok: true, tokenIndex: matchIndex };
    }

    const failures = (existing?.failures ?? 0) + 1;
    const blocked = failures >= this.maxFailedAttempts;
    const blockedUntil = blocked ? timestamp + this.blockDurationMs : 0;

    this.setEntry(address, {
      failures,
      lastFailureAt: timestamp,
      blockedUntil,
    });

    this.logger?.log({
      level: "warn",
      event: "auth.failed",
      timestamp,
      fields: {
        address,
        failures,
        blocked,
      },
    });

    if (blocked) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil(this.blockDurationMs / 1000),
      );
      return {
        ok: false,
        status: 429,
        error: "Too many authentication failures",
        retryAfterSeconds,
      };
    }

    const delayMs =
      this.baseDelayMs > 0
        ? Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** (failures - 1))
        : 0;
    if (delayMs > 0) {
      await this.sleep(delayMs);
    }

    return {
      ok: false,
      status: 401,
      error: "Unauthorized",
    };
  }

  private getActiveEntry(
    address: string,
    timestamp: number,
  ): FailureEntry | undefined {
    const entry = this.entries.get(address);
    if (entry === undefined) {
      return undefined;
    }
    if (entry.blockedUntil > 0) {
      if (entry.blockedUntil <= timestamp) {
        this.entries.delete(address);
        return undefined;
      }
      return entry;
    }
    if (timestamp - entry.lastFailureAt >= this.failureWindowMs) {
      this.entries.delete(address);
      return undefined;
    }
    return entry;
  }

  private setEntry(address: string, entry: FailureEntry): void {
    // Refresh insertion order for LRU-like eviction when bounded.
    if (this.entries.has(address)) {
      this.entries.delete(address);
    } else if (this.entries.size >= this.maxTrackedAddresses) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(address, entry);
  }
}

export function clientAddressFor(request: IncomingMessage): string {
  return request.socket.remoteAddress ?? "unknown";
}

export function sendAuthFailure(
  response: ServerResponse,
  result: Exclude<AuthCheckResult, { ok: true }>,
): void {
  const payload = JSON.stringify({ error: result.error });
  const headers: Record<string, string | number> = {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  };
  if (result.status === 429) {
    headers["retry-after"] = String(result.retryAfterSeconds);
  }
  response.writeHead(result.status, headers);
  response.end(payload);
}
