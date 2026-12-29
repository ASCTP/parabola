import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { TransferPhase } from "../kernel/state.js";
import type { ChainId, Network } from "../types.js";
import { parseUsdcAmount } from "../utils/encoding.js";
import type { TransferStore } from "./contracts.js";
import { queryTransferStore } from "./query.js";

/** A rolling window of fixed length, or the calendar day in a time zone. */
export type TransferPolicyWindow =
  | { kind: "rolling"; durationMs: number }
  | { kind: "calendar_day"; timeZone: string };

export type TransferPolicyRule =
  | { id: string; type: "max_amount"; maxAmount: string }
  | { id: string; type: "recipient_allowlist"; recipients: string[] }
  | { id: string; type: "source_allowlist"; sources: string[] }
  | {
      id: string;
      type: "route_allowlist";
      routes: Array<{ from: ChainId; to: ChainId; network?: Network }>;
    }
  | {
      id: string;
      type: "rolling_limit";
      maxAmount: string;
      window: TransferPolicyWindow;
      /** Whose transfers share the limit. Default: every transfer under the policy. */
      per?: "policy" | "source" | "recipient";
    };

export type TransferPolicyRuleType = TransferPolicyRule["type"];
export type RollingLimitRule = Extract<
  TransferPolicyRule,
  { type: "rolling_limit" }
>;

/** Rules run in order and the first that denies decides. A transfer no rule denies is allowed. */
export interface TransferPolicy {
  id: string;
  rules: TransferPolicyRule[];
}

export interface PolicyTransfer {
  from: ChainId;
  to: ChainId;
  network: Network;
  amount: string;
  recipient: string;
  sourceAddress?: string;
}

export interface TransferPolicyDecision {
  policyId: string;
  allowed: boolean;
  /** The rule that denied the transfer. Absent when it was allowed. */
  ruleId?: string;
  ruleType?: TransferPolicyRuleType;
  reason: string;
  evaluatedAt: number;
}

export interface TransferPolicyContext {
  now?: number;
  /** Raw USDC already sent inside the rule's window by transfers that share its limit. */
  usage?: (
    rule: RollingLimitRule,
    windowStart: number,
    transfer: PolicyTransfer,
  ) => Promise<bigint>;
}

export class InvalidTransferPolicyError extends Error {
  constructor(
    message: string,
    readonly path: string,
  ) {
    super(`Invalid transfer policy at ${path}: ${message}`);
    this.name = "InvalidTransferPolicyError";
  }
}

const CHAINS = new Set(["arc", "stellar"]);
const NETWORKS = new Set(["mainnet", "testnet"]);

/** Phases of transfers that passed the policy and moved, or are moving, funds. */
export const POLICY_COUNTED_PHASES: readonly TransferPhase[] = [
  "burning",
  "burned",
  "attesting",
  "attested",
  "minting",
  "minted",
  "pending",
  "recoverable",
];

// Amounts are compared at 18 decimals so no chain's precision is rejected or rounded.
const units = (value: string) => parseUsdcAmount(value, 18);

// EVM addresses are case-insensitive; Stellar and Solana addresses are not.
const addressKey = (address: string) =>
  /^0x/i.test(address) ? address.toLowerCase() : address;

function zoneOffsetMs(at: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(at);
  const part = (type: string) =>
    Number(parts.find((entry) => entry.type === type)?.value);
  const local = Date.UTC(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
    part("second"),
  );
  return local - Math.floor(at / 1000) * 1000;
}

/** The instant local midnight began in the time zone, for the day containing `at`. */
export function startOfDayIn(at: number, timeZone: string): number {
  const local = new Date(at + zoneOffsetMs(at, timeZone));
  const midnight = Date.UTC(
    local.getUTCFullYear(),
    local.getUTCMonth(),
    local.getUTCDate(),
  );
  // Midnight can have a different offset from `at` when DST changed in between.
  const guess = midnight - zoneOffsetMs(at, timeZone);
  return midnight - zoneOffsetMs(guess, timeZone);
}

export function windowStart(window: TransferPolicyWindow, now: number): number {
  return window.kind === "rolling"
    ? now - window.durationMs
    : startOfDayIn(now, window.timeZone);
}

function deny(
  policy: TransferPolicy,
  rule: TransferPolicyRule,
  reason: string,
  evaluatedAt: number,
): TransferPolicyDecision {
  return {
    policyId: policy.id,
    allowed: false,
    ruleId: rule.id,
    ruleType: rule.type,
    reason,
    evaluatedAt,
  };
}

