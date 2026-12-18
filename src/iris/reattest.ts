import { IrisRequestError } from "../errors.js";
import { irisBaseUrl, pollForAttestation } from "./poll.js";
import type { IrisMessage } from "./types.js";

export class ReattestationError extends Error {
  readonly nonce: string;
  readonly status?: number;

  constructor(message: string, nonce: string, status?: number) {
    super(message);
    this.name = "ReattestationError";
    this.nonce = nonce;
    this.status = status;
  }
}

export interface ReattestRequestParams {
  nonce: string;
  useSandbox: boolean;
  fetchFn?: typeof fetch;
}

export interface ReattestResponse {
  nonce: string;
  accepted: boolean;
  message?: string;
}

/**
 * Determine whether a CCTP V2 fast-transfer attestation has expired based on
 * the message's `expirationBlockRaw` and the current destination chain height.
 * A zero expirationBlockRaw means the attestation does not expire.
 */
export function isAttestationExpired(
  expirationBlockRaw: bigint,
  currentDestinationBlock: bigint,
): boolean {
  if (expirationBlockRaw === 0n) {
    return false;
  }
  return currentDestinationBlock >= expirationBlockRaw;
}

/**
 * Request a fresh attestation for an expired fast-transfer message via Circle's
 * `POST /v2/reattest/{nonce}` endpoint.
 */
export async function requestReattestation(
  params: ReattestRequestParams,
): Promise<ReattestResponse> {
  const cleanNonce = params.nonce.trim();
  if (cleanNonce === "") {
    throw new ReattestationError("Reattestation nonce must not be empty", "");
  }

  const fetchFn = params.fetchFn ?? fetch;
  const url = `${irisBaseUrl(params.useSandbox)}reattest/${encodeURIComponent(cleanNonce)}`;

  let res: Response;
  try {
    res = await fetchFn(url, {
      method: "POST",
      headers: { accept: "application/json" },
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new IrisRequestError(
      `Iris reattestation request for nonce ${cleanNonce} failed: ${reason}`,
    );
  }

  if (!res.ok) {
    throw new ReattestationError(
      `Iris reattestation for nonce ${cleanNonce} failed with ${res.status} ${res.statusText}`,
      cleanNonce,
      res.status,
    );
  }

  const body = (await res.json().catch(() => ({}))) as { message?: string };
  return {
    nonce: cleanNonce,
    accepted: true,
    message: body.message,
  };
}

export interface ReattestAndPollParams {
  sourceDomain: number;
  transactionHash: string;
  nonce: string;
  useSandbox: boolean;
  pollInterval?: number;
  pollTimeout?: number;
  onReattested?: (event: { nonce: string; transactionHash: string }) => void;
}

/**
 * Request reattestation for an expired burn message and poll Iris for the
 * refreshed attestation.
 */
export async function reattestAndPoll(
  params: ReattestAndPollParams,
): Promise<IrisMessage> {
  await requestReattestation({
    nonce: params.nonce,
    useSandbox: params.useSandbox,
  });
  params.onReattested?.({
    nonce: params.nonce,
    transactionHash: params.transactionHash,
  });
  return pollForAttestation({
    sourceDomain: params.sourceDomain,
    transactionHash: params.transactionHash,
    useSandbox: params.useSandbox,
    pollInterval: params.pollInterval,
    pollTimeout: params.pollTimeout,
  });
}
