import { createHmac, timingSafeEqual } from "node:crypto";

const DEFAULT_TOLERANCE_SECONDS = 300;
const DEFAULT_REPLAY_TTL_MS = 300_000;
const DEFAULT_REPLAY_MAX_ENTRIES = 10_000;

/** A secret to verify with: its value, or its value and the id it is signed under. */
export type WebhookVerificationSecret = string | { id?: string; value: string };

export interface WebhookSignatureOptions {
  /**
   * The secret, or every secret the receiver holds. With several, a signature is matched to its
   * secret by id where the header names one, and otherwise each secret is tried.
   */
  secret: WebhookVerificationSecret | readonly WebhookVerificationSecret[];
  header: string | null | undefined;
  body: string;
  toleranceSeconds?: number;
  now?: number;
}

export interface WebhookReplayGuardOptions {
  ttlMs?: number;
  maxEntries?: number;
}

/** One signature from the header, with the id of the secret it was made with when named. */
export interface WebhookHeaderSignature {
  id?: string;
  signature: string;
}

export interface ParsedWebhookSignatureHeader {
  timestamp: number;
  /** The `v1` signature first, then each `v1.<id>` signature in header order. */
  signatures: WebhookHeaderSignature[];
}

/**
 * Reads an `x-parabola-signature` header. The format is `t=<unix-seconds>,v1=<hex>`, extended for
 * rotation with `kid=<id>` (the id of the secret behind `v1`) and one `v1.<id>=<hex>` per further
 * secret still in its overlap. Unknown parts are ignored, so a receiver that reads only `t` and
 * `v1` keeps verifying against the newest active secret. Returns undefined for a header without a
 * valid timestamp or any signature.
 */
export function parseWebhookSignatureHeader(
  header: string,
): ParsedWebhookSignatureHeader | undefined {
  let timestamp: number | undefined;
  let primary: string | undefined;
  let primaryId: string | undefined;
  const others: WebhookHeaderSignature[] = [];

  for (const part of header.split(",")) {
    const separator = part.indexOf("=");
    if (separator <= 0) {
      continue;
    }
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (key === "t") {
      const parsed = Number(value);
      if (value === "" || !Number.isInteger(parsed) || parsed < 0) {
        return undefined;
      }
      timestamp = parsed;
    } else if (key === "v1") {
      primary = value;
    } else if (key === "kid") {
      primaryId = value;
    } else if (key.startsWith("v1.") && key.length > 3 && value !== "") {
      others.push({ id: key.slice(3), signature: value });
    }
  }

  const signatures: WebhookHeaderSignature[] = [];
  if (primary !== undefined && primary !== "") {
    signatures.push(
      primaryId
        ? { id: primaryId, signature: primary }
        : { signature: primary },
    );
  }
  signatures.push(...others);
  if (timestamp === undefined || signatures.length === 0) {
    return undefined;
  }
  return { timestamp, signatures };
}

function hmac(secret: string, timestamp: number, body: string): Buffer {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest();
}

function assertTimestamp(timestamp: number): void {
  if (!Number.isInteger(timestamp) || timestamp < 0) {
    throw new RangeError("Webhook timestamp must be a non-negative integer");
  }
}

export function signWebhookPayload(
  secret: string,
  timestamp: number,
  body: string,
): string {
  if (secret === "") {
    throw new RangeError("Webhook secret must not be empty");
  }
  assertTimestamp(timestamp);
  return `t=${timestamp},v1=${hmac(secret, timestamp, body).toString("hex")}`;
}

/**
 * Signs with several secrets: the first is the newest active one and goes in `v1`, with its id as
 * `kid`; each further one goes in `v1.<id>`. A receiver that reads only `v1` sees the active
 * signature, as before rotation existed.
 */