export async function evaluateTransferPolicy(
  policy: TransferPolicy,
  transfer: PolicyTransfer,
  context: TransferPolicyContext = {},
): Promise<TransferPolicyDecision> {
  const now = context.now ?? Date.now();
  const amount = units(transfer.amount);
  for (const rule of policy.rules) {
    let reason: string | undefined;
    if (rule.type === "max_amount") {
      if (amount > units(rule.maxAmount)) {
        reason = `amount ${transfer.amount} exceeds the maximum of ${rule.maxAmount}`;
      }
    } else if (rule.type === "recipient_allowlist") {
      if (
        !rule.recipients
          .map(addressKey)
          .includes(addressKey(transfer.recipient))
      ) {
        reason = `recipient ${transfer.recipient} is not on the allowlist`;
      }
    } else if (rule.type === "source_allowlist") {
      const source = transfer.sourceAddress;
      if (
        source === undefined ||
        !rule.sources.map(addressKey).includes(addressKey(source))
      ) {
        reason = `source ${source ?? "(unknown)"} is not on the allowlist`;
      }
    } else if (rule.type === "route_allowlist") {
      const allowed = rule.routes.some(
        (route) =>
          route.from === transfer.from &&
          route.to === transfer.to &&
          (route.network === undefined || route.network === transfer.network),
      );
      if (!allowed) {
        reason = `route ${transfer.from} to ${transfer.to} on ${transfer.network} is not allowed`;
      }
    } else {
      const used = context.usage
        ? await context.usage(rule, windowStart(rule.window, now), transfer)
        : 0n;
      if (used + amount > units(rule.maxAmount)) {
        reason = `amount ${transfer.amount} would bring the ${rule.window.kind} total over ${rule.maxAmount}`;
      }
    }
    if (reason !== undefined) {
      return deny(policy, rule, reason, now);
    }
  }
  return {
    policyId: policy.id,
    allowed: true,
    reason: "no rule denied the transfer",
    evaluatedAt: now,
  };
}

/**
 * Usage read from the store: the amounts of transfers created inside the window that got
 * past the policy, which are the ones in a phase from `burning` on. `excludeKey` leaves
 * out the transfer being evaluated.
 */
/**
 * Sums the amounts of stored transfers that passed the policy with `policyId`. Transfers
 * made with no policy, under another policy, or denied by this one do not count.
 */
