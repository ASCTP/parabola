import {
  type ArcSigner,
  arcMainnetChain,
  arcTestnetChain,
  type Network,
} from "@asctp/parabola";
import { useMemo } from "react";

/**
 * The client returned by wagmi's `useWalletClient()` or `getWalletClient()`. wagmi hands out
 * plain viem wallet clients, so naming the type through ArcSigner avoids depending on either.
 */
export type WagmiWalletClient = ArcSigner["walletClient"];

type WalletAddress = NonNullable<WagmiWalletClient["account"]>["address"];

export interface ArcSignerFromWagmiOptions {
  /** Must match the network passed to `transfer()`. Defaults to "mainnet", as the SDK does. */
  network?: Network;
}

export type ArcSignerErrorCode =
  | "ARC_ACCOUNT_MISSING"
  | "ARC_ACCOUNT_CHANGED"
  | "ARC_CHAIN_MISMATCH"
  | "ARC_CHAIN_SWITCH_REJECTED"
  | "ARC_CHAIN_SWITCH_FAILED";

/** Thrown before anything is signed, so the call that raised it submitted no transaction. */
export class ArcSignerError extends Error {
  readonly code: ArcSignerErrorCode;
  readonly retryable = false as const;

  constructor(code: ArcSignerErrorCode, message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "ArcSignerError";
    this.code = code;
  }
}

const SIGNING_ACTIONS = [
  "deployContract",
  "sendCalls",
  "sendCallsSync",
  "sendTransaction",
  "sendTransactionSync",
  "signAuthorization",
  "signMessage",
  "signTransaction",
  "signTypedData",
  "writeContract",
  "writeContractSync",
] as const;

const SIGNING_RPC_METHOD = /^(eth_send|eth_sign|personal_sign|wallet_send)/;

// 5000 is WalletConnect's equivalent of EIP-1193's 4001.
const USER_REJECTED_CODES = [4001, 5000];
const UNKNOWN_CHAIN_CODES = [4902];

// viem nests the provider's error under `cause`, and MetaMask mobile nests the real code
// under `data.originalError`, so the top-level code alone misses both.
function hasErrorCode(error: unknown, codes: readonly number[]): boolean {
  let current = error;
  for (let depth = 0; depth < 10; depth += 1) {
    if (typeof current !== "object" || current === null) {
      return false;
    }
    const { code, data, cause } = current as {
      code?: unknown;
      data?: { originalError?: { code?: unknown } };
      cause?: unknown;
    };
    if (
      codes.includes(code as number) ||
      codes.includes(data?.originalError?.code as number)
    ) {
      return true;
    }
    current = cause;
  }
  return false;
}

function arcChainFor(network: Network) {
  return network === "mainnet" ? arcMainnetChain : arcTestnetChain;
}

async function requestArcChain(
  client: WagmiWalletClient,
  chain: ReturnType<typeof arcChainFor>,
): Promise<void> {
  try {
    await client.switchChain({ id: chain.id });
  } catch (error) {
    if (!hasErrorCode(error, UNKNOWN_CHAIN_CODES)) {
      throw error;
    }
    await client.addChain({ chain });
    // EIP-3085 lets a wallet add a chain without selecting it.
    if ((await client.getChainId()) !== chain.id) {
      await client.switchChain({ id: chain.id });
    }
  }
}

async function ensureArcChain(
  client: WagmiWalletClient,
  chain: ReturnType<typeof arcChainFor>,
): Promise<void> {
  if ((await client.getChainId()) === chain.id) {
    return;
  }
  try {
    await requestArcChain(client, chain);
  } catch (error) {
    if (hasErrorCode(error, USER_REJECTED_CODES)) {
      throw new ArcSignerError(
        "ARC_CHAIN_SWITCH_REJECTED",
        `The request to switch the wallet to ${chain.name} was declined`,
        error,
      );
    }
    throw new ArcSignerError(
      "ARC_CHAIN_SWITCH_FAILED",
      `The wallet could not switch to ${chain.name}`,
      error,
    );
  }
  if ((await client.getChainId()) !== chain.id) {
    throw new ArcSignerError(
      "ARC_CHAIN_SWITCH_FAILED",
      `The wallet is still not on ${chain.name} after switching`,
    );
  }
}

