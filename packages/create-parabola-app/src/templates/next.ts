import type { ScaffoldOptions } from "../types.js";
import {
  dockerfileSource,
  envExampleSource,
  gitignoreSource,
  nextPackage,
  parabolaConfigSource,
  readmeSource,
  sharedTestSource,
  type TemplateFiles,
} from "./common.js";

const nextTsconfig = `{
  "compilerOptions": {
    "target": "ES2022",
    "lib": ["dom", "dom.iterable", "ES2022"],
    "allowJs": false,
    "skipLibCheck": true,
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "noEmit": true,
    "esModuleInterop": true,
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "resolveJsonModule": true,
    "isolatedModules": true,
    "jsx": "preserve",
    "incremental": true,
    "plugins": [{ "name": "next" }]
  },
  "include": ["next-env.d.ts", "parabola.config.ts", "**/*.ts", "**/*.tsx", ".next/types/**/*.ts"],
  "exclude": ["node_modules"]
}
`;

const nextEnv = `/// <reference types="next" />
/// <reference types="next/image-types/global" />

// NOTE: This file should not be edited.
// See https://nextjs.org/docs/app/api-reference/config/typescript for more information.
`;

const nextConfig = `/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
};

export default nextConfig;
`;

const networkSource = `import {
  arcMainnetChain,
  arcTestnetChain,
  STELLAR_MAINNET,
  STELLAR_TESTNET,
  type Network,
} from "@asctp/parabola";
import { config } from "../../parabola.config";

export const DEFAULT_NETWORK: Network = config.network;

export function arcChainFor(network: Network) {
  return network === "mainnet" ? arcMainnetChain : arcTestnetChain;
}

export function stellarNetworkPassphrase(network: Network): string {
  return network === "mainnet"
    ? STELLAR_MAINNET.networkPassphrase
    : STELLAR_TESTNET.networkPassphrase;
}
`;

const ethereumTypes = `interface EthereumProvider {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
}

interface Window {
  ethereum?: EthereumProvider;
}
`;

const arcWalletSource = `import {
  createWalletClient,
  custom,
  type Address,
  type WalletClient,
} from "viem";
import type { ArcSigner, Network } from "@asctp/parabola";
import { arcChainFor } from "./network";

export async function connectArcWallet(
  network: Network,
): Promise<{ signer: ArcSigner; address: Address }> {
  const provider = window.ethereum;
  if (!provider) {
    throw new Error(
      "No EVM wallet found. Install MetaMask (or another injected wallet) to continue.",
    );
  }

  const accounts = (await provider.request({
    method: "eth_requestAccounts",
  })) as string[];
  const address = accounts[0];
  if (!address) {
    throw new Error("No account returned by the wallet.");
  }

  const chain = arcChainFor(network);
  const rpcUrl = chain.rpcUrls.default.http[0];
  if (!rpcUrl) {
    throw new Error("Arc chain has no default RPC URL");
  }
  const targetChainIdHex = \`0x\${chain.id.toString(16)}\`;
  const currentChainIdHex = (await provider.request({
    method: "eth_chainId",
  })) as string;

  if (currentChainIdHex.toLowerCase() !== targetChainIdHex.toLowerCase()) {
    try {
      await provider.request({
        method: "wallet_switchEthereumChain",
        params: [{ chainId: targetChainIdHex }],
      });
    } catch (error) {
      const code = (error as { code?: number }).code;
      if (code !== 4902) {
        throw error;
      }
      await provider.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: targetChainIdHex,
            chainName: chain.name,
            nativeCurrency: chain.nativeCurrency,
            rpcUrls: [rpcUrl],
            blockExplorerUrls: chain.blockExplorers
              ? [chain.blockExplorers.default.url]
              : [],
          },
        ],
      });
    }
  }

  const walletClient: WalletClient = createWalletClient({
    account: address as Address,
    chain,
    transport: custom(provider),
  });

  return { signer: { walletClient }, address: address as Address };
}
`;

