import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createWalletClient, custom } from "viem";
import { mainnet } from "viem/chains";
import { describe, expect, it } from "vitest";
import {
  type UseArcSignerResult,
  type WagmiWalletClient,
  arcSignerFromWagmi,
  useArcSigner,
} from "../src/index.js";
import {
  ARC_MAINNET,
  ARC_TESTNET,
  arcMainnetChain,
  arcTestnetChain,
} from "@asctp/parabola";

const ALICE = "0x00000000000000000000000000000000000A11cE";
const BOB = "0x0000000000000000000000000000000000000B0b";
const TX_HASH = `0x${"ab".repeat(32)}`;

function rpcError(code: number, extra: object = {}) {
  return Object.assign(new Error(`rpc error ${code}`), { code, ...extra });
}

interface WalletOptions {
  chainId?: number;
  knownChains?: number[];
  unknownChainError?: () => Error;
  addSelectsChain?: boolean;
  onSwitch?: (wallet: MockWallet) => void;
  onAdd?: () => void;
}

interface MockWallet {
  chainId: number;
  accounts: string[];
  calls: { method: string; params?: any }[];
  client: WagmiWalletClient;
}

/** A real viem client over a fake EIP-1193 provider, which is what wagmi builds. */
function mockWallet(options: WalletOptions = {}): MockWallet {
  const known = new Set(options.knownChains ?? [1, ARC_TESTNET.chainId]);
  const provider = {
    async request({ method, params }: { method: string; params?: any }) {
      wallet.calls.push({ method, params });
      switch (method) {
        case "eth_chainId":
          return `0x${wallet.chainId.toString(16)}`;
        case "eth_accounts":
          return wallet.accounts;
        case "wallet_switchEthereumChain": {
          const target = Number(params[0].chainId);
          if (!known.has(target)) {
            throw options.unknownChainError?.() ?? rpcError(4902);
          }
          if (options.onSwitch) {
            options.onSwitch(wallet);
          } else {
            wallet.chainId = target;
          }
          return null;
        }
        case "wallet_addEthereumChain":
          options.onAdd?.();
          known.add(Number(params[0].chainId));
          if (options.addSelectsChain) {
            wallet.chainId = Number(params[0].chainId);
          }
          return null;
        case "eth_sendTransaction":
          return TX_HASH;
        case "personal_sign":
          return "0xsigned";
        default:
          throw rpcError(-32601);
      }
    },
  };
  const wallet: MockWallet = {
    chainId: options.chainId ?? ARC_TESTNET.chainId,
    accounts: [ALICE],
    calls: [],
    client: createWalletClient({
      account: ALICE,
      chain: mainnet,
      transport: custom(provider, { retryCount: 0 }),
    }),
  };
  return wallet;
}

const abi = [
  {
    type: "function",
    name: "ping",
    stateMutability: "nonpayable",
    inputs: [],
    outputs: [],
  },
] as const;

/** Signs the way the SDK's writeAndWait does: account and chain passed explicitly. */
function write(client: WagmiWalletClient, chain = arcTestnetChain) {
  return client.writeContract({
    address: ARC_TESTNET.usdc,
    abi,
    functionName: "ping",
    account: client.account ?? null,
    chain,
  });
}

function testnetClient(wallet: MockWallet) {
  return arcSignerFromWagmi(wallet.client, { network: "testnet" }).walletClient;
}

function count(wallet: MockWallet, method: string) {
  return wallet.calls.filter((call) => call.method === method).length;
}

