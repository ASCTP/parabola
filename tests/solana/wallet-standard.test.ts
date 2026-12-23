import { generateKeyPairSync, sign, verify } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { UserRejectedError } from "../../src/errors.js";
import {
  SolanaWalletError,
  createWalletStandardSigner,
  type WalletStandardAccountLike,
  type WalletStandardWalletLike,
} from "../../src/solana/index.js";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function encodeBase58(bytes: Uint8Array): string {
  let value = BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
  let text = "";
  while (value > 0n) {
    text = ALPHABET[Number(value % 58n)] + text;
    value /= 58n;
  }
  return "1".repeat(bytes.findIndex((byte) => byte !== 0)) + text;
}

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return { publicKey, privateKey, raw: new Uint8Array(raw) };
}

const user = keyPair();
const feePayer = keyPair();

/** A transfer-free message: header, account keys, a blockhash and one instruction. */
function message(signers: Uint8Array[], versioned = false): Uint8Array {
  const program = new Uint8Array(32).fill(9);
  return Uint8Array.from([
    ...(versioned ? [0x80] : []),
    ...[signers.length, 0, 1],
    signers.length + 1,
    ...signers.flatMap((key) => [...key]),
    ...program,
    ...new Uint8Array(32).fill(7),
    ...[1, signers.length, 1, 0, 2, 0xca, 0xfe],
    ...(versioned ? [0] : []),
  ]);
}

const account: WalletStandardAccountLike = {
  address: encodeBase58(user.raw),
  publicKey: user.raw,
  chains: ["solana:mainnet", "solana:devnet"],
  features: ["solana:signTransaction"],
};

interface SignInput {
  account: WalletStandardAccountLike;
  transaction: Uint8Array;
  chain: string;
}

/** Signs the way a wallet does: over the message, into the slot of its own key. */
async function approve({ transaction }: SignInput) {
  const count = transaction[0] ?? 0;
  const start = 1 + count * 64;
  const body = transaction.subarray(start);
  const keys = start + (((body[0] ?? 0) & 0x80) !== 0 ? 5 : 4);
  const signedTransaction = Uint8Array.from(transaction);
  for (let i = 0; i < count; i += 1) {
    const key = transaction.subarray(keys + i * 32, keys + (i + 1) * 32);
    if (Buffer.from(key).equals(Buffer.from(user.raw))) {
      signedTransaction.set(sign(null, body, user.privateKey), 1 + i * 64);
    }
  }
  return [{ signedTransaction }];
}

function wallet(
  signTransaction: (input: SignInput) => Promise<unknown> = approve,
  supportedTransactionVersions: unknown[] = ["legacy", 0],
): WalletStandardWalletLike {
  return {
    name: "Mock Wallet",
    features: {
      "solana:signTransaction": {
        version: "1.0.0",
        supportedTransactionVersions,
        signTransaction,
      },
    },
  };
}

function signWith(source: WalletStandardWalletLike, bytes: Uint8Array) {
  const signer = createWalletStandardSigner({ wallet: source, account });
  return signer.signTransaction?.(bytes);
}

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return error instanceof SolanaWalletError ? error.code : undefined;
  }
  return undefined;
}

