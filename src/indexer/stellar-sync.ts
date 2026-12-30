import type { Hex } from "viem";
import { stellarConfig } from "../constants.js";
import type { TransferStore } from "../execution/contracts.js";
import type { TransferEventSink } from "../events.js";
import { stellarReaderFor, type RpcUrlInput } from "../rpc-pool.js";
import {
  runInSpan,
  type SettlementMetrics,
  type SettlementTracer,
  type TraceContext,
} from "../observability.js";
import type { Network } from "../types.js";
import type { IndexerCursor, IndexerCursorStore } from "./cursor.js";
import type {
  InboxHookOptions,
  IndexerSummary,
  StellarBurnIndexOptions,
  StellarEventReader,
  StellarMintIndexOptions,
} from "./contracts.js";
import { IndexerCursorError } from "./errors.js";
import { type IndexerKind, recordIndexerSyncMetrics } from "./status.js";
import { indexStellarBurns } from "./stellar-burns.js";
import { indexStellarMints } from "./stellar-mints.js";

export interface StellarLedgerReader {
  getLatestLedger(): Promise<{ sequence: number; hash: string }>;
  getLedger(
    sequence: number,
  ): Promise<{ sequence: number; hash: string } | undefined>;
}

export interface StellarSyncOptions extends InboxHookOptions {
  network: Network;
  startLedger: number;
  rpcUrl?: RpcUrlInput;
  cursorStore: IndexerCursorStore;
  stream?: string;
  ledgerReader?: StellarLedgerReader;
  eventReader?: StellarEventReader;
  metrics?: SettlementMetrics;
  now?: () => number;
  tracer?: SettlementTracer;
  parentTraceContext?: TraceContext;
}

export interface StellarSyncResult {
  summary: IndexerSummary;
  fromLedger: number;
  toLedger: number;
  headLedger?: number;
  cursor?: IndexerCursor;
}

type StellarIndexer = (
  store: TransferStore,
  options: StellarBurnIndexOptions | StellarMintIndexOptions,
  emit?: TransferEventSink,
) => Promise<IndexerSummary>;

function emptySummary(): IndexerSummary {
  return {
    reconciled: [],
    unmatched: [],
    ambiguous: [],
    skipped: [],
    busy: [],
  };
}

