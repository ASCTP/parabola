import {
  IRIS_MAINNET_BASE_URL,
  IRIS_SANDBOX_BASE_URL,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_POLL_TIMEOUT_MS,
} from "../constants.js";
import { AttestationNotReadyError, IrisRequestError } from "../errors.js";
import { abortableSleep } from "../utils/abort.js";
import {
  runInSpan,
  type SettlementTracer,
  type SpanAttributes,
  type TraceContext,
} from "../observability.js";
import {
  assertIrisFeesResponse,
  assertIrisMessagesResponse,
  IrisSchemaError,
} from "./schema.js";
import {
  DEFAULT_RETRY_ATTEMPT_TIMEOUT_MS,
  isRetryableStatus,
  isTransientError,
  type RetryContext,
  retryAfterMs,
  retryRead,
} from "../utils/retry.js";
import type { IrisMessage } from "./types.js";

export interface IrisTraceOptions {
  tracer?: SettlementTracer;
  parentTraceContext?: TraceContext;
  route?: string;
  network?: string;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

function irisAttributes(
  operation: string,
  useSandbox: boolean,
  trace?: IrisTraceOptions,
  extra?: SpanAttributes,
): SpanAttributes {
  const attributes: SpanAttributes = {
    "parabola.iris.operation": operation,
    "parabola.network": trace?.network ?? (useSandbox ? "testnet" : "mainnet"),
  };
  if (trace?.route) {
    attributes["parabola.route"] = trace.route;
  }
  if (trace?.idempotencyKey) {
    attributes["parabola.idempotency_key"] = trace.idempotencyKey;
  }
  if (extra) {
    Object.assign(attributes, extra);
  }
  return attributes;
}

export function irisBaseUrl(useSandbox: boolean): string {
  return useSandbox ? IRIS_SANDBOX_BASE_URL : IRIS_MAINNET_BASE_URL;
}

/** Combines an attempt timeout with a caller's abort signal, when there is one. */
function attemptSignal(
  timeout: AbortSignal,
  caller?: AbortSignal,
): AbortSignal {
  return caller ? AbortSignal.any([timeout, caller]) : timeout;
}

/** No status means the request never got a response, which a retry can fix. */
function isRetryableIrisError(error: unknown): boolean {
  return (
    error instanceof IrisRequestError &&
    (error.status === undefined || isRetryableStatus(error.status))
  );
}

/** Fetches the current Fast Transfer fee (in basis points) for a source/destination domain pair. */
export async function fetchFastTransferFeeBps(
  sourceDomain: number,
  destDomain: number,
  useSandbox: boolean,
  trace?: IrisTraceOptions,
  retry?: RetryContext,
): Promise<number> {
  const url = `${irisBaseUrl(useSandbox)}burn/USDC/fees/${sourceDomain}/${destDomain}`;
  const execute = async (
    onStatus?: (status: number) => void,
  ): Promise<number> => {
    const body = await retryRead(
      "iris.fees",
      async (_attempt, timeout) => {
        const res = await fetch(url, {
          signal: attemptSignal(timeout, trace?.signal),
        });
        onStatus?.(res.status);
        if (!res.ok) {
          throw new IrisRequestError(
            `Iris fees request failed: ${res.status} ${res.statusText}`,
            res.status,
            retryAfterMs(res, Date.now()),
          );
        }
        return assertIrisFeesResponse(await res.json());
      },
      retry,
    );
    const fastEntry = body.find((entry) => entry.finalityThreshold <= 1000);
    return fastEntry?.minimumFee ?? 0;
  };

  if (!trace?.tracer) {
    return execute();
  }

  return runInSpan(
    trace.tracer,
    "parabola.iris.request",
    irisAttributes("fees", useSandbox, trace),
    trace.parentTraceContext,
    (span) =>
      execute((status) =>
        span.setAttribute("http.response.status_code", status),
      ),
  );
}

/**
 * Consecutive unusable responses tolerated before polling gives up. A single 5xx or dropped
 * connection is normal against a public API, and failing the whole transfer on one blip
 * would be worse than the outage it reports. Sustained failure is different: it means
 * something polling cannot fix, so it is surfaced rather than hidden behind the deadline.
 */
const IRIS_MAX_CONSECUTIVE_FAILURES = 5;

type PollOutcome =
  | { kind: "message"; message: IrisMessage; complete: boolean }
  | { kind: "not-indexed" }
  | { kind: "failure"; error: IrisRequestError };

/**
 * Reads the current attestation state for one burn. Iris answers 404 until it has indexed a
 * burn, which is the expected state for the first polls of any new transfer, so a 404 is
 * reported as "not indexed yet" rather than as an error. Everything else that is not a
 * success means the service is unreachable or unhealthy.
 *
 * A message that Iris has indexed but not yet attested is reported as a message with
 * complete: false. Its bytes are already final, so a caller that only needs to know what
 * the burn will do can read it before Circle has signed.
 */
async function pollOnce(
  url: string,
  transactionHash: string,
  useSandbox: boolean,
  operation: "attestation_read" | "attestation_poll",
  attempt: number,
  timeout: AbortSignal,
  trace?: IrisTraceOptions,
): Promise<PollOutcome> {
  const execute = async (
    onStatus?: (status: number) => void,
  ): Promise<PollOutcome> => {
    let res: Response;
    try {
      res = await fetch(url, {
        signal: attemptSignal(timeout, trace?.signal),
      });
    } catch (err) {
      if (trace?.signal?.aborted) {
        throw err;
      }
      const reason = err instanceof Error ? err.message : String(err);
      return {
        kind: "failure",
        error: new IrisRequestError(
          `Iris attestation request for burn ${transactionHash} failed: ${reason}`,
        ),
      };
    }

    onStatus?.(res.status);

    if (res.status === 404) {
      return { kind: "not-indexed" };
    }

    if (!res.ok) {
      return {
        kind: "failure",
        error: new IrisRequestError(
          `Iris attestation request for burn ${transactionHash} failed with ${res.status} ${res.statusText}`,
          res.status,
          retryAfterMs(res, Date.now()),
        ),
      };
    }

    let body: ReturnType<typeof assertIrisMessagesResponse>;
    try {
      body = assertIrisMessagesResponse(await res.json());
    } catch (err) {
      const reason =
        err instanceof IrisSchemaError
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err);
      // A timed out or dropped body read never produced a usable response, so it is a
      // transient connection failure rather than an invalid one.
      if (isTransientError(err)) {
        return {
          kind: "failure",
          error: new IrisRequestError(
            `Iris attestation request for burn ${transactionHash} failed: ${reason}`,
          ),
        };
      }
      return {
        kind: "failure",
        error: new IrisRequestError(
          `Iris attestation response for burn ${transactionHash} was invalid: ${reason}`,
          res.status,
        ),
      };
    }
    const message = body.messages[0];
    if (!message) {
      return { kind: "not-indexed" };
    }
    return {
      kind: "message",
      message,
      complete: message.status === "complete" && Boolean(message.attestation),
    };
  };

