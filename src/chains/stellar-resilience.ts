export const DEFAULT_RESOURCE_FEE_HEADROOM_BPS = 1_500;
export const DEFAULT_INCLUSION_FEE_HEADROOM_STROOPS = 1_000;
export const DEFAULT_MAX_STELLAR_FEE_STROOPS = 10_000_000;

export class StellarRestoreError extends Error {
  readonly transactionHash?: string;

  constructor(message: string, transactionHash?: string) {
    super(message);
    this.name = "StellarRestoreError";
    this.transactionHash = transactionHash;
  }
}

export class StellarFeeCapExceededError extends Error {
  readonly requiredFeeStroops: number;
  readonly maxFeeStroops: number;

  constructor(requiredFeeStroops: number, maxFeeStroops: number) {
    super(
      `Stellar transaction fee ${requiredFeeStroops} stroops exceeds configured maxStellarFee (${maxFeeStroops} stroops)`,
    );
    this.name = "StellarFeeCapExceededError";
    this.requiredFeeStroops = requiredFeeStroops;
    this.maxFeeStroops = maxFeeStroops;
  }
}

export class StellarSubmissionFailedError extends Error {
  readonly transactionHash: string;
  readonly resultCode: string;

  constructor(transactionHash: string, resultCode: string) {
    super(
      `Stellar transaction ${transactionHash} failed with result code ${resultCode}`,
    );
    this.name = "StellarSubmissionFailedError";
    this.transactionHash = transactionHash;
    this.resultCode = resultCode;
  }
}

export interface StellarFeeHeadroomInput {
  simulatedResourceFee: number;
  baseInclusionFee?: number;
  resourceHeadroomBps?: number;
  inclusionHeadroomStroops?: number;
  maxStellarFee?: number;
}

export interface StellarFeeHeadroomResult {
  resourceFee: number;
  inclusionFee: number;
  totalFee: number;
}

/**
 * Add headroom to Soroban simulated resource and inclusion fees and enforce `maxStellarFee`.
 */
export function computeStellarFeeWithHeadroom(
  input: StellarFeeHeadroomInput,
): StellarFeeHeadroomResult {
  const bps = input.resourceHeadroomBps ?? DEFAULT_RESOURCE_FEE_HEADROOM_BPS;
  const inclusionBase = input.baseInclusionFee ?? 100;
  const inclusionHeadroom =
    input.inclusionHeadroomStroops ?? DEFAULT_INCLUSION_FEE_HEADROOM_STROOPS;
  const cap = input.maxStellarFee ?? DEFAULT_MAX_STELLAR_FEE_STROOPS;

  const resourceFee =
    input.simulatedResourceFee +
    Math.ceil((input.simulatedResourceFee * bps) / 10_000);
  const inclusionFee = inclusionBase + inclusionHeadroom;
  const totalFee = resourceFee + inclusionFee;

  if (totalFee > cap) {
    throw new StellarFeeCapExceededError(totalFee, cap);
  }

  return { resourceFee, inclusionFee, totalFee };
}

export interface SorobanSimulationResult {
  minResourceFee: number;
  restorePreamble?: {
    minResourceFee: number;
    transactionData: string;
  };
}

export type SorobanPollStatus =
  | { status: "NOT_FOUND" }
  | { status: "FAILED"; resultCode: string }
  | { status: "SUCCESS"; hash: string };

export interface SubmitSorobanResilientOptions {
  simulate: () => Promise<SorobanSimulationResult>;
  submitRestore: (preamble: {
    minResourceFee: number;
    transactionData: string;
  }) => Promise<{ hash: string }>;
  buildAndSubmit: (fee: StellarFeeHeadroomResult) => Promise<{
    status: "PENDING" | "ERROR";
    hash?: string;
    errorCode?: string;
  }>;
  pollStatus: (hash: string) => Promise<SorobanPollStatus>;
  maxStellarFee?: number;
  maxBadSeqAttempts?: number;
  maxPollAttempts?: number;
}

async function waitForConfirmation(
  hash: string,
  pollStatus: (hash: string) => Promise<SorobanPollStatus>,
  maxPollAttempts: number,
): Promise<string> {
  for (let i = 0; i < maxPollAttempts; i += 1) {
    const res = await pollStatus(hash);
    if (res.status === "SUCCESS") {
      return res.hash;
    }
    if (res.status === "FAILED") {
      throw new StellarSubmissionFailedError(hash, res.resultCode);
    }
  }
  throw new StellarSubmissionFailedError(hash, "NOT_FOUND");
}

/**
 * Resilient Soroban submission wrapper handling:
 * 1. Archived entry restoration (`restorePreamble`) + re-simulation
 * 2. Resource & inclusion fee headroom + `maxStellarFee` cap
 * 3. `txBadSeq` rebuild-and-retry up to `maxBadSeqAttempts`
 * 4. Confirmation polling distinguishing `NOT_FOUND`, `FAILED`, and `SUCCESS`
 */
export async function submitSorobanWithResilience(
  options: SubmitSorobanResilientOptions,
): Promise<{
  hash: string;
  restored: boolean;
  attempts: number;
  totalFee: number;
}> {
  const maxBadSeqAttempts = options.maxBadSeqAttempts ?? 3;
  const maxPollAttempts = options.maxPollAttempts ?? 10;

  let restored = false;
  let sim = await options.simulate();

  if (sim.restorePreamble) {
    try {
      const restoreTx = await options.submitRestore(sim.restorePreamble);
      await waitForConfirmation(
        restoreTx.hash,
        options.pollStatus,
        maxPollAttempts,
      );
      restored = true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new StellarRestoreError(
        `Soroban archived entry restore failed: ${msg}`,
      );
    }
    sim = await options.simulate();
  }

  const fee = computeStellarFeeWithHeadroom({
    simulatedResourceFee: sim.minResourceFee,
    maxStellarFee: options.maxStellarFee,
  });

  for (let attempt = 1; attempt <= maxBadSeqAttempts; attempt += 1) {
    const submitted = await options.buildAndSubmit(fee);
    if (submitted.status === "ERROR") {
      if (submitted.errorCode === "txBadSeq" && attempt < maxBadSeqAttempts) {
        continue;
      }
      throw new StellarSubmissionFailedError(
        submitted.hash ?? "",
        submitted.errorCode ?? "SUBMIT_ERROR",
      );
    }
    const hash = await waitForConfirmation(
      submitted.hash ?? "",
      options.pollStatus,
      maxPollAttempts,
    );
    return { hash, restored, attempts: attempt, totalFee: fee.totalFee };
  }

  throw new StellarSubmissionFailedError("", "txBadSeq");
}