function normalizeLedgerHash(hash: string): Hex {
  const normalized = hash.startsWith("0x") ? hash : `0x${hash}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(normalized)) {
    throw new IndexerCursorError(`Invalid ledger hash: ${hash}`);
  }
  return normalized as Hex;
}

function stellarLedgerReader(
  network: Network,
  rpcUrl?: RpcUrlInput,
): StellarLedgerReader {
  const server = stellarReaderFor(rpcUrl, stellarConfig(network).sorobanRpcUrl);

  return {
    getLatestLedger: async () => {
      const response = await server.getLatestLedger();
      return { sequence: response.sequence, hash: response.id };
    },
    getLedger: async (sequence) => {
      const response = await server.getLedgers({
        startLedger: sequence,
        pagination: { limit: 1 },
      });
      const ledger = response.ledgers.find(
        (entry) => entry.sequence === sequence,
      );
      return ledger
        ? { sequence: ledger.sequence, hash: ledger.hash }
        : undefined;
    },
  };
}

async function syncStellarIndexer(
  store: TransferStore,
  options: StellarSyncOptions,
  stream: string,
  kind: IndexerKind,
  index: StellarIndexer,
  emit?: TransferEventSink,
): Promise<StellarSyncResult> {
  if (!Number.isInteger(options.startLedger) || options.startLedger < 0) {
    throw new RangeError("startLedger must be a non-negative integer");
  }

  return runInSpan(
    options.tracer,
    "parabola.indexer.sync",
    {
      "parabola.chain": "stellar",
      "parabola.network": options.network,
      "parabola.indexer.stream": stream,
    },
    options.parentTraceContext,
    async (syncSpan) => {
      const now = options.now ?? Date.now;
      let head: bigint | undefined;
      let existing: IndexerCursor | undefined;

      try {
        const reader =
          options.ledgerReader ??
          stellarLedgerReader(options.network, options.rpcUrl);
        const latest = await runInSpan(
          options.tracer,
          "parabola.chain.read",
          {
            "parabola.chain": "stellar",
            "parabola.network": options.network,
            "parabola.chain.operation": "get_latest_ledger",
          },
          syncSpan.context,
          () => reader.getLatestLedger(),
        );
        const tip = latest.sequence;
        head = BigInt(tip);
        if (tip < options.startLedger) {
          const summary = emptySummary();
          recordIndexerSyncMetrics(options.metrics, {
            chain: "stellar",
            kind,
            network: options.network,
            status: "ok",
            head,
            summary,
            now: now(),
          });
          return {
            summary,
            fromLedger: options.startLedger,
            toLedger: tip,
            headLedger: tip,
          };
        }

        existing = await options.cursorStore.get(stream);
        let fromLedger = options.startLedger;

        if (existing) {
          const cursorSequence = Number(existing.blockNumber);
          if (cursorSequence > tip) {
            throw new IndexerCursorError(
              `Cursor ledger ${cursorSequence} for ${stream} is ahead of the latest ledger ${tip}`,
            );
          }

          const cursorLedger = await runInSpan(
            options.tracer,
            "parabola.chain.read",
            {
              "parabola.chain": "stellar",
              "parabola.network": options.network,
              "parabola.chain.operation": "get_ledger",
            },
            syncSpan.context,
            () => reader.getLedger(cursorSequence),
          );
          if (!cursorLedger) {
            throw new IndexerCursorError(
              `Cursor ledger ${cursorSequence} for ${stream} was not found on ${options.network}`,
            );
          }
          if (
            normalizeLedgerHash(cursorLedger.hash).toLowerCase() !==
            existing.blockHash.toLowerCase()
          ) {
            throw new IndexerCursorError(
              `Cursor ledger ${cursorSequence} for ${stream} no longer matches the canonical ledger`,
            );
          }

          if (cursorSequence === tip) {
            const summary = emptySummary();
            recordIndexerSyncMetrics(options.metrics, {
              chain: "stellar",
              kind,
              network: options.network,
              status: "ok",
              head,
              cursor: existing,
              summary,
              now: now(),
            });
            return {
              summary,
              fromLedger: tip + 1,
              toLedger: tip,
              headLedger: tip,
              cursor: existing,
            };
          }
          fromLedger = cursorSequence + 1;
        }

        const summary = await index(
          store,
          {
            network: options.network,
            startLedger: fromLedger,
            endLedger: tip,
            rpcUrl: options.rpcUrl,
            reader: options.eventReader,
            inboxStore: options.inboxStore,
            onInboxEvent: options.onInboxEvent,
            tracer: options.tracer,
            parentTraceContext: syncSpan.context,
          },
          emit,
        );

        const tipLedger = await runInSpan(
          options.tracer,
          "parabola.chain.read",
          {
            "parabola.chain": "stellar",
            "parabola.network": options.network,
            "parabola.chain.operation": "get_ledger",
          },
          syncSpan.context,
          () => reader.getLedger(tip),
        );
        if (!tipLedger) {
          throw new IndexerCursorError(
            `Tip ledger ${tip} for ${stream} was not found on ${options.network}`,
          );
        }

        const updatedAt = now();
        const cursor: IndexerCursor = {
          stream,
          blockNumber: BigInt(tip),
          blockHash: normalizeLedgerHash(tipLedger.hash),
          updatedAt,
        };
        await options.cursorStore.put(cursor);

        recordIndexerSyncMetrics(options.metrics, {
          chain: "stellar",
          kind,
          network: options.network,
          status: "ok",
          head,
          cursor,
          summary,
          now: updatedAt,
        });

        return {
          summary,
          fromLedger,
          toLedger: tip,
          headLedger: tip,
          cursor,
        };
      } catch (error) {
        recordIndexerSyncMetrics(options.metrics, {
          chain: "stellar",
          kind,
          network: options.network,
          status: "error",
          head,
          cursor: existing,
          now: now(),
        });
        throw error;
      }
    },
  );
}

export async function syncStellarBurns(
  store: TransferStore,
  options: StellarSyncOptions,
  emit?: TransferEventSink,
): Promise<StellarSyncResult> {
  const stream = options.stream ?? `stellar:${options.network}:burns`;
  return syncStellarIndexer(
    store,
    options,
    stream,
    "burns",
    indexStellarBurns,
    emit,
  );
}

export async function syncStellarMints(
  store: TransferStore,
  options: StellarSyncOptions,
  emit?: TransferEventSink,
): Promise<StellarSyncResult> {
  const stream = options.stream ?? `stellar:${options.network}:mints`;
  return syncStellarIndexer(
    store,
    options,
    stream,
    "mints",
    indexStellarMints,
    emit,
  );
}