  if (!trace?.tracer) {
    return execute();
  }

  return runInSpan(
    trace.tracer,
    "parabola.iris.request",
    irisAttributes(operation, useSandbox, trace, {
      "parabola.tx.burn": transactionHash,
      "parabola.iris.attempt": attempt,
    }),
    trace.parentTraceContext,
    async (span) => {
      const outcome = await execute((status) =>
        span.setAttribute("http.response.status_code", status),
      );
      if (outcome.kind === "failure") {
        span.setAttribute("parabola.iris.outcome", "failure");
        span.recordError(outcome.error);
      } else if (outcome.kind === "not-indexed") {
        span.setAttribute("parabola.iris.outcome", "not_indexed");
      } else {
        span.setAttribute(
          "parabola.iris.outcome",
          outcome.complete ? "complete" : "pending",
        );
      }
      return outcome;
    },
  );
}

function attestationUrl(
  sourceDomain: number,
  transactionHash: string,
  useSandbox: boolean,
): string {
  return `${irisBaseUrl(useSandbox)}messages/${sourceDomain}?transactionHash=${transactionHash}`;
}

/**
 * Reads a burn's attestation state once, without waiting. Returns as soon as Iris has
 * indexed the burn, which happens well before Circle signs it, so a caller that wants to
 * inspect the burn or hand the wait off to a background job does not have to hold a request
 * open for the whole attestation window.
 *
 * The returned message's `status` says whether the attestation itself is ready. Throws
 * AttestationNotReadyError when Iris has not indexed the burn at all yet, which is a
 * retryable state, and IrisRequestError when Iris is unreachable or unhealthy.
 */