export function storeUsage(
  store: TransferStore,
  policyId: string,
  excludeKey?: string,
): NonNullable<TransferPolicyContext["usage"]> {
  return async (rule, createdAfter, transfer) => {
    const filter = {
      phase: POLICY_COUNTED_PHASES,
      createdAfter,
      ...(rule.per === "recipient" ? { recipient: transfer.recipient } : {}),
      ...(rule.per === "source" && transfer.sourceAddress !== undefined
        ? { sourceAddress: transfer.sourceAddress }
        : {}),
    };
    let total = 0n;
    let cursor: string | undefined;
    do {
      const page = await queryTransferStore(store, filter, {
        limit: 200,
        ...(cursor === undefined ? {} : { cursor }),
      });
      for (const record of page.transfers) {
        const decision = record.policyDecision;
        if (
          record.idempotencyKey !== excludeKey &&
          decision?.policyId === policyId &&
          decision.allowed
        ) {
          total += units(record.amount);
        }
      }
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return total;
  };
}

export function hasRollingLimit(policy: TransferPolicy): boolean {
  return policy.rules.some((rule) => rule.type === "rolling_limit");
}

const LOCK_LEASE_MS = 30_000;
const LOCK_RETRY_MS = 20;

/**
 * Runs `fn` holding a store lease on a key shared by the whole policy. Leases on transfer
 * keys never block two different transfers, so without this both could pass a rolling
 * limit together. The lease works across processes on any store. Policies with no
 * rolling limit need no lock.
 */
export async function withPolicyLock<T>(
  store: TransferStore,
  policy: TransferPolicy,
  fn: () => Promise<T>,
  timeoutMs = LOCK_LEASE_MS,
): Promise<T> {
  if (!hasRollingLimit(policy)) {
    return fn();
  }
  const key = `parabola-policy-lock:${policy.id}`;
  // A fresh owner, so two executions sharing a caller-supplied owner still exclude each other.
  const owner = randomUUID();
  const deadline = Date.now() + timeoutMs;
  while ((await store.claim(key, owner, LOCK_LEASE_MS)).status !== "claimed") {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for the lock on policy ${policy.id}`);
    }
    await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
  }
  try {
    return await fn();
  } finally {
    await store.release(key, owner).catch(() => undefined);
  }
}

// ---- Configuration parsing ----

type Json = Record<string, unknown>;

function object(value: unknown, path: string): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new InvalidTransferPolicyError("expected an object", path);
  }
  return value as Json;
}

function text(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new InvalidTransferPolicyError("expected a non-empty string", path);
  }
  return value;
}

function strings(value: unknown, path: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new InvalidTransferPolicyError("expected a non-empty array", path);
  }
  return value.map((entry, index) => text(entry, `${path}[${index}]`));
}

function amount(value: unknown, path: string): string {
  const raw = text(value, path);
  try {
    units(raw);
  } catch {
    throw new InvalidTransferPolicyError(`"${raw}" is not a USDC amount`, path);
  }
  return raw;
}

function oneOf<T extends string>(
  value: unknown,
  allowed: Set<string>,
  path: string,
): T {
  if (typeof value !== "string" || !allowed.has(value)) {
    throw new InvalidTransferPolicyError(
      `expected one of ${[...allowed].join(", ")}`,
      path,
    );
  }
  return value as T;
}

function policyWindow(value: unknown, path: string): TransferPolicyWindow {
  const window = object(value, path);
  if (window.kind === "rolling") {
    const durationMs = window.durationMs;
    if (!Number.isSafeInteger(durationMs) || (durationMs as number) <= 0) {
      throw new InvalidTransferPolicyError(
        "expected a positive integer",
        `${path}.durationMs`,
      );
    }
    return { kind: "rolling", durationMs: durationMs as number };
  }
  if (window.kind === "calendar_day") {
    const timeZone = text(window.timeZone, `${path}.timeZone`);
    try {
      new Intl.DateTimeFormat("en-US", { timeZone });
    } catch {
      throw new InvalidTransferPolicyError(
        `unknown time zone "${timeZone}"`,
        `${path}.timeZone`,
      );
    }
    return { kind: "calendar_day", timeZone };
  }
  throw new InvalidTransferPolicyError(
    'expected kind "rolling" or "calendar_day"',
    `${path}.kind`,
  );
}

function rule(value: unknown, path: string): TransferPolicyRule {
  const entry = object(value, path);
  const id = text(entry.id, `${path}.id`);
  switch (entry.type) {
    case "max_amount":
      return {
        id,
        type: "max_amount",
        maxAmount: amount(entry.maxAmount, `${path}.maxAmount`),
      };
    case "recipient_allowlist":
      return {
        id,
        type: "recipient_allowlist",
        recipients: strings(entry.recipients, `${path}.recipients`),
      };
    case "source_allowlist":
      return {
        id,
        type: "source_allowlist",
        sources: strings(entry.sources, `${path}.sources`),
      };
    case "route_allowlist": {
      if (!Array.isArray(entry.routes) || entry.routes.length === 0) {
        throw new InvalidTransferPolicyError(
          "expected a non-empty array",
          `${path}.routes`,
        );
      }
      const routes = entry.routes.map((route, index) => {
        const at = `${path}.routes[${index}]`;
        const fields = object(route, at);
        return {
          from: oneOf<ChainId>(fields.from, CHAINS, `${at}.from`),
          to: oneOf<ChainId>(fields.to, CHAINS, `${at}.to`),
          ...(fields.network === undefined
            ? {}
            : {
                network: oneOf<Network>(
                  fields.network,
                  NETWORKS,
                  `${at}.network`,
                ),
              }),
        };
      });
      return { id, type: "route_allowlist", routes };
    }
    case "rolling_limit":
      return {
        id,
        type: "rolling_limit",
        maxAmount: amount(entry.maxAmount, `${path}.maxAmount`),
        window: policyWindow(entry.window, `${path}.window`),
        ...(entry.per === undefined
          ? {}
          : {
              per: oneOf<"policy" | "source" | "recipient">(
                entry.per,
                new Set(["policy", "source", "recipient"]),
                `${path}.per`,
              ),
            }),
      };
    default:
      throw new InvalidTransferPolicyError(
        "expected max_amount, recipient_allowlist, source_allowlist, route_allowlist, or rolling_limit",
        `${path}.type`,
      );
  }
}

/** Validates a policy read from JSON or any other untyped source. */
export function parseTransferPolicy(value: unknown): TransferPolicy {
  const policy = object(value, "$");
  const id = text(policy.id, "$.id");
  if (!Array.isArray(policy.rules)) {
    throw new InvalidTransferPolicyError("expected an array", "$.rules");
  }
  const rules = policy.rules.map((entry, index) =>
    rule(entry, `$.rules[${index}]`),
  );
  const ids = new Set<string>();
  rules.forEach((entry, index) => {
    if (ids.has(entry.id)) {
      throw new InvalidTransferPolicyError(
        `duplicate rule id "${entry.id}"`,
        `$.rules[${index}].id`,
      );
    }
    ids.add(entry.id);
  });
  return { id, rules };
}

/**
 * Reads and validates a policy file. Pass `() => loadTransferPolicyFile(path)` as
 * `policy` to pick up edits without a restart.
 */
export async function loadTransferPolicyFile(
  path: string,
): Promise<TransferPolicy> {
  const text = await readFile(path, "utf8");
  try {
    return parseTransferPolicy(JSON.parse(text));
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw new InvalidTransferPolicyError(`${path} is not JSON`, "$");
    }
    throw err;
  }
}
