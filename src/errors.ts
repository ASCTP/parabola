import type { TransferPhase } from "./kernel/state.js";

/**
 * Thrown by transfer() for any failure that happens after the source-chain burn has
 * already succeeded: attestation polling (timeout or otherwise), or the destination-chain
 * mint call. Carries burnTxHash so the caller can recover with completeMint() instead of
 * losing track of funds that already left the source chain.
 */
export class TransferError extends Error {
  readonly burnTxHash: string;
  readonly attestationHash?: string;
  /**
   * Machine-readable discriminator for the wrapped failure, set when the underlying error
   * has a type a caller can act on. `"ATTESTATION_NOT_READY"` means the burn is real and
   * the attestation simply has not arrived yet, so the caller should retry rather than
   * treat the transfer as lost. Undefined for failures with no more specific classification.
   */
  readonly code?: TransferErrorCode;
  readonly retryable: boolean;

  constructor(
    message: string,
    burnTxHash: string,
    attestationHash?: string,
    code?: TransferErrorCode,
  ) {
    super(message);
    this.name = "TransferError";
    this.burnTxHash = burnTxHash;
    this.attestationHash = attestationHash;
    this.code = code;
    this.retryable = code === "ATTESTATION_NOT_READY";
  }
}

export type TransferErrorCode = "ATTESTATION_NOT_READY" | "TRANSFER_FAILED";

/**
 * Thrown when a burn has been confirmed on the source chain but Circle has not attested it
 * yet. This is a retryable state rather than a failure: the burn is real, the funds are
 * safe, and the attestation normally arrives within minutes. A service needs to tell this
 * apart from a genuine error because it answers a client with a retryable status in one
 * case and a terminal one in the other, and matching on message text is not a stable
 * contract.
 *
 * Carries burnTxHash so the caller can retry with completeMint() after a delay.
 */
export class AttestationNotReadyError extends Error {
  readonly code = "ATTESTATION_NOT_READY" as const;
  readonly retryable = true as const;
  readonly burnTxHash: string;

  constructor(message: string, burnTxHash: string) {
    super(message);
    this.name = "AttestationNotReadyError";
    this.burnTxHash = burnTxHash;
  }
}

/**
 * Thrown when bytes from outside the library cannot be read as a CCTP V2 burn message or burn
 * body: not hex, or shorter than the V2 minimum. A decoder never throws anything else for
 * malformed input, so a worker can catch this and skip the message.
 */
export class CctpMessageDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CctpMessageDecodeError";
  }
}

/**
 * Thrown when Circle's Iris service returned a response that polling cannot recover from,
 * such as a 5xx. Without this, a persistent Iris outage is indistinguishable from Circle
 * being slow, and the caller only learns something is wrong when the poll window expires.
 */
export class IrisRequestError extends Error {
  readonly code = "IRIS_REQUEST_FAILED" as const;
  readonly retryable: boolean;
  /** HTTP status, or undefined when the request failed before a response arrived. */
  readonly status?: number;
  /** How long Iris asked callers to wait, from its Retry-After header. */
  readonly retryAfterMs?: number;

  constructor(message: string, status?: number, retryAfterMs?: number) {
    super(message);
    this.name = "IrisRequestError";
    this.status = status;
    if (retryAfterMs !== undefined) {
      this.retryAfterMs = retryAfterMs;
    }
    this.retryable = status === undefined || status >= 500 || status === 429;
  }
}

/**
 * Thrown when a transaction was broadcast (a hash exists) but the SDK gave up waiting
 * for on-chain confirmation before it could tell whether it landed. This is genuine
 * uncertainty, not "nothing happened": the transaction may still succeed or fail on
 * its own. Chain-specific submit helpers (writeAndWait on Arc, pollTransactionStatus on
 * Stellar) throw this instead of a bare Error so callers with a hash can act on it,
 * rather than the hash being silently discarded along with the thrown error.
 */
export type StellarSignerErrorCode =
  | "INVALID_ADDRESS"
  | "USER_REJECTED"
  | "WALLET_LOCKED"
  | "UNSUPPORTED_NETWORK"
  | "NETWORK_MISMATCH"
  | "MODIFIED_TRANSACTION"
  | "UNSIGNED_TRANSACTION"
  | "INVALID_SIGNATURE"
  | "INVALID_RESPONSE"
  | "SIGNING_FAILED";

