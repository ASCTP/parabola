import { randomUUID } from "node:crypto";
import type { SettlementMetrics } from "./observability.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BASE_DELAY_MS = 100;
const DEFAULT_MAX_DELAY_MS = 2_000;
const DEFAULT_JITTER = 0.25;
const DEFAULT_FAILURE_THRESHOLD = 5;
const DEFAULT_RESET_TIMEOUT_MS = 30_000;
const DEFAULT_HALF_OPEN_SUCCESS_THRESHOLD = 1;
const DEFAULT_MAX_IN_FLIGHT = 32;

export const STORE_REQUEST_ID_HEADER = "x-request-id";

export type CircuitBreakerState = "closed" | "open" | "half_open";

const BREAKER_STATE_VALUE: Record<CircuitBreakerState, number> = {
  closed: 0,
  half_open: 1,
  open: 2,
};

export interface RemoteStoreRetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitter?: number;
}

export interface RemoteStoreCircuitBreakerOptions {
  failureThreshold?: number;
  resetTimeoutMs?: number;
  halfOpenSuccessThreshold?: number;
}

export interface RemoteStoreOptions {
  url: string;
  token?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  retry?: RemoteStoreRetryOptions;
  circuitBreaker?: RemoteStoreCircuitBreakerOptions;
  keepAlive?: boolean;
  maxInFlight?: number;
  metrics?: SettlementMetrics;
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface RemoteStoreRequestOptions {
  requestId?: string;
}

export class RemoteStoreError extends Error {
  readonly status: number;
  readonly body?: unknown;

  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.name = new.target.name;
    this.status = status;
    this.body = body;
  }
}

export class StoreUnavailableError extends Error {
  readonly state: CircuitBreakerState;
  readonly retryAfterMs: number;

  constructor(
    message: string,
    options?: {
      state?: CircuitBreakerState;
      retryAfterMs?: number;
      cause?: unknown;
    },
  ) {
    super(
      message,
      options?.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = new.target.name;
    this.state = options?.state ?? "open";
    this.retryAfterMs = options?.retryAfterMs ?? 0;
  }
}

export interface RemoteStoreResponse {
  status: number;
  body: unknown;
}

function errorMessage(body: unknown): string | undefined {
  if (
    typeof body === "object" &&
    body !== null &&
    "error" in body &&
    typeof (body as { error: unknown }).error === "string"
  ) {
    return (body as { error: string }).error;
  }
  return undefined;
}

export function ensureOk(response: RemoteStoreResponse): unknown {
  if (response.status < 200 || response.status >= 300) {
    throw new RemoteStoreError(
      response.status,
      errorMessage(response.body) ?? `Remote store returned ${response.status}`,
      response.body,
    );
  }
  return response.body;
}

function isRetryableStatus(status: number): boolean {
  return (
    status === 408 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  );
}

function isMutatingMethod(method: string): boolean {
  return method === "POST" || method === "PUT" || method === "DELETE";
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer`);
  }
}

function assertNonNegativeInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer`);
  }
}

export class RemoteStoreClient {
  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly jitter: number;
  private readonly failureThreshold: number;
  private readonly resetTimeoutMs: number;
  private readonly halfOpenSuccessThreshold: number;
  private readonly keepAlive: boolean;
  private readonly maxInFlight: number;
  private readonly metrics?: SettlementMetrics;
  private readonly nowFn: () => number;
  private readonly randomFn: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;

  private breakerState: CircuitBreakerState = "closed";
  private consecutiveFailures = 0;
  private halfOpenSuccesses = 0;
  private halfOpenInFlight = false;
  private openedAt = 0;

  private inFlight = 0;
  private readonly waitQueue: Array<() => void> = [];

  constructor(options: RemoteStoreOptions) {
    const url = new URL(options.url);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new RangeError("Remote store url must use http or https");
    }
    if (url.search !== "" || url.hash !== "") {
      throw new RangeError(
        "Remote store url must not include a query or fragment",
      );
    }
    if (url.username !== "" || url.password !== "") {
      throw new RangeError("Remote store url must not include credentials");
    }
    this.baseUrl = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
    this.token = options.token;
    this.fetchImpl = options.fetch ?? (fetch as typeof fetch);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    assertPositiveInteger(this.timeoutMs, "timeoutMs");

