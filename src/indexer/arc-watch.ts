import { encodeEventTopics, webSocket, type Hex } from "viem";
import { arcMainnetChain, arcTestnetChain } from "../chains/arc.js";
import { arcConfig } from "../constants.js";
import { logReconciled } from "../correlation.js";
import type { TransferStore } from "../execution/contracts.js";
import { emitLog } from "../logging.js";
import type { SettlementLogger, SettlementMetrics } from "../observability.js";
import type { Network } from "../types.js";
import {
  decodeArcBurnLog,
  depositForBurnEvent,
  indexArcBurns,
  reconcileArcBurnLog,
  type ArcBurnLog,
} from "./arc-burns.js";
import {
  decodeArcMintLog,
  indexArcMints,
  messageReceivedEvent,
  reconcileArcMintLog,
  type ArcMintLog,
} from "./arc-mints.js";
import {
  arcBlockReader,
  type ArcBlockReader,
  type ArcSyncResult,
} from "./arc-sync.js";
import type {
  ArcBurnIndexOptions,
  ArcLogReader,
  ArcMintIndexOptions,
  ArcRawLog,
  IndexerSummary,
} from "./contracts.js";
import type { IndexerCursor, IndexerCursorStore } from "./cursor.js";
import { IndexerCursorError } from "./errors.js";

export type ArcStreamState =
  | "connected"
  | "reconnecting"
  | "backfilling"
  | "polling"
  | "stopped";

export type ArcWatchMode = "stream" | "poll";

export interface ArcLogSubscriptionParams {
  address: Hex;
  topics: readonly (Hex | readonly Hex[] | null)[];
  onLog: (log: ArcRawLog) => void;
  onError: (error: Error) => void;
  onClose?: () => void;
}

export interface ArcLogSubscription {
  unsubscribe(): Promise<void> | void;
}

export interface ArcLogSubscriptionTransport {
  subscribe(params: ArcLogSubscriptionParams): Promise<ArcLogSubscription>;
  getLogs?: ArcLogReader["getLogs"];
  getBlockNumber?: ArcBlockReader["getBlockNumber"];
  getBlock?: ArcBlockReader["getBlock"];
  close?(): Promise<void> | void;
}

export interface ArcWatchEvent {
  stream: string;
  blockNumber: bigint;
  blockHash?: Hex;
  transactionHash: Hex;
  logIndex?: number;
  summary: IndexerSummary;
  cursor?: IndexerCursor;
}

export interface ArcWatchOptions {
  network: Network;
  cursorStore: IndexerCursorStore;
  startBlock?: bigint;
  confirmations?: number;
  reorgWindow?: bigint;
  rpcUrl?: string;
  wsUrl?: string;
  stream?: string;
  signal?: AbortSignal;
  metrics?: SettlementMetrics;
  logger?: SettlementLogger;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  pollIntervalMs?: number;
  maxSeenLogs?: number;
  reader?: ArcBlockReader;
  logReader?: ArcLogReader;
  transport?: ArcLogSubscriptionTransport;
  onEvent?: (event: ArcWatchEvent) => void;
  onBackfill?: (result: ArcSyncResult) => void;
  onStateChange?: (state: ArcStreamState) => void;
  onError?: (error: unknown) => void;
}

export interface ArcLogWatcher {
  readonly stream: string;
  readonly mode: ArcWatchMode;
  readonly state: ArcStreamState;
  readonly ready: Promise<void>;
  readonly closed: Promise<void>;
  stop(): Promise<void>;
}

const DEFAULT_RECONNECT_BASE_DELAY_MS = 1_000;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_MAX_SEEN_LOGS = 10_000;
const BLOCK_HASH = /^0x[0-9a-fA-F]{64}$/;
const GAUGE_STATES = [
  "connected",
  "reconnecting",
  "backfilling",
  "polling",
] as const;

type DecodedArcLog = ArcBurnLog | ArcMintLog;

interface ArcStreamSpec<TLog extends DecodedArcLog> {
  defaultStream: (network: Network) => string;
  address: (network: Network) => Hex;
  topics: () => readonly (Hex | readonly Hex[] | null)[];
  decode: (raw: ArcRawLog) => TLog | undefined;
  reconcileLog: (
    store: TransferStore,
    network: Network,
    log: TLog,
  ) => Promise<IndexerSummary>;
  indexRange: (
    store: TransferStore,
    options: ArcBurnIndexOptions | ArcMintIndexOptions,
  ) => Promise<IndexerSummary>;
}

