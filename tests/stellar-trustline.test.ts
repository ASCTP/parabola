import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Transaction,
  TransactionBuilder,
  rpc,
} from "@stellar/stellar-sdk";
import {
  buildStellarTrustlineTransaction,
  InsufficientXlmForTrustlineError,
  StellarAccountNotFoundError,
} from "../src/chains/stellar-trustline.js";
import { STELLAR_MAINNET, STELLAR_TESTNET } from "../src/constants.js";

const RECIPIENT = Keypair.random().publicKey();

/** XLM as stroops. */
const xlm = (n: string) => {
  const [whole = "0", frac = ""] = n.split(".");
  return BigInt(whole) * 10_000_000n + BigInt(frac.padEnd(7, "0"));
};

/** An account entry in the shape the SDK's XDR gives it, with only the fields read here. */
function accountEntry(opts: {
  balance: string;
  subentries?: number;
  selling?: string;
  sponsoring?: number;
  sponsored?: number;
}) {
  const v2 =
    opts.sponsoring !== undefined || opts.sponsored !== undefined
      ? {
          type: "v2",
          v2: {
            numSponsoring: opts.sponsoring ?? 0,
            numSponsored: opts.sponsored ?? 0,
          },
        }
      : { type: "v0" };
  const ext =
    opts.selling !== undefined || v2.type === "v2"
      ? {
          type: "v1",
          v1: {
            liabilities: { buying: 0n, selling: xlm(opts.selling ?? "0") },
            ext: v2,
          },
        }
      : { type: "v0" };
  return {
    val: {
      type: "account",
      account: {
        balance: xlm(opts.balance),
        numSubEntries: opts.subentries ?? 0,
        ext,
      },
    },
  };
}

const TRUSTLINE = { val: { type: "trustline", trustLine: {} } };

function mockRpc(entries: unknown[]) {
  const getLedgerEntries = vi
    .spyOn(rpc.Server.prototype, "getLedgerEntries")
    .mockResolvedValue({ entries, latestLedger: 1 } as never);
  const getAccount = vi
    .spyOn(rpc.Server.prototype, "getAccount")
    .mockResolvedValue(new Account(RECIPIENT, "41"));
  return { getLedgerEntries, getAccount };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the USDC asset a trustline names", () => {
  it("is the classic asset behind the configured USDC contract, on both networks", () => {
    expect(
      new Asset(
        STELLAR_TESTNET.usdcCode,
        STELLAR_TESTNET.usdcIssuer,
      ).contractId(Networks.TESTNET),
    ).toBe(STELLAR_TESTNET.usdc);
    expect(
      new Asset(
        STELLAR_MAINNET.usdcCode,
        STELLAR_MAINNET.usdcIssuer,
      ).contractId(Networks.PUBLIC),
    ).toBe(STELLAR_MAINNET.usdc);
  });
});