    this.maxAttempts = options.retry?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    assertPositiveInteger(this.maxAttempts, "retry.maxAttempts");

    this.baseDelayMs = options.retry?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
    assertNonNegativeInteger(this.baseDelayMs, "retry.baseDelayMs");

    this.maxDelayMs = options.retry?.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    assertNonNegativeInteger(this.maxDelayMs, "retry.maxDelayMs");
    if (this.maxDelayMs < this.baseDelayMs) {
      throw new RangeError(
        "retry.maxDelayMs must be greater than or equal to retry.baseDelayMs",
      );
    }

    this.jitter = options.retry?.jitter ?? DEFAULT_JITTER;
    if (!Number.isFinite(this.jitter) || this.jitter < 0 || this.jitter > 1) {
      throw new RangeError("retry.jitter must be a finite number in [0, 1]");
    }

    this.failureThreshold =
      options.circuitBreaker?.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
    assertPositiveInteger(
      this.failureThreshold,
      "circuitBreaker.failureThreshold",
    );

    this.resetTimeoutMs =
      options.circuitBreaker?.resetTimeoutMs ?? DEFAULT_RESET_TIMEOUT_MS;
    assertPositiveInteger(this.resetTimeoutMs, "circuitBreaker.resetTimeoutMs");

    this.halfOpenSuccessThreshold =
      options.circuitBreaker?.halfOpenSuccessThreshold ??
      DEFAULT_HALF_OPEN_SUCCESS_THRESHOLD;
    assertPositiveInteger(
      this.halfOpenSuccessThreshold,
      "circuitBreaker.halfOpenSuccessThreshold",
    );

    this.keepAlive = options.keepAlive ?? true;
    this.maxInFlight = options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT;
    assertPositiveInteger(this.maxInFlight, "maxInFlight");

    this.metrics = options.metrics;
    this.nowFn = options.now ?? Date.now;
    this.randomFn = options.random ?? Math.random;
    this.sleepFn = options.sleep ?? defaultSleep;

