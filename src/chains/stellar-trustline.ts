import {
  Asset,
  BASE_FEE,
  Keypair,
  Operation,
  TransactionBuilder,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { stellarConfig, STELLAR_TX_TIMEOUT_SECONDS } from "../constants.js";
import type { Network } from "../types.js";

/** Stroops in one XLM. */
const STROOPS_PER_XLM = 10_000_000n;

/**
 * The base reserve per ledger entry, in stroops: 0.5 XLM. An account must keep
 * `(2 + subentries + sponsoring - sponsored)` base reserves, and a trustline is one more subentry.
 */
export const STELLAR_BASE_RESERVE_STROOPS = 5_000_000n;

/** The recipient account does not exist yet: someone has to fund it with XLM first. */
export class StellarAccountNotFoundError extends Error {
  readonly account: string;
  constructor(account: string) {
    super(
      `Stellar account ${account} does not exist yet. Fund it with XLM before adding a USDC trustline.`,
    );
    this.name = "StellarAccountNotFoundError";
    this.account = account;
  }
}

/** The account cannot cover the extra reserve a trustline needs, plus the fee. */
export class InsufficientXlmForTrustlineError extends Error {
  readonly account: string;
  /** XLM the account must hold after adding the trustline, including the fee, as a decimal string. */
  readonly requiredXlm: string;
  /** XLM the account holds and can spend (its balance minus selling liabilities). */
  readonly availableXlm: string;
  /** How much more XLM the account needs. */
  readonly shortfallXlm: string;
  constructor(account: string, required: bigint, available: bigint) {
    const shortfall = formatXlm(required - available);
    super(
      `Stellar account ${account} needs ${shortfall} more XLM to add a USDC trustline (it must hold ${formatXlm(required)} XLM and has ${formatXlm(available)}).`,
    );
    this.name = "InsufficientXlmForTrustlineError";
    this.account = account;
    this.requiredXlm = formatXlm(required);
    this.availableXlm = formatXlm(available);
    this.shortfallXlm = shortfall;
  }
}

/** The result of {@link buildStellarTrustlineTransaction}. */
export type StellarTrustlineTransaction =
  | {
      /** The account already trusts USDC; nothing to sign. */
      status: "exists";
      account: string;
    }
  | {
      /** The account needs a USDC trustline; the recipient signs and submits `xdr`. */
      status: "needed";
      account: string;
      /** The unsigned transaction envelope, base64 XDR, with one `changeTrust` operation. */
      xdr: string;
      /** The passphrase to sign `xdr` with. */
      networkPassphrase: string;
      /** The classic USDC asset the trustline is for. */
      asset: { code: string; issuer: string };
      /** The transaction fee, in stroops. */
      fee: string;
    };

export interface BuildStellarTrustlineOptions {
  /** Soroban RPC to read the account from. Defaults to the network's public RPC. */
  rpcUrl?: string;
}

/**
 * Builds the unsigned `changeTrust` transaction a Stellar recipient signs so they can receive USDC.
 * Parabola checks for the trustline before a transfer into Stellar but cannot create it: only the
 * recipient can sign for their account. This returns `{ status: "exists" }` when the trustline is
 * already there, and otherwise an unsigned envelope for the network's USDC (Circle's classic
 * asset, whose Stellar Asset Contract is the USDC contract Parabola mints through), with the
 * standard base fee and Parabola's transaction timeout.
 *
 * @throws {@link StellarAccountNotFoundError} when the account does not exist yet.
 * @throws {@link InsufficientXlmForTrustlineError} when the account cannot hold the extra
 *   0.5 XLM reserve a trustline needs plus the fee. Its fields say how much is missing.
 */
export async function buildStellarTrustlineTransaction(
  recipient: string,
  network: Network = "mainnet",
  options: BuildStellarTrustlineOptions = {},
): Promise<StellarTrustlineTransaction> {
  const config = stellarConfig(network);
  const server = new rpc.Server(options.rpcUrl ?? config.sorobanRpcUrl);
  const asset = new Asset(config.usdcCode, config.usdcIssuer);

  // One read for both entries. The SDK's getAccountEntry/getTrustline report any failure, an RPC
  // outage included, as "not found"; here a missing entry is an absent result and a failed call
  // stays a failure, so an outage is never mistaken for an unfunded account.
  const { account: entry, trustline } = await readEntries(
    server,
    recipient,
    asset,
  );
  if (!entry) throw new StellarAccountNotFoundError(recipient);
  if (trustline) return { status: "exists", account: recipient };

  const fee = BigInt(BASE_FEE);
  const required = minimumBalanceWithTrustline(entry) + fee;
  const available = spendableBalance(entry);
  if (available < required) {
    throw new InsufficientXlmForTrustlineError(recipient, required, available);
  }

  const account = await server.getAccount(recipient);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: config.networkPassphrase,
  })
    .addOperation(Operation.changeTrust({ asset }))
    .setTimeout(STELLAR_TX_TIMEOUT_SECONDS)
    .build();

  return {
    status: "needed",
    account: recipient,
    xdr: tx.toXDR(),
    networkPassphrase: config.networkPassphrase,
    asset: { code: config.usdcCode, issuer: config.usdcIssuer },
    fee: BASE_FEE,
  };
}

async function readEntries(
  server: rpc.Server,
  account: string,
  asset: Asset,
): Promise<{ account?: xdr.AccountEntry; trustline: boolean }> {
  const keypair = Keypair.fromPublicKey(account);
  const result = await server.getLedgerEntries(
    xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({ accountId: keypair.xdrPublicKey() }),
    ),
    xdr.LedgerKey.trustline(
      new xdr.LedgerKeyTrustLine({
        accountId: keypair.xdrAccountId(),
        asset: asset.toTrustLineXdrObject(),
      }),
    ),
  );
  let entry: xdr.AccountEntry | undefined;
  let trustline = false;
  for (const { val } of result.entries) {
    if (val.type === "account") entry = val.account;
    else if (val.type === "trustline") trustline = true;
  }
  return { ...(entry ? { account: entry } : {}), trustline };
}

/** The minimum balance the account must keep once it holds one more subentry, in stroops. */
function minimumBalanceWithTrustline(entry: xdr.AccountEntry): bigint {
  const { sponsoring, sponsored } = sponsorship(entry);
  const entries =
    2n + BigInt(entry.numSubEntries) + 1n + sponsoring - sponsored;
  return entries * STELLAR_BASE_RESERVE_STROOPS;
}

/** Balance minus selling liabilities: what the account can actually commit, in stroops. */
function spendableBalance(entry: xdr.AccountEntry): bigint {
  const selling =
    entry.ext.type === "v1" ? entry.ext.v1.liabilities.selling : 0n;
  return entry.balance - selling;
}

function sponsorship(entry: xdr.AccountEntry): {
  sponsoring: bigint;
  sponsored: bigint;
} {
  if (entry.ext.type !== "v1" || entry.ext.v1.ext.type !== "v2") {
    return { sponsoring: 0n, sponsored: 0n };
  }
  const v2 = entry.ext.v1.ext.v2;
  return {
    sponsoring: BigInt(v2.numSponsoring),
    sponsored: BigInt(v2.numSponsored),
  };
}

function formatXlm(stroops: bigint): string {
  const negative = stroops < 0n;
  const abs = negative ? -stroops : stroops;
  const whole = abs / STROOPS_PER_XLM;
  const frac = (abs % STROOPS_PER_XLM)
    .toString()
    .padStart(7, "0")
    .replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}