/**
 * Thrown by a Stellar signer adapter, such as the Stellar Wallets Kit adapter from
 * stellarSignerFromKit(), when the wallet refuses to sign, is locked or on the wrong
 * network, or returns an envelope that is not a signed copy of the transaction that was
 * sent. Callers branch on `code` instead of matching wallet-specific message text.
 */
export class StellarSignerError extends Error {
  readonly code: StellarSignerErrorCode;

  constructor(message: string, code: StellarSignerErrorCode, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "StellarSignerError";
    this.code = code;
  }
}

export class SubmissionTimeoutError extends Error {
  readonly code = "SUBMISSION_TIMEOUT" as const;
  readonly retryable = true as const;
  readonly hash: string;

  constructor(message: string, hash: string) {
    super(message);
    this.name = "SubmissionTimeoutError";
    this.hash = hash;
  }
}

/**
 * Thrown when resolving a Solana burn whose transaction has not yet reached
 * finalized commitment (or is not yet visible on the RPC node).
 */
export class SolanaBurnNotFinalizedError extends Error {
  readonly signature: string;

  constructor(signature: string) {
    super(`Solana transaction ${signature} is not finalized`);
    this.name = "SolanaBurnNotFinalizedError";
    this.signature = signature;
  }
}

/**
 * Thrown when a finalized Solana transaction does not contain a valid CCTP V2
 * MessageSent event data account.
 */
export class SolanaNotCctpBurnError extends Error {
  readonly signature: string;

  constructor(signature: string, reason?: string) {
    super(
      reason
        ? `Solana transaction ${signature} is not a CCTP burn: ${reason}`
        : `Solana transaction ${signature} is not a CCTP burn`,
    );
    this.name = "SolanaNotCctpBurnError";
    this.signature = signature;
  }
}

export interface ParabolaErrorMetadata {
  readonly code: string;
  readonly retryable: boolean;
  readonly description: string;
}

export const PARABOLA_ERROR_CODES = {
  TRANSFER_FAILED: {
    code: "TRANSFER_FAILED",
    retryable: false,
    description: "Transfer failed after burn submission",
  },
  ATTESTATION_NOT_READY: {
    code: "ATTESTATION_NOT_READY",
    retryable: true,
    description: "Circle Iris has not attested the burn yet",
  },
  IRIS_REQUEST_FAILED: {
    code: "IRIS_REQUEST_FAILED",
    retryable: true,
    description: "Circle Iris HTTP request failed",
  },
  SUBMISSION_TIMEOUT: {
    code: "SUBMISSION_TIMEOUT",
    retryable: true,
    description: "Transaction broadcast timed out waiting for confirmation",
  },
  INVALID_STATE_TRANSITION: {
    code: "INVALID_STATE_TRANSITION",
    retryable: false,
    description: "Illegal transfer state machine transition",
  },
  TRANSFER_PROGRESS_ERROR: {
    code: "TRANSFER_PROGRESS_ERROR",
    retryable: false,
    description: "Progress callback or kernel step failed",
  },
  INVALID_IDEMPOTENCY_KEY: {
    code: "INVALID_IDEMPOTENCY_KEY",
    retryable: false,
    description: "Idempotency key is empty or invalid",
  },
  TRANSFER_CONFLICT: {
    code: "TRANSFER_CONFLICT",
    retryable: false,
    description: "Transfer record conflicts with existing state or parameters",
  },
  TRANSFER_NOT_FOUND: {
    code: "TRANSFER_NOT_FOUND",
    retryable: false,
    description: "Transfer record was not found",
  },
  TRANSFER_EVIDENCE_CONFLICT: {
    code: "TRANSFER_EVIDENCE_CONFLICT",
    retryable: false,
    description: "Reconciliation evidence conflicts with recorded hashes",
  },
  TRANSFER_LEASE_LOST: {
    code: "TRANSFER_LEASE_LOST",
    retryable: true,
    description: "Worker lost its execution lease before completing",
  },
  TRANSFER_PERSISTENCE_FAILED: {
    code: "TRANSFER_PERSISTENCE_FAILED",
    retryable: true,
    description: "Persisting a transfer record to the store failed",
  },
  REMOTE_STORE_ERROR: {
    code: "REMOTE_STORE_ERROR",
    retryable: true,
    description: "Remote transfer/cursor store HTTP request failed",
  },
} as const satisfies Record<string, ParabolaErrorMetadata>;

