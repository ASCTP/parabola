import { createWalletClient, custom, type Address, type WalletClient } from "viem";
import type { Network } from "@asctp/parabola";
import { arcChainFor } from "./network.js";

/**
 * Connects to an injected EVM wallet (e.g. MetaMask) via window.ethereum and returns the same
 * kind of viem WalletClient that wagmi's useWalletClient() provides. An app that uses wagmi
 * can skip this file. useArcSigner() turns the client into an ArcSigner and moves the wallet
 * to Arc when it signs, so nothing here deals with the wallet's current chain.
 */
export async function connectArcWallet(network: Network): Promise<WalletClient> {
  if (!window.ethereum) {
    throw new Error("No EVM wallet found. Install MetaMask (or another injected wallet) to continue.");
  }
  const provider = window.ethereum;

  const accounts = (await provider.request({ method: "eth_requestAccounts" })) as string[];
  const address = accounts[0];
  if (!address) {
    throw new Error("No account returned by the wallet.");
  }

  return createWalletClient({
    account: address as Address,
    chain: arcChainFor(network),
    transport: custom(provider),
  });
}