export async function getAttestation(params: {
  sourceDomain: number;
  transactionHash: string;
  useSandbox: boolean;
  tracer?: SettlementTracer;
  parentTraceContext?: TraceContext;
  route?: string;
  network?: string;
  idempotencyKey?: string;
  signal?: AbortSignal;
  retry?: RetryContext;
}): Promise<IrisMessage> {
  const url = attestationUrl(
    params.sourceDomain,
    params.transactionHash,
    params.useSandbox,
  );
  // A 404 is a real answer ("not indexed yet") and comes back as an outcome, so only an
  // unreachable or unhealthy Iris is retried.
  const outcome = await retryRead(
    "iris.attestation",
    async (_attempt, timeout) => {
      const result = await pollOnce(
        url,
        params.transactionHash,
        params.useSandbox,
        "attestation_read",
        1,
        timeout,
        params,
      );
      if (result.kind === "failure") {
        throw result.error;
      }
      return result;
    },
    params.retry,
    isRetryableIrisError,
  );

  if (outcome.kind === "message") {
    return outcome.message;
  }
  throw new AttestationNotReadyError(
    `Iris has not indexed burn ${params.transactionHash} yet`,
    params.transactionHash,
  );
}

/**
 * Polls Iris for the attestation of a burn transaction until it is complete or
 * pollTimeout elapses. Resolves with the completed IrisMessage.
 *
 * Throws AttestationNotReadyError when the deadline passes without an attestation, which
 * means the burn is real but unattested and the caller should retry. Throws
 * IrisRequestError, without waiting out the deadline, when Iris is persistently returning
 * responses that polling cannot resolve. Rejects with the signal's reason once `signal`
 * aborts: at once while waiting between polls, or as soon as a request in flight returns.
 */
export async function pollForAttestation(params: {
  sourceDomain: number;
  transactionHash: string;
  useSandbox: boolean;
  pollInterval?: number;
  pollTimeout?: number;
  tracer?: SettlementTracer;
  parentTraceContext?: TraceContext;
  route?: string;
  network?: string;
  idempotencyKey?: string;
  signal?: AbortSignal;
}): Promise<IrisMessage> {
  const pollInterval = params.pollInterval ?? DEFAULT_POLL_INTERVAL_MS;
  const pollTimeout = params.pollTimeout ?? DEFAULT_POLL_TIMEOUT_MS;
  const url = attestationUrl(
    params.sourceDomain,
    params.transactionHash,
    params.useSandbox,
  );

  const deadline = Date.now() + pollTimeout;
  let consecutiveFailures = 0;
  let attempt = 0;

  while (Date.now() < deadline) {
    params.signal?.throwIfAborted();
    attempt += 1;
    const outcome = await pollOnce(
      url,
      params.transactionHash,
      params.useSandbox,
      "attestation_poll",
      attempt,
      AbortSignal.timeout(DEFAULT_RETRY_ATTEMPT_TIMEOUT_MS),
      params,
    );

    if (outcome.kind === "message" && outcome.complete) {
      return outcome.message;
    }

    if (outcome.kind === "failure") {
      consecutiveFailures += 1;
      if (consecutiveFailures >= IRIS_MAX_CONSECUTIVE_FAILURES) {
        throw outcome.error;
      }
    } else {
      consecutiveFailures = 0;
    }

    params.signal?.throwIfAborted();
    await abortableSleep(
      Math.min(pollInterval, Math.max(0, deadline - Date.now())),
      params.signal,
    );
  }

  throw new AttestationNotReadyError(
    `Timed out after ${pollTimeout}ms waiting for Iris attestation of ${params.transactionHash}`,
    params.transactionHash,
  );
}
