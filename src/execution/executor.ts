import { randomUUID } from "node:crypto";
import { mergeTransferCosts } from "../costs.js";
import {
  AlreadyMintedError,
  TransferAbortedError,
  TransferError,
} from "../errors.js";
import type { TransferEventSink } from "../events.js";
import type {
  SettlementKernel,
  TransferProgress,
  TransferRunOptions,
} from "../kernel/contracts.js";
import { TransferProgressError } from "../kernel/errors.js";
import type { TransferPhase } from "../kernel/state.js";
import {
  isValidTraceContext,
  noopTracer,
  runInSpan,
  type SettlementMetrics,
  type SettlementSpan,
  type SettlementTracer,
  type SpanAttributes,
  type TraceContext,
} from "../observability.js";
import type {
  CompleteMintParams,
  TransferParams,
  TransferResult,
} from "../types.js";
import type { TransferWebhookEvent } from "../webhooks/contracts.js";
import {
  TRANSFER_RECORD_SCHEMA_VERSION,
  type TransferRecord,
  type TransferStore,
} from "./contracts.js";
import {
  InvalidIdempotencyKeyError,
  PolicyDeniedError,
  TransferConflictError,
  TransferLeaseLostError,
  TransferPersistenceError,
} from "./errors.js";
import {
  ApprovalError,
  type ApprovalRequirement,
  assertApprovalRequirement,
  expireApprovalRequest,
  isApprovalExpired,
  needsApproval,
  requestApproval,
  TransferAwaitingApprovalError,
} from "./approvals.js";
import { validateTransferMetadataAndTags } from "./metadata.js";
import {
  evaluateTransferPolicy,
  storeUsage,
  type TransferPolicy,
  withPolicyLock,
} from "./policy.js";
import { reconcileRecord } from "./reconciler.js";
import { resultFromRecord } from "./record.js";
import {
  recordAttestationWaitMetrics,
  recordTransferOutcomeMetrics,
  routeLabelFor,
} from "./slo-metrics.js";
import { applyPhaseFailure, emitQuarantineTransition } from "./stuck.js";
import { appendTimelineEntry, appendTransitionEntry } from "./timeline.js";

const DEFAULT_LEASE_MS = 15 * 60_000;

export interface ExecuteTransferOptions {
  idempotencyKey: string;
  owner?: string;
  leaseMs?: number;
  /**
   * Holds a new transfer in `awaiting_approval` instead of burning, and throws
   * `TransferAwaitingApprovalError`. Once approved, execute the same key again to burn.
   */
  approval?: ApprovalRequirement;
  /** Who asked for the transfer. They cannot approve it. */
  requestedBy?: string;
  /**
   * Evaluated after the record is created and before the burn. A loader function is
   * called on every execution, so a policy kept in a file or a store can change.
   */
  policy?: TransferPolicy | (() => TransferPolicy | Promise<TransferPolicy>);
  /** Records `parabola_policy_decisions_total`. */
  metrics?: SettlementMetrics;
  tracer?: SettlementTracer;
  parentTraceContext?: TraceContext;
  maxPhaseAttempts?: number;
  onEvent?: (event: TransferWebhookEvent) => void | Promise<void>;
  /**
   * Stops the execution between steps with a TransferAbortedError and releases the lease.
   * Before the burn, the record is removed and the key can be used again. After it, the
   * record stays in its last confirmed phase, and executing the same key resumes it.
   */
  signal?: AbortSignal;
}

function recordTraceAttributes(
  record: Pick<
    TransferRecord,
    "from" | "to" | "network" | "idempotencyKey" | "burnTxHash" | "mintTxHash"
  >,
  extra?: SpanAttributes,
): SpanAttributes {
  const attributes: SpanAttributes = {
    "parabola.route": `${record.from}->${record.to}`,
    "parabola.from": record.from,
    "parabola.to": record.to,
    "parabola.network": record.network,
    "parabola.idempotency_key": record.idempotencyKey,
  };
  if (record.burnTxHash) {
    attributes["parabola.tx.burn"] = record.burnTxHash;
  }
  if (record.mintTxHash) {
    attributes["parabola.tx.mint"] = record.mintTxHash;
  }
  if (extra) {
    Object.assign(attributes, extra);
  }
  return attributes;
}

