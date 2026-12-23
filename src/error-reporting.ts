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

/** Redacts secret patterns embedded inside string values. */
export function redactSensitiveString(value: string): string {
  return value
    .replace(STELLAR_SECRET_SEED, REDACTED_VALUE)
    .replace(AUTH_HEADER_VALUE, `$1 ${REDACTED_VALUE}`)
    .replace(URL_CREDENTIALS, `$1${REDACTED_VALUE}@`)
    .replace(QUERY_SECRET, `$1${REDACTED_VALUE}`)
    .replace(INLINE_KV_SECRET, `$1${REDACTED_VALUE}`);
}

/** Deep-scrubs arbitrary context values so sensitive keys and secret patterns never leave the process. */
export function redactSensitiveValue(
  value: unknown,
  seen = new WeakSet<object>(),
): unknown {
  if (typeof value === "string") {
    return redactSensitiveString(value);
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
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactSensitiveString(value.message),
    };
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      return "[Circular]";
    }
    seen.add(value);
    return value.map((item) => redactSensitiveValue(item, seen));
  }
  if (typeof value === "object") {
    if (seen.has(value)) {
      return "[Circular]";
    }
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (SENSITIVE_KEY.test(key)) {
        out[key] = REDACTED_VALUE;
      } else {
        out[key] = redactSensitiveValue(entry, seen);
      }
    }
    return out;
  }
  return String(value);
}

/** Returns a deeply scrubbed copy of `ErrorReportContext`. */
export function redactErrorForReport(error: unknown): unknown {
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
