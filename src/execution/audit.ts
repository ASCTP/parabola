import { createHash } from "node:crypto";
import { userInfo } from "node:os";

export const AUDIT_GENESIS_HASH = "0".repeat(64);
export const DEFAULT_AUDIT_PAGE_LIMIT = 50;
export const MAX_AUDIT_PAGE_LIMIT = 1000;

export type AuditAction =
  | "transfer.reconcile"
  | "transfer.prune"
  | "cursor.sync"
  | "cursor.rewind"
  | "index.run"
  | "webhook.redeliver"
  | "webhook.endpoint.create"
  | "webhook.endpoint.update"
  | "webhook.endpoint.remove"
  | (string & {});

export type AuditOutcome = "ok" | "error";

export interface AuditEntryInput {
  action: AuditAction;
  actor: string;
  target?: string;
  timestamp?: number;
  outcome?: AuditOutcome;
  details?: Record<string, unknown>;
}

export interface AuditEntry {
  sequence: number;
  timestamp: number;
  action: AuditAction;
  actor: string;
  target?: string;
  outcome: AuditOutcome;
  details?: Record<string, unknown>;
  previousHash: string;
  hash: string;
}

export interface AuditFilter {
  action?: string;
  actor?: string;
  target?: string;
  outcome?: AuditOutcome;
  since?: number;
  until?: number;
}

export interface AuditPage {
  limit?: number;
  offset?: number;
}

export interface AuditListResult {
  entries: AuditEntry[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
}

export type AuditVerificationResult =
  | { valid: true; count: number; lastHash: string }
  | {
      valid: false;
      count: number;
      index: number;
      sequence: number;
      reason: string;
    };

export interface AuditLog {
  append(entry: AuditEntryInput): Promise<AuditEntry>;
  list(filter?: AuditFilter, page?: AuditPage): Promise<AuditListResult>;
  verify(): Promise<AuditVerificationResult>;
}

const SECRET_KEY_PATTERN =
  /secret|token|password|passwd|private[_-]?key|api[_-]?key|authorization|cookie|credential|mnemonic|seed|signing[_-]?key/i;

const BEARER_VALUE_PATTERN = /^Bearer\s+.+/i;
const STELLAR_SECRET_PATTERN = /^S[A-Z2-7]{55}$/;
const URL_CREDENTIALS_PATTERN =
  /^([a-z][a-z0-9+.-]*:\/\/)([^/@\s:]+:[^/@\s]+@)/i;

function redactString(value: string): string {
  if (BEARER_VALUE_PATTERN.test(value) || STELLAR_SECRET_PATTERN.test(value)) {
    return "[REDACTED]";
  }
  if (URL_CREDENTIALS_PATTERN.test(value)) {
    return value.replace(URL_CREDENTIALS_PATTERN, "$1[REDACTED]@");
  }
  return value;
}

function sanitizeValue(value: unknown): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value === "string") {
    return redactString(value);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(
      value as Record<string, unknown>,
    )) {
      if (entry === undefined) {
        continue;
      }
      if (SECRET_KEY_PATTERN.test(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = sanitizeValue(entry);
      }
    }
    return out;
  }
  return String(value);
}

export function redactAuditDetails(
  details: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (details === undefined) {
    return undefined;
  }
  return sanitizeValue(details) as Record<string, unknown>;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const keys = Object.keys(value as Record<string, unknown>)
    .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
    .sort();
  const pairs = keys.map(
    (key) =>
      `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`,
  );
  return `{${pairs.join(",")}}`;
}

export function computeAuditEntryHash(entry: Omit<AuditEntry, "hash">): string {
  const payload = canonicalJson({
    sequence: entry.sequence,
    timestamp: entry.timestamp,
    action: entry.action,
    actor: entry.actor,
    target: entry.target,
    outcome: entry.outcome,
    details: entry.details,
    previousHash: entry.previousHash,
  });
  return createHash("sha256").update(payload).digest("hex");
}

