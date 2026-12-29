import { ApiKeyNotFoundError } from "./api-keys.js";
import {
  AttestationNotReadyError,
  IrisRequestError,
  SubmissionTimeoutError,
  TransferError,
} from "./errors.js";
import { ApprovalError } from "./execution/approvals.js";
import {
  InvalidIdempotencyKeyError,
  TransferConflictError,
  TransferEvidenceError,
  TransferLeaseLostError,
  TransferNotFoundError,
  TransferPersistenceError,
} from "./execution/errors.js";
import {
  IndexerCursorError,
  InvalidIndexerCursorError,
  InvalidIndexerRangeError,
  InvalidLedgerRangeError,
} from "./indexer/errors.js";
import { InvalidStateTransitionError, KernelError } from "./kernel/errors.js";

export type CliOutputFormat = "table" | "json" | "ndjson";

export const CLI_EXIT_CODES = {
  OK: 0,
  ERROR: 1,
  USAGE: 2,
  NOT_FOUND: 3,
  CONFLICT: 4,
  UPSTREAM: 5,
  PARTIAL: 6,
} as const;

export type CliExitCode = (typeof CLI_EXIT_CODES)[keyof typeof CLI_EXIT_CODES];

export interface CliErrorPayload {
  code: string;
  message: string;
  context: Record<string, unknown>;
}

export class CliUsageError extends Error {
  readonly code = "CLI_USAGE_ERROR";
  readonly context: Record<string, unknown>;

  constructor(message: string, context: Record<string, unknown> = {}) {
    super(message);
    this.name = new.target.name;
    this.context = context;
  }
}

export function serializeJsonValue(_key: string, entry: unknown): unknown {
  if (typeof entry === "bigint") {
    return entry.toString();
  }
  if (entry instanceof Error) {
    return classifyCliError(entry).payload;
  }
  return entry;
}

export function formatJson(value: unknown): string {
  return JSON.stringify(value, serializeJsonValue, 2);
}

export function formatNdjson(value: unknown): string {
  if (Array.isArray(value)) {
    return value
      .map((item) => JSON.stringify(item, serializeJsonValue))
      .join("\n");
  }
  return JSON.stringify(value, serializeJsonValue);
}

export function formatOutput(
  format: CliOutputFormat,
  value: unknown,
  formatTable: () => string,
): string {
  switch (format) {
    case "json":
      return formatJson(value);
    case "ndjson":
      return formatNdjson(value);
    case "table":
      return formatTable();
  }
}