describe("arcSignerFromWagmi", () => {
  it("signs without prompting when the wallet is already on Arc", async () => {
    const wallet = mockWallet();

    await expect(write(testnetClient(wallet))).resolves.toBe(TX_HASH);

    expect(count(wallet, "wallet_switchEthereumChain")).toBe(0);
    const sent = wallet.calls.find((c) => c.method === "eth_sendTransaction");
    expect(sent?.params[0].from).toBe(ALICE);
  });

  it("switches a wallet on the wrong chain before signing", async () => {
    const wallet = mockWallet({ chainId: 1 });

    await expect(write(testnetClient(wallet))).resolves.toBe(TX_HASH);

    expect(wallet.chainId).toBe(ARC_TESTNET.chainId);
    expect(count(wallet, "wallet_addEthereumChain")).toBe(0);
  });

  it("defaults to mainnet", async () => {
    const wallet = mockWallet({
      chainId: 1,
      knownChains: [ARC_MAINNET.chainId],
    });
    const { walletClient } = arcSignerFromWagmi(wallet.client);

    await write(walletClient, arcMainnetChain as never);

    expect(wallet.chainId).toBe(ARC_MAINNET.chainId);
  });

  it.each([
    ["a plain 4902", () => rpcError(4902)],
    [
      "a 4902 nested by MetaMask mobile",
      () => rpcError(-32603, { data: { originalError: { code: 4902 } } }),
    ],
  ])("adds Arc from the SDK configuration on %s", async (_name, error) => {
    const wallet = mockWallet({
      chainId: 1,
      knownChains: [1],
      unknownChainError: error,
    });

    await expect(write(testnetClient(wallet))).resolves.toBe(TX_HASH);

    const added = wallet.calls.find(
      (c) => c.method === "wallet_addEthereumChain",
    );
    expect(added?.params[0]).toEqual({
      chainId: `0x${ARC_TESTNET.chainId.toString(16)}`,
      chainName: "Arc Testnet",
      nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 },
      rpcUrls: [ARC_TESTNET.rpcUrl],
      blockExplorerUrls: [ARC_TESTNET.explorerUrl],
    });
  });

  it("does not prompt again when adding the chain also selects it", async () => {
    const wallet = mockWallet({
      chainId: 1,
      knownChains: [1],
      addSelectsChain: true,
    });

    await write(testnetClient(wallet));

    expect(count(wallet, "wallet_switchEthereumChain")).toBe(1);
  });

  it.each([4001, 5000])(
    "throws a typed error when the user declines the switch (%i)",
    async (code) => {
      const wallet = mockWallet({
        chainId: 1,
        onSwitch: () => {
          throw rpcError(code);
        },
      });

      await expect(write(testnetClient(wallet))).rejects.toMatchObject({
        name: "ArcSignerError",
        code: "ARC_CHAIN_SWITCH_REJECTED",
      });
      expect(count(wallet, "eth_sendTransaction")).toBe(0);
    },
  );

  it("throws a typed error when the user declines adding the chain", async () => {
    const wallet = mockWallet({
      chainId: 1,
      knownChains: [1],
      onAdd: () => {
        throw rpcError(4001);
      },
    });

    await expect(write(testnetClient(wallet))).rejects.toMatchObject({
      code: "ARC_CHAIN_SWITCH_REJECTED",
    });
    expect(count(wallet, "eth_sendTransaction")).toBe(0);
  });

  it("reports a switch that errors or silently does nothing", async () => {
    const failing = mockWallet({
      chainId: 1,
      onSwitch: () => {
        throw rpcError(-32002);
      },
    });
    const ignoring = mockWallet({ chainId: 1, onSwitch: () => {} });

    for (const wallet of [failing, ignoring]) {
      await expect(write(testnetClient(wallet))).rejects.toMatchObject({
        code: "ARC_CHAIN_SWITCH_FAILED",
      });
      expect(count(wallet, "eth_sendTransaction")).toBe(0);
    }
  });

  it("rejects a transfer on a different network without prompting", async () => {
    const wallet = mockWallet();

    await expect(
      write(testnetClient(wallet), arcMainnetChain as never),
    ).rejects.toMatchObject({ code: "ARC_CHAIN_MISMATCH" });
    expect(wallet.calls).toEqual([]);
  });

  it("detects an account change between two signatures", async () => {
    const wallet = mockWallet();
    const client = testnetClient(wallet);
    await write(client);

    // MetaMask keeps the previous account in the list after a switch.
    wallet.accounts = [BOB, ALICE];

    await expect(write(client)).rejects.toMatchObject({
      code: "ARC_ACCOUNT_CHANGED",
    });
    expect(count(wallet, "eth_sendTransaction")).toBe(1);

    wallet.accounts = [ALICE.toLowerCase()];
    await expect(write(client)).resolves.toBe(TX_HASH);
    expect(count(wallet, "eth_accounts")).toBe(3);
  });

  it("detects an account change made while the switch prompt is open", async () => {
    const wallet = mockWallet({
      chainId: 1,
      onSwitch: (current) => {
        current.chainId = ARC_TESTNET.chainId;
        current.accounts = [BOB];
      },
    });

    await expect(write(testnetClient(wallet))).rejects.toMatchObject({
      code: "ARC_ACCOUNT_CHANGED",
    });
    expect(count(wallet, "eth_sendTransaction")).toBe(0);
  });

  it("rejects when the wallet disconnects or never had an account", async () => {
    const wallet = mockWallet();
    const client = testnetClient(wallet);
    wallet.accounts = [];

    await expect(write(client)).rejects.toMatchObject({
      code: "ARC_ACCOUNT_MISSING",
    });
    expect(() =>
      arcSignerFromWagmi({ ...wallet.client, account: undefined }),
    ).toThrow(expect.objectContaining({ code: "ARC_ACCOUNT_MISSING" }));
  });

  it("guards other signing methods and raw requests, but not reads", async () => {
    const wallet = mockWallet();
    const client = testnetClient(wallet);
    await expect(client.signMessage({ message: "hi" } as any)).resolves.toBe(
      "0xsigned",
    );
    wallet.accounts = [BOB];

    await expect(
      client.signMessage({ message: "hi" } as any),
    ).rejects.toMatchObject({ code: "ARC_ACCOUNT_CHANGED" });
    await expect(
      client.request({ method: "wallet_sendCalls", params: [{}] } as any),
    ).rejects.toMatchObject({ code: "ARC_ACCOUNT_CHANGED" });
    await expect(client.request({ method: "eth_accounts" })).resolves.toEqual([
      BOB,
    ]);
  });
});

interface ProbeProps {
  client: WagmiWalletClient | null | undefined;
  onResult: (result: UseArcSignerResult) => void;
}

function Probe({ client, onResult }: ProbeProps) {
  onResult(useArcSigner(client, { network: "testnet" }));
  return null;
}

function render(client: ProbeProps["client"]) {
  const results: UseArcSignerResult[] = [];
  renderToStaticMarkup(
    createElement(Probe, { client, onResult: (r) => results.push(r) }),
  );
  return results[0];
}

describe("useArcSigner", () => {
  it("returns a signer for a connected client", async () => {
    const result = render(mockWallet().client);

    if (result?.status !== "available") {
      throw new Error("expected a signer");
    }
    expect(result.address).toBe(ALICE);
    await expect(write(result.signer.walletClient)).resolves.toBe(TX_HASH);
  });

  it("says why no signer is available", () => {
    expect(render(undefined)).toEqual({
      status: "unavailable",
      reason: "not_connected",
    });
    expect(render({ ...mockWallet().client, account: undefined })).toEqual({
      status: "unavailable",
      reason: "no_account",
    });
  });
});