export function buildAuditEntry(
  input: AuditEntryInput,
  sequence: number,
  previousHash: string,
): AuditEntry {
  if (typeof input.action !== "string" || input.action.trim() === "") {
    throw new RangeError("Audit entry action must be a non-empty string");
  }
  if (typeof input.actor !== "string" || input.actor.trim() === "") {
    throw new RangeError("Audit entry actor must be a non-empty string");
  }
  const timestamp = input.timestamp ?? Date.now();
  if (!Number.isFinite(timestamp) || timestamp < 0) {
    throw new RangeError("Audit entry timestamp must be a non-negative number");
  }
  const outcome: AuditOutcome = input.outcome ?? "ok";
  if (outcome !== "ok" && outcome !== "error") {
    throw new RangeError("Audit entry outcome must be ok or error");
  }

  const base: Omit<AuditEntry, "hash"> = {
    sequence,
    timestamp,
    action: input.action.trim(),
    actor: redactString(input.actor.trim()),
    outcome,
    previousHash,
  };
  if (input.target !== undefined) {
    base.target = redactString(input.target);
  }
  const details = redactAuditDetails(input.details);
  if (details !== undefined) {
    base.details = details;
  }
  return {
    ...base,
    hash: computeAuditEntryHash(base),
  };
}

export function filterAndPageAuditEntries(
  entries: readonly AuditEntry[],
  filter?: AuditFilter,
  page?: AuditPage,
): AuditListResult {
  const filtered = entries.filter((entry) => {
    if (filter?.action !== undefined && entry.action !== filter.action) {
      return false;
    }
    if (filter?.actor !== undefined && entry.actor !== filter.actor) {
      return false;
    }
    if (filter?.target !== undefined && entry.target !== filter.target) {
      return false;
    }
    if (filter?.outcome !== undefined && entry.outcome !== filter.outcome) {
      return false;
    }
    if (filter?.since !== undefined && entry.timestamp < filter.since) {
      return false;
    }
    if (filter?.until !== undefined && entry.timestamp > filter.until) {
      return false;
    }
    return true;
  });

  const offset = page?.offset ?? 0;
  const limit = page?.limit ?? DEFAULT_AUDIT_PAGE_LIMIT;
  if (!Number.isInteger(offset) || offset < 0) {
    throw new RangeError("Audit page offset must be a non-negative integer");
  }
  if (!Number.isInteger(limit) || limit <= 0 || limit > MAX_AUDIT_PAGE_LIMIT) {
    throw new RangeError(
      `Audit page limit must be an integer between 1 and ${MAX_AUDIT_PAGE_LIMIT}`,
    );
  }

  const slice = filtered
    .slice(offset, offset + limit)
    .map((entry) => structuredClone(entry));
  return {
    entries: slice,
    total: filtered.length,
    offset,
    limit,
    hasMore: offset + slice.length < filtered.length,
  };
}

export function verifyAuditChain(
  entries: readonly AuditEntry[],
): AuditVerificationResult {
  let expectedPreviousHash = AUDIT_GENESIS_HASH;
  let expectedSequence = 1;

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index] as AuditEntry;
    if (entry.sequence !== expectedSequence) {
      return {
        valid: false,
        count: entries.length,
        index,
        sequence: entry.sequence,
        reason: `Expected sequence ${expectedSequence}, found ${entry.sequence}`,
      };
    }
    if (entry.previousHash !== expectedPreviousHash) {
      return {
        valid: false,
        count: entries.length,
        index,
        sequence: entry.sequence,
        reason: "previousHash does not match the prior entry hash",
      };
    }
    const expectedHash = computeAuditEntryHash(entry);
    if (entry.hash !== expectedHash) {
      return {
        valid: false,
        count: entries.length,
        index,
        sequence: entry.sequence,
        reason: "Entry hash does not match computed digest",
      };
    }
    expectedPreviousHash = entry.hash;
    expectedSequence += 1;
  }

  return {
    valid: true,
    count: entries.length,
    lastHash: expectedPreviousHash,
  };
}

export function defaultCliActor(): string {
  try {
    const name = userInfo().username;
    if (name && name.trim() !== "") {
      return `cli:${name.trim()}`;
    }
  } catch {
    // Fall through to environment lookup.
  }
  const envUser = process.env.USER ?? process.env.USERNAME;
  if (envUser && envUser.trim() !== "") {
    return `cli:${envUser.trim()}`;
  }
  return "cli:unknown";
}