export function classifyCliError(error: unknown): {
  exitCode: CliExitCode;
  payload: CliErrorPayload;
} {
  if (error instanceof CliUsageError) {
    return {
      exitCode: CLI_EXIT_CODES.USAGE,
      payload: {
        code: error.code,
        message: error.message,
        context: error.context,
      },
    };
  }
  if (error instanceof InvalidIdempotencyKeyError) {
    return {
      exitCode: CLI_EXIT_CODES.USAGE,
      payload: {
        code: "INVALID_IDEMPOTENCY_KEY",
        message: error.message,
        context: {},
      },
    };
  }
  if (error instanceof ApiKeyNotFoundError) {
    return {
      exitCode: CLI_EXIT_CODES.NOT_FOUND,
      payload: {
        code: "API_KEY_NOT_FOUND",
        message: error.message,
        context: { id: error.id },
      },
    };
  }
  if (error instanceof TransferNotFoundError) {
    return {
      exitCode: CLI_EXIT_CODES.NOT_FOUND,
      payload: {
        code: "TRANSFER_NOT_FOUND",
        message: error.message,
        context: { idempotencyKey: error.idempotencyKey },
      },
    };
  }
  if (error instanceof TransferConflictError) {
    return {
      exitCode: CLI_EXIT_CODES.CONFLICT,
      payload: {
        code: "TRANSFER_CONFLICT",
        message: error.message,
        context: {
          idempotencyKey: error.record.idempotencyKey,
          reason: error.reason,
          phase: error.record.phase,
        },
      },
    };
  }
  if (error instanceof ApprovalError) {
    return {
      exitCode:
        error.reason === "not_found"
          ? CLI_EXIT_CODES.NOT_FOUND
          : CLI_EXIT_CODES.CONFLICT,
      payload: {
        code: "TRANSFER_APPROVAL_ERROR",
        message: error.message,
        context: {
          idempotencyKey: error.idempotencyKey,
          reason: error.reason,
        },
      },
    };
  }
  if (error instanceof TransferEvidenceError) {
    return {
      exitCode: CLI_EXIT_CODES.CONFLICT,
      payload: {
        code: "TRANSFER_EVIDENCE_ERROR",
        message: error.message,
        context: { idempotencyKey: error.idempotencyKey },
      },
    };
  }
  if (error instanceof TransferLeaseLostError) {
    return {
      exitCode: CLI_EXIT_CODES.CONFLICT,
      payload: {
        code: "TRANSFER_LEASE_LOST",
        message: error.message,
        context: { idempotencyKey: error.idempotencyKey },
      },
    };
  }
  if (error instanceof TransferPersistenceError) {
    return {
      exitCode: CLI_EXIT_CODES.ERROR,
      payload: {
        code: "TRANSFER_PERSISTENCE_ERROR",
        message: error.message,
        context: {
          idempotencyKey: error.record.idempotencyKey,
          phase: error.record.phase,
        },
      },
    };
  }
  if (error instanceof InvalidStateTransitionError) {
    return {
      exitCode: CLI_EXIT_CODES.CONFLICT,
      payload: {
        code: error.code,
        message: error.message,
        context: { from: error.from, event: error.event },
      },
    };
  }
  if (error instanceof KernelError) {
    return {
      exitCode: CLI_EXIT_CODES.CONFLICT,
      payload: {
        code: error.code,
        message: error.message,
        context: {},
      },
    };
  }
  if (error instanceof AttestationNotReadyError) {
    return {
      exitCode: CLI_EXIT_CODES.UPSTREAM,
      payload: {
        code: "ATTESTATION_NOT_READY",
        message: error.message,
        context: { burnTxHash: error.burnTxHash },
      },
    };
  }
  if (error instanceof IrisRequestError) {
    return {
      exitCode: CLI_EXIT_CODES.UPSTREAM,
      payload: {
        code: "IRIS_REQUEST_ERROR",
        message: error.message,
        context: error.status !== undefined ? { status: error.status } : {},
      },
    };
  }
  if (error instanceof SubmissionTimeoutError) {
    return {
      exitCode: CLI_EXIT_CODES.UPSTREAM,
      payload: {
        code: "SUBMISSION_TIMEOUT",
        message: error.message,
        context: { hash: error.hash },
      },
    };
  }
  if (error instanceof TransferError) {
    return {
      exitCode: CLI_EXIT_CODES.UPSTREAM,
      payload: {
        code: error.code ?? "TRANSFER_ERROR",
        message: error.message,
        context: {
          burnTxHash: error.burnTxHash,
          ...(error.attestationHash !== undefined
            ? { attestationHash: error.attestationHash }
            : {}),
        },
      },
    };
  }
  if (error instanceof InvalidIndexerRangeError) {
    return {
      exitCode: CLI_EXIT_CODES.USAGE,
      payload: {
        code: "INVALID_INDEXER_RANGE",
        message: error.message,
        context: {},
      },
    };
  }
  if (error instanceof InvalidLedgerRangeError) {
    return {
      exitCode: CLI_EXIT_CODES.USAGE,
      payload: {
        code: "INVALID_LEDGER_RANGE",
        message: error.message,
        context: {},
      },
    };
  }
  if (error instanceof InvalidIndexerCursorError) {
    return {
      exitCode: CLI_EXIT_CODES.CONFLICT,
      payload: {
        code: "INVALID_INDEXER_CURSOR",
        message: error.message,
        context: {},
      },
    };
  }
  if (error instanceof IndexerCursorError) {
    return {
      exitCode: CLI_EXIT_CODES.CONFLICT,
      payload: {
        code: "INDEXER_CURSOR_ERROR",
        message: error.message,
        context: {},
      },
    };
  }

  return {
    exitCode: CLI_EXIT_CODES.ERROR,
    payload: {
      code: "INTERNAL_ERROR",
      message: error instanceof Error ? error.message : String(error),
      context: {},
    },
  };
}

export function formatCliError(
  format: CliOutputFormat,
  payload: CliErrorPayload,
): string {
  switch (format) {
    case "json":
      return formatJson({ error: payload });
    case "ndjson":
      return formatNdjson({ error: payload });
    case "table":
      return `error [${payload.code}]: ${payload.message}`;
  }
}
