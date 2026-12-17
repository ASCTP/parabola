import { setTimeout as delay } from "node:timers/promises";

export type BatchingMode = "auto" | "off";

export interface Eip5792WalletRequest {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

export interface Eip5792Call {
  to: `0x${string}`;
  data: `0x${string}`;
  value?: `0x${string}`;
}

export class Eip5792BatchError extends Error {
  readonly batchId: string;
  readonly batchStatus: string | number;

  constructor(message: string, batchId: string, batchStatus: string | number) {
    super(message);
    this.name = "Eip5792BatchError";
    this.batchId = batchId;
    this.batchStatus = batchStatus;
  }
}

/**
 * Detect EIP-5792 atomic batch support via `wallet_getCapabilities`.
 * Returns `false` if the wallet does not support the method or does not
 * advertise atomic batching on `chainId`.
 */
export async function supportsAtomicBatching(
  wallet: Eip5792WalletRequest,
  account: `0x${string}`,
  chainId: number,
): Promise<boolean> {
  let capabilities: unknown;
  try {
    capabilities = await wallet.request({
      method: "wallet_getCapabilities",
      params: [account],
    });
  } catch {
    return false;
  }

  if (typeof capabilities !== "object" || capabilities === null) {
    return false;
  }

  const chainHex = `0x${chainId.toString(16)}`;
  const chainCaps = (capabilities as Record<string, unknown>)[chainHex] as
    | {
        atomicBatch?: { supported?: boolean };
        atomic?: { status?: string };
      }
    | undefined;

  if (!chainCaps) {
    return false;
  }
  if (chainCaps.atomicBatch?.supported === true) {
    return true;
  }
  return (
    chainCaps.atomic?.status === "supported" ||
    chainCaps.atomic?.status === "ready"
  );
}

export interface SendAtomicBatchParams {
  wallet: Eip5792WalletRequest;
  account: `0x${string}`;
  chainId: number;
  calls: readonly Eip5792Call[];
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface AtomicBatchResult {
  batchId: string;
  transactionHash: `0x${string}`;
}

interface CallsStatusResponse {
  status: string | number;
  receipts?: Array<{
    transactionHash?: `0x${string}`;
    status?: string | number;
  }>;
}

/**
 * Submit an atomic EIP-5792 batch via `wallet_sendCalls` and poll
 * `wallet_getCallsStatus` until confirmed or failed.
 */
export async function sendAtomicApproveAndBurnBatch(
  params: SendAtomicBatchParams,
): Promise<AtomicBatchResult> {
  const chainHex = `0x${params.chainId.toString(16)}`;
  const sendResult = await params.wallet.request({
    method: "wallet_sendCalls",
    params: [
      {
        version: "2.0.0",
        chainId: chainHex,
        from: params.account,
        atomicRequired: true,
        calls: params.calls,
      },
    ],
  });

  const batchId =
    typeof sendResult === "string"
      ? sendResult
      : (sendResult as { id?: string } | null)?.id;
  if (!batchId) {
    throw new Eip5792BatchError(
      "wallet_sendCalls did not return a batch identifier",
      "",
      "INVALID_RESPONSE",
    );
  }

  const pollIntervalMs = params.pollIntervalMs ?? 1_000;
  const pollTimeoutMs = params.pollTimeoutMs ?? 120_000;
  const sleepFn = params.sleep ?? ((ms: number) => delay(ms));
  const deadline = Date.now() + pollTimeoutMs;

  while (Date.now() < deadline) {
    const statusRes = (await params.wallet.request({
      method: "wallet_getCallsStatus",
      params: [batchId],
    })) as CallsStatusResponse;

    const status = statusRes?.status;
    if (status === "PENDING" || status === 100) {
      await sleepFn(pollIntervalMs);
      continue;
    }

    if (status === "CONFIRMED" || status === 200) {
      const receipts = statusRes.receipts ?? [];
      const failedReceipt = receipts.find(
        (r) => r.status === "0x0" || r.status === 0 || r.status === "reverted",
      );
      if (failedReceipt) {
        throw new Eip5792BatchError(
          `Atomic batch ${batchId} contained a reverted receipt`,
          batchId,
          status,
        );
      }
      const lastReceipt = receipts[receipts.length - 1];
      if (!lastReceipt?.transactionHash) {
        throw new Eip5792BatchError(
          `Atomic batch ${batchId} confirmed without a burn transaction hash`,
          batchId,
          status,
        );
      }
      return {
        batchId,
        transactionHash: lastReceipt.transactionHash,
      };
    }

    throw new Eip5792BatchError(
      `Atomic batch ${batchId} failed with status ${String(status)}`,
      batchId,
      status ?? "UNKNOWN",
    );
  }

  throw new Eip5792BatchError(
    `Timed out waiting for atomic batch ${batchId} to confirm`,
    batchId,
    "TIMEOUT",
  );
}
