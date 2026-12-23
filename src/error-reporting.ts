import {
  AttestationNotReadyError,
  IrisRequestError,
  SubmissionTimeoutError,
  TransferError,
} from "./errors.js";
import {
  InvalidIdempotencyKeyError,
  TransferConflictError,
  TransferEvidenceError,
  TransferLeaseLostError,
  TransferNotFoundError,
  TransferPersistenceError,
} from "./execution/errors.js";
import { HttpRequestError } from "./http-json.js";
import {
  IndexerCursorError,
  InvalidIndexerCursorError,
  InvalidIndexerRangeError,
  InvalidLedgerRangeError,
} from "./indexer/errors.js";
import {
  InvalidStateTransitionError,
  TransferProgressError,
} from "./kernel/errors.js";
import {
  InvalidWebhookEventError,
  WebhookConfigurationError,
  WebhookDeliveryNotFoundError,
  WebhookDeliveryStateError,
  WebhookEndpointConflictError,
  WebhookEndpointNotFoundError,
} from "./webhooks/errors.js";

export const REDACTED_VALUE = "[REDACTED]";

export interface ErrorReportContext {
  /** Subsystem where the failure occurred (e.g. "runtime", "worker", "api", "store-server", "webhook-dispatcher"). */
  component: string;
  /** Durable transfer idempotency key, when the failure happened within a transfer operation. */
  transferKey?: string;
  /** Lifecycle phase, HTTP route, or worker task name. */
  phase?: string;
  /** Distributed trace or request correlation identifier, when available. */
  traceId?: string;
  /** Additional structured metadata (deep-scrubbed before reaching the reporter). */
  extra?: Record<string, unknown>;
}

export interface ErrorReporter {
  captureException(
    error: unknown,
    context: ErrorReportContext,
  ): void | Promise<void>;
}

export const noopErrorReporter: ErrorReporter = {
  captureException() {},
};

export interface CapturedErrorEvent {
  error: unknown;
  context: ErrorReportContext;
  timestamp: number;
}

export class MemoryErrorReporter implements ErrorReporter {
  private readonly events: CapturedErrorEvent[] = [];

  captureException(error: unknown, context: ErrorReportContext): void {
    this.events.push({
      error,
      context: structuredClone(context),
      timestamp: Date.now(),
    });
  }

  snapshot(): CapturedErrorEvent[] {
    return this.events.map((event) => ({
      ...event,
      context: structuredClone(event.context),
    }));
  }

  reset(): void {
    this.events.length = 0;
  }
}

const SENSITIVE_KEY =
  /(secret|token|password|passwd|private[_-]?key|mnemonic|seed|authorization|cookie|api[_-]?key|signing[_-]?key|keypair|credential|x-api-key|signature)/i;