async function readActiveAccount(
  client: WagmiWalletClient,
  expected: WalletAddress,
): Promise<WalletAddress> {
  // Wallets list the selected account first and may keep listing the previous one after a
  // switch, so finding `expected` further down does not mean it is still selected.
  const [active] = await client.getAddresses();
  if (!active) {
    throw new ArcSignerError(
      "ARC_ACCOUNT_MISSING",
      "The wallet no longer exposes an account",
    );
  }
  if (active.toLowerCase() !== expected.toLowerCase()) {
    throw new ArcSignerError(
      "ARC_ACCOUNT_CHANGED",
      `The wallet account changed from ${expected} to ${active}`,
    );
  }
  return active;
}

/**
 * Wraps the wallet client wagmi provides as an ArcSigner. The signer belongs to the account
 * the client was created for. Before every signature it moves the wallet to Arc if needed,
 * then asks the wallet for its selected account and throws an ArcSignerError if that is no
 * longer the same one.
 */
export function arcSignerFromWagmi(
  client: WagmiWalletClient,
  options: ArcSignerFromWagmiOptions = {},
): ArcSigner {
  const chain = arcChainFor(options.network ?? "mainnet");
  const expected = client.account?.address;
  if (!expected) {
    throw new ArcSignerError(
      "ARC_ACCOUNT_MISSING",
      "The wallet client has no account attached",
    );
  }

  async function prepareToSign(requestedChainId?: number) {
    if (requestedChainId !== undefined && requestedChainId !== chain.id) {
      throw new ArcSignerError(
        "ARC_CHAIN_MISMATCH",
        `This signer is for ${chain.name} (${chain.id}) but chain ${requestedChainId} was requested; pass the same network to the signer and the transfer`,
      );
    }
    await ensureArcChain(client, chain);
    // Read last: the user can change account while the switch prompt is open.
    return readActiveAccount(client, expected as WalletAddress);
  }

  const guarded: Record<string, unknown> = {
    request: async (
      args: { method: string },
      ...rest: readonly unknown[]
    ): Promise<unknown> => {
      if (SIGNING_RPC_METHOD.test(args.method)) {
        await prepareToSign();
      }
      return (client.request as (...params: unknown[]) => Promise<unknown>)(
        args,
        ...rest,
      );
    },
  };
  for (const name of SIGNING_ACTIONS) {
    const action = client[name] as (args: object) => Promise<unknown>;
    guarded[name] = async (args: { chain?: { id: number } | null }) => {
      const account = await prepareToSign(args.chain?.id);
      return action({ ...args, account, chain });
    };
  }

  return {
    walletClient: { ...client, chain, ...guarded } as WagmiWalletClient,
  };
}

export type ArcSignerUnavailableReason = "not_connected" | "no_account";

export type UseArcSignerResult =
  | { status: "available"; signer: ArcSigner; address: WalletAddress }
  | { status: "unavailable"; reason: ArcSignerUnavailableReason };

/**
 * Returns an ArcSigner for wagmi's current wallet client, or why there is none. Pass
 * `useWalletClient().data` directly; it is undefined until a wallet connects.
 */
export function useArcSigner(
  client: WagmiWalletClient | null | undefined,
  options: ArcSignerFromWagmiOptions = {},
): UseArcSignerResult {
  const { network } = options;
  return useMemo(() => {
    if (!client) {
      return { status: "unavailable", reason: "not_connected" };
    }
    if (!client.account) {
      return { status: "unavailable", reason: "no_account" };
    }
    return {
      status: "available",
      signer: arcSignerFromWagmi(client, { network }),
      address: client.account.address,
    };
  }, [client, network]);
}
