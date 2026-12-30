import { BlockNotFoundError, createPublicClient, type Hex } from "viem";
import { arcMainnetChain, arcTestnetChain } from "../chains/arc.js";
import { arcConfig } from "../constants.js";
import type { TransferStore } from "../execution/contracts.js";
import type { TransferEventSink } from "../events.js";
import { arcTransportFor, type RpcUrlInput } from "../rpc-pool.js";
import {
  runInSpan,
  type SettlementMetrics,
  type SettlementTracer,
  type TraceContext,
} from "../observability.js";
import type { Network } from "../types.js";
import { indexArcBurns } from "./arc-burns.js";
import { indexArcMints } from "./arc-mints.js";
import type { IndexerCursor, IndexerCursorStore } from "./cursor.js";
import type {
  ArcBurnIndexOptions,
  ArcLogReader,
  ArcMintIndexOptions,
  InboxHookOptions,
  IndexerSummary,
} from "./contracts.js";
import { IndexerCursorError } from "./errors.js";
import { type IndexerKind, recordIndexerSyncMetrics } from "./status.js";

export interface ArcBlockReader {
  getBlockNumber(): Promise<bigint>;
  getBlock(blockNumber: bigint): Promise<{ hash: Hex } | undefined>;
}

export interface ArcSyncOptions extends InboxHookOptions {
  network: Network;
  startBlock: bigint;
  confirmations: number;
  reorgWindow?: bigint;
  rpcUrl?: RpcUrlInput;
  cursorStore: IndexerCursorStore;
  stream?: string;
  reader?: ArcBlockReader;
  logReader?: ArcLogReader;
  metrics?: SettlementMetrics;
  now?: () => number;
  tracer?: SettlementTracer;
  parentTraceContext?: TraceContext;
}

export interface ArcSyncResult {
  summary: IndexerSummary;
  fromBlock: bigint;
  toBlock: bigint;
  headBlock?: bigint;
  cursor?: IndexerCursor;
  rewound: boolean;
}

