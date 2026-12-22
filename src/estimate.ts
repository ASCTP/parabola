import { ARC_DOMAIN, STELLAR_DOMAIN } from "./constants.js";
import type { TransferStore } from "./execution/contracts.js";
import { extractRecentDurations } from "./execution/record.js";
import { fetchFastTransferFeeBps } from "./iris/poll.js";
import type {
  ChainId,
  DurationEstimate,
  DurationEstimator,
  EstimateFeeParams,
  FeeEstimate,
} from "./types.js";
import { fromRawAmount, toRawAmount } from "./utils/amount.js";

function domainFor(chain: ChainId): number {
  return chain === "arc" ? ARC_DOMAIN : STELLAR_DOMAIN;
}

// Arc's chain finality is sub-second, but Stellar's ~5s ledger close time and
// Iris attestation overhead dominate standard-transfer duration.
const STANDARD_DURATION_SECONDS = 20;
const FAST_DURATION_SECONDS = 15;

export const DEFAULT_DURATION_MIN_SAMPLES = 5;
export const DEFAULT_DURATION_SAMPLE_LIMIT = 100;

export interface DurationEstimatorOptions {
  /** Minimum number of completed transfers required before returning observed percentiles. Default 5. */
  minSamples?: number;
  /** Maximum number of recent completed transfers queried per estimate. Default 100. */
  sampleLimit?: number;
}

/**
 * Computes a percentile from a non-empty ascending numeric array using linear
 * interpolation (R-7 / NIST C=1 method).
 */
export function computePercentile(
  sortedValues: readonly number[],
  percentile: number,
): number {
  if (sortedValues.length === 0) {
    throw new RangeError("Cannot compute a percentile of an empty sample set");
  }
  if (!Number.isFinite(percentile) || percentile < 0 || percentile > 100) {
    throw new RangeError(
      "Percentile must be a finite number between 0 and 100",
    );
  }
  if (sortedValues.length === 1) {
    return sortedValues[0] as number;
  }
  const rank = (percentile / 100) * (sortedValues.length - 1);
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  const weight = rank - lower;
  const lowValue = sortedValues[lower] as number;
  const highValue = sortedValues[upper] as number;
  return lowValue + (highValue - lowValue) * weight;
}

function msToEstimateSeconds(ms: number): number {
  if (ms <= 0) {
    return 0;
  }
  return Math.max(1, Math.round(ms / 1_000));
}

/**
 * Creates a `DurationEstimator` backed by a durable `TransferStore`.
 *
 * Returns median (p50) and p90 completion times in seconds when at least
 * `minSamples` completed transfers exist for the requested route, network, and
 * speed; otherwise returns `undefined` so callers fall back to default constants.
 */
export function createDurationEstimator(
  store: TransferStore,
  options: DurationEstimatorOptions = {},
): DurationEstimator {
  const minSamples = options.minSamples ?? DEFAULT_DURATION_MIN_SAMPLES;
  const sampleLimit = options.sampleLimit ?? DEFAULT_DURATION_SAMPLE_LIMIT;

  if (!Number.isInteger(minSamples) || minSamples <= 0) {
    throw new RangeError("minSamples must be a positive integer");
  }
  if (!Number.isInteger(sampleLimit) || sampleLimit <= 0) {
    throw new RangeError("sampleLimit must be a positive integer");
  }

  return {
    async estimate(query): Promise<DurationEstimate | undefined> {
      const fullQuery = { ...query, limit: sampleLimit };
      const rawDurations = store.listRecentDurations
        ? await store.listRecentDurations(fullQuery)
        : extractRecentDurations(await store.list(), fullQuery);

      const valid = rawDurations
        .filter((d) => typeof d === "number" && Number.isFinite(d) && d >= 0)
        .sort((a, b) => a - b);

      if (valid.length < minSamples) {
        return undefined;
      }

      const medianMs = computePercentile(valid, 50);
      const p90Ms = computePercentile(valid, 90);
      return {
        medianSeconds: msToEstimateSeconds(medianMs),
        p90Seconds: msToEstimateSeconds(p90Ms),
        sampleCount: valid.length,
      };
    },
  };
}

async function resolveDuration(
  params: EstimateFeeParams,
  fallbackSeconds: number,
): Promise<
  Pick<
    FeeEstimate,
    | "estimatedDurationSeconds"
    | "estimatedDurationP90Seconds"
    | "estimatedDurationSource"
  >
> {
  if (!params.durationEstimator) {
    return {
      estimatedDurationSeconds: fallbackSeconds,
      estimatedDurationSource: "default",
    };
  }

  let observed: Awaited<ReturnType<typeof params.durationEstimator.estimate>>;
  try {
    observed = await params.durationEstimator.estimate({
      from: params.from,
      to: params.to,
      network: params.network ?? "mainnet",
      speed: params.speed,
    });
  } catch {
    return {
      estimatedDurationSeconds: fallbackSeconds,
      estimatedDurationSource: "default",
    };
  }

  if (!observed) {
    return {
      estimatedDurationSeconds: fallbackSeconds,
      estimatedDurationSource: "default",
    };
  }

  return {
    estimatedDurationSeconds: observed.medianSeconds,
    estimatedDurationP90Seconds: observed.p90Seconds,
    estimatedDurationSource: "observed",
  };
}

export async function estimateFee(
  params: EstimateFeeParams,
): Promise<FeeEstimate> {
  if (params.speed === "standard") {
    const duration = await resolveDuration(params, STANDARD_DURATION_SECONDS);
    return {
      protocolFee: "0",
      ...duration,
      transferMode: "standard",
    };
  }

  const network = params.network ?? "mainnet";
  const [feeBps, duration] = await Promise.all([
    fetchFastTransferFeeBps(
      domainFor(params.from),
      domainFor(params.to),
      network === "testnet",
    ),
    resolveDuration(params, FAST_DURATION_SECONDS),
  ]);

  const amountRaw = toRawAmount(params.amount, params.from);
  const feeRaw = (amountRaw * BigInt(feeBps)) / 10_000n;

  return {
    protocolFee: fromRawAmount(feeRaw, params.from),
    ...duration,
    transferMode: "fast",
  };
}