describe("createWalletStandardSigner", () => {
  it.each([
    ["legacy", false],
    ["version 0", true],
  ])("signs a serialized %s transaction", async (_name, versioned) => {
    const bytes = message([user.raw], versioned);
    const signature = await signWith(wallet(), bytes);

    expect(signature).toHaveLength(64);
    expect(verify(null, bytes, user.publicKey, signature as Uint8Array)).toBe(
      true,
    );
  });

  it("returns the user's own signature when someone else pays the fee", async () => {
    const bytes = message([feePayer.raw, user.raw]);
    const signature = await signWith(wallet(), bytes);

    expect(verify(null, bytes, user.publicKey, signature as Uint8Array)).toBe(
      true,
    );
  });

  it.each([
    [undefined, "solana:mainnet"],
    ["mainnet", "solana:mainnet"],
    ["testnet", "solana:devnet"],
  ] as const)("asks for network %s on %s", async (network, chain) => {
    const signTransaction = vi.fn(approve);
    const signer = createWalletStandardSigner({
      wallet: wallet(signTransaction),
      account,
      network,
    });
    await signer.signTransaction?.(message([user.raw]));

    expect(signTransaction).toHaveBeenCalledOnce();
    expect(signTransaction.mock.calls[0]?.[0]).toMatchObject({
      account,
      chain,
    });
  });

  it.each([
    ["the 4001 code", Object.assign(new Error("Nope"), { code: 4001 })],
    ["the message", new Error("User rejected the request.")],
    [
      "a wrapped cause",
      new Error("Signing failed", { cause: new Error("Cancelled by user") }),
    ],
  ])("reports a rejection known by %s", async (_name, reason) => {
    const signing = signWith(
      wallet(async () => Promise.reject(reason)),
      message([user.raw]),
    );
    await expect(signing).rejects.toBeInstanceOf(UserRejectedError);
    await expect(signing).rejects.toMatchObject({
      code: "USER_REJECTED",
      retryable: false,
      cause: reason,
    });
  });

  it("does not call other wallet failures a rejection", async () => {
    await expect(
      signWith(
        wallet(async () => Promise.reject(new Error("RPC node rejected us"))),
        message([user.raw]),
      ),
    ).rejects.toMatchObject({ code: "WALLET_SIGNING_FAILED" });
  });

  it("refuses a transaction the wallet changed or did not sign", async () => {
    const changed = wallet(async (input) => {
      const [output] = await approve(input);
      const signedTransaction = output?.signedTransaction as Uint8Array;
      signedTransaction.set([0xff], signedTransaction.length - 1);
      return [{ signedTransaction }];
    });
    const untouched = wallet(async ({ transaction }) => [
      { signedTransaction: transaction },
    ]);

    await expect(signWith(changed, message([user.raw]))).rejects.toMatchObject({
      code: "WALLET_TRANSACTION_CHANGED",
    });
    await expect(
      signWith(
        wallet(async () => []),
        message([user.raw]),
      ),
    ).rejects.toMatchObject({ code: "WALLET_TRANSACTION_CHANGED" });
    await expect(
      signWith(untouched, message([user.raw])),
    ).rejects.toMatchObject({ code: "WALLET_SIGNING_FAILED" });
  });

  it("never prompts for a transaction the account or wallet cannot sign", async () => {
    const signTransaction = vi.fn(approve);

    await expect(
      signWith(wallet(signTransaction), message([feePayer.raw])),
    ).rejects.toMatchObject({ code: "WALLET_ACCOUNT_MISMATCH" });
    await expect(
      signWith(wallet(signTransaction, ["legacy"]), message([user.raw], true)),
    ).rejects.toMatchObject({ code: "WALLET_FEATURE_UNSUPPORTED" });
    await expect(
      signWith(wallet(signTransaction), new Uint8Array([1, 0])),
    ).rejects.toBeInstanceOf(RangeError);
    expect(signTransaction).not.toHaveBeenCalled();
  });

  it("rejects unsupported wallets, accounts and networks up front", () => {
    const create = (
      source: WalletStandardWalletLike,
      over: Partial<WalletStandardAccountLike> = {},
    ) =>
      codeOf(() =>
        createWalletStandardSigner({
          wallet: source,
          account: { ...account, ...over },
        }),
      );

    expect(create({ name: "Empty", features: {} })).toBe(
      "WALLET_FEATURE_UNSUPPORTED",
    );
    expect(create(wallet(), { features: [] })).toBe(
      "WALLET_FEATURE_UNSUPPORTED",
    );
    expect(create(wallet(), { chains: ["solana:devnet"] })).toBe(
      "WALLET_CHAIN_UNSUPPORTED",
    );
    expect(create(wallet(), { publicKey: feePayer.raw })).toBe(
      "WALLET_ACCOUNT_MISMATCH",
    );
  });
});