const CLASS_NAME_TO_METADATA: Record<
  string,
  { code: string; retryable: boolean }
> = {
  TransferError: PARABOLA_ERROR_CODES.TRANSFER_FAILED,
  InvalidStateTransitionError: PARABOLA_ERROR_CODES.INVALID_STATE_TRANSITION,
  TransferProgressError: PARABOLA_ERROR_CODES.TRANSFER_PROGRESS_ERROR,
  InvalidIdempotencyKeyError: PARABOLA_ERROR_CODES.INVALID_IDEMPOTENCY_KEY,
  TransferConflictError: PARABOLA_ERROR_CODES.TRANSFER_CONFLICT,
  TransferNotFoundError: PARABOLA_ERROR_CODES.TRANSFER_NOT_FOUND,
  TransferEvidenceError: PARABOLA_ERROR_CODES.TRANSFER_EVIDENCE_CONFLICT,
  TransferLeaseLostError: PARABOLA_ERROR_CODES.TRANSFER_LEASE_LOST,
  TransferPersistenceError: PARABOLA_ERROR_CODES.TRANSFER_PERSISTENCE_FAILED,
  RemoteStoreError: PARABOLA_ERROR_CODES.REMOTE_STORE_ERROR,
};

/**
 * Extract the machine-readable Parabola error code from any thrown value,
 * or `undefined` if the value is not a classified Parabola error.
 */
export function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const candidate = error as { code?: unknown; name?: unknown };
  if (typeof candidate.code === "string" && candidate.code.length > 0) {
    return candidate.code;
  }
  if (
    typeof candidate.name === "string" &&
    candidate.name in CLASS_NAME_TO_METADATA
  ) {
    return CLASS_NAME_TO_METADATA[candidate.name]?.code;
  }
  return undefined;
}

/**
 * Determine whether a thrown error represents a retryable condition.
 */
export function isRetryable(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const candidate = error as { retryable?: unknown; name?: unknown };
  if (typeof candidate.retryable === "boolean") {
    return candidate.retryable;
  }
  if (
    typeof candidate.name === "string" &&
    candidate.name in CLASS_NAME_TO_METADATA
  ) {
    return CLASS_NAME_TO_METADATA[candidate.name]?.retryable ?? false;
  }
  return false;
}

/**
 * Thrown when a caller's AbortSignal stops a transfer between two steps. A request or
 * transaction already sent is never interrupted, so the outcome is always known:
 *
 * - No `burnTxHash`: the transfer stopped before the burn was broadcast and nothing was
 *   sent. A durable execution removes its record, so the same idempotency key can run again.
 * - With `burnTxHash`: the burn is on chain. A durable execution keeps its record in
 *   `phase`, the last one it confirmed, and running the same key again resumes it.
 */
export class TransferAbortedError extends Error {
  /** The last phase the transfer confirmed before it stopped. */
  readonly phase: TransferPhase;
  readonly burnTxHash?: string;

  constructor(phase: TransferPhase, burnTxHash?: string, reason?: unknown) {
    super(
      burnTxHash === undefined
        ? `Transfer aborted in phase ${phase}, before the burn was sent`
        : `Transfer aborted in phase ${phase}, after burn ${burnTxHash}; it can be resumed`,
      { cause: reason },
    );
    this.name = "TransferAbortedError";
    this.phase = phase;
    if (burnTxHash !== undefined) {
      this.burnTxHash = burnTxHash;
    }
  }
}

/**
 * Thrown when a preflight check detects that a CCTP burn message's nonce has already
 * been consumed on the destination chain. Avoids submitting a duplicate receiveMessage
 * or mint_and_forward transaction that CCTP would reject on-chain at the caller's gas
 * expense.
 *
 * Carries `burnTxHash`, and when it can be located through destination-chain logs or
 * events, `mintTxHash` and `attestationHash`.
 */
export class AlreadyMintedError extends Error {
  readonly burnTxHash: string;
  readonly mintTxHash?: string;
  readonly attestationHash?: string;

  constructor(
    message: string,
    burnTxHash: string,
    mintTxHash?: string,
    attestationHash?: string,
  ) {
    super(message);
    this.name = "AlreadyMintedError";
    this.burnTxHash = burnTxHash;
    this.mintTxHash = mintTxHash;
    this.attestationHash = attestationHash;
  }
}
