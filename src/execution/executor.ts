import { randomUUID } from "node:crypto";
import { TransferError } from "../errors.js";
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
import {
  TRANSFER_RECORD_SCHEMA_VERSION,
  type TransferRecord,
  type TransferStore,
} from "./contracts.js";
import {
  InvalidIdempotencyKeyError,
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
  ScreeningDeniedError,
  type ScreeningOptions,
  screeningStillValid,
  screenRecord,
  type TransferScreening,
} from "./screening.js";
import { resultFromRecord } from "./record.js";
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
   * Screens the transfer last, after any approval hold and before the burn. A `review`
   * decision holds the transfer for `reviewApprovals` approvers.
   */
  screening?: ScreeningOptions;
  /** Records screening decisions and provider failures. */
  metrics?: SettlementMetrics;
  tracer?: SettlementTracer;
  parentTraceContext?: TraceContext;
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
): NonNullable<TransferRunOptions["onProgress"]> {
  return async (progress) => {
    const renewed = await store.renew(record.idempotencyKey, owner, leaseMs);
    if (!renewed) {
      throw new TransferLeaseLostError(record.idempotencyKey);
    }
    applyProgress(record, progress);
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

async function resumeTransfer(
  kernel: SettlementKernel,
  store: TransferStore,
  record: TransferRecord,
  params: TransferParams,
  owner: string,
  leaseMs: number,
  tracer: SettlementTracer,
  parentTraceContext?: TraceContext,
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
          onProgress: progressWriter(store, record, owner, leaseMs),
          traceContext: spanContext,
          idempotencyKey: record.idempotencyKey,
        });
      } catch (err) {
        rethrowProgressError(err, record);
        const previousPhase = record.phase;
        const message = err instanceof Error ? err.message : String(err);
        const now = Date.now();
        record.phase = "recoverable";
        record.error = message;
        record.updatedAt = now;
        appendTransitionEntry(record, {
          from: previousPhase,
          to: "recoverable",
          timestamp: now,
          source: "executor",
          evidence: {
            burnTxHash: record.burnTxHash,
            attestationHash: record.attestationHash,
          },
          note: message,
        });
        await persistFailure(store, record);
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
      };
      const previousPhase = record.phase;
      const completedAt = Date.now();
      record.phase = "minted";
      record.attestationHash = completed.attestationHash;
      record.mintTxHash = completed.mintTxHash;
      record.durationMs = result.durationMs;
      record.result = result;
      delete record.error;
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

      return { record, result };
    },
  );
}

async function screenBeforeBurn(
  store: TransferStore,
  record: TransferRecord,
  options: ExecuteTransferOptions,
): Promise<void> {
  const screening = options.screening;
  if (!screening || screeningStillValid(record, Date.now())) {
    return;
  }
  let decision: TransferScreening;
  try {
    decision = await screenRecord(record, screening, options.metrics);
  } catch (err) {
    // A new record that failed closed decided nothing, so the key stays free to retry.
    if (record.phase === "planned" && !record.approval) {
      await store.delete(record.idempotencyKey).catch(() => undefined);
    }
    throw err;
  }
  record.screening = decision;
  record.updatedAt = Date.now();
  if (decision.decision === "deny") {
    const denied = new ScreeningDeniedError(decision, record);
    record.phase = "failed";
    record.error = denied.message;
    await persistFailure(store, record);
    throw denied;
  }
  if (decision.decision === "review") {
    requestApproval(
      record,
      {
        required: screening.reviewApprovals ?? 1,
        ...(screening.reviewExpiresInMs === undefined
          ? {}
          : { expiresInMs: screening.reviewExpiresInMs }),
      },
      options.requestedBy ?? record.approval?.requestedBy,
    );
    try {
      await store.put(record);
    } catch (err) {
      throw new TransferPersistenceError(
        "Failed to persist screening review",
        record,
        undefined,
        { cause: err },
      );
    }
    throw new TransferAwaitingApprovalError(record);
  }
}

async function runTransfer(
  kernel: SettlementKernel,
  store: TransferStore,
  record: TransferRecord,
  params: TransferParams,
  owner: string,
  leaseMs: number,
  span: SettlementSpan,
  traceContext: TraceContext | undefined,
): Promise<ExecuteTransferOutcome> {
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

  let result: TransferResult;
  try {
    result = await kernel.transfer(params, {
      onProgress: progressWriter(store, record, owner, leaseMs),
      traceContext,
      idempotencyKey: record.idempotencyKey,
    });
  } catch (err) {
    rethrowProgressError(err, record);
    const previousPhase = record.phase;
    const failedAt = Date.now();
    if (err instanceof TransferError) {
      record.phase = "recoverable";
      record.burnTxHash = err.burnTxHash;
      span.setAttribute("parabola.tx.burn", err.burnTxHash);
      if (err.attestationHash !== undefined) {
        record.attestationHash = err.attestationHash;
      }
      record.error = err.message;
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
      record.phase = "failed";
      record.error = message;
      appendTransitionEntry(record, {
        from: previousPhase,
        to: "failed",
        timestamp: failedAt,
        source: "executor",
        note: message,
      });
    }
    span.setAttribute("parabola.phase", record.phase);
    record.updatedAt = failedAt;
    await persistFailure(store, record);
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

  return { record, result };
}

async function resolveClaimedRecord(
  kernel: SettlementKernel,
  store: TransferStore,
  record: TransferRecord,
  params: TransferParams,
  options: ExecuteTransferOptions,
  owner: string,
  leaseMs: number,
  tracer: SettlementTracer,
  parentTraceContext?: TraceContext,
): Promise<ExecuteTransferOutcome> {
  assertSameTransfer(record, params);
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
    );
  }
  if (record.phase === "awaiting_approval") {
    const now = Date.now();
    if (isApprovalExpired(record, now)) {
      expireApprovalRequest(record, now);
      await persistFailure(store, record);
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
      async (span) => {
        const traceContext = isValidTraceContext(span.context)
          ? span.context
          : record.traceContext;
        await screenBeforeBurn(store, record, options);
        return runTransfer(
          kernel,
          store,
          record,
          params,
          owner,
          leaseMs,
          span,
          traceContext,
        );
      },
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
        options,
        owner,
        leaseMs,
        tracer,
        options.parentTraceContext,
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
            options,
            owner,
            leaseMs,
            tracer,
            options.parentTraceContext,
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

        await screenBeforeBurn(store, record, options);
        return await runTransfer(
          kernel,
          store,
          record,
          params,
          owner,
          leaseMs,
          rootSpan,
          traceContext,
        );
      },
    );
  } finally {
    await store.release(idempotencyKey, owner).catch(() => undefined);
  }
}