    this.metrics?.gauge(
      "parabola_store_client_circuit_breaker_state",
      BREAKER_STATE_VALUE[this.breakerState],
    );
  }

  get circuitBreakerState(): CircuitBreakerState {
    if (
      this.breakerState === "open" &&
      this.nowFn() - this.openedAt >= this.resetTimeoutMs
    ) {
      return "half_open";
    }
    return this.breakerState;
  }

  async request(
    rawMethod: string,
    path: string,
    body?: unknown,
    options?: RemoteStoreRequestOptions,
  ): Promise<RemoteStoreResponse> {
    const method = rawMethod.toUpperCase();
    const requestId =
      options?.requestId ??
      (isMutatingMethod(method) ? randomUUID() : undefined);

    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      this.assertAvailable();
      await this.acquireSlot();
      let entered = false;
      let response: Response;
      try {
        this.enterAttempt();
        entered = true;
        response = await this.executeFetch(method, path, body, requestId);
      } catch (error) {
        if (entered) {
          this.recordFailure();
        }
        if (error instanceof StoreUnavailableError) {
          throw error;
        }
        if (attempt < this.maxAttempts && this.canRetry()) {
          this.metrics?.counter("parabola_store_client_retries_total", 1, {
            method,
          });
          await this.sleepFn(this.computeRetryDelay(attempt));
          continue;
        }
        throw error;
      } finally {
        this.releaseSlot();
      }

      if (isRetryableStatus(response.status)) {
        this.recordFailure();
        if (attempt < this.maxAttempts && this.canRetry()) {
          this.metrics?.counter("parabola_store_client_retries_total", 1, {
            method,
          });
          await this.sleepFn(this.computeRetryDelay(attempt));
          continue;
        }
        return this.parseResponse(response);
      }

      this.recordSuccess();
      return this.parseResponse(response);
    }

    throw new StoreUnavailableError("Remote store request exhausted retries", {
      state: this.breakerState,
    });
  }

  private async executeFetch(
    method: string,
    path: string,
    body: unknown,
    requestId: string | undefined,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers: Record<string, string> = {
        accept: "application/json",
        connection: this.keepAlive ? "keep-alive" : "close",
      };
      if (body !== undefined) {
        headers["content-type"] = "application/json";
      }
      if (this.token !== undefined) {
        headers.authorization = `Bearer ${this.token}`;
      }
      if (requestId !== undefined) {
        headers[STORE_REQUEST_ID_HEADER] = requestId;
      }
      return await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        body:
          body === undefined
            ? undefined
            : JSON.stringify(body, (_key, value) =>
                typeof value === "bigint" ? value.toString() : value,
              ),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private async parseResponse(
    response: Response,
  ): Promise<RemoteStoreResponse> {
    const text = await response.text();
    let parsed: unknown;
    if (text !== "") {
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new RemoteStoreError(
          response.status,
          "Remote store returned invalid JSON",
        );
      }
    }
    return { status: response.status, body: parsed };
  }

  private assertAvailable(): void {
    if (this.breakerState === "open") {
      const elapsed = this.nowFn() - this.openedAt;
      if (elapsed < this.resetTimeoutMs) {
        throw new StoreUnavailableError(
          "Remote store circuit breaker is open",
          {
            state: "open",
            retryAfterMs: Math.max(0, this.resetTimeoutMs - elapsed),
          },
        );
      }
      return;
    }
    if (this.breakerState === "half_open" && this.halfOpenInFlight) {
      throw new StoreUnavailableError(
        "Remote store circuit breaker is half-open",
        {
          state: "half_open",
          retryAfterMs: 0,
        },
      );
    }
  }

  private enterAttempt(): void {
    if (this.breakerState === "open") {
      const elapsed = this.nowFn() - this.openedAt;
      if (elapsed < this.resetTimeoutMs) {
        throw new StoreUnavailableError(
          "Remote store circuit breaker is open",
          {
            state: "open",
            retryAfterMs: Math.max(0, this.resetTimeoutMs - elapsed),
          },
        );
      }
      this.transitionBreaker("half_open");
      this.halfOpenSuccesses = 0;
      this.halfOpenInFlight = true;
      return;
    }
    if (this.breakerState === "half_open") {
      if (this.halfOpenInFlight) {
        throw new StoreUnavailableError(
          "Remote store circuit breaker is half-open",
          {
            state: "half_open",
            retryAfterMs: 0,
          },
        );
      }
      this.halfOpenInFlight = true;
    }
  }

  private recordSuccess(): void {
    if (this.breakerState === "half_open") {
      this.halfOpenInFlight = false;
      this.halfOpenSuccesses += 1;
      if (this.halfOpenSuccesses >= this.halfOpenSuccessThreshold) {
        this.consecutiveFailures = 0;
        this.halfOpenSuccesses = 0;
        this.transitionBreaker("closed");
      }
      return;
    }
    this.consecutiveFailures = 0;
  }

  private recordFailure(): void {
    if (this.breakerState === "half_open") {
      this.halfOpenInFlight = false;
      this.halfOpenSuccesses = 0;
      this.openedAt = this.nowFn();
      this.transitionBreaker("open");
      return;
    }
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.openedAt = this.nowFn();
      this.transitionBreaker("open");
    }
  }

  private canRetry(): boolean {
    return this.breakerState === "closed";
  }

  private transitionBreaker(next: CircuitBreakerState): void {
    const previous = this.breakerState;
    if (previous === next) {
      return;
    }
    this.breakerState = next;
    this.metrics?.counter(
      "parabola_store_client_circuit_breaker_transitions_total",
      1,
      { from: previous, to: next },
    );
    this.metrics?.gauge(
      "parabola_store_client_circuit_breaker_state",
      BREAKER_STATE_VALUE[next],
    );
  }

  private computeRetryDelay(attempt: number): number {
    const exponential = Math.min(
      this.maxDelayMs,
      this.baseDelayMs * 2 ** (attempt - 1),
    );
    if (this.jitter === 0 || exponential === 0) {
      return exponential;
    }
    const min = exponential * (1 - this.jitter);
    return Math.round(min + this.randomFn() * (exponential - min));
  }

  private acquireSlot(): Promise<void> {
    if (this.inFlight < this.maxInFlight) {
      this.inFlight += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.waitQueue.push(() => {
        this.inFlight += 1;
        resolve();
      });
    });
  }

  private releaseSlot(): void {
    this.inFlight -= 1;
    const next = this.waitQueue.shift();
    if (next) {
      next();
    }
  }
}
