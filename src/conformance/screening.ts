import type {
  ScreeningDecision,
  ScreeningProvider,
  ScreeningRequest,
} from "../providers/screening.js";
import { ConformanceError } from "./chain-adapter.js";

export interface ScreeningProviderConformanceOptions {
  /** A request the provider is configured to allow. */
  allowed: ScreeningRequest;
  /** A request the provider is configured to deny. */
  denied: ScreeningRequest;
  /** A request the provider is configured to send to review, if it supports review. */
  review?: ScreeningRequest;
  now?: () => number;
}

const DECISIONS = new Set(["allow", "deny", "review"]);

function assertDecisionShape(
  check: string,
  decision: ScreeningDecision,
  now: number,
): void {
  if (typeof decision !== "object" || decision === null) {
    throw new ConformanceError(check, "screen() must resolve to an object");
  }
  if (!DECISIONS.has(decision.decision)) {
    throw new ConformanceError(
      check,
      `decision must be allow, deny or review, received ${String(decision.decision)}`,
    );
  }
  if (typeof decision.reference !== "string" || decision.reference === "") {
    throw new ConformanceError(check, "reference must be a non-empty string");
  }
  if (typeof decision.reason !== "string" || decision.reason === "") {
    throw new ConformanceError(check, "reason must be a non-empty string");
  }
  if (
    decision.expiresAt !== undefined &&
    (!Number.isFinite(decision.expiresAt) || decision.expiresAt <= now)
  ) {
    throw new ConformanceError(
      check,
      "expiresAt must be a finite time in the future when present",
    );
  }
}

async function screenOnce(
  provider: ScreeningProvider,
  check: string,
  request: ScreeningRequest,
  now: number,
): Promise<ScreeningDecision> {
  const before = JSON.stringify(request);
  const sent = structuredClone(request);
  const decision = await provider.screen(sent);
  assertDecisionShape(check, decision, now);
  if (JSON.stringify(sent) !== before) {
    throw new ConformanceError(check, "screen() must not modify the request");
  }
  return decision;
}

/**
 * Checks a screening provider against the contract the executor relies on. It resolves
 * when the provider conforms and throws `ConformanceError` naming the first failed check.
 */
export async function assertScreeningProviderConforms(
  provider: ScreeningProvider,
  options: ScreeningProviderConformanceOptions,
): Promise<void> {
  if (typeof provider !== "object" || provider === null) {
    throw new ConformanceError("provider", "provider must be an object");
  }
  if (typeof provider.name !== "string" || provider.name === "") {
    throw new ConformanceError("name", "name must be a non-empty string");
  }
  if (typeof provider.screen !== "function") {
    throw new ConformanceError("screen", "screen must be a function");
  }
  const now = options.now?.() ?? Date.now();

  const allowed = await screenOnce(provider, "allow", options.allowed, now);
  if (allowed.decision !== "allow") {
    throw new ConformanceError(
      "allow",
      `expected allow, received ${allowed.decision}`,
    );
  }
  const denied = await screenOnce(provider, "deny", options.denied, now);
  if (denied.decision !== "deny") {
    throw new ConformanceError(
      "deny",
      `expected deny, received ${denied.decision}`,
    );
  }
  if (options.review) {
    const review = await screenOnce(provider, "review", options.review, now);
    if (review.decision !== "review") {
      throw new ConformanceError(
        "review",
        `expected review, received ${review.decision}`,
      );
    }
  }
  const again = await screenOnce(provider, "reference", options.allowed, now);
  if (again.reference === allowed.reference) {
    throw new ConformanceError(
      "reference",
      "each screen() must return its own reference",
    );
  }
}