const STELLAR_SECRET_SEED = /\bS[A-Z2-7]{55}\b/g;
const AUTH_HEADER_VALUE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const URL_CREDENTIALS = /(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi;
const QUERY_SECRET =
  /([?&](?:api[_-]?key|token|secret|password|auth)=)[^&\s]+/gi;
const INLINE_KV_SECRET =
  /((?:api[_-]?key|token|secret|password|private[_-]?key)\s*[:=]\s*)([^\s,;]+)/gi;

/** Patterns to mask on top of the built-in ones. */
export interface RedactionOptions {
  /** A key that matches has its whole value masked. */
  keyPatterns?: readonly RegExp[];
  /** Text that matches is masked wherever it appears in a string. */
  valuePatterns?: readonly RegExp[];
}

/** A shorter secret is masked only as a whole value, so it cannot shred unrelated text. */
const MIN_EMBEDDED_SECRET_LENGTH = 8;

// The CommonJS build gives every entry point its own copy of this module. The registry lives on
// globalThis so a token registered through `/api` is also masked by a logger from `/observability`.
const SECRET_REGISTRY: unique symbol = Symbol.for("@asctp/parabola/secrets");

function secretRegistry(): Set<string> {
  const scope = globalThis as { [SECRET_REGISTRY]?: Set<string> };
  scope[SECRET_REGISTRY] ??= new Set();
  return scope[SECRET_REGISTRY];
}

/**
 * Masks these values in everything this process logs or reports from now on. API tokens, store
 * tokens, and webhook secrets are registered for you. Register any other secret you load.
 */
export function registerSecret(secrets: string | readonly string[]): void {
  const registry = secretRegistry();
  const added = (typeof secrets === "string" ? [secrets] : secrets).filter(
    (secret) => secret !== "" && !registry.has(secret),
  );
  if (added.length === 0) {
    return;
  }
  // Longest first, so a secret that contains another one is masked whole.
  const ordered = [...registry, ...added].sort((a, b) => b.length - a.length);
  registry.clear();
  for (const secret of ordered) {
    registry.add(secret);
  }
}

function maskRegisteredSecrets(value: string): string {
  let masked = value;
  for (const secret of secretRegistry()) {
    if (masked === secret) {
      return REDACTED_VALUE;
    }
    if (
      secret.length >= MIN_EMBEDDED_SECRET_LENGTH &&
      secret.length < masked.length
    ) {
      masked = masked.replaceAll(secret, REDACTED_VALUE);
    }
  }
  return masked;
}

/** Redacts registered secrets and secret patterns embedded inside string values. */
export function redactSensitiveString(
  value: string,
  options: RedactionOptions = {},
): string {
  const text = maskRegisteredSecrets(value)
    .replace(STELLAR_SECRET_SEED, REDACTED_VALUE)
    .replace(AUTH_HEADER_VALUE, `$1 ${REDACTED_VALUE}`)
    .replace(URL_CREDENTIALS, `$1${REDACTED_VALUE}@`)
    .replace(QUERY_SECRET, `$1${REDACTED_VALUE}`)
    .replace(INLINE_KV_SECRET, `$1${REDACTED_VALUE}`);
  return (options.valuePatterns ?? []).reduce(
    (masked, pattern) =>
      masked.replace(
        new RegExp(pattern, `${pattern.flags.replace("g", "")}g`),
        REDACTED_VALUE,
      ),
    text,
  );
}

/** Deep-scrubs arbitrary context values so sensitive keys and secret patterns never leave the process. */
export function redactSensitiveValue(
  value: unknown,
  seen = new WeakSet<object>(),
  options: RedactionOptions = {},
): unknown {
  if (typeof value === "string") {
    return redactSensitiveString(value, options);
  }
  if (
    value === null ||
    value === undefined ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactSensitiveString(value.message, options),
    };
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      return "[Circular]";
    }
    seen.add(value);
    const items = value.map((item) =>
      redactSensitiveValue(item, seen, options),
    );
    seen.delete(value);
    return items;
  }
  if (typeof value === "object") {
    if (seen.has(value)) {
      return "[Circular]";
    }
    seen.add(value);
    // Dates, URLs, and the like say how they serialize, as they do for JSON.stringify.
    const { toJSON } = value as { toJSON?: unknown };
    if (typeof toJSON === "function") {
      const json = redactSensitiveValue(toJSON.call(value), seen, options);
      seen.delete(value);
      return json;
    }
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const sensitive =
        SENSITIVE_KEY.test(key) ||
        options.keyPatterns?.some((pattern) => key.search(pattern) !== -1);
      out[maskRegisteredSecrets(key)] = sensitive
        ? REDACTED_VALUE
        : redactSensitiveValue(entry, seen, options);
    }
    seen.delete(value);
    return out;
  }
  return String(value);
}

/** Returns a deeply scrubbed copy of `ErrorReportContext`. */
function redactErrorForReport(error: unknown): unknown {
  if (typeof error === "string") {
    return redactSensitiveString(error);
  }
  if (error instanceof Error) {
    const copy = new Error(redactSensitiveString(error.message));
    if (error.name !== "Error") {
      copy.name = error.name;
    }
    if (error.stack !== undefined) {
      copy.stack = redactSensitiveString(error.stack);
    }
    return copy;
  }
  return error;
}

