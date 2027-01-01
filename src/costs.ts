import type { SettlementMetrics } from "./observability.js";
import type { RpcUrlInput } from "./rpc-pool.js";
import type { ChainId, Network } from "./types.js";
import { fromRawAmount } from "./utils/amount.js";
import { formatUsdcAmount } from "./utils/encoding.js";
import { decodeCctpMessage } from "./utils/message.js";

/** The fee one transaction paid to its network, in that network's fee asset. */
export interface NetworkFeeCost {
  step: "burn" | "mint";
  chain: ChainId;
  transactionHash: string;
  /** Arc charges gas in USDC at 18 decimals. Stellar charges XLM at 7. */
  asset: "USDC" | "XLM";
  decimals: number;
  amount: string;
  amountRaw: string;
  /** Arc: the receipt's gas figures. */
  gasUsed?: string;
  effectiveGasPrice?: string;
  /** Stellar: the Soroban resource fee inside the charged fee, by component, in stroops. */
  resourceFee?: {
    nonRefundable: string;
    refundable: string;
    rent: string;
  };
}

/** The CCTP fee the attestation executed, taken out of the burned amount. */
export interface ProtocolFeeCost {
  asset: "USDC";
  chain: ChainId;
  decimals: number;
  amount: string;
  amountRaw: string;
  burned: string;
  minted: string;
}

export interface TransferCosts {
  protocolFee?: ProtocolFeeCost;
  networkFees: NetworkFeeCost[];
}

export interface NetworkFeeRequest {
  step: NetworkFeeCost["step"];
  chain: ChainId;
  transactionHash: string;
  network: Network;
  rpcUrl?: RpcUrlInput;
}

/** Reads what a confirmed transaction paid. Resolves undefined when the chain cannot say. */
export interface CostReader {
  networkFee(request: NetworkFeeRequest): Promise<NetworkFeeCost | undefined>;
}

const ARC_GAS_DECIMALS = 18;
const STELLAR_FEE_DECIMALS = 7;

/** The fields of an EVM transaction receipt that price it. */
export interface EvmFeeReceipt {
  gasUsed: bigint;
  effectiveGasPrice: bigint;
}

export function arcNetworkFee(
  step: NetworkFeeCost["step"],
  transactionHash: string,
  receipt: EvmFeeReceipt,
): NetworkFeeCost {
  const raw = receipt.gasUsed * receipt.effectiveGasPrice;
  return {
    step,
    chain: "arc",
    transactionHash,
    asset: "USDC",
    decimals: ARC_GAS_DECIMALS,
    amount: formatUsdcAmount(raw, ARC_GAS_DECIMALS),
    amountRaw: raw.toString(),
    gasUsed: receipt.gasUsed.toString(),
    effectiveGasPrice: receipt.effectiveGasPrice.toString(),
  };
}

/** What a Stellar `getTransaction` success reports about fees, in stroops. */
export interface StellarFeeReport {
  feeCharged: bigint;
  resourceFee?: { nonRefundable: bigint; refundable: bigint; rent: bigint };
}

export function stellarNetworkFee(
  step: NetworkFeeCost["step"],
  transactionHash: string,
  report: StellarFeeReport,
): NetworkFeeCost {
  return {
    step,
    chain: "stellar",
    transactionHash,
    asset: "XLM",
    decimals: STELLAR_FEE_DECIMALS,
    amount: formatUsdcAmount(report.feeCharged, STELLAR_FEE_DECIMALS),
    amountRaw: report.feeCharged.toString(),
    ...(report.resourceFee
      ? {
          resourceFee: {
            nonRefundable: report.resourceFee.nonRefundable.toString(),
            refundable: report.resourceFee.refundable.toString(),
            rent: report.resourceFee.rent.toString(),
          },
        }
      : {}),
  };
}

/**
 * The protocol fee from the attested CCTP message. Iris writes `feeExecuted` into the
 * message it attests, and the destination mints `amount - feeExecuted`, so this is the
 * fee actually charged, not the quote. Amounts are in the source chain's USDC units.
 */
export function protocolFeeFromMessage(
  message: string,
  from: ChainId,
): ProtocolFeeCost {
  const decoded = decodeCctpMessage(message);
  const fee = decoded.feeExecutedRaw;
  const burned = decoded.amountRaw;
  return {
    asset: "USDC",
    chain: from,
    decimals: from === "arc" ? 6 : 7,
    amount: fromRawAmount(fee, from),
    amountRaw: fee.toString(),
    burned: fromRawAmount(burned, from),
    minted: fromRawAmount(burned - fee, from),
  };
}

/** Adds new components, replacing any earlier one for the same step and chain. */
export function mergeTransferCosts(
  existing: TransferCosts | undefined,
  update: Partial<TransferCosts>,
): TransferCosts {
  const networkFees = [...(existing?.networkFees ?? [])];
  for (const fee of update.networkFees ?? []) {
    const index = networkFees.findIndex(
      (entry) => entry.step === fee.step && entry.chain === fee.chain,
    );
    if (index === -1) {
      networkFees.push(fee);
    } else {
      networkFees[index] = fee;
    }
  }
  const protocolFee = update.protocolFee ?? existing?.protocolFee;
  return {
    ...(protocolFee ? { protocolFee } : {}),
    networkFees,
  };
}

/** Longest a single network fee read may take before the step continues without that fee. */
export const NETWORK_FEE_READ_TIMEOUT_MS = 5_000;

/**
 * Reads a fee without letting a failure reach the transfer that paid it. Resolves to
 * `undefined` when the reader fails or does not answer within `timeoutMs`, so the fee
 * stays unknown and the transfer moves on.
 */
export async function readNetworkFee(
  reader: CostReader | undefined,
  request: NetworkFeeRequest,
  timeoutMs: number = NETWORK_FEE_READ_TIMEOUT_MS,
): Promise<NetworkFeeCost | undefined> {
  if (!reader) {
    return undefined;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
  });
  const read = Promise.resolve()
    .then(() => reader.networkFee(request))
    .catch(() => undefined);
  try {
    return await Promise.race([read, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Adds a transfer's costs to `parabola_transfer_protocol_fees_total` and
 * `parabola_transfer_network_fees_total`, in whole units of each asset. Call it once per
 * transfer, when it reaches a final phase.
 */
export function recordTransferCostMetrics(
  metrics: SettlementMetrics,
  costs: TransferCosts | undefined,
): void {
  if (!costs) {
    return;
  }
  if (costs.protocolFee) {
    metrics.counter(
      "parabola_transfer_protocol_fees_total",
      Number(costs.protocolFee.amount),
      { chain: costs.protocolFee.chain },
    );
  }
  for (const fee of costs.networkFees) {
    metrics.counter(
      "parabola_transfer_network_fees_total",
      Number(fee.amount),
      {
        chain: fee.chain,
        asset: fee.asset,
        step: fee.step,
      },
    );
  }
}
