import { randomUUID } from "node:crypto";
import type { TransferPhase } from "../kernel/state.js";
import type { SettlementMetrics } from "../observability.js";
import type { TransferRecord, TransferStore } from "./contracts.js";
import { TransferConflictError } from "./errors.js";
import {
  MAX_TRANSFER_PAGE_LIMIT,
  queryTransferStore,
  type TransferPage,
} from "./query.js";
import { reconcileTransfer, type TransferEvidence } from "./reconciler.js";

export const DEFAULT_STALE_PHASES: readonly TransferPhase[] = [
  "planned",
  "burning",
  "burned",
  "attesting",
  "attested",
  "minting",
  "pending",
  "recoverable",
];

export const DEFAULT_STALE_AFTER_MS = 5 * 60_000;
export const DEFAULT_STALE_CONCURRENCY = 4;
export const DEFAULT_STALE_RATE_LIMIT_PER_SEC = 10;
const DEFAULT_SWEEP_LEASE_MS = 60_000;

export type StaleReconcileOutcomeStatus =
  | "repaired"
  | "unchanged"
  | "failed"
  | "skipped";

export interface StaleReconcileRecordResult {
  idempotencyKey: string;
  status: StaleReconcileOutcomeStatus;
  phase?: TransferPhase;
  reason?: string;
  error?: unknown;
}

export interface StaleReconcileProgress {
  completed: number;
  total: number;
  repaired: number;
  unchanged: number;
  failed: number;
  skipped: number;
  latest: StaleReconcileRecordResult;
}

export interface StaleReconcileSummary {
  scanned: number;
  repaired: number;
  unchanged: number;
  failed: number;
  skipped: number;
  startedAt: number;
  finishedAt: number;
  results: StaleReconcileRecordResult[];
}