interface RpcLogPayload {
  address?: Hex;
  blockHash?: Hex | null;
  blockNumber?: Hex | bigint | null;
  data?: Hex;
  logIndex?: Hex | number | null;
  removed?: boolean;
  topics?: readonly Hex[];
  transactionHash?: Hex | null;
}

function emptySummary(): IndexerSummary {
  return {
    reconciled: [],
    unmatched: [],
    ambiguous: [],
    skipped: [],
    busy: [],
  };
}

function parseHexBigInt(value: Hex | bigint | null | undefined): bigint | null {
  if (typeof value === "bigint") {
    return value;
  }
  if (typeof value === "string" && value.length > 0) {
    try {
      return BigInt(value);
    } catch {
      return null;
    }
  }
  return null;
}

function parseHexNumber(value: Hex | number | null | undefined): number | null {
  if (typeof value === "number" && Number.isInteger(value)) {
    return value;
  }
  if (typeof value === "string" && value.length > 0) {
    const parsed = Number.parseInt(value, 16);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

function normalizeRpcLog(payload: unknown): ArcRawLog | undefined {
  if (!payload || typeof payload !== "object") {
    return undefined;
  }
  const raw = payload as RpcLogPayload;
  if (typeof raw.data !== "string" || !Array.isArray(raw.topics)) {
    return undefined;
  }
  return {
    address: raw.address,
    blockHash: raw.blockHash ?? null,
    blockNumber: parseHexBigInt(raw.blockNumber),
    data: raw.data,
    logIndex: parseHexNumber(raw.logIndex),
    removed: Boolean(raw.removed),
    topics: raw.topics,
    transactionHash: raw.transactionHash ?? null,
  };
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

const UNSUBSCRIBE_TIMEOUT_MS = 1_000;

async function awaitWithTimeout(
  promise: Promise<unknown>,
  timeoutMs: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export function createArcWebSocketTransport(
  wsUrl: string,
  network: Network,
): ArcLogSubscriptionTransport {
  const chain = network === "mainnet" ? arcMainnetChain : arcTestnetChain;

  return {
    async subscribe(params: ArcLogSubscriptionParams) {
      const transport = webSocket(wsUrl, { reconnect: false })({ chain });
      const value = transport.value;
      if (!value) {
        throw new Error("WebSocket transport does not expose subscribe");
      }
      let closed = false;
      let activeUnsubscribe: (() => Promise<unknown>) | undefined;

      const closeRpcClientIfUnused = async (force = false) => {
        try {
          const rpcClient = await value.getRpcClient();
          const remainingSubs = rpcClient.subscriptions?.size ?? 0;
          const pendingRequests = rpcClient.requests?.size ?? 0;
          if (remainingSubs === 0 && (force || pendingRequests === 0)) {
            rpcClient.close();
          }
        } catch {
          // Socket may already be closed or never opened.
        }
      };

      const failOnce = (error: unknown) => {
        if (closed) {
          return;
        }
        closed = true;
        void closeRpcClientIfUnused(true);
        params.onError(toError(error));
      };

      try {
        const sub = await value.subscribe({
          params: [
            "logs",
            {
              address: params.address,
              topics: params.topics as (Hex | Hex[] | null)[],
            },
          ],
          onData(data) {
            if (closed) {
              return;
            }
            const normalized = normalizeRpcLog(
              (data as { result?: unknown } | undefined)?.result,
            );
            if (normalized) {
              params.onLog(normalized);
            }
          },
          onError(error) {
            failOnce(error);
          },
        });
        activeUnsubscribe = sub.unsubscribe;
      } catch (error) {
        closed = true;
        await closeRpcClientIfUnused(true);
        throw error;
      }

      return {
        async unsubscribe() {
          if (closed) {
            return;
          }
          closed = true;
          try {
            if (activeUnsubscribe) {
              await awaitWithTimeout(
                activeUnsubscribe(),
                UNSUBSCRIBE_TIMEOUT_MS,
              );
            }
          } catch {
            // Ignore errors while tearing down a closing subscription.
          } finally {
            await closeRpcClientIfUnused();
          }
        },
      };
    },
  };
}

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer`);
  }
}

function validateOptions(options: ArcWatchOptions): {
  confirmations: number;
  reorgWindow: bigint;
  reconnectBaseDelayMs: number;
  reconnectMaxDelayMs: number;
  pollIntervalMs: number;
  maxSeenLogs: number;
} {
  if (options.startBlock !== undefined && options.startBlock < 0n) {
    throw new RangeError("startBlock must not be negative");
  }
  const confirmations = options.confirmations ?? 0;
  if (!Number.isInteger(confirmations) || confirmations < 0) {
    throw new RangeError("confirmations must be a non-negative integer");
  }
  const reorgWindow = options.reorgWindow ?? 0n;
  if (reorgWindow < 0n) {
    throw new RangeError("reorgWindow must not be negative");
  }
  const reconnectBaseDelayMs =
    options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS;
  assertPositiveInteger("reconnectBaseDelayMs", reconnectBaseDelayMs);

  const reconnectMaxDelayMs =
    options.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS;
  assertPositiveInteger("reconnectMaxDelayMs", reconnectMaxDelayMs);
  if (reconnectMaxDelayMs < reconnectBaseDelayMs) {
    throw new RangeError(
      "reconnectMaxDelayMs must be greater than or equal to reconnectBaseDelayMs",
    );
  }

  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  assertPositiveInteger("pollIntervalMs", pollIntervalMs);

  const maxSeenLogs = options.maxSeenLogs ?? DEFAULT_MAX_SEEN_LOGS;
  assertPositiveInteger("maxSeenLogs", maxSeenLogs);

  return {
    confirmations,
    reorgWindow,
    reconnectBaseDelayMs,
    reconnectMaxDelayMs,
    pollIntervalMs,
    maxSeenLogs,
  };
}

function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function logDedupeKey(log: {
  transactionHash: Hex;
  logIndex?: number;
}): string {
  return `${log.transactionHash.toLowerCase()}:${log.logIndex ?? "none"}`;
}

function rewindFrom(
  cursor: IndexerCursor,
  reorgWindow: bigint,
  minBlock: bigint,
): bigint {
  const rewind = cursor.blockNumber - reorgWindow;
  return rewind < minBlock ? minBlock : rewind;
}

function resolveBlockReader(options: ArcWatchOptions): ArcBlockReader {
  if (options.reader) {
    return options.reader;
  }
  const getBlockNumber = options.transport?.getBlockNumber;
  const getBlock = options.transport?.getBlock;
  if (getBlockNumber && getBlock) {
    const transport = options.transport;
    return {
      getBlockNumber: () => getBlockNumber.call(transport),
      getBlock: (blockNumber) => getBlock.call(transport, blockNumber),
    };
  }
  return arcBlockReader(options.network, options.rpcUrl);
}

function resolveLogReader(options: ArcWatchOptions): ArcLogReader | undefined {
  if (options.logReader) {
    return options.logReader;
  }
  if (options.transport?.getLogs) {
    const getLogs = options.transport.getLogs.bind(options.transport);
    return { getLogs };
  }
  return undefined;
}

function watchArcStream<TLog extends DecodedArcLog>(
  store: TransferStore,
  options: ArcWatchOptions,
  spec: ArcStreamSpec<TLog>,
): ArcLogWatcher {
  const config = validateOptions(options);
  const stream = options.stream ?? spec.defaultStream(options.network);
  const resolvedWsUrl = (
    options.wsUrl ?? arcConfig(options.network).wsUrl
  ).trim();
  const mode: ArcWatchMode =
    options.transport !== undefined || resolvedWsUrl !== "" ? "stream" : "poll";

  const reader = resolveBlockReader(options);
  const logReader = resolveLogReader(options);
  const transport =
    mode === "stream"
      ? (options.transport ??
        createArcWebSocketTransport(resolvedWsUrl, options.network))
      : undefined;

  const controller = new AbortController();
  let currentState: ArcStreamState = "stopped";
  let stopped = false;
  let hasConnectedOnce = false;
  let effectiveStartBlock = options.startBlock;
  let blockedBlock: bigint | undefined;
  let lastCursorBlock: bigint | undefined;
  const seen = new Set<string>();
  let processingQueue: Promise<void> = Promise.resolve();

  let resolveReady!: () => void;
  let readyResolved = false;
  const ready = new Promise<void>((resolve) => {
    resolveReady = () => {
      if (!readyResolved) {
        readyResolved = true;
        resolve();
      }
    };
  });

  const markSeen = (key: string) => {
    if (seen.has(key)) {
      return;
    }
    if (seen.size >= config.maxSeenLogs) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) {
        seen.delete(oldest);
      }
    }
    seen.add(key);
  };

  const setState = (next: ArcStreamState) => {
    if (currentState === next) {
      return;
    }
    currentState = next;
    for (const candidate of GAUGE_STATES) {
      options.metrics?.gauge(
        "parabola_indexer_stream_state",
        next === candidate ? 1 : 0,
        { stream, state: candidate },
      );
    }
    emitLog(options.logger, {
      level: "info",
      component: "indexer",
      event: "indexer.stream.state",
      message: `Stream ${stream} is ${next}`,
      context: { stream, mode, state: next },
    });
    options.onStateChange?.(next);
  };

  const markBlocked = (blockNumber: bigint) => {
    if (blockedBlock === undefined || blockNumber < blockedBlock) {
      blockedBlock = blockNumber;
    }
  };

  const persistCursor = async (
    blockNumber: bigint,
    knownHash?: Hex,
  ): Promise<IndexerCursor | undefined> => {
    let blockHash =
      knownHash && BLOCK_HASH.test(knownHash) ? knownHash : undefined;
    if (!blockHash) {
      const block = await reader.getBlock(blockNumber);
      if (!block) {
        throw new IndexerCursorError(
          `Block ${blockNumber} for ${stream} was not found on ${options.network}`,
        );
      }
      blockHash = block.hash;
    }

    const cursor: IndexerCursor = {
      stream,
      blockNumber,
      blockHash,
      updatedAt: Date.now(),
    };
    await options.cursorStore.put(cursor);
    lastCursorBlock = blockNumber;
    return cursor;
  };

  const runRangeBackfill = async (
    skipInitialIfUnseeded: boolean,
  ): Promise<{ result?: ArcSyncResult; coveredBlock?: bigint }> => {
    const latest = await reader.getBlockNumber();
    const effectiveConfirmations = mode === "stream" ? 0 : config.confirmations;
    const tip = latest - BigInt(effectiveConfirmations);
    const existing = await options.cursorStore.get(stream);
    if (existing) {
      lastCursorBlock = existing.blockNumber;
    }

    if (
      !existing &&
      effectiveStartBlock === undefined &&
      skipInitialIfUnseeded &&
      !hasConnectedOnce
    ) {
      effectiveStartBlock = tip >= 0n ? tip : 0n;
      return { coveredBlock: undefined };
    }

    if (effectiveStartBlock === undefined) {
      effectiveStartBlock = tip >= 0n ? tip : 0n;
    }

    const minBlock = effectiveStartBlock;
    if (tip < minBlock) {
      const result: ArcSyncResult = {
        summary: emptySummary(),
        fromBlock: minBlock,
        toBlock: tip,
        cursor: existing,
        rewound: false,
      };
      options.onBackfill?.(result);
      return { result, coveredBlock: undefined };
    }

    let fromBlock = minBlock;
    let rewound = false;

    if (existing) {
      if (existing.blockNumber > tip) {
        fromBlock = rewindFrom(existing, config.reorgWindow, minBlock);
        if (fromBlock > tip) {
          fromBlock = tip;
        }
        rewound = true;
      } else {
        const cursorBlock = await reader.getBlock(existing.blockNumber);
        if (!cursorBlock) {
          throw new IndexerCursorError(
            `Cursor block ${existing.blockNumber} for ${stream} was not found on ${options.network}`,
          );
        }
        if (
          cursorBlock.hash.toLowerCase() !== existing.blockHash.toLowerCase()
        ) {
          fromBlock = rewindFrom(existing, config.reorgWindow, minBlock);
          rewound = true;
        } else {
          // The stored cursor can point at a block whose later logs were not
          // yet reconciled when the connection dropped, so re-read that block.
          // Records already reconciled are no longer candidates, so this is safe.
          fromBlock = existing.blockNumber;
        }
      }
    }

    if (blockedBlock !== undefined && blockedBlock < fromBlock) {
      fromBlock = blockedBlock;
    }

    if (fromBlock > tip) {
      const result: ArcSyncResult = {
        summary: emptySummary(),
        fromBlock,
        toBlock: tip,
        cursor: existing,
        rewound,
      };
      options.onBackfill?.(result);
      return { result, coveredBlock: existing?.blockNumber };
    }

    const summary = await spec.indexRange(store, {
      network: options.network,
      fromBlock,
      toBlock: tip,
      rpcUrl: options.rpcUrl,
      logReader,
    });
    logReconciled(options.logger, "indexer", { stream }, summary.reconciled);

    if (summary.busy.length > 0 || summary.ambiguous.length > 0) {
      markBlocked(fromBlock);
      const result: ArcSyncResult = {
        summary,
        fromBlock,
        toBlock: tip,
        cursor: existing,
        rewound,
      };
      options.onBackfill?.(result);
      return { result, coveredBlock: undefined };
    }

    if (blockedBlock !== undefined && blockedBlock <= tip) {
      blockedBlock = undefined;
    }

    const cursor = await persistCursor(tip);
    const result: ArcSyncResult = {
      summary,
      fromBlock,
      toBlock: tip,
      cursor,
      rewound,
    };
    options.onBackfill?.(result);
    return { result, coveredBlock: tip };
  };

  const processLog = async (
    rawLog: ArcRawLog,
    backfillCoveredBlock?: bigint,
  ): Promise<void> => {
    const decoded = spec.decode(rawLog);
    if (!decoded) {
      return;
    }

    const key = logDedupeKey(decoded);
    if (
      backfillCoveredBlock !== undefined &&
      blockedBlock === undefined &&
      decoded.blockNumber <= backfillCoveredBlock
    ) {
      markSeen(key);
      options.metrics?.counter("parabola_indexer_stream_events_total", 1, {
        stream,
        outcome: "duplicate",
      });
      return;
    }

    if (seen.has(key)) {
      options.metrics?.counter("parabola_indexer_stream_events_total", 1, {
        stream,
        outcome: "duplicate",
      });
      return;
    }

    let summary: IndexerSummary;
    try {
      summary = await spec.reconcileLog(store, options.network, decoded);
    } catch (error) {
      markBlocked(decoded.blockNumber);
      options.metrics?.counter("parabola_indexer_stream_events_total", 1, {
        stream,
        outcome: "error",
      });
      options.onError?.(error);
      return;
    }
    logReconciled(options.logger, "indexer", { stream }, summary.reconciled);

    if (summary.busy.length > 0 || summary.ambiguous.length > 0) {
      markBlocked(decoded.blockNumber);
      options.metrics?.counter("parabola_indexer_stream_events_total", 1, {
        stream,
        outcome: summary.busy.length > 0 ? "busy" : "ambiguous",
      });
      options.onEvent?.({
        stream,
        blockNumber: decoded.blockNumber,
        blockHash: decoded.blockHash,
        transactionHash: decoded.transactionHash,
        logIndex: decoded.logIndex,
        summary,
      });
      return;
    }

    markSeen(key);
    options.metrics?.counter("parabola_indexer_stream_events_total", 1, {
      stream,
      outcome: summary.reconciled.length > 0 ? "reconciled" : "unmatched",
    });

    let cursor: IndexerCursor | undefined;
    const canAdvance =
      (blockedBlock === undefined || decoded.blockNumber < blockedBlock) &&
      (lastCursorBlock === undefined || decoded.blockNumber > lastCursorBlock);

    if (canAdvance) {
      try {
        cursor = await persistCursor(decoded.blockNumber, decoded.blockHash);
      } catch (error) {
        markBlocked(decoded.blockNumber);
        options.onError?.(error);
      }
    }

    options.onEvent?.({
      stream,
      blockNumber: decoded.blockNumber,
      blockHash: decoded.blockHash,
      transactionHash: decoded.transactionHash,
      logIndex: decoded.logIndex,
      summary,
      cursor,
    });
  };

  const enqueueLog = (rawLog: ArcRawLog, backfillCoveredBlock?: bigint) => {
    processingQueue = processingQueue.then(() =>
      processLog(rawLog, backfillCoveredBlock),
    );
  };

  const runPollLoop = async (): Promise<void> => {
    setState("polling");
    while (!stopped) {
      try {
        await runRangeBackfill(false);
        resolveReady();
      } catch (error) {
        options.onError?.(error);
      }
      if (stopped) {
        break;
      }
      const continued = await sleep(config.pollIntervalMs, controller.signal);
      if (!continued) {
        break;
      }
    }
  };

  const runStreamLoop = async (
    activeTransport: ArcLogSubscriptionTransport,
  ): Promise<void> => {
    let attempt = 0;
    const address = spec.address(options.network);
    const topics = spec.topics();

    while (!stopped) {
      let isBackfilling = true;
      let buffer: ArcRawLog[] = [];
      let disconnected = false;
      let resolveDisconnect!: () => void;
      const disconnectPromise = new Promise<void>((resolve) => {
        resolveDisconnect = () => {
          if (!disconnected) {
            disconnected = true;
            resolve();
          }
        };
      });

      const onAbort = () => resolveDisconnect();
      controller.signal.addEventListener("abort", onAbort, { once: true });

      let subscription: ArcLogSubscription | undefined;

      try {
        subscription = await activeTransport.subscribe({
          address,
          topics,
          onLog(rawLog) {
            if (stopped || disconnected) {
              return;
            }
            if (isBackfilling) {
              buffer.push(rawLog);
              return;
            }
            enqueueLog(rawLog);
          },
          onError(error) {
            if (!stopped && !disconnected) {
              options.onError?.(error);
            }
            resolveDisconnect();
          },
          onClose() {
            resolveDisconnect();
          },
        });

        if (!stopped && !disconnected) {
          setState("backfilling");
          const { coveredBlock } = await runRangeBackfill(true);

          if (!stopped && !disconnected) {
            attempt = 0;
            hasConnectedOnce = true;
            setState("connected");
            resolveReady();

            const buffered = buffer;
            buffer = [];
            isBackfilling = false;
            for (const rawLog of buffered) {
              enqueueLog(rawLog, coveredBlock);
            }

            await disconnectPromise;
          }
        }
      } catch (error) {
        if (!stopped) {
          options.onError?.(error);
        }
      } finally {
        controller.signal.removeEventListener("abort", onAbort);
        if (subscription) {
          try {
            await subscription.unsubscribe();
          } catch {
            // Best-effort cleanup on disconnect or shutdown.
          }
        }
        await processingQueue;
      }

      if (stopped) {
        break;
      }

      attempt += 1;
      setState("reconnecting");
      options.metrics?.counter("parabola_indexer_stream_reconnects_total", 1, {
        stream,
      });
      const delayMs = Math.min(
        config.reconnectMaxDelayMs,
        config.reconnectBaseDelayMs * 2 ** (attempt - 1),
      );
      const continued = await sleep(delayMs, controller.signal);
      if (!continued) {
        break;
      }
    }
  };

  const requestStop = () => {
    if (stopped) {
      return;
    }
    stopped = true;
    if (!controller.signal.aborted) {
      controller.abort(new Error("Arc log watcher stopped"));
    }
  };

  const onExternalAbort = () => requestStop();
  if (options.signal) {
    if (options.signal.aborted) {
      requestStop();
    } else {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const closed = (async () => {
    try {
      if (!stopped) {
        if (mode === "stream" && transport) {
          await runStreamLoop(transport);
        } else {
          await runPollLoop();
        }
      }
    } finally {
      if (options.signal) {
        options.signal.removeEventListener("abort", onExternalAbort);
      }
      await processingQueue;
      try {
        await transport?.close?.();
      } catch {
        // Ignore transport close errors on shutdown.
      }
      setState("stopped");
      resolveReady();
    }
  })();

  return {
    stream,
    mode,
    get state() {
      return currentState;
    },
    ready,
    closed,
    async stop() {
      requestStop();
      await closed;
    },
  };
}

const arcBurnSpec: ArcStreamSpec<ArcBurnLog> = {
  defaultStream: (network) => `arc:${network}:burns`,
  address: (network) => arcConfig(network).tokenMessengerV2 as Hex,
  topics: () =>
    encodeEventTopics({
      abi: [depositForBurnEvent],
      eventName: "DepositForBurn",
    }),
  decode: decodeArcBurnLog,
  reconcileLog: reconcileArcBurnLog,
  indexRange: indexArcBurns,
};

const arcMintSpec: ArcStreamSpec<ArcMintLog> = {
  defaultStream: (network) => `arc:${network}:mints`,
  address: (network) => arcConfig(network).messageTransmitterV2 as Hex,
  topics: () =>
    encodeEventTopics({
      abi: [messageReceivedEvent],
      eventName: "MessageReceived",
    }),
  decode: decodeArcMintLog,
  reconcileLog: reconcileArcMintLog,
  indexRange: indexArcMints,
};

export function watchArcBurns(
  store: TransferStore,
  options: ArcWatchOptions,
): ArcLogWatcher {
  return watchArcStream(store, options, arcBurnSpec);
}

export function watchArcMints(
  store: TransferStore,
  options: ArcWatchOptions,
): ArcLogWatcher {
  return watchArcStream(store, options, arcMintSpec);
}