const stellarWalletSource = `import {
  getAddress,
  isConnected,
  requestAccess,
  signTransaction as freighterSignTransaction,
} from "@stellar/freighter-api";
import type { StellarSigner } from "@asctp/parabola";

export async function connectStellarWallet(): Promise<{
  signer: StellarSigner;
  address: string;
}> {
  const connected = await isConnected();
  if (connected.error || !connected.isConnected) {
    throw new Error(
      "Freighter not found. Install the Freighter browser extension to continue.",
    );
  }

  const access = await requestAccess();
  if (access.error) {
    throw new Error(\`Freighter access denied: \${access.error}\`);
  }

  const addressResult = await getAddress();
  if (addressResult.error) {
    throw new Error(\`Could not read Freighter address: \${addressResult.error}\`);
  }
  const address = addressResult.address;

  const signer: StellarSigner = {
    publicKey: address,
    signTransaction: async (
      xdr: string,
      networkPassphrase: string,
    ): Promise<string> => {
      const result = await freighterSignTransaction(xdr, {
        networkPassphrase,
        address,
      });
      if (result.error) {
        throw new Error(\`Freighter declined to sign: \${result.error}\`);
      }
      return result.signedTxXdr;
    },
  };

  return { signer, address };
}

export async function stellarWalletStillConnected(
  expectedAddress: string,
): Promise<boolean> {
  const connected = await isConnected();
  if (connected.error || !connected.isConnected) {
    return false;
  }
  const addressResult = await getAddress();
  if (addressResult.error) {
    return false;
  }
  return addressResult.address === expectedAddress;
}
`;

const useArcWalletSource = `import { useCallback, useState } from "react";
import type { Address } from "viem";
import type { ArcSigner, Network } from "@asctp/parabola";
import { connectArcWallet } from "../lib/arcWallet";

export type WalletStatus = "idle" | "connecting" | "connected" | "error";

export function useArcWallet(network: Network) {
  const [status, setStatus] = useState<WalletStatus>("idle");
  const [signer, setSigner] = useState<ArcSigner | null>(null);
  const [address, setAddress] = useState<Address | null>(null);
  const [error, setError] = useState<string | null>(null);

  const connect = useCallback(async () => {
    setStatus("connecting");
    setError(null);
    try {
      const result = await connectArcWallet(network);
      setSigner(result.signer);
      setAddress(result.address);
      setStatus("connected");
    } catch (err) {
      setStatus("error");
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [network]);

  const disconnect = useCallback(() => {
    setSigner(null);
    setAddress(null);
    setStatus("idle");
    setError(null);
  }, []);

  return { status, signer, address, error, connect, disconnect };
}
`;

const useStellarWalletSource = `import { useCallback, useState } from "react";
import type { StellarSigner } from "@asctp/parabola";
import { connectStellarWallet } from "../lib/stellarWallet";
import type { WalletStatus } from "./useArcWallet";

export function useStellarWallet() {
  const [status, setStatus] = useState<WalletStatus>("idle");
  const [signer, setSigner] = useState<StellarSigner | null>(null);
  const [address, setAddress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const connect = useCallback(async () => {
    setStatus("connecting");
    setError(null);
    try {
      const result = await connectStellarWallet();
      setSigner(result.signer);
      setAddress(result.address);
      setStatus("connected");
    } catch (err) {
      setStatus("error");
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const disconnect = useCallback(() => {
    setSigner(null);
    setAddress(null);
    setStatus("idle");
    setError(null);
  }, []);

  return { status, signer, address, error, connect, disconnect };
}
`;

const useTransferSource = `import { useCallback, useState } from "react";
import {
  estimateFee,
  transfer,
  TransferError,
  type EstimateFeeParams,
  type FeeEstimate,
  type TransferParams,
  type TransferResult,
} from "@asctp/parabola";

export type TransferUiStatus =
  | "idle"
  | "submitting"
  | "success"
  | "pending"
  | "error";

export function useTransfer() {
  const [status, setStatus] = useState<TransferUiStatus>("idle");
  const [result, setResult] = useState<TransferResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [recoverableBurnTxHash, setRecoverableBurnTxHash] = useState<
    string | null
  >(null);
  const [feeEstimate, setFeeEstimate] = useState<FeeEstimate | null>(null);
  const [estimating, setEstimating] = useState(false);

  const submit = useCallback(
    async (params: TransferParams): Promise<TransferResult | null> => {
      setStatus("submitting");
      setError(null);
      setRecoverableBurnTxHash(null);
      try {
        const transferResult = await transfer(params);
        setResult(transferResult);
        setStatus(
          transferResult.status === "success" ? "success" : "pending",
        );
        return transferResult;
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        if (err instanceof TransferError) {
          setRecoverableBurnTxHash(err.burnTxHash);
        }
        setStatus("error");
        return null;
      }
    },
    [],
  );

  const estimate = useCallback(async (params: EstimateFeeParams) => {
    setEstimating(true);
    try {
      setFeeEstimate(await estimateFee(params));
    } catch {
      setFeeEstimate(null);
    } finally {
      setEstimating(false);
    }
  }, []);

  const reset = useCallback(() => {
    setStatus("idle");
    setResult(null);
    setError(null);
    setRecoverableBurnTxHash(null);
  }, []);

  return {
    status,
    result,
    error,
    recoverableBurnTxHash,
    feeEstimate,
    estimating,
    submit,
    estimate,
    reset,
  };
}
`;