export function scrubErrorContext(
  context: ErrorReportContext,
): ErrorReportContext {
  const scrubbed: ErrorReportContext = {
    component: redactSensitiveString(context.component),
  };
  if (context.transferKey !== undefined) {
    scrubbed.transferKey = redactSensitiveString(context.transferKey);
  }
  if (context.phase !== undefined) {
    scrubbed.phase = redactSensitiveString(context.phase);
  }
  if (context.traceId !== undefined) {
    scrubbed.traceId = redactSensitiveString(context.traceId);
  }
  if (context.extra !== undefined) {
    scrubbed.extra = redactSensitiveValue(context.extra) as Record<
      string,
      unknown
    >;
  }
  return scrubbed;
}

/**
 * Classifies whether an error is unexpected and should be sent to `ErrorReporter`.
 *
 * - Typed errors flagged as unexpected (`TransferPersistenceError`,
 *   `InvalidStateTransitionError`, or any error carrying `unexpected === true`)
 *   return `true`.
 * - Expected operational/domain errors (client 4xx, conflicts, not-found,
 *   retryable attestation waits, submission timeouts, webhook validation)
 *   return `false`.
 * - Unknown exceptions (untyped `Error`, `TypeError`, infrastructure crashes,
 *   non-Error throws) return `true`.
 */
export function isUnexpectedError(error: unknown): boolean {
  if (
    error !== null &&
    typeof error === "object" &&
    "unexpected" in error &&
    (error as { unexpected?: unknown }).unexpected === true
  ) {
    return true;
  }

  if (
    error instanceof TransferPersistenceError ||
    error instanceof InvalidStateTransitionError
  ) {
    return true;
  }

  if (error instanceof TransferProgressError) {
    return error.cause !== undefined ? isUnexpectedError(error.cause) : true;
  }

  if (
    error instanceof AttestationNotReadyError ||
    error instanceof SubmissionTimeoutError ||
    error instanceof TransferError ||
    error instanceof IrisRequestError ||
    error instanceof HttpRequestError ||
    error instanceof InvalidIdempotencyKeyError ||
    error instanceof TransferConflictError ||
    error instanceof TransferNotFoundError ||
    error instanceof TransferEvidenceError ||
    error instanceof TransferLeaseLostError ||
    error instanceof InvalidIndexerRangeError ||
    error instanceof InvalidLedgerRangeError ||
    error instanceof InvalidIndexerCursorError ||
    error instanceof IndexerCursorError ||
    error instanceof WebhookConfigurationError ||
    error instanceof InvalidWebhookEventError ||
    error instanceof WebhookEndpointNotFoundError ||
    error instanceof WebhookEndpointConflictError ||
    error instanceof WebhookDeliveryNotFoundError ||
    error instanceof WebhookDeliveryStateError ||
    error instanceof RangeError
  ) {
    return false;
  }

  return true;
}

/** Tracks Error objects already forwarded to a reporter so bubbling errors report at most once. */
const reportedObjects = new WeakSet<object>();

/**
 * Reports an error to `reporter` if (and only if) `isUnexpectedError(error)` is true
 * and this error object has not already been reported. Scrubs `context` first and
 * swallows any synchronous or asynchronous failure thrown by the reporter itself.
 */
export function reportUnexpectedError(
  reporter: ErrorReporter | undefined,
  error: unknown,
  context: ErrorReportContext,
): boolean {
  if (!reporter || reporter === noopErrorReporter) {
    return false;
  }
  if (!isUnexpectedError(error)) {
    return false;
  }
  if (error !== null && typeof error === "object") {
    if (reportedObjects.has(error)) {
      return false;
    }
    reportedObjects.add(error);
  }

  const scrubbed = scrubErrorContext(context);
  try {
    const result = reporter.captureException(
      redactErrorForReport(error),
      scrubbed,
    );
    if (
      result !== null &&
      typeof result === "object" &&
      "catch" in result &&
      typeof result.catch === "function"
    ) {
      void result.catch(() => undefined);
    }
  } catch {
    // Reporter failures must never affect the operation that triggered them.
  }
  return true;
}
