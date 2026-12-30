import { scValToNative, type rpc } from "@stellar/stellar-sdk";
import { toHex, type Hex } from "viem";
import { ARC_DOMAIN, stellarConfig } from "../constants.js";
import type { TransferRecord, TransferStore } from "../execution/contracts.js";
import { TransferConflictError } from "../execution/errors.js";
import type { TransferEventSink } from "../events.js";
import {
  reconcileTransfer,
  type ReconcileTransferOutcome,
} from "../execution/reconciler.js";
import { runInSpan } from "../observability.js";
import { toRawAmount } from "../utils/amount.js";
import { evmAddressToBytes32 } from "../utils/encoding.js";
import type {
  IndexerSummary,
  StellarBurnIndexOptions,
  StellarEventSource,
} from "./contracts.js";
import { InvalidLedgerRangeError } from "./errors.js";
import { recordInboxOutcomes } from "./inbox.js";
import { readStellarEventsWithSource } from "./stellar-events.js";

const EVENT_NAME = "deposit_for_burn";

interface StellarBurnLog {
  transactionHash: string;
  ledger: number;
  burnToken: string;
  amount: bigint;
  depositor: string;
  mintRecipient: Hex;
  destinationDomain: number;
  hookData: Hex;
  source?: StellarEventSource;
}

interface ExpectedBurn {
  burnToken: string;
  amountRaw: bigint;
  depositor: string;
  mintRecipient: Hex;
  destinationDomain: number;
  hookData: Hex;
}

function bytesToHex(value: unknown): Hex | undefined {
  if (!(value instanceof Uint8Array)) {
    return undefined;
  }
  return toHex(value);
}

/** @internal Exported for the decoder fuzz tests; not part of the package API. */
export function decodeBurn(
  event: rpc.Api.EventResponse,
): StellarBurnLog | undefined {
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

  const burnToken = event.topic[1] ? scValToNative(event.topic[1]) : undefined;
  const depositor = event.topic[2] ? scValToNative(event.topic[2]) : undefined;
  if (typeof burnToken !== "string" || typeof depositor !== "string") {
    return undefined;
  }

  const data = scValToNative(event.value);
  if (!Array.isArray(data)) {
    return undefined;
  }
  const [amount, mintRecipient, destinationDomain, , , , hookData] = data;
  if (typeof amount !== "bigint" || typeof destinationDomain !== "number") {
    return undefined;
  }

  const mintRecipientHex = bytesToHex(mintRecipient);
  const hookDataHex = bytesToHex(hookData);
  if (mintRecipientHex === undefined || hookDataHex === undefined) {
    return undefined;
  }

  return {
    transactionHash: event.txHash,
    ledger: event.ledger,
    burnToken,
    amount,
    depositor,
    mintRecipient: mintRecipientHex,
    destinationDomain,
    hookData: hookDataHex,
  };
}

export async function readStellarBurns(
  options: StellarBurnIndexOptions,
): Promise<StellarBurnLog[]> {
  const tagged = await readStellarEventsWithSource(
    options,
    stellarConfig(options.network).tokenMessengerMinter,
    decodeBurn,
  );
  return tagged.map(({ event, source }) => ({ ...event, source }));
}

function expectedBurn(record: TransferRecord): ExpectedBurn {
  return {
    burnToken: stellarConfig(record.network).usdc,
    amountRaw: toRawAmount(record.amount, "stellar") / 10n,
    depositor: record.sourceAddress as string,
    mintRecipient: evmAddressToBytes32(record.recipient),
    destinationDomain: ARC_DOMAIN,
    hookData: "0x",
  };
}

function matchesBurn(expected: ExpectedBurn, burn: StellarBurnLog): boolean {
  return (
    burn.burnToken === expected.burnToken &&
    burn.depositor === expected.depositor &&
    burn.mintRecipient.toLowerCase() === expected.mintRecipient.toLowerCase() &&
    burn.hookData.toLowerCase() === expected.hookData.toLowerCase() &&
    burn.amount === expected.amountRaw &&
    burn.destinationDomain === expected.destinationDomain
  );
}

function isStellarBurnCandidate(
  record: TransferRecord,
  network: StellarBurnIndexOptions["network"],
): boolean {
  return (
    record.from === "stellar" &&
    record.to === "arc" &&
    record.network === network &&
    record.phase === "burning"
  );
}

export async function indexStellarBurns(
  store: TransferStore,
  options: StellarBurnIndexOptions,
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
    "parabola.indexer.stellar_burns",
    {
      "parabola.chain": "stellar",
      "parabola.network": options.network,
      "parabola.indexer.operation": "burns",
    },
    options.parentTraceContext,
    async (indexSpan) => {
      const allRecords = await store.list();
      const candidates = allRecords.filter((record) =>
        isStellarBurnCandidate(record, options.network),
      );
      if (candidates.length === 0 && !options.inboxStore) {
        return summary;
      }

      const burns = await runInSpan(
        options.tracer,
        "parabola.chain.read",
        {
          "parabola.chain": "stellar",
          "parabola.network": options.network,
          "parabola.chain.operation": "get_events",
        },
        indexSpan.context,
        () => readStellarBurns(options),
      );
      const sources: Partial<Record<StellarEventSource, number>> = {};
      for (const burn of burns) {
        if (burn.source) {
          sources[burn.source] = (sources[burn.source] ?? 0) + 1;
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
              record.from === "stellar" &&
              record.to === "arc" &&
              record.network === options.network &&
              record.burnTxHash !== undefined,
          )
          .map((record) => (record.burnTxHash as string).toLowerCase()),
      );

      for (const record of candidates) {
        if (!record.sourceAddress) {
          summary.skipped.push(record.idempotencyKey);
          continue;
        }

        const expected = expectedBurn(record);
        const matches = burns.filter((burn) => matchesBurn(expected, burn));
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
              "parabola.tx.burn": match.transactionHash,
            },
            record.traceContext ?? indexSpan.context,
            () =>
              reconcileTransfer(
                store,
                {
                  idempotencyKey: record.idempotencyKey,
                  evidence: { burnTxHash: match.transactionHash },
                  source: "indexer:stellar-burns",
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
          kind: "burn",
          network: options.network,
          observed: burns.map((burn) => ({
            transactionHash: burn.transactionHash,
            position: BigInt(burn.ledger),
            event: {
              chain: "stellar",
              kind: "burn",
              burnToken: burn.burnToken,
              amount: burn.amount,
              depositor: burn.depositor,
              mintRecipient: burn.mintRecipient,
              destinationDomain: burn.destinationDomain,
              hookData: burn.hookData,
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