export interface ExecuteTransferOutcome {
  record: TransferRecord;
  result: TransferResult;
}

function sourceAddressFor(params: TransferParams): string | undefined {
  if (params.from === "arc") {
    const account = params.signer.walletClient.account;
    if (!account) {
      return undefined;
    }
    return typeof account === "string" ? account : account.address;
  }
  return params.signer.publicKey;
}

function isResumable(record: TransferRecord): boolean {
  return (
    record.burnTxHash !== undefined &&
    (record.phase === "burned" ||
      record.phase === "attesting" ||
      record.phase === "attested" ||
      record.phase === "recoverable")
  );
}

function sameSourceAddress(
  record: TransferRecord,
  params: TransferParams,
): boolean {
  const sourceAddress = sourceAddressFor(params);
  if (record.sourceAddress === undefined || sourceAddress === undefined) {
    return true;
  }
  return (
    record.sourceAddress === sourceAddress ||
    record.sourceAddress.toLowerCase() === sourceAddress.toLowerCase()
  );
}

function assertSameTransfer(
  record: TransferRecord,
  params: TransferParams,
): void {
  const network = params.network ?? "mainnet";
  if (
    record.from !== params.from ||
    record.to !== params.to ||
    record.network !== network ||
    record.amount !== params.amount ||
    record.recipient !== params.recipient ||
    !sameSourceAddress(record, params)
  ) {
    throw new TransferConflictError("mismatch", record);
  }
}

async function replayTransfer(
  store: TransferStore,
  record: TransferRecord,
  result: TransferResult,
): Promise<ExecuteTransferOutcome> {
  if (!record.result) {
    record.result = result;
    try {
      await store.put(record);
    } catch (err) {
      throw new TransferPersistenceError(
        "Failed to persist replayed transfer state",
        record,
        result,
        { cause: err },
      );
    }
  }
  return { record, result };
}

function applyProgress(
  record: TransferRecord,
  progress: TransferProgress,
): void {
  const previousPhase = record.phase;
  if (record.phase !== progress.phase) {
    delete record.stuckNotifiedAt;
  }
  record.phase = progress.phase;
  if (progress.burnTxHash !== undefined) {
    record.burnTxHash = progress.burnTxHash;
  }
  if (progress.attestationHash !== undefined) {
    record.attestationHash = progress.attestationHash;
  }
  if (progress.mintTxHash !== undefined) {
    record.mintTxHash = progress.mintTxHash;
  }
  if (progress.transferMode !== undefined) {
    record.transferMode = progress.transferMode;
  }
  if (progress.fee !== undefined) {
    record.fee = progress.fee;
  }
  if (progress.costs !== undefined) {
    record.costs = mergeTransferCosts(record.costs, progress.costs);
  }
  const now = Date.now();
  record.updatedAt = now;
  appendTransitionEntry(record, {
    from: previousPhase,
    to: progress.phase,
    timestamp: now,
    source: "executor",
    evidence: {
      burnTxHash: progress.burnTxHash,
      attestationHash: progress.attestationHash,
      mintTxHash: progress.mintTxHash,
    },
  });
}

function progressWriter(
  store: TransferStore,
  record: TransferRecord,
  owner: string,
  leaseMs: number,
  metrics?: SettlementMetrics,
  speed?: TransferParams["speed"],
  emit?: TransferEventSink,
): NonNullable<TransferRunOptions["onProgress"]> {
  let attestationStartedAt: number | undefined;
  let attestationRecorded = false;

  return async (progress) => {
    const renewed = await store.renew(record.idempotencyKey, owner, leaseMs);
    if (!renewed) {
      throw new TransferLeaseLostError(record.idempotencyKey);
    }
    const previousPhase = record.phase;
    const now = Date.now();
    if (progress.phase === "attesting" && attestationStartedAt === undefined) {
      attestationStartedAt = now;
    } else if (
      progress.phase === "attested" &&
      !attestationRecorded &&
      attestationStartedAt !== undefined &&
      speed !== undefined
    ) {
      attestationRecorded = true;
      recordAttestationWaitMetrics(metrics, {
        from: record.from,
        to: record.to,
        network: record.network,
        speed,
        waitMs: now - attestationStartedAt,
      });
    }
    applyProgress(record, progress);
    if (metrics && record.phase !== "minted" && record.phase !== "failed") {
      metrics.gauge("parabola_transfer_phase_age_seconds", 0, {
        phase: record.phase,
        route: routeLabelFor(record.from, record.to),
        network: record.network,
      });
    }
    try {
      await store.put(record);
    } catch (err) {
      throw new TransferPersistenceError(
        "Failed to persist transfer progress",
        record,
        undefined,
        { cause: err },
      );
    }
    if (record.phase !== previousPhase) {
      await emit?.(record);
    }
  };
}

