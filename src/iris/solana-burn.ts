import {
  SolanaBurnNotFinalizedError,
  SolanaNotCctpBurnError,
} from "../errors.js";
import type { Network } from "../types.js";
import { formatUsdcAmount } from "../utils/encoding.js";
import { type CctpBurnMessage, decodeCctpMessage } from "../utils/message.js";

/** Circle CCTP domain identifier for Solana. */
export const SOLANA_CCTP_DOMAIN = 5;

const SOLANA_MAINNET_RPC = "https://api.mainnet-beta.solana.com";
const SOLANA_DEVNET_RPC = "https://api.devnet.solana.com";
const SOLANA_MESSAGE_TRANSMITTER_V2 =
  "CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC";

/**
 * Anchor `MessageSent` account layout:
 * - 8 bytes: Anchor account discriminator
 * - 32 bytes: rent_payer pubkey
 * - 4 bytes: u32 little-endian message length
 * - N bytes: raw CCTP V2 message bytes
 */
const MESSAGE_SENT_HEADER_BYTES = 8 + 32 + 4;

const BASE58_REGEX = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;

/** Returns true if `value` looks like a base58-encoded Solana transaction signature. */
export function isSolanaSignature(value: string): boolean {
  return BASE58_REGEX.test(value);
}

/**
 * Extract the raw `0x`-prefixed CCTP V2 message bytes from a Solana
 * `MessageSent` event data account.
 */
export function extractCctpMessageFromMessageSentAccount(
  data: Uint8Array,
): `0x${string}` {
  if (data.length < MESSAGE_SENT_HEADER_BYTES) {
    throw new Error(
      `MessageSent account data is too short (${data.length} bytes)`,
    );
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const messageLength = view.getUint32(40, true);
  const end = MESSAGE_SENT_HEADER_BYTES + messageLength;
  if (messageLength === 0 || end > data.length) {
    throw new Error(
      `MessageSent account declares ${messageLength} message bytes but only ${data.length - MESSAGE_SENT_HEADER_BYTES} bytes follow`,
    );
  }
  const slice = data.subarray(MESSAGE_SENT_HEADER_BYTES, end);
  return `0x${Buffer.from(slice).toString("hex")}`;
}

export interface ResolveSolanaBurnParams {
  signature: string;
  network?: Network;
  solanaRpcUrl?: string;
  messageTransmitterProgramId?: string;
  fetchFn?: typeof fetch;
}

export interface ResolvedSolanaBurn {
  burnTxHash: string;
  message: `0x${string}`;
  decoded: CctpBurnMessage;
  sourceDomain: number;
  destinationDomain: number;
  amount: string;
  recipient: `0x${string}`;
  forwardRecipient: string | null;
}

interface SolanaRpcResponse<T> {
  result?: T;
  error?: { code?: number; message?: string };
}

interface SolanaTransactionResult {
  meta?: {
    err?: unknown;
  } | null;
  transaction?: {
    message?: {
      accountKeys?: Array<string | { pubkey: string }>;
    };
  };
}

interface SolanaAccountInfoResult {
  value?: {
    owner?: string;
    data?: [string, string] | string;
  } | null;
}

async function solanaRpcCall<T>(
  rpcUrl: string,
  method: string,
  params: unknown[],
  fetchFn: typeof fetch,
): Promise<T> {
  const response = await fetchFn(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params,
    }),
  });
  if (!response.ok) {
    throw new Error(
      `Solana RPC ${method} failed with ${response.status} ${response.statusText}`,
    );
  }
  const body = (await response.json()) as SolanaRpcResponse<T>;
  if (body.error) {
    throw new Error(
      `Solana RPC ${method} error: ${body.error.message ?? String(body.error.code)}`,
    );
  }
  return body.result as T;
}

/**
 * Resolve a finalized Solana CCTP V2 burn transaction by locating its
 * `MessageSent` event data account owned by MessageTransmitterV2 and decoding
 * the embedded CCTP V2 burn message.
 */
export async function resolveSolanaBurn(
  params: ResolveSolanaBurnParams,
): Promise<ResolvedSolanaBurn> {
  const network = params.network ?? "mainnet";
  const rpcUrl =
    params.solanaRpcUrl ??
    (network === "mainnet" ? SOLANA_MAINNET_RPC : SOLANA_DEVNET_RPC);
  const programId =
    params.messageTransmitterProgramId ?? SOLANA_MESSAGE_TRANSMITTER_V2;
  const fetchFn = params.fetchFn ?? fetch;

  const tx = await solanaRpcCall<SolanaTransactionResult | null>(
    rpcUrl,
    "getTransaction",
    [
      params.signature,
      {
        encoding: "jsonParsed",
        commitment: "finalized",
        maxSupportedTransactionVersion: 0,
      },
    ],
    fetchFn,
  );

  if (!tx) {
    throw new SolanaBurnNotFinalizedError(params.signature);
  }
  if (tx.meta?.err) {
    throw new SolanaNotCctpBurnError(params.signature, "transaction failed");
  }

  const rawKeys = tx.transaction?.message?.accountKeys ?? [];
  const accountKeys = rawKeys
    .map((entry) => (typeof entry === "string" ? entry : entry.pubkey))
    .filter((key) => key !== programId);

  if (accountKeys.length === 0) {
    throw new SolanaNotCctpBurnError(
      params.signature,
      "transaction has no candidate accounts",
    );
  }

  for (const accountKey of accountKeys) {
    const info = await solanaRpcCall<SolanaAccountInfoResult | null>(
      rpcUrl,
      "getAccountInfo",
      [accountKey, { encoding: "base64", commitment: "finalized" }],
      fetchFn,
    );
    const value = info?.value;
    if (!value || value.owner !== programId || !value.data) {
      continue;
    }
    const base64 = Array.isArray(value.data) ? value.data[0] : value.data;
    const rawBytes = new Uint8Array(Buffer.from(base64, "base64"));
    let messageHex: `0x${string}`;
    try {
      messageHex = extractCctpMessageFromMessageSentAccount(rawBytes);
    } catch {
      continue;
    }
    const decoded = decodeCctpMessage(messageHex);
    return {
      burnTxHash: params.signature,
      message: messageHex,
      decoded,
      sourceDomain: decoded.sourceDomain,
      destinationDomain: decoded.destinationDomain,
      amount: formatUsdcAmount(decoded.amountRaw, 6),
      recipient: decoded.mintRecipient,
      forwardRecipient: decoded.forwardRecipient,
    };
  }

  throw new SolanaNotCctpBurnError(
    params.signature,
    "no MessageSent account owned by MessageTransmitterV2 was found",
  );
}
