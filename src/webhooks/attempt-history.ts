import type {
  WebhookDelivery,
  WebhookDeliveryAttempt,
  WebhookDeliveryStore,
} from "./contracts.js";

export const DEFAULT_MAX_ATTEMPT_LOG_ENTRIES = 20;
export const DEFAULT_MAX_RESPONSE_BODY_CHARS = 1_024;

const TRUNCATION_SUFFIX = "...[truncated]";
const REDACTED = "[REDACTED]";

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional sanitization of ANSI escape sequences
const ANSI_ESCAPE_PATTERN = /\u001b\[[0-?]*[ -/]*[@-~]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional stripping of unsafe control characters
const CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

const SECRET_PATTERNS: readonly RegExp[] = [
  /(authorization\s*[:=]\s*)(?:bearer|basic)\s+[^\s"',;]+/gi,
  /(x-parabola-signature\s*[:=]\s*)[^\s"';]+/gi,
  /\bt=\d+,v\d+=[0-9a-f]{16,}\b/gi,
  /\bwhsec_[A-Za-z0-9_-]{4,}\b/g,
  /((?:secret|api[_-]?key|token|password|signature)\s*[:=]\s*["']?)[^\s"',;}]+/gi,
];

function redactKnownSecrets(text: string, secrets?: readonly string[]): string {
  if (!secrets || secrets.length === 0) {
    return text;
  }
  let result = text;
  for (const secret of secrets) {
    if (secret.length > 0 && result.includes(secret)) {
      result = result.split(secret).join(REDACTED);
    }
  }
  return result;
}

export function sanitizeAttemptText(
  input: string,
  maxChars = DEFAULT_MAX_RESPONSE_BODY_CHARS,
  secrets?: readonly string[],
): string {
  if (!Number.isInteger(maxChars) || maxChars <= 0) {
    throw new RangeError("maxChars must be a positive integer");
  }

  let sanitized = input
    .replace(ANSI_ESCAPE_PATTERN, "")
    .replace(CONTROL_CHAR_PATTERN, "");

  sanitized = redactKnownSecrets(sanitized, secrets);

  for (const pattern of SECRET_PATTERNS) {
    sanitized = sanitized.replace(pattern, (_match, prefix?: string) => {
      if (typeof prefix === "string" && prefix.length > 0) {
        return `${prefix}${REDACTED}`;
      }
      return REDACTED;
    });
  }

  if (sanitized.length <= maxChars) {
    return sanitized;
  }

  if (maxChars <= TRUNCATION_SUFFIX.length) {
    return sanitized.slice(0, maxChars);
  }

  return `${sanitized.slice(0, maxChars - TRUNCATION_SUFFIX.length)}${TRUNCATION_SUFFIX}`;
}

export function cloneAttemptLog(
  attemptLog: readonly WebhookDeliveryAttempt[],
): WebhookDeliveryAttempt[] {
  return attemptLog.map((entry) => ({ ...entry }));
}

export function appendAttemptLog(
  existing: readonly WebhookDeliveryAttempt[] | undefined,
  entry: WebhookDeliveryAttempt,
  maxEntries = DEFAULT_MAX_ATTEMPT_LOG_ENTRIES,
): WebhookDeliveryAttempt[] {
  if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
    throw new RangeError("maxEntries must be a positive integer");
  }

  const next = existing ? cloneAttemptLog(existing) : [];
  next.push({ ...entry });

  if (next.length > maxEntries) {
    return next.slice(next.length - maxEntries);
  }
  return next;
}

export function migrateWebhookDelivery(
  delivery: WebhookDelivery,
): WebhookDelivery {
  if (Array.isArray(delivery.attemptLog)) {
    return {
      ...delivery,
      attemptLog: cloneAttemptLog(delivery.attemptLog),
    };
  }

  const attemptLog: WebhookDeliveryAttempt[] = [];
  if (delivery.attempts > 0) {
    const outcome =
      delivery.status === "delivered"
        ? "delivered"
        : delivery.status === "failed"
          ? "failed"
          : "retry";
    const entry: WebhookDeliveryAttempt = {
      attempt: delivery.attempts,
      startedAt: delivery.updatedAt,
      finishedAt: delivery.updatedAt,
      durationMs: 0,
      outcome,
      ...(delivery.responseStatus !== undefined
        ? { responseStatus: delivery.responseStatus }
        : {}),
      ...(delivery.lastError !== undefined
        ? { error: sanitizeAttemptText(delivery.lastError) }
        : {}),
    };
    attemptLog.push(entry);
  }

  return {
    ...delivery,
    attemptLog,
  };
}

export interface WebhookDeliveryMigrationResult {
  scanned: number;
  migrated: number;
}

export async function migrateWebhookDeliveryStore(
  store: WebhookDeliveryStore,
): Promise<WebhookDeliveryMigrationResult> {
  const deliveries = await store.list();
  let migrated = 0;

  for (const delivery of deliveries) {
    if (Array.isArray(delivery.attemptLog)) {
      continue;
    }
    await store.put(migrateWebhookDelivery(delivery));
    migrated += 1;
  }

  return {
    scanned: deliveries.length,
    migrated,
  };
}
