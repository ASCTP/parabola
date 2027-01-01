import { rpc, scValToNative } from "@stellar/stellar-sdk";
import { stellarConfig } from "../constants.js";
import type { TransferRecord, TransferStore } from "../execution/contracts.js";
import { TransferConflictError } from "../execution/errors.js";
import type { TransferEventSink } from "../events.js";
import {
  reconcileTransfer,
  type ReconcileTransferOutcome,
} from "../execution/reconciler.js";
import { runInSpan } from "../observability.js";
import { stellarReaderFor, type RpcUrlInput } from "../rpc-pool.js";
import { toRawAmount } from "../utils/amount.js";
import type {
  IndexerSummary,
  StellarEventSource,
  StellarMintIndexOptions,
} from "./contracts.js";
import { InvalidLedgerRangeError } from "./errors.js";
import { recordInboxOutcomes } from "./inbox.js";
import {
  readStellarEvents,
  readStellarEventsWithSource,
} from "./stellar-events.js";

const EVENT_NAME = "mint_and_forward";

interface StellarMintLog {
  transactionHash: string;
  ledger: number;
  forwardRecipient: string;
  token: string;
  amount: bigint;
  source?: StellarEventSource;
}

/** @internal Exported for the decoder fuzz tests; not part of the package API. */
export function decodeMint(
  event: rpc.Api.EventResponse,
): StellarMintLog | undefined {
  if (
    event.type !== "contract" ||
    !event.inSuccessfulContractCall ||
    !event.txHash
  ) {
    return undefined;
  }

  const name = event.topic[0] ? scValToNative(event.topic[0]) : undefined;
  if (name !== EVENT_NAME) {
    return undefined;
  }

  const data = scValToNative(event.value);
  if (!Array.isArray(data)) {
    return undefined;
  }
  const [forwardRecipient, token, amount] = data;
  if (
    typeof forwardRecipient !== "string" ||
    typeof token !== "string" ||
    typeof amount !== "bigint"
  ) {
    return undefined;
  }

  return {
    transactionHash: event.txHash,
    ledger: event.ledger,
    forwardRecipient,
    token,
    amount,
  };
}

export async function readStellarMints(
  options: StellarMintIndexOptions,
): Promise<StellarMintLog[]> {
  const tagged = await readStellarEventsWithSource(
    options,
    stellarConfig(options.network).cctpForwarder,
    decodeMint,
  );
  return tagged.map(({ event, source }) => ({ ...event, source }));
}

function matchesMint(record: TransferRecord, mint: StellarMintLog): boolean {
  return (
    mint.forwardRecipient === record.recipient &&
    mint.token === stellarConfig(record.network).usdc &&
    mint.amount === toRawAmount(record.amount, "stellar")
  );
}

function isStellarMintCandidate(
  record: TransferRecord,
  network: StellarMintIndexOptions["network"],
): boolean {
  return (
    record.from === "arc" &&
    record.to === "stellar" &&
    record.network === network &&
    record.phase !== "failed" &&
    record.burnTxHash !== undefined &&
    record.mintTxHash === undefined
  );
}