function rethrowProgressError(err: unknown, record: TransferRecord): void {
  if (err instanceof TransferProgressError) {
    if (
      err.cause instanceof TransferPersistenceError ||
      err.cause instanceof TransferLeaseLostError
    ) {
      throw err.cause;
    }
    throw new TransferPersistenceError(
      "Transfer progress handler failed",
      record,
      undefined,
      { cause: err.cause },
    );
  }
}

async function persistFailure(
  store: TransferStore,
  record: TransferRecord,
  result?: TransferResult,
): Promise<void> {
  try {
    await store.put(record);
  } catch (err) {
    throw new TransferPersistenceError(
      "Failed to persist transfer failure state",
      record,
      result,
      { cause: err },
    );
  }
}

async function applyTransferPolicy(
  store: TransferStore,
  record: TransferRecord,
  options: ExecuteTransferOptions,
  startBurning: () => Promise<void>,
): Promise<void> {
  try {
    const source = options.policy as NonNullable<
      ExecuteTransferOptions["policy"]
    >;
    const policy = typeof source === "function" ? await source() : source;
    // The record moves to burning inside the lock, so the next evaluation counts it.
    await withPolicyLock(store, policy, async () => {
      const decision = await evaluateTransferPolicy(policy, record, {
        usage: storeUsage(store, policy.id, record.idempotencyKey),
      });
      record.policyDecision = decision;
      options.metrics?.counter("parabola_policy_decisions_total", 1, {
        policy: policy.id,
        decision: decision.allowed ? "allowed" : "denied",
        rule: decision.ruleId ?? "none",
      });
      if (!decision.allowed) {
        const denied = new PolicyDeniedError(decision, record);
        const deniedAt = Date.now();
        appendTransitionEntry(record, {
          from: "planned",
          to: "failed",
          timestamp: deniedAt,
          source: "executor",
          note: denied.message,
        });
        record.phase = "failed";
        record.error = denied.message;
        record.updatedAt = deniedAt;
        await persistFailure(store, record);
        throw denied;
      }
      await startBurning();
    });
  } catch (err) {
    // A policy that could not be loaded or locked decided nothing, so the key stays free.
    if (record.phase === "planned") {
      await store.delete(record.idempotencyKey).catch(() => undefined);
    }
    throw err;
  }
}

/**
 * Nothing was sent before the burn, so the record goes and the key is free again. After
 * the burn, progress has already stored the last confirmed phase, which resume reads.
 */
async function settleAbort(
  store: TransferStore,
  record: TransferRecord,
  err: TransferAbortedError,
): Promise<void> {
  if (err.burnTxHash !== undefined) {
    return;
  }
  try {
    await store.delete(record.idempotencyKey);
  } catch (cause) {
    throw new TransferPersistenceError(
      "Failed to remove aborted transfer",
      record,
      undefined,
      { cause },
    );
  }
}

async function reconcileAlreadyMinted(
  store: TransferStore,
  record: TransferRecord,
  err: AlreadyMintedError,
): Promise<ExecuteTransferOutcome> {
  reconcileRecord(
    record,
    {
      burnTxHash: err.burnTxHash,
      attestationHash: err.attestationHash,
      mintTxHash: err.mintTxHash,
      alreadyMinted: true,
    },
    "executor",
  );
  const result = resultFromRecord(record);
  if (!result) {
    throw new Error(
      `Failed to derive result for already-minted transfer ${record.idempotencyKey}`,
    );
  }
  record.result = result;
  try {
    await store.put(record);
  } catch (putErr) {
    throw new TransferPersistenceError(
      "Failed to persist reconciled already-minted transfer state",
      record,
      result,
      { cause: putErr },
    );
  }
  return { record, result };
}

