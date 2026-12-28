import { SubmissionTimeoutError } from "../errors.js";

export const DEFAULT_PRIORITY_FEE_PER_GAS = 1_000_000_000n;
export const DEFAULT_REPLACEMENT_BUMP_BPS = 1_500;

export interface ArcGasOptions {
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
  /** Maximum total fee (maxFeePerGas * gasLimit) in wei. */
  maxTotalFee?: bigint;
  /** Milliseconds to wait before sending a same-nonce replacement. */
  replacementTimeoutMs?: number;
  /** Basis-point fee bump for replacement transactions. Default: 1500 (15%). */
  replacementBumpBps?: number;
}

export interface ArcComputedFees {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  estimatedTotalFee: bigint;
}

export class ArcFeeCeilingExceededError extends Error {
  readonly estimatedTotalFee: bigint;
  readonly maxTotalFee: bigint;

  constructor(estimatedTotalFee: bigint, maxTotalFee: bigint) {
    super(
      `Arc estimated total fee ${estimatedTotalFee.toString()} wei exceeds maxTotalFee ceiling (${maxTotalFee.toString()} wei)`,
    );
    this.name = "ArcFeeCeilingExceededError";
    this.estimatedTotalFee = estimatedTotalFee;
    this.maxTotalFee = maxTotalFee;
  }
}

/**
 * Compute EIP-1559 fee parameters from block base fee and priority fee,
 * enforcing the optional `maxTotalFee` ceiling.
 */
export function computeArcGasFees(input: {
  baseFeePerGas: bigint;
  priorityFeePerGas?: bigint;
  gasLimit: bigint;
  options?: ArcGasOptions;
}): ArcComputedFees {
  const maxPriorityFeePerGas =
    input.options?.maxPriorityFeePerGas ??
    input.priorityFeePerGas ??
    DEFAULT_PRIORITY_FEE_PER_GAS;
  const maxFeePerGas =
    input.options?.maxFeePerGas ??
    input.baseFeePerGas * 2n + maxPriorityFeePerGas;

  const estimatedTotalFee = maxFeePerGas * input.gasLimit;
  if (
    input.options?.maxTotalFee !== undefined &&
    estimatedTotalFee > input.options.maxTotalFee
  ) {
    throw new ArcFeeCeilingExceededError(
      estimatedTotalFee,
      input.options.maxTotalFee,
    );
  }

  return { maxFeePerGas, maxPriorityFeePerGas, estimatedTotalFee };
}

/**
 * Bump EIP-1559 fees for a same-nonce replacement transaction, enforcing `maxTotalFee`.
 */
export function bumpArcGasFees(
  current: ArcComputedFees,
  gasLimit: bigint,
  options?: ArcGasOptions,
): ArcComputedFees {
  const bumpBps = BigInt(
    options?.replacementBumpBps ?? DEFAULT_REPLACEMENT_BUMP_BPS,
  );
  const scale = (value: bigint): bigint =>
    (value * (10_000n + bumpBps) + 9_999n) / 10_000n;

  const maxFeePerGas = scale(current.maxFeePerGas);
  const maxPriorityFeePerGas = scale(current.maxPriorityFeePerGas);
  const estimatedTotalFee = maxFeePerGas * gasLimit;

  if (
    options?.maxTotalFee !== undefined &&
    estimatedTotalFee > options.maxTotalFee
  ) {
    throw new ArcFeeCeilingExceededError(
      estimatedTotalFee,
      options.maxTotalFee,
    );
  }

  return { maxFeePerGas, maxPriorityFeePerGas, estimatedTotalFee };
}

export interface SubmitArcWithReplacementParams {
  nonce: number;
  baseFeePerGas: bigint;
  priorityFeePerGas?: bigint;
  gasLimit: bigint;
  gas?: ArcGasOptions;
  sendTransaction: (args: {
    nonce: number;
    maxFeePerGas: bigint;
    maxPriorityFeePerGas: bigint;
  }) => Promise<`0x${string}`>;
  waitForAnyReceipt: (
    hashes: readonly `0x${string}`[],
    timeoutMs: number,
  ) => Promise<`0x${string}` | undefined>;
  onReplacement?: (event: {
    nonce: number;
    originalHash: `0x${string}`;
    replacementHash: `0x${string}`;
  }) => void;
}

export interface ArcReplacementResult {
  hash: `0x${string}`;
  replaced: boolean;
  hashes: readonly `0x${string}`[];
}

/**
 * Submit an Arc transaction with explicit EIP-1559 fees. If it does not confirm
 * within `replacementTimeoutMs`, submit one same-nonce replacement with bumped
 * fees (respecting `maxTotalFee`) and wait on both hashes.
 */
export async function submitArcWithReplacement(
  params: SubmitArcWithReplacementParams,
): Promise<ArcReplacementResult> {
  const initialFees = computeArcGasFees({
    baseFeePerGas: params.baseFeePerGas,
    priorityFeePerGas: params.priorityFeePerGas,
    gasLimit: params.gasLimit,
    options: params.gas,
  });

  const timeoutMs = params.gas?.replacementTimeoutMs ?? 30_000;
  const initialHash = await params.sendTransaction({
    nonce: params.nonce,
    maxFeePerGas: initialFees.maxFeePerGas,
    maxPriorityFeePerGas: initialFees.maxPriorityFeePerGas,
  });

  const firstConfirmed = await params.waitForAnyReceipt(
    [initialHash],
    timeoutMs,
  );
  if (firstConfirmed) {
    return {
      hash: firstConfirmed,
      replaced: false,
      hashes: [initialHash],
    };
  }

  const bumpedFees = bumpArcGasFees(initialFees, params.gasLimit, params.gas);
  const replacementHash = await params.sendTransaction({
    nonce: params.nonce,
    maxFeePerGas: bumpedFees.maxFeePerGas,
    maxPriorityFeePerGas: bumpedFees.maxPriorityFeePerGas,
  });

  params.onReplacement?.({
    nonce: params.nonce,
    originalHash: initialHash,
    replacementHash,
  });

  const bothHashes: readonly `0x${string}`[] = [initialHash, replacementHash];
  const secondConfirmed = await params.waitForAnyReceipt(bothHashes, timeoutMs);
  if (secondConfirmed) {
    return {
      hash: secondConfirmed,
      replaced: secondConfirmed === replacementHash,
      hashes: bothHashes,
    };
  }

  throw new SubmissionTimeoutError(
    `Arc transaction did not confirm after replacement (hashes: ${bothHashes.join(", ")})`,
    replacementHash,
  );
}