const layoutSource = `import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "Parabola App",
  description: "Wallet-connected Parabola transfer app",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
`;

const globalsCss = `:root {
  color-scheme: light dark;
  font-family: system-ui, sans-serif;
}

body {
  margin: 0;
  padding: 2rem;
}

main {
  max-width: 42rem;
  margin: 0 auto;
  display: grid;
  gap: 1rem;
}

button {
  cursor: pointer;
  padding: 0.5rem 1rem;
}

pre {
  overflow: auto;
  padding: 1rem;
  border-radius: 0.5rem;
  background: rgba(127, 127, 127, 0.15);
}
`;

const pageSource = `"use client";

import { useState, type FormEvent } from "react";
import type { Network } from "@asctp/parabola";
import { config } from "../parabola.config";
import { useArcWallet } from "../src/hooks/useArcWallet";
import { useStellarWallet } from "../src/hooks/useStellarWallet";
import { useTransfer } from "../src/hooks/useTransfer";

export default function HomePage() {
  const network: Network = config.network;
  const arc = useArcWallet(network);
  const stellar = useStellarWallet();
  const { submit, status, result, error, reset } = useTransfer();
  const [amount, setAmount] = useState("1");
  const [recipient, setRecipient] = useState("");

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const arcSigner = arc.signer;
    const stellarSigner = stellar.signer;
    if (!arcSigner || !stellarSigner) {
      return;
    }
    await submit({
      from: "arc",
      to: "stellar",
      amount,
      recipient,
      speed: "standard",
      signer: arcSigner,
      network,
      options: { destinationSigner: stellarSigner },
    });
  }

  return (
    <main>
      <h1>Parabola App</h1>
      <p>Network: {network}</p>
      <section>
        <button type="button" onClick={() => void arc.connect()}>
          {arc.address ? \`Arc: \${arc.address}\` : "Connect Arc wallet"}
        </button>
        {arc.error ? <p role="alert">{arc.error}</p> : null}
      </section>
      <section>
        <button type="button" onClick={() => void stellar.connect()}>
          {stellar.address
            ? \`Stellar: \${stellar.address}\`
            : "Connect Stellar wallet"}
        </button>
        {stellar.error ? <p role="alert">{stellar.error}</p> : null}
      </section>
      <form onSubmit={handleSubmit}>
        <label>
          Amount (USDC)
          <input
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
          />
        </label>
        <label>
          Recipient
          <input
            value={recipient}
            onChange={(event) => setRecipient(event.target.value)}
          />
        </label>
        <button
          type="submit"
          disabled={!arc.signer || !stellar.signer || status === "submitting"}
        >
          Send Arc to Stellar
        </button>
      </form>
      {error ? <p role="alert">{error}</p> : null}
      {result ? <pre>{JSON.stringify(result, null, 2)}</pre> : null}
      <button type="button" onClick={reset}>
        Reset
      </button>
    </main>
  );
}
`;

const checkConfigScript = `import { readFile } from "node:fs/promises";

const source = await readFile(
  new URL("../parabola.config.ts", import.meta.url),
  "utf8",
);
if (!source.includes('network: "testnet"') && !source.includes('network: "mainnet"')) {
  throw new Error("parabola.config.ts did not declare a network");
}
if (!source.includes('template: "next"')) {
  throw new Error("parabola.config.ts did not declare the next template");
}
console.log("Parabola configuration is valid.");
`;

export function renderNextTemplate(options: ScaffoldOptions): TemplateFiles {
  return {
    "package.json": nextPackage(options),
    "tsconfig.json": nextTsconfig,
    "next-env.d.ts": nextEnv,
    "next.config.mjs": nextConfig,
    "parabola.config.ts": parabolaConfigSource(options, "next"),
    ".env.example": envExampleSource(options, "next"),
    ".gitignore": gitignoreSource(),
    Dockerfile: dockerfileSource("next", options),
    "README.md": readmeSource("next", options),
    "public/.gitkeep": "",
    "scripts/check-config.mjs": checkConfigScript,
    "app/layout.tsx": layoutSource,
    "app/globals.css": globalsCss,
    "app/page.tsx": pageSource,
    "src/lib/network.ts": networkSource,
    "src/lib/ethereum.d.ts": ethereumTypes,
    "src/lib/arcWallet.ts": arcWalletSource,
    "src/lib/stellarWallet.ts": stellarWalletSource,
    "src/hooks/useArcWallet.ts": useArcWalletSource,
    "src/hooks/useStellarWallet.ts": useStellarWalletSource,
    "src/hooks/useTransfer.ts": useTransferSource,
    "tests/app.test.mjs": sharedTestSource("next", options),
  };
}