async function resumeTransfer(
  kernel: SettlementKernel,
  store: TransferStore,
  record: TransferRecord,
  params: TransferParams,
  owner: string,
  leaseMs: number,
  tracer: SettlementTracer,
  parentTraceContext: TraceContext | undefined,
  options: ExecuteTransferOptions,
  emit?: TransferEventSink,
): Promise<ExecuteTransferOutcome> {
  const destinationSigner = params.options?.destinationSigner;
  if (!destinationSigner) {
    throw new TransferConflictError("recoverable", record);
  }

  const resumeParent = record.traceContext ?? parentTraceContext;
  return runInSpan(
    tracer,
    "parabola.transfer.resume",
    recordTraceAttributes(record, { "parabola.transfer.resumed": true }),
    resumeParent,
    async (span) => {
      const spanContext = isValidTraceContext(span.context)
        ? span.context
        : record.traceContext;
      if (!record.traceContext && spanContext) {
        record.traceContext = spanContext;
      }

      const resumeParams = {
        from: record.from,
        to: record.to,
        burnTxHash: record.burnTxHash,
        network: record.network,
        signer: destinationSigner,
        options: params.options,
      } as unknown as CompleteMintParams;

      let completed: Awaited<ReturnType<typeof kernel.completeMint>>;
      try {
        completed = await kernel.completeMint(resumeParams, {
          onProgress: progressWriter(
            store,
            record,
            owner,
            leaseMs,
            options.metrics,
            params.speed,
            emit,
          ),
          traceContext: spanContext,
          idempotencyKey: record.idempotencyKey,
          metrics: options.metrics,
          signal: options.signal,
        });
      } catch (err) {
        rethrowProgressError(err, record);
        if (err instanceof AlreadyMintedError) {
          return reconcileAlreadyMinted(store, record, err);
        }
        if (err instanceof TransferAbortedError) {
          throw err;
        }
        const previousPhase = record.phase;
        const message = err instanceof Error ? err.message : String(err);
        const failedAt = Date.now();
        record.phase = "recoverable";
        const { transitionedToQuarantined } = applyPhaseFailure(record, err, {
          phase: "recoverable",
          maxPhaseAttempts: options.maxPhaseAttempts,
          now: failedAt,
        });
        appendTransitionEntry(record, {
          from: previousPhase,
          to: "recoverable",
          timestamp: failedAt,
          source: "executor",
          evidence: {
            burnTxHash: record.burnTxHash,
            attestationHash: record.attestationHash,
          },
          note: message,
        });
        await persistFailure(store, record);
        recordTransferOutcomeMetrics(options.metrics, {
          outcome: "recoverable",
          from: record.from,
          to: record.to,
          network: record.network,
          speed: params.speed,
          durationMs: Date.now() - record.createdAt,
        });
        if (transitionedToQuarantined) {
          await emitQuarantineTransition(
            record,
            "recoverable",
            failedAt,
            options.metrics,
            options.onEvent,
          );
        }
        if (record.phase !== previousPhase) {
          await emit?.(record);
        }
        throw err;
      }

      const result: TransferResult = {
        status: "success",
        transferMode: record.transferMode ?? "standard",
        burnTxHash: record.burnTxHash ?? "",
        attestationHash: completed.attestationHash,
        mintTxHash: completed.mintTxHash,
        fee: record.fee ?? "0",
        durationMs: Date.now() - record.createdAt,
        ...(record.costs ? { costs: record.costs } : {}),
      };
      const previousPhase = record.phase;
      const completedAt = Date.now();
      record.phase = "minted";
      record.attestationHash = completed.attestationHash;
      record.mintTxHash = completed.mintTxHash;
      record.durationMs = result.durationMs;
      record.result = result;
      delete record.error;
      delete record.stuckNotifiedAt;
      record.updatedAt = completedAt;
      if (previousPhase !== "minted") {
        appendTransitionEntry(record, {
          from: previousPhase,
          to: "minted",
          timestamp: completedAt,
          source: "executor",
          evidence: {
            burnTxHash: record.burnTxHash,
            attestationHash: completed.attestationHash,
            mintTxHash: completed.mintTxHash,
          },
        });
      }
      span.setAttribute("parabola.tx.mint", completed.mintTxHash);
      span.setAttribute("parabola.phase", record.phase);

      try {
        await store.put(record);
      } catch (err) {
        throw new TransferPersistenceError(
          "Failed to persist recovered transfer state",
          record,
          result,
          { cause: err },
        );
      }
      if (record.phase !== previousPhase) {
        await emit?.(record);
      }

      recordTransferOutcomeMetrics(options.metrics, {
        outcome: "recovered",
        from: record.from,
        to: record.to,
        network: record.network,
        speed: params.speed,
        durationMs: result.durationMs,
      });

      return { record, result };
    },
  );
}

