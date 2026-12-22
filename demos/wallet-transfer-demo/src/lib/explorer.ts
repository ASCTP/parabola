import type { ChainId, Network } from "@asctp/parabola";
import { arcNetworkConfig } from "./network.js";

export function explorerUrl(chain: ChainId, txHash: string, network: Network): string {
  if (chain === "arc") return `${arcNetworkConfig(network).explorerUrl}/tx/${txHash}`;
  const stellarNetwork = network === "mainnet" ? "public" : "testnet";
  return `https://stellar.expert/explorer/${stellarNetwork}/tx/${txHash}`;
}