describe("buildStellarTrustlineTransaction", () => {
  it("says no transaction is needed when the trustline exists", async () => {
    const { getAccount } = mockRpc([
      accountEntry({ balance: "1.5", subentries: 1 }),
      TRUSTLINE,
    ]);

    const result = await buildStellarTrustlineTransaction(RECIPIENT, "testnet");

    expect(result).toEqual({ status: "exists", account: RECIPIENT });
    expect(getAccount).not.toHaveBeenCalled();
  });

  it("builds an unsigned changeTrust for USDC when the trustline is missing", async () => {
    const { getLedgerEntries } = mockRpc([accountEntry({ balance: "10" })]);

    const result = await buildStellarTrustlineTransaction(RECIPIENT, "testnet");

    expect(getLedgerEntries).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      status: "needed",
      account: RECIPIENT,
      networkPassphrase: Networks.TESTNET,
      asset: { code: "USDC", issuer: STELLAR_TESTNET.usdcIssuer },
      fee: "100",
    });
    if (result.status !== "needed") throw new Error("expected a transaction");

    // The envelope decodes to exactly one changeTrust for USDC, unsigned, from the recipient.
    const tx = TransactionBuilder.fromXDR(result.xdr, result.networkPassphrase);
    if (!(tx instanceof Transaction))
      throw new Error("not a plain transaction");
    expect(tx.source).toBe(RECIPIENT);
    expect(tx.sequence).toBe("42");
    expect(tx.fee).toBe("100");
    expect(tx.signatures).toHaveLength(0);
    expect(tx.timeBounds?.maxTime).not.toBe("0");
    expect(tx.operations).toHaveLength(1);
    const op = tx.operations[0];
    if (op?.type !== "changeTrust") throw new Error("not changeTrust");
    expect(op.line).toBeInstanceOf(Asset);
    expect((op.line as Asset).getCode()).toBe("USDC");
    expect((op.line as Asset).getIssuer()).toBe(STELLAR_TESTNET.usdcIssuer);
  });

  it("uses mainnet's USDC and passphrase by default", async () => {
    mockRpc([accountEntry({ balance: "10" })]);

    const result = await buildStellarTrustlineTransaction(RECIPIENT);

    expect(result).toMatchObject({
      status: "needed",
      networkPassphrase: Networks.PUBLIC,
      asset: { issuer: STELLAR_MAINNET.usdcIssuer },
    });
  });

  it("throws StellarAccountNotFoundError for an account that does not exist", async () => {
    mockRpc([]);

    await expect(
      buildStellarTrustlineTransaction(RECIPIENT, "testnet"),
    ).rejects.toThrow(StellarAccountNotFoundError);
  });

  it("throws the shortfall when the account is below the reserve a trustline needs", async () => {
    // Needs (2 + 0 + 1) x 0.5 XLM = 1.5 XLM, plus the 0.00001 XLM fee.
    mockRpc([accountEntry({ balance: "1.4" })]);

    const error = await buildStellarTrustlineTransaction(
      RECIPIENT,
      "testnet",
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InsufficientXlmForTrustlineError);
    expect(error).toMatchObject({
      account: RECIPIENT,
      requiredXlm: "1.50001",
      availableXlm: "1.4",
      shortfallXlm: "0.10001",
    });
  });

  it("accepts an account holding exactly the reserve plus the fee", async () => {
    mockRpc([accountEntry({ balance: "1.50001" })]);

    await expect(
      buildStellarTrustlineTransaction(RECIPIENT, "testnet"),
    ).resolves.toMatchObject({
      status: "needed",
    });
  });

  it("counts subentries, sponsorships and selling liabilities", async () => {
    // (2 + 3 subentries + 1 + 2 sponsoring - 1 sponsored) x 0.5 = 3.5 XLM, plus the fee. The
    // balance is 4 XLM, but 0.6 XLM is committed to offers, which leaves 3.4.
    mockRpc([
      accountEntry({
        balance: "4",
        subentries: 3,
        sponsoring: 2,
        sponsored: 1,
        selling: "0.6",
      }),
    ]);

    await expect(
      buildStellarTrustlineTransaction(RECIPIENT, "testnet"),
    ).rejects.toMatchObject({
      requiredXlm: "3.50001",
      availableXlm: "3.4",
      shortfallXlm: "0.10001",
    });
  });

  it("reports an RPC failure as a failure, not as a missing account", async () => {
    vi.spyOn(rpc.Server.prototype, "getLedgerEntries").mockRejectedValue(
      new Error("connect ECONNREFUSED"),
    );

    const error = await buildStellarTrustlineTransaction(
      RECIPIENT,
      "testnet",
    ).catch((e: unknown) => e);

    expect(error).not.toBeInstanceOf(StellarAccountNotFoundError);
    expect((error as Error).message).toBe("connect ECONNREFUSED");
  });

  it("reads from the RPC URL it is given", async () => {
    mockRpc([accountEntry({ balance: "10" }), TRUSTLINE]);

    await buildStellarTrustlineTransaction(RECIPIENT, "testnet", {
      rpcUrl: "https://rpc.example.org",
    });

    const server = vi.mocked(rpc.Server.prototype.getLedgerEntries).mock
      .contexts[0] as rpc.Server;
    expect(server.serverURL.toString()).toBe("https://rpc.example.org/");
  });
});