async function burnTransfer(
  kernel: SettlementKernel,
  store: TransferStore,
  record: TransferRecord,
  params: TransferParams,
  owner: string,
  leaseMs: number,
  options: ExecuteTransferOptions,
  span: SettlementSpan,
  emit?: TransferEventSink,
): Promise<ExecuteTransferOutcome> {
  const traceContext = isValidTraceContext(span.context)
    ? span.context
    : undefined;
  const startBurning = async () => {
    const burnStartedAt = Date.now();
    record.phase = "burning";
    record.updatedAt = burnStartedAt;
    appendTransitionEntry(record, {
      from: "planned",
      to: "burning",
      timestamp: burnStartedAt,
      source: "executor",
    });
    try {
      await store.put(record);
    } catch (err) {
      throw new TransferPersistenceError(
        "Failed to persist transfer start",
        record,
        undefined,
        { cause: err },
      );
    }
  };
  if (options.policy) {
    try {
      await applyTransferPolicy(store, record, options, startBurning);
    } catch (err) {
      // Emitted here so handlers do not run while the policy lock is held.
      if (err instanceof PolicyDeniedError) {
        await emit?.(record);
      }
      throw err;
    }
  } else {
    await startBurning();
  }
  await emit?.(record);

  let result: TransferResult;
  try {
    result = await kernel.transfer(params, {
      onProgress: progressWriter(
        store,
        record,
        owner,
        leaseMs,
        options.metrics,
        params.speed,
        emit,
      ),
      traceContext,
      idempotencyKey: record.idempotencyKey,
      metrics: options.metrics,
      signal: options.signal,
    });
  } catch (err) {
    rethrowProgressError(err, record);
    if (err instanceof AlreadyMintedError) {
      return reconcileAlreadyMinted(store, record, err);
    }
    if (err instanceof TransferAbortedError) {
      await settleAbort(store, record, err);
      throw err;
    }
    const previousPhase = record.phase;
    const failedAt = Date.now();
    let failurePhase: TransferPhase;
    if (err instanceof TransferError) {
      failurePhase = "recoverable";
      record.phase = failurePhase;
      record.burnTxHash = err.burnTxHash;
      span.setAttribute("parabola.tx.burn", err.burnTxHash);
      if (err.attestationHash !== undefined) {
        record.attestationHash = err.attestationHash;
      }
      appendTransitionEntry(record, {
        from: previousPhase,
        to: "recoverable",
        timestamp: failedAt,
        source: "executor",
        evidence: {
          burnTxHash: err.burnTxHash,
          attestationHash: err.attestationHash,
        },
        note: err.message,
      });
    } else {
      const message = err instanceof Error ? err.message : String(err);
      failurePhase = "failed";
      record.phase = failurePhase;
      appendTransitionEntry(record, {
        from: previousPhase,
        to: "failed",
        timestamp: failedAt,
        source: "executor",
        note: message,
      });
    }
    const { transitionedToQuarantined } = applyPhaseFailure(record, err, {
      phase: failurePhase,
      maxPhaseAttempts: options.maxPhaseAttempts,
      now: failedAt,
    });
    span.setAttribute("parabola.phase", record.phase);
    await persistFailure(store, record);
    recordTransferOutcomeMetrics(options.metrics, {
      outcome: failurePhase === "recoverable" ? "recoverable" : "failed",
      from: record.from,
      to: record.to,
      network: record.network,
      speed: params.speed,
      durationMs: Date.now() - record.createdAt,
    });
    if (transitionedToQuarantined) {
      await emitQuarantineTransition(
        record,
        failurePhase,
        failedAt,
        options.metrics,
        options.onEvent,
      );
    }
    if (record.phase !== previousPhase) {
      await emit?.(record);
    }
    throw err;
  }

  const previousPhase = record.phase as TransferPhase;
  const finishedAt = Date.now();
  const targetPhase = result.status === "success" ? "minted" : "pending";
  record.phase = targetPhase;
  record.result = result;
  record.burnTxHash = result.burnTxHash;
  record.attestationHash = result.attestationHash || undefined;
  record.mintTxHash = result.mintTxHash || undefined;
  if (result.status === "success") {
    record.durationMs = result.durationMs;
  }
  record.updatedAt = finishedAt;
  delete record.error;
  delete record.stuckNotifiedAt;
  if (previousPhase !== targetPhase) {
    appendTransitionEntry(record, {
      from: previousPhase,
      to: targetPhase,
      timestamp: finishedAt,
      source: "executor",
      evidence: {
        burnTxHash: result.burnTxHash,
        attestationHash: result.attestationHash || undefined,
        mintTxHash: result.mintTxHash || undefined,
      },
    });
  }
  span.setAttribute("parabola.tx.burn", result.burnTxHash);
  if (result.mintTxHash) {
    span.setAttribute("parabola.tx.mint", result.mintTxHash);
  }
  span.setAttribute("parabola.phase", record.phase);

  try {
    await store.put(record);
  } catch (err) {
    throw new TransferPersistenceError(
      "Failed to persist completed transfer state",
      record,
      result,
      { cause: err },
    );
  }

  const outcome =
    params.speed === "fast" && result.transferMode === "standard"
      ? "fallback_standard"
      : result.status === "success"
        ? "success"
        : "pending";
  recordTransferOutcomeMetrics(options.metrics, {
    outcome,
    from: record.from,
    to: record.to,
    network: record.network,
    speed: params.speed,
    durationMs: result.durationMs,
  });
  if (record.phase !== previousPhase) {
    await emit?.(record);
  }

  return { record, result };
}