export interface ReconcileStaleOptions {
  /** Resolve on-chain burn/attestation/mint evidence for a candidate record. */
  resolveEvidence?: (
    record: TransferRecord,
  ) => Promise<TransferEvidence | undefined> | TransferEvidence | undefined;
  /** Non-terminal phases to sweep. Defaults to all non-terminal phases. */
  phases?: readonly TransferPhase[];
  /** Minimum age (ms) since updatedAt before a record is considered stale. Default: 300_000 (5 min). */
  staleAfterMs?: number;
  /** Reference timestamp in ms. Default: Date.now(). */
  now?: number;
  /** Maximum number of candidate records to sweep. */
  limit?: number;
  /** Maximum number of concurrent reconciliations. Default: 4. */
  concurrency?: number;
  /** Shared rate limit (starts per second across all concurrent workers). Default: 10. Set 0 or Infinity for unlimited. */
  rateLimitPerSecond?: number;
  /** Lease owner prefix. */
  owner?: string;
  /** Lease duration in ms per record. Default: 60_000. */
  leaseMs?: number;
  /** Optional abort signal to stop scheduling remaining candidates. */
  signal?: AbortSignal;
  /** Optional metrics sink. */
  metrics?: SettlementMetrics;
  /** Optional callback invoked as each candidate completes. */
  onProgress?: (progress: StaleReconcileProgress) => void;
  /** Optional sleep function (useful for deterministic rate-limit tests). */
  sleep?: (ms: number) => Promise<void>;
  /** Optional monotonic clock for rate limiting (default: Date.now). */
  clock?: () => number;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function createSharedRateLimiter(
  rateLimitPerSecond: number,
  clock: () => number,
  sleep: (ms: number) => Promise<void>,
): () => Promise<void> {
  if (rateLimitPerSecond === 0 || !Number.isFinite(rateLimitPerSecond)) {
    return async () => {};
  }
  const minIntervalMs = 1_000 / rateLimitPerSecond;
  let nextAllowedAt = 0;
  let chain: Promise<void> = Promise.resolve();

  return () => {
    const task = chain.then(async () => {
      const now = clock();
      if (nextAllowedAt > now) {
        await sleep(nextAllowedAt - now);
      }
      const afterWait = clock();
      nextAllowedAt = Math.max(nextAllowedAt, afterWait) + minIntervalMs;
    });
    chain = task.catch(() => undefined);
    return task;
  };
}

async function queryCandidates(
  store: TransferStore,
  phases: readonly TransferPhase[],
  updatedBefore: number,
  limit: number | undefined,
): Promise<TransferRecord[]> {
  const candidates: TransferRecord[] = [];
  // An empty phase filter matches every record in a transfer query.
  if (phases.length === 0 || limit === 0) {
    return candidates;
  }
  let cursor: string | undefined;
  do {
    const page: TransferPage = await queryTransferStore(
      store,
      { phase: phases },
      { limit: MAX_TRANSFER_PAGE_LIMIT, cursor },
    );
    for (const record of page.transfers) {
      // Transfer queries cannot filter on updatedAt, so apply the cutoff here.
      if (record.updatedAt > updatedBefore) {
        continue;
      }
      candidates.push(record);
      if (candidates.length === limit) {
        return candidates;
      }
    }
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return candidates;
}

function hasUsableEvidence(
  evidence: TransferEvidence | undefined,
): evidence is TransferEvidence {
  return (
    evidence !== undefined &&
    (evidence.burnTxHash !== undefined || evidence.mintTxHash !== undefined)
  );
}

export async function reconcileStale(
  store: TransferStore,
  options: ReconcileStaleOptions = {},
): Promise<StaleReconcileSummary> {
  const concurrency = options.concurrency ?? DEFAULT_STALE_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError("concurrency must be a positive integer");
  }
  const staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  if (!Number.isFinite(staleAfterMs) || staleAfterMs < 0) {
    throw new RangeError("staleAfterMs must be a non-negative finite number");
  }
  const rateLimitPerSecond =
    options.rateLimitPerSecond ?? DEFAULT_STALE_RATE_LIMIT_PER_SEC;
  if (Number.isNaN(rateLimitPerSecond) || rateLimitPerSecond < 0) {
    throw new RangeError(
      "rateLimitPerSecond must be a non-negative number or Infinity",
    );
  }
  if (
    options.limit !== undefined &&
    (!Number.isInteger(options.limit) || options.limit < 0)
  ) {
    throw new RangeError("limit must be a non-negative integer");
  }

  const clock = options.clock ?? (() => Date.now());
  const startedAt = clock();
  const now = options.now ?? startedAt;
  const phases = options.phases ?? DEFAULT_STALE_PHASES;
  const leaseMs = options.leaseMs ?? DEFAULT_SWEEP_LEASE_MS;
  const ownerPrefix = options.owner ?? `stale-sweeper-${randomUUID()}`;
  const sleep = options.sleep ?? defaultSleep;

  const candidates = await queryCandidates(
    store,
    phases,
    now - staleAfterMs,
    options.limit,
  );

  const acquireSlot = createSharedRateLimiter(rateLimitPerSecond, clock, sleep);

  const results: StaleReconcileRecordResult[] = new Array(candidates.length);
  let repaired = 0;
  let unchanged = 0;
  let failed = 0;
  let skipped = 0;
  let completed = 0;
  let nextIndex = 0;

  const recordOutcome = (index: number, entry: StaleReconcileRecordResult) => {
    results[index] = entry;
    completed += 1;
    if (entry.status === "repaired") {
      repaired += 1;
    } else if (entry.status === "unchanged") {
      unchanged += 1;
    } else if (entry.status === "failed") {
      failed += 1;
    } else {
      skipped += 1;
    }
    options.metrics?.counter("parabola_reconcile_stale_records_total", 1, {
      status: entry.status,
    });
    options.onProgress?.({
      completed,
      total: candidates.length,
      repaired,
      unchanged,
      failed,
      skipped,
      latest: entry,
    });
  };

  async function processCandidate(
    index: number,
    candidate: TransferRecord,
  ): Promise<void> {
    if (options.signal?.aborted) {
      recordOutcome(index, {
        idempotencyKey: candidate.idempotencyKey,
        status: "skipped",
        phase: candidate.phase,
        reason: "aborted",
      });
      return;
    }

    await acquireSlot();

    if (options.signal?.aborted) {
      recordOutcome(index, {
        idempotencyKey: candidate.idempotencyKey,
        status: "skipped",
        phase: candidate.phase,
        reason: "aborted",
      });
      return;
    }

    const recordOwner = `${ownerPrefix}:${index}`;
    const claim = await store.claim(
      candidate.idempotencyKey,
      recordOwner,
      leaseMs,
    );
    if (claim.status === "busy") {
      recordOutcome(index, {
        idempotencyKey: candidate.idempotencyKey,
        status: "skipped",
        phase: candidate.phase,
        reason: "leased",
      });
      return;
    }

    const current = claim.record ?? candidate;
    try {
      const evidence = options.resolveEvidence
        ? await options.resolveEvidence(current)
        : {
            burnTxHash: current.burnTxHash,
            attestationHash: current.attestationHash,
            mintTxHash: current.mintTxHash,
          };

      if (!hasUsableEvidence(evidence)) {
        recordOutcome(index, {
          idempotencyKey: current.idempotencyKey,
          status: "skipped",
          phase: current.phase,
          reason: "no_evidence",
        });
        return;
      }

      const outcome = await reconcileTransfer(store, {
        idempotencyKey: current.idempotencyKey,
        evidence,
        owner: recordOwner,
        leaseMs,
      });

      recordOutcome(index, {
        idempotencyKey: current.idempotencyKey,
        status: outcome.changed ? "repaired" : "unchanged",
        phase: outcome.record.phase,
      });
    } catch (error) {
      if (
        error instanceof TransferConflictError &&
        error.reason === "in_progress"
      ) {
        recordOutcome(index, {
          idempotencyKey: current.idempotencyKey,
          status: "skipped",
          phase: current.phase,
          reason: "leased",
        });
        return;
      }
      recordOutcome(index, {
        idempotencyKey: current.idempotencyKey,
        status: "failed",
        phase: current.phase,
        error,
      });
    } finally {
      await store
        .release(candidate.idempotencyKey, recordOwner)
        .catch(() => undefined);
    }
  }

  const workerCount = Math.min(concurrency, candidates.length);
  const workers: Promise<void>[] = [];
  for (let w = 0; w < workerCount; w += 1) {
    workers.push(
      (async () => {
        while (true) {
          const index = nextIndex;
          if (index >= candidates.length) {
            return;
          }
          nextIndex += 1;
          await processCandidate(index, candidates[index] as TransferRecord);
        }
      })(),
    );
  }

  await Promise.all(workers);

  const finishedAt = clock();
  options.metrics?.histogram(
    "parabola_reconcile_stale_sweep_duration_ms",
    Math.max(0, finishedAt - startedAt),
  );

  return {
    scanned: candidates.length,
    repaired,
    unchanged,
    failed,
    skipped,
    startedAt,
    finishedAt,
    results,
  };
}