export function signWebhookPayloadWithSecrets(
  secrets: readonly { id: string; value: string }[],
  timestamp: number,
  body: string,
): string {
  const [first, ...rest] = secrets;
  if (!first) {
    throw new RangeError("At least one webhook secret is required");
  }
  assertTimestamp(timestamp);
  const parts = [`t=${timestamp}`];
  const ids = new Set<string>();
  for (const [index, secret] of secrets.entries()) {
    if (secret.value === "") {
      throw new RangeError("Webhook secret must not be empty");
    }
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(secret.id) || ids.has(secret.id)) {
      throw new RangeError(
        `Webhook secret id ${secret.id} is invalid or repeated`,
      );
    }
    ids.add(secret.id);
    const signature = hmac(secret.value, timestamp, body).toString("hex");
    if (index === 0) {
      parts.push(`v1=${signature}`, `kid=${first.id}`);
    }
  }
  for (const secret of rest) {
    parts.push(
      `v1.${secret.id}=${hmac(secret.value, timestamp, body).toString("hex")}`,
    );
  }
  return parts.join(",");
}

function normalizeSecrets(
  secret: WebhookSignatureOptions["secret"],
): { id?: string; value: string }[] {
  const list: readonly WebhookVerificationSecret[] =
    typeof secret === "string" || !Array.isArray(secret)
      ? [secret as WebhookVerificationSecret]
      : secret;
  return list
    .map((entry) => (typeof entry === "string" ? { value: entry } : entry))
    .filter((entry) => entry.value !== "");
}

function matches(
  signature: string,
  secret: string,
  timestamp: number,
  body: string,
): boolean {
  if (!/^[0-9a-fA-F]+$/.test(signature)) {
    return false;
  }
  const expected = hmac(secret, timestamp, body);
  const actual = Buffer.from(signature, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function verifyWebhookSignature(
  options: WebhookSignatureOptions,
): boolean {
  const secrets = normalizeSecrets(options.secret);
  if (secrets.length === 0 || !options.header) {
    return false;
  }

  const toleranceSeconds =
    options.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  if (!Number.isInteger(toleranceSeconds) || toleranceSeconds < 0) {
    throw new RangeError("toleranceSeconds must be a non-negative integer");
  }

  const now = options.now ?? Math.floor(Date.now() / 1000);
  if (!Number.isInteger(now) || now < 0) {
    throw new RangeError("now must be a non-negative integer");
  }

  const parsed = parseWebhookSignatureHeader(options.header);
  if (!parsed) {
    return false;
  }
  if (Math.abs(now - parsed.timestamp) > toleranceSeconds) {
    return false;
  }

  for (const { id, signature } of parsed.signatures) {
    // A signature names its secret by id; a receiver's secret with that id is the only one tried
    // for it. A signature or a secret without an id is tried against everything.
    const named = id === undefined ? [] : secrets.filter((s) => s.id === id);
    const candidates = named.length > 0 ? named : secrets;
    for (const secret of candidates) {
      if (matches(signature, secret.value, parsed.timestamp, options.body)) {
        return true;
      }
    }
  }
  return false;
}

export class WebhookReplayGuard {
  private readonly seen = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(options: WebhookReplayGuardOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_REPLAY_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_REPLAY_MAX_ENTRIES;
    if (!Number.isInteger(this.ttlMs) || this.ttlMs <= 0) {
      throw new RangeError("ttlMs must be a positive integer");
    }
    if (!Number.isInteger(this.maxEntries) || this.maxEntries <= 0) {
      throw new RangeError("maxEntries must be a positive integer");
    }
  }

  get size(): number {
    return this.seen.size;
  }

  accept(eventId: string, now = Date.now()): boolean {
    if (eventId === "") {
      return false;
    }
    this.prune(now);
    const expiresAt = this.seen.get(eventId);
    if (expiresAt !== undefined && expiresAt > now) {
      return false;
    }
    this.seen.set(eventId, now + this.ttlMs);
    this.evictOverflow();
    return true;
  }

  reset(): void {
    this.seen.clear();
  }

  private prune(now: number): void {
    for (const [eventId, expiresAt] of this.seen) {
      if (expiresAt <= now) {
        this.seen.delete(eventId);
      }
    }
  }

  private evictOverflow(): void {
    while (this.seen.size > this.maxEntries) {
      let oldestId: string | undefined;
      let oldestExpiry = Number.POSITIVE_INFINITY;
      for (const [eventId, expiresAt] of this.seen) {
        if (expiresAt < oldestExpiry) {
          oldestId = eventId;
          oldestExpiry = expiresAt;
        }
      }
      if (oldestId === undefined) {
        return;
      }
      this.seen.delete(oldestId);
    }
  }
}