async function resolveClaimedRecord(
  kernel: SettlementKernel,
  store: TransferStore,
  record: TransferRecord,
  params: TransferParams,
  owner: string,
  leaseMs: number,
  tracer: SettlementTracer,
  parentTraceContext: TraceContext | undefined,
  options: ExecuteTransferOptions,
  emit?: TransferEventSink,
): Promise<ExecuteTransferOutcome> {
  assertSameTransfer(record, params);
  if (record.quarantined === true) {
    throw new TransferConflictError("quarantined", record);
  }
  const replayed = resultFromRecord(record);
  if (replayed) {
    return replayTransfer(store, record, replayed);
  }
  if (isResumable(record)) {
    return resumeTransfer(
      kernel,
      store,
      record,
      params,
      owner,
      leaseMs,
      tracer,
      parentTraceContext,
      options,
      emit,
    );
  }
  if (record.phase === "awaiting_approval") {
    const now = Date.now();
    if (isApprovalExpired(record, now)) {
      expireApprovalRequest(record, now);
      await persistFailure(store, record);
      await emit?.(record);
      throw new ApprovalError("expired", record.idempotencyKey, record);
    }
    throw new TransferAwaitingApprovalError(record);
  }
  // Approved and not yet burned: this retry is what moves the funds.
  if (
    record.phase === "planned" &&
    record.approval?.status === "approved" &&
    record.burnTxHash === undefined
  ) {
    return runInSpan(
      tracer,
      "parabola.transfer",
      recordTraceAttributes(record),
      record.traceContext ?? parentTraceContext,
      (span) =>
        burnTransfer(
          kernel,
          store,
          record,
          params,
          owner,
          leaseMs,
          options,
          span,
          emit,
        ),
    );
  }
  if (record.phase === "recoverable") {
    throw new TransferConflictError("recoverable", record);
  }
  if (record.phase === "failed") {
    throw new TransferConflictError("failed", record);
  }
  throw new TransferConflictError("in_progress", record);
}