export async function indexStellarMints(
  store: TransferStore,
  options: StellarMintIndexOptions,
  emit?: TransferEventSink,
): Promise<IndexerSummary> {
  if (options.startLedger > options.endLedger) {
    throw new InvalidLedgerRangeError(options.startLedger, options.endLedger);
  }

  const summary: IndexerSummary = {
    reconciled: [],
    unmatched: [],
    ambiguous: [],
    skipped: [],
    busy: [],
  };

  return runInSpan(
    options.tracer,
    "parabola.indexer.stellar_mints",
    {
      "parabola.chain": "stellar",
      "parabola.network": options.network,
      "parabola.indexer.operation": "mints",
    },
    options.parentTraceContext,
    async (indexSpan) => {
      const allRecords = await store.list();
      const candidates = allRecords.filter((record) =>
        isStellarMintCandidate(record, options.network),
      );
      if (candidates.length === 0 && !options.inboxStore) {
        return summary;
      }

      const mints = await runInSpan(
        options.tracer,
        "parabola.chain.read",
        {
          "parabola.chain": "stellar",
          "parabola.network": options.network,
          "parabola.chain.operation": "get_events",
        },
        indexSpan.context,
        () => readStellarMints(options),
      );
      const sources: Partial<Record<StellarEventSource, number>> = {};
      for (const mint of mints) {
        if (mint.source) {
          sources[mint.source] = (sources[mint.source] ?? 0) + 1;
        }
      }
      if (Object.keys(sources).length > 0) {
        summary.sources = sources;
      }
      const matchedTxHashes = new Set<string>();
      const ambiguousTxHashes = new Set<string>();
      const knownTxHashes = new Set<string>(
        allRecords
          .filter(
            (record) =>
              record.from === "arc" &&
              record.to === "stellar" &&
              record.network === options.network &&
              record.mintTxHash !== undefined,
          )
          .map((record) => (record.mintTxHash as string).toLowerCase()),
      );

      for (const record of candidates) {
        const matches = mints.filter((mint) => matchesMint(record, mint));
        if (matches.length === 0) {
          summary.unmatched.push(record.idempotencyKey);
          continue;
        }
        if (matches.length > 1) {
          summary.ambiguous.push(record.idempotencyKey);
          for (const match of matches) {
            ambiguousTxHashes.add(match.transactionHash.toLowerCase());
          }
          continue;
        }

        const match = matches[0];
        if (!match) {
          summary.unmatched.push(record.idempotencyKey);
          continue;
        }

        try {
          const outcome: ReconcileTransferOutcome = await runInSpan(
            options.tracer,
            "parabola.indexer.reconcile",
            {
              "parabola.route": `${record.from}->${record.to}`,
              "parabola.network": record.network,
              "parabola.idempotency_key": record.idempotencyKey,
              ...(record.burnTxHash
                ? { "parabola.tx.burn": record.burnTxHash }
                : {}),
              "parabola.tx.mint": match.transactionHash,
            },
            record.traceContext ?? indexSpan.context,
            () =>
              reconcileTransfer(
                store,
                {
                  idempotencyKey: record.idempotencyKey,
                  evidence: { mintTxHash: match.transactionHash },
                  source: "indexer:stellar-mints",
                },
                emit,
              ),
          );
          summary.reconciled.push(outcome);
          matchedTxHashes.add(match.transactionHash.toLowerCase());
        } catch (err) {
          if (
            err instanceof TransferConflictError &&
            err.reason === "in_progress"
          ) {
            summary.busy.push(record.idempotencyKey);
            matchedTxHashes.add(match.transactionHash.toLowerCase());
            continue;
          }
          throw err;
        }
      }

      if (options.inboxStore) {
        await recordInboxOutcomes({
          inboxStore: options.inboxStore,
          onInboxEvent: options.onInboxEvent,
          chain: "stellar",
          kind: "mint",
          network: options.network,
          observed: mints.map((mint) => ({
            transactionHash: mint.transactionHash,
            position: BigInt(mint.ledger),
            event: {
              chain: "stellar",
              kind: "mint",
              forwardRecipient: mint.forwardRecipient,
              token: mint.token,
              amount: mint.amount,
            },
          })),
          matchedTxHashes,
          ambiguousTxHashes,
          knownTxHashes,
        });
      }

      return summary;
    },
  );
}

const DEFAULT_STELLAR_MINT_LOOKUP_LOOKBACK_LEDGERS = 2000;

function decodeMessageReceivedNonce(
  event: rpc.Api.EventResponse,
): { transactionHash: string; nonce: `0x${string}` } | undefined {
  if (
    event.type !== "contract" ||
    !event.inSuccessfulContractCall ||
    !event.txHash
  ) {
    return undefined;
  }

  const name = event.topic[0] ? scValToNative(event.topic[0]) : undefined;
  if (name !== "message_received") {
    return undefined;
  }

  const rawNonce = event.topic[2] ? scValToNative(event.topic[2]) : undefined;
  if (!(rawNonce instanceof Uint8Array)) {
    return undefined;
  }

  return {
    transactionHash: event.txHash,
    nonce: `0x${Buffer.from(rawNonce).toString("hex")}`,
  };
}

/**
 * Best-effort lookup for the Stellar MessageTransmitter `message_received`
 * transaction hash matching a used CCTP V2 nonce in recent ledgers. Returns
 * undefined when no matching event is found or the RPC query fails.
 */
export async function findStellarMintTxHashByNonce(params: {
  nonce: `0x${string}`;
  network: StellarMintIndexOptions["network"];
  rpcUrl?: RpcUrlInput;
  lookbackLedgers?: number;
}): Promise<string | undefined> {
  try {
    const stellar = stellarConfig(params.network);
    const server = stellarReaderFor(params.rpcUrl, stellar.sorobanRpcUrl);
    const latest = await server.getLatestLedger();
    const lookback =
      params.lookbackLedgers ?? DEFAULT_STELLAR_MINT_LOOKUP_LOOKBACK_LEDGERS;
    const startLedger = Math.max(1, latest.sequence - lookback);

    const events = await readStellarEvents(
      {
        network: params.network,
        startLedger,
        endLedger: latest.sequence,
        rpcUrl: params.rpcUrl,
      },
      stellar.messageTransmitter,
      decodeMessageReceivedNonce,
    );

    const target = params.nonce.toLowerCase();
    return events.find((event) => event.nonce.toLowerCase() === target)
      ?.transactionHash;
  } catch {
    return undefined;
  }
}
