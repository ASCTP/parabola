import type { SettlementMetrics } from "../observability.js";
import type {
  ScreeningDecision,
  ScreeningProvider,
  ScreeningRequest,
} from "../providers/screening.js";
import type { TransferRecord } from "./contracts.js";

export interface ScreeningOptions {
  provider: ScreeningProvider;
  /**
   * UNSAFE. Lets a transfer burn when the provider fails or times out. The default fails
   * closed: the transfer does not start and the same key can be retried.
   */
  failOpen?: boolean;
  /** Default: 10 seconds. */
  timeoutMs?: number;
  /** Approvers a `review` decision needs before the transfer can burn. Default: 1. */
  reviewApprovals?: number;
  /** How long a review stays open before it expires. Default: never. */
  reviewExpiresInMs?: number;
}

/** A screening decision as stored on the record. */
export interface TransferScreening extends ScreeningDecision {
  provider: string;
  screenedAt: number;
  /** Set when the provider failed and `failOpen` let the transfer through. */
  failedOpen?: boolean;
}

export class ScreeningDeniedError extends Error {
  constructor(
    readonly screening: TransferScreening,
    readonly record: TransferRecord,
  ) {
    super(
      `Screening by ${screening.provider} denied transfer ${record.idempotencyKey}: ${screening.reason}`,
    );
    this.name = new.target.name;
  }
}

/** The provider failed or timed out and the transfer failed closed. Retry the same key. */
export class ScreeningUnavailableError extends Error {
  constructor(
    readonly provider: string,
    readonly idempotencyKey: string,
    options: { cause: unknown },
  ) {
    super(
      `Screening provider ${provider} is unavailable, so transfer ${idempotencyKey} did not start`,
      options,
    );
    this.name = new.target.name;
  }
}

const DEFAULT_TIMEOUT_MS = 10_000;

export function screeningRequest(record: TransferRecord): ScreeningRequest {
  return {
    idempotencyKey: record.idempotencyKey,
    from: record.from,
    to: record.to,
    network: record.network,
    amount: record.amount,
    recipient: record.recipient,
    ...(record.sourceAddress === undefined
      ? {}
      : { sourceAddress: record.sourceAddress }),
  };
}

/**
 * True when the record already has a current decision. Only an approved record is
 * screened a second time, and a stored review is what that approval answered.
 */
export function screeningStillValid(
  record: TransferRecord,
  now: number,
): boolean {
  const screening = record.screening;
  return (
    screening !== undefined &&
    (screening.expiresAt === undefined || now < screening.expiresAt)
  );
}

async function withTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`timed out after ${timeoutMs} ms`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([run(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Screens the record and resolves with the decision to store, which is a fail-open
 * `allow` when the provider failed and `failOpen` is set. Throws
 * `ScreeningUnavailableError` when failing closed.
 */
export async function screenRecord(
  record: TransferRecord,
  options: ScreeningOptions,
  metrics?: SettlementMetrics,
): Promise<TransferScreening> {
  const provider = options.provider;
  const request = screeningRequest(record);
  let decision: ScreeningDecision;
  try {
    decision = await withTimeout(
      (signal) => provider.screen(request, { signal }),
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
  } catch (err) {
    metrics?.counter("parabola_screening_failures_total", 1, {
      provider: provider.name,
      outcome: options.failOpen ? "failed_open" : "failed_closed",
    });
    if (!options.failOpen) {
      throw new ScreeningUnavailableError(
        provider.name,
        record.idempotencyKey,
        {
          cause: err,
        },
      );
    }
    return {
      provider: provider.name,
      decision: "allow",
      reference: "",
      reason: `provider failed and failOpen is set: ${err instanceof Error ? err.message : String(err)}`,
      screenedAt: Date.now(),
      failedOpen: true,
    };
  }
  metrics?.counter("parabola_screening_decisions_total", 1, {
    provider: provider.name,
    decision: decision.decision,
  });
  return {
    provider: provider.name,
    decision: decision.decision,
    reference: decision.reference,
    reason: decision.reason,
    ...(decision.expiresAt === undefined
      ? {}
      : { expiresAt: decision.expiresAt }),
    screenedAt: Date.now(),
  };
}