export async function executeTransfer(
  kernel: SettlementKernel,
  store: TransferStore,
  params: TransferParams,
  options: ExecuteTransferOptions,
  emit?: TransferEventSink,
): Promise<ExecuteTransferOutcome> {
  const idempotencyKey = options.idempotencyKey.trim();
  if (!idempotencyKey) {
    throw new InvalidIdempotencyKeyError();
  }
  const { metadata, tags } = validateTransferMetadataAndTags(
    params.metadata,
    params.tags,
  );
  if (options.approval) {
    assertApprovalRequirement(options.approval);
  }
  const owner = options.owner ?? randomUUID();
  const leaseMs =
    options.leaseMs ??
    Math.max(DEFAULT_LEASE_MS, (params.options?.pollTimeout ?? 0) + 60_000);
  const tracer = options.tracer ?? noopTracer;

  const observed = await store.get(idempotencyKey);
  if (observed) {
    assertSameTransfer(observed, params);
    if (observed.quarantined === true) {
      throw new TransferConflictError("quarantined", observed);
    }
    const replayed = resultFromRecord(observed);
    if (replayed) {
      return replayTransfer(store, observed, replayed);
    }
  }

  const claim = await store.claim(idempotencyKey, owner, leaseMs);
  if (claim.status === "busy") {
    const record = claim.record ?? (await store.get(idempotencyKey));
    if (!record) {
      throw new Error(`Transfer ${idempotencyKey} disappeared from the store`);
    }
    assertSameTransfer(record, params);
    if (
      record.result &&
      (record.phase === "minted" || record.phase === "pending")
    ) {
      return { record, result: record.result };
    }
    throw new TransferConflictError("in_progress", record);
  }

  try {
    if (claim.record) {
      return await resolveClaimedRecord(
        kernel,
        store,
        claim.record,
        params,
        owner,
        leaseMs,
        tracer,
        options.parentTraceContext,
        options,
        emit,
      );
    }

    const now = Date.now();
    const network = params.network ?? "mainnet";
    return await runInSpan(
      tracer,
      "parabola.transfer",
      {
        "parabola.route": `${params.from}->${params.to}`,
        "parabola.from": params.from,
        "parabola.to": params.to,
        "parabola.network": network,
        "parabola.idempotency_key": idempotencyKey,
      },
      options.parentTraceContext,
      async (rootSpan) => {
        const traceContext = isValidTraceContext(rootSpan.context)
          ? rootSpan.context
          : undefined;
        const record: TransferRecord = {
          schemaVersion: TRANSFER_RECORD_SCHEMA_VERSION,
          idempotencyKey,
          phase: "planned",
          from: params.from,
          to: params.to,
          network,
          amount: params.amount,
          recipient: params.recipient,
          sourceAddress: sourceAddressFor(params),
          ...(metadata === undefined ? {} : { metadata }),
          ...(tags === undefined ? {} : { tags }),
          ...(traceContext ? { traceContext } : {}),
          createdAt: now,
          updatedAt: now,
        };
        appendTimelineEntry(record, {
          to: "planned",
          timestamp: now,
          source: "executor",
        });

        if (!(await store.create(record))) {
          const raced = await store.get(idempotencyKey);
          if (!raced) {
            throw new Error(
              `Transfer ${idempotencyKey} disappeared from the store`,
            );
          }
          return await resolveClaimedRecord(
            kernel,
            store,
            raced,
            params,
            owner,
            leaseMs,
            tracer,
            options.parentTraceContext,
            options,
            emit,
          );
        }

        if (
          options.approval &&
          needsApproval(options.approval, record.amount)
        ) {
          requestApproval(record, options.approval, options.requestedBy);
          try {
            await store.put(record);
          } catch (err) {
            throw new TransferPersistenceError(
              "Failed to persist approval request",
              record,
              undefined,
              { cause: err },
            );
          }
          throw new TransferAwaitingApprovalError(record);
        }

        return await burnTransfer(
          kernel,
          store,
          record,
          params,
          owner,
          leaseMs,
          options,
          rootSpan,
          emit,
        );
      },
    );
  } finally {
    await store.release(idempotencyKey, owner).catch(() => undefined);
  }
}
