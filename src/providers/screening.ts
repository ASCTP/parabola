import { randomUUID } from "node:crypto";
import type { ChainId, Network } from "../types.js";

/**
 * What a screening provider sees. Only addresses, amount and route: never signer
 * material, metadata, or tags, so a third-party provider learns nothing it does not need.
 */
export interface ScreeningRequest {
  idempotencyKey: string;
  from: ChainId;
  to: ChainId;
  network: Network;
  amount: string;
  recipient: string;
  sourceAddress?: string;
}

export type ScreeningDecisionKind = "allow" | "deny" | "review";

export interface ScreeningDecision {
  decision: ScreeningDecisionKind;
  /** The provider's identifier for this check, for audits and disputes. */
  reference: string;
  reason: string;
  /** After this time the decision is stale and the transfer is screened again. */
  expiresAt?: number;
}

export interface ScreeningProvider {
  /** Recorded with each decision and used as the metric label. */
  readonly name: string;
  screen(
    request: ScreeningRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ScreeningDecision>;
}

/** Thrown by a provider that could not reach a decision. */
export class ScreeningProviderError extends Error {
  constructor(
    readonly provider: string,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(`Screening provider ${provider} failed: ${message}`, options);
    this.name = new.target.name;
  }
}

export interface LocalListScreeningOptions {
  /** Addresses that are always denied, as recipient or source. */
  deny?: string[];
  /** Addresses that need a human review. */
  review?: string[];
  /** When set, any recipient not on this list is sent to review. */
  allowedRecipients?: string[];
  /** How long an allow or review decision stays valid. Default: no expiry. */
  ttlMs?: number;
  now?: () => number;
}

// EVM addresses are case-insensitive; Stellar addresses are not.
const addressKey = (address: string) =>
  /^0x/i.test(address) ? address.toLowerCase() : address;

/** Reference provider that screens against lists kept in configuration. */
export class LocalListScreeningProvider implements ScreeningProvider {
  readonly name = "local-list";
  private readonly deny: Set<string>;
  private readonly review: Set<string>;
  private readonly allowedRecipients?: Set<string>;

  constructor(private readonly options: LocalListScreeningOptions = {}) {
    this.deny = new Set((options.deny ?? []).map(addressKey));
    this.review = new Set((options.review ?? []).map(addressKey));
    if (options.allowedRecipients) {
      this.allowedRecipients = new Set(
        options.allowedRecipients.map(addressKey),
      );
    }
  }

  async screen(request: ScreeningRequest): Promise<ScreeningDecision> {
    const now = this.options.now?.() ?? Date.now();
    const parties = [
      ["recipient", request.recipient],
      ...(request.sourceAddress === undefined
        ? []
        : [["source", request.sourceAddress]]),
    ] as const;
    const decide = (decision: ScreeningDecisionKind, reason: string) => ({
      decision,
      reference: `local-list:${randomUUID()}`,
      reason,
      ...(this.options.ttlMs === undefined || decision === "deny"
        ? {}
        : { expiresAt: now + this.options.ttlMs }),
    });
    for (const [role, address] of parties) {
      if (this.deny.has(addressKey(address))) {
        return decide("deny", `${role} ${address} is on the deny list`);
      }
    }
    for (const [role, address] of parties) {
      if (this.review.has(addressKey(address))) {
        return decide("review", `${role} ${address} is on the review list`);
      }
    }
    if (
      this.allowedRecipients &&
      !this.allowedRecipients.has(addressKey(request.recipient))
    ) {
      return decide(
        "review",
        `recipient ${request.recipient} is not on the allowed list`,
      );
    }
    return decide("allow", "no list matched");
  }
}