type ArcIndexer = (
  store: TransferStore,
  options: ArcBurnIndexOptions | ArcMintIndexOptions,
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

export function arcBlockReader(
  network: Network,
  rpcUrl?: RpcUrlInput,
): ArcBlockReader {
  const arc = arcConfig(network);
  const chain = network === "mainnet" ? arcMainnetChain : arcTestnetChain;
  const client = createPublicClient({
    chain,
    transport: arcTransportFor(rpcUrl, arc.rpcUrl),
  });

  return {
    getBlockNumber: () => client.getBlockNumber(),
    getBlock: async (blockNumber) => {
      try {
        const block = await client.getBlock({ blockNumber });
        return block.hash ? { hash: block.hash } : undefined;
      } catch (err) {
        if (err instanceof BlockNotFoundError) {
          return undefined;
        }
        throw err;
      }
    },
  };
}

function rewindFrom(
  cursor: IndexerCursor,
  reorgWindow: bigint,
  startBlock: bigint,
): bigint {
  const rewind = cursor.blockNumber - reorgWindow;
  return rewind < startBlock ? startBlock : rewind;
}

async function syncArcIndexer(
  store: TransferStore,
  options: ArcSyncOptions,
  stream: string,
  kind: IndexerKind,
  index: ArcIndexer,
  emit?: TransferEventSink,
): Promise<ArcSyncResult> {
  if (options.startBlock < 0n) {
    throw new RangeError("startBlock must not be negative");
  }
  if (!Number.isInteger(options.confirmations) || options.confirmations < 0) {
    throw new RangeError("confirmations must be a non-negative integer");
  }
  if ((options.reorgWindow ?? 0n) < 0n) {
    throw new RangeError("reorgWindow must not be negative");
  }

  return runInSpan(
    options.tracer,
    "parabola.indexer.sync",
    {
      "parabola.chain": "arc",
      "parabola.network": options.network,
      "parabola.indexer.stream": stream,
    },
    options.parentTraceContext,
    async (syncSpan) => {
      const now = options.now ?? Date.now;
      let latest: bigint | undefined;
      let existing: IndexerCursor | undefined;

      try {
        const reader =
          options.reader ?? arcBlockReader(options.network, options.rpcUrl);
        latest = await runInSpan(
          options.tracer,
          "parabola.chain.read",
          {
            "parabola.chain": "arc",
            "parabola.network": options.network,
            "parabola.chain.operation": "get_block_number",
          },
          syncSpan.context,
          () => reader.getBlockNumber(),
        );
        const tip = latest - BigInt(options.confirmations);
        if (tip < options.startBlock) {
          const summary = emptySummary();
          recordIndexerSyncMetrics(options.metrics, {
            chain: "arc",
            kind,
            network: options.network,
            status: "ok",
            head: latest,
            summary,
            now: now(),
          });
          return {
            summary,
            fromBlock: options.startBlock,
            toBlock: tip,
            headBlock: latest,
            rewound: false,
          };
        }

        existing = await options.cursorStore.get(stream);
        let fromBlock = options.startBlock;
        let rewound = false;

        if (existing) {
          if (existing.blockNumber > tip) {
            fromBlock = rewindFrom(
              existing,
              options.reorgWindow ?? 0n,
              options.startBlock,
            );
            if (fromBlock > tip) {
              fromBlock = tip;
            }
            rewound = true;
          } else {
            const cursorBlockNumber = existing.blockNumber;
            const cursorBlock = await runInSpan(
              options.tracer,
              "parabola.chain.read",
              {
                "parabola.chain": "arc",
                "parabola.network": options.network,
                "parabola.chain.operation": "get_block",
              },
              syncSpan.context,
              () => reader.getBlock(cursorBlockNumber),
            );
            if (!cursorBlock) {
              throw new IndexerCursorError(
                `Cursor block ${existing.blockNumber} for ${stream} was not found on ${options.network}`,
              );
            }
            if (
              cursorBlock.hash.toLowerCase() !==
              existing.blockHash.toLowerCase()
            ) {
              fromBlock = rewindFrom(
                existing,
                options.reorgWindow ?? 0n,
                options.startBlock,
              );
              rewound = true;
            } else if (existing.blockNumber === tip) {
              const summary = emptySummary();
              recordIndexerSyncMetrics(options.metrics, {
                chain: "arc",
                kind,
                network: options.network,
                status: "ok",
                head: latest,
                cursor: existing,
                summary,
                now: now(),
              });
              return {
                summary,
                fromBlock: tip + 1n,
                toBlock: tip,
                headBlock: latest,
                cursor: existing,
                rewound: false,
              };
            } else {
              fromBlock = existing.blockNumber + 1n;
            }
          }
        }

        if (fromBlock > tip) {
          const summary = emptySummary();
          recordIndexerSyncMetrics(options.metrics, {
            chain: "arc",
            kind,
            network: options.network,
            status: "ok",
            head: latest,
            cursor: existing,
            summary,
            now: now(),
          });
          return {
            summary,
            fromBlock,
            toBlock: tip,
            headBlock: latest,
            cursor: existing,
            rewound,
          };
        }

        const summary = await index(
          store,
          {
            network: options.network,
            fromBlock,
            toBlock: tip,
            rpcUrl: options.rpcUrl,
            logReader: options.logReader,
            inboxStore: options.inboxStore,
            onInboxEvent: options.onInboxEvent,
            tracer: options.tracer,
            parentTraceContext: syncSpan.context,
          },
          emit,
        );

        const tipBlock = await runInSpan(
          options.tracer,
          "parabola.chain.read",
          {
            "parabola.chain": "arc",
            "parabola.network": options.network,
            "parabola.chain.operation": "get_block",
          },
          syncSpan.context,
          () => reader.getBlock(tip),
        );
        if (!tipBlock) {
          throw new IndexerCursorError(
            `Tip block ${tip} for ${stream} was not found on ${options.network}`,
          );
        }

        const updatedAt = now();
        const cursor: IndexerCursor = {
          stream,
          blockNumber: tip,
          blockHash: tipBlock.hash,
          updatedAt,
        };
        await options.cursorStore.put(cursor);

        recordIndexerSyncMetrics(options.metrics, {
          chain: "arc",
          kind,
          network: options.network,
          status: "ok",
          head: latest,
          cursor,
          summary,
          now: updatedAt,
        });

        return {
          summary,
          fromBlock,
          toBlock: tip,
          headBlock: latest,
          cursor,
          rewound,
        };
      } catch (error) {
        recordIndexerSyncMetrics(options.metrics, {
          chain: "arc",
          kind,
          network: options.network,
          status: "error",
          head: latest,
          cursor: existing,
          now: now(),
        });
        throw error;
      }
    },
  );
}

export async function syncArcBurns(
  store: TransferStore,
  options: ArcSyncOptions,
  emit?: TransferEventSink,
): Promise<ArcSyncResult> {
  const stream = options.stream ?? `arc:${options.network}:burns`;
  return syncArcIndexer(store, options, stream, "burns", indexArcBurns, emit);
}

export async function syncArcMints(
  store: TransferStore,
  options: ArcSyncOptions,
  emit?: TransferEventSink,
): Promise<ArcSyncResult> {
  const stream = options.stream ?? `arc:${options.network}:mints`;
  return syncArcIndexer(store, options, stream, "mints", indexArcMints, emit);
}
