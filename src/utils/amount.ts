import type { ChainId } from "../types.js";
import { ARC_MAINNET, STELLAR_MAINNET } from "../constants.js";
import { parseUsdcAmount, formatUsdcAmount } from "./encoding.js";

/**
 * USDC's subunit precision is a property of the asset rather than of the deployment, so one
 * constant answers for both networks: Arc USDC has 6 decimals on testnet and mainnet alike,
 * Stellar USDC has 7 on both. Reading the mainnet constants here is deliberate and is not a
 * network selection.
 *
 * This is the ERC-20 / SEP-41 view of USDC. It is not the same scale as Arc's native
 * balance, which reports the same asset at 18 decimals; see README's "Amounts and decimals".
 */
const DECIMALS_BY_CHAIN: Record<ChainId, number> = {
  arc: ARC_MAINNET.usdcDecimals,
  stellar: STELLAR_MAINNET.usdcDecimals,
  solana: 6,
};

export function decimalsForChain(chain: ChainId): number {
  return DECIMALS_BY_CHAIN[chain];
}

/** Parses a human-readable USDC amount into raw subunits native to the given chain. */
export function toRawAmount(amount: string, chain: ChainId): bigint {
  return parseUsdcAmount(amount, decimalsForChain(chain));
}

/** Formats raw subunits native to the given chain back into a human-readable USDC amount. */
export function fromRawAmount(raw: bigint, chain: ChainId): string {
  return formatUsdcAmount(raw, decimalsForChain(chain));
}
