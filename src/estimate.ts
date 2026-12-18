import type { EstimateFeeParams, FeeEstimate } from "./types.js";
import { ARC_DOMAIN, STELLAR_DOMAIN } from "./constants.js";
import { fetchFastTransferFeeBps } from "./iris/poll.js";
import { formatUsdcAmount, parseUsdcAmount } from "./utils/encoding.js";

export type SupportedEstimateChain = "arc" | "stellar" | "solana";

/**
 * Per-source-chain CCTP V2 route capabilities, sourced from Circle's CCTP V2
 * supported blockchains reference:
 * https://developers.circle.com/cctp/cctp-supported-blockchains
 */
export const ROUTE_CAPABILITIES: Record<
  SupportedEstimateChain,
  { domain: number; decimals: number; supportsFastTransfer: boolean }
> = {
  arc: { domain: ARC_DOMAIN, decimals: 6, supportsFastTransfer: true },
  stellar: { domain: STELLAR_DOMAIN, decimals: 7, supportsFastTransfer: true },
  solana: { domain: 5, decimals: 6, supportsFastTransfer: true },
};

// Arc's chain finality is sub-second, but Stellar's ~5s ledger close time and
// Iris attestation overhead dominate standard-transfer duration.
const STANDARD_DURATION_SECONDS = 20;
const FAST_DURATION_SECONDS = 15;

export interface ExtendedFeeEstimate extends FeeEstimate {
  /** Populated when a fast transfer request falls back to standard mode. */
  fallbackReason?: string;
}

export interface ExtendedEstimateFeeParams {
  from: SupportedEstimateChain;
  to: SupportedEstimateChain;
  amount: string;
  speed: "standard" | "fast";
  network?: "mainnet" | "testnet";
}

export async function estimateFee(
  params: EstimateFeeParams | ExtendedEstimateFeeParams,
): Promise<ExtendedFeeEstimate> {
  const fromCap = ROUTE_CAPABILITIES[params.from];
  const toCap = ROUTE_CAPABILITIES[params.to];

  if (params.speed === "standard") {
    return {
      protocolFee: "0",
      estimatedDurationSeconds: STANDARD_DURATION_SECONDS,
      transferMode: "standard",
    };
  }

  if (!fromCap.supportsFastTransfer) {
    return {
      protocolFee: "0",
      estimatedDurationSeconds: STANDARD_DURATION_SECONDS,
      transferMode: "standard",
      fallbackReason: `Fast transfer is not supported for source chain "${params.from}"`,
    };
  }

  const network = params.network ?? "mainnet";
  const feeBps = await fetchFastTransferFeeBps(
    fromCap.domain,
    toCap.domain,
    network === "testnet",
  );

  const amountRaw = parseUsdcAmount(params.amount, fromCap.decimals);
  const feeRaw = (amountRaw * BigInt(feeBps)) / 10_000n;

  return {
    protocolFee: formatUsdcAmount(feeRaw, fromCap.decimals),
    estimatedDurationSeconds: FAST_DURATION_SECONDS,
    transferMode: "fast",
  };
}
