import { StrKey, xdr, type rpc } from "@stellar/stellar-sdk";
import type { Network } from "../types.js";
import type { StellarHorizonReader } from "./contracts.js";
import { LedgerRangeUnavailableError } from "./errors.js";

const DEFAULT_HORIZON_URLS: Record<Network, string> = {
  mainnet: "https://horizon.stellar.org",
  testnet: "https://horizon-testnet.stellar.org",
};

export interface HorizonEventReaderOptions {
  network: Network;
  horizonUrl?: string;
  fetch?: typeof globalThis.fetch;
}

interface HorizonTransactionRecord {
  hash: string;
  ledger: number;
  successful: boolean;
  result_meta_xdr?: string;
}

interface HorizonPage {
  _embedded?: {
    records?: HorizonTransactionRecord[];
  };
  _links?: {
    next?: { href?: string };
  };
}

function contractIdFromHash(raw: { value?: Uint8Array } | Uint8Array): string {
  const bytes = raw instanceof Uint8Array ? raw : raw.value;
  return StrKey.encodeContract(Buffer.from(bytes ?? new Uint8Array()));
}

/**
 * Decodes Soroban contract events matching `contractId` from a base64-encoded
 * `TransactionMeta` XDR string returned by Horizon.
 */
export function extractContractEventsFromMetaXdr(
  resultMetaXdr: string,
  contractId: string,
  ledger: number,
  txHash: string,
): rpc.Api.EventResponse[] {
  let meta: Record<string, unknown>;
  try {
    meta = xdr.TransactionMeta.fromXDR(
      resultMetaXdr,
      "base64",
    ) as unknown as Record<string, unknown>;
  } catch {
    return [];
  }

  const versionBody = (meta.v3 ?? meta.v4) as
    | { sorobanMeta?: { events?: Array<Record<string, unknown>> } }
    | undefined;
  const contractEvents = versionBody?.sorobanMeta?.events ?? [];

  const events: rpc.Api.EventResponse[] = [];
  for (let index = 0; index < contractEvents.length; index += 1) {
    const ce = contractEvents[index] as {
      type?: { name?: string } | string;
      contractId?: { value?: Uint8Array } | Uint8Array | null;
      body?: {
        v0?: { topics?: xdr.ScVal[]; data?: xdr.ScVal };
        value?: { topics?: xdr.ScVal[]; data?: xdr.ScVal };
      };
    };
    const typeName = typeof ce.type === "string" ? ce.type : ce.type?.name;
    if (typeName !== "contract" || !ce.contractId) {
      continue;
    }
    if (contractIdFromHash(ce.contractId) !== contractId) {
      continue;
    }
    const v0 = ce.body?.v0 ?? ce.body?.value;
    if (!v0?.data) {
      continue;
    }
    events.push({
      id: `${ledger}-${txHash}-${index}`,
      type: "contract",
      ledger,
      ledgerClosedAt: "",
      contractId,
      pagingToken: `${ledger}-${index}`,
      topic: v0.topics ?? [],
      value: v0.data,
      inSuccessfulContractCall: true,
      txHash,
      transactionIndex: 0,
      operationIndex: 0,
    } as unknown as rpc.Api.EventResponse);
  }
  return events;
}

export function defaultHorizonUrl(network: Network): string {
  return DEFAULT_HORIZON_URLS[network];
}

export function createHorizonEventReader(
  options: HorizonEventReaderOptions,
): StellarHorizonReader {
  const baseUrl = (
    options.horizonUrl ?? defaultHorizonUrl(options.network)
  ).replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? globalThis.fetch;

  return {
    async getContractEvents({ contractId, startLedger, endLedger }) {
      const collected: rpc.Api.EventResponse[] = [];

      for (let ledger = startLedger; ledger <= endLedger; ledger += 1) {
        let nextUrl: string | undefined =
          `${baseUrl}/ledgers/${ledger}/transactions?limit=200&order=asc`;

        while (nextUrl) {
          let response: Response;
          try {
            response = await fetchImpl(nextUrl, {
              headers: { accept: "application/json" },
            });
          } catch (err) {
            throw new LedgerRangeUnavailableError(
              startLedger,
              endLedger,
              `Horizon request failed at ledger ${ledger}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }

          if (!response.ok) {
            throw new LedgerRangeUnavailableError(
              startLedger,
              endLedger,
              `Horizon returned HTTP ${response.status} for ledger ${ledger}`,
            );
          }

          const page = (await response.json()) as HorizonPage;
          const records = page._embedded?.records ?? [];
          for (const tx of records) {
            if (!tx.successful || !tx.result_meta_xdr) {
              continue;
            }
            collected.push(
              ...extractContractEventsFromMetaXdr(
                tx.result_meta_xdr,
                contractId,
                tx.ledger ?? ledger,
                tx.hash,
              ),
            );
          }

          const candidateNext = page._links?.next?.href;
          if (
            records.length < 200 ||
            !candidateNext ||
            candidateNext === nextUrl
          ) {
            nextUrl = undefined;
          } else {
            nextUrl = candidateNext;
          }
        }
      }

      return collected;
    },
  };
}
