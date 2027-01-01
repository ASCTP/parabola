import {
  createPublicClient,
  decodeEventLog,
  encodeEventTopics,
  type Hex,
} from "viem";
import { arcMainnetChain, arcTestnetChain } from "../chains/arc.js";
import { STELLAR_DOMAIN, arcConfig, stellarConfig } from "../constants.js";
import { arcTransportFor, type RpcUrlInput } from "../rpc-pool.js";
import type { TransferRecord, TransferStore } from "../execution/contracts.js";
import { TransferConflictError } from "../execution/errors.js";
import type { TransferEventSink } from "../events.js";
import {
  reconcileTransfer,
  type ReconcileTransferOutcome,
} from "../execution/reconciler.js";
import { runInSpan } from "../observability.js";
import type { Network } from "../types.js";
import { toRawAmount } from "../utils/amount.js";
import {
  evmAddressToBytes32,
  stellarAddressToBytes32,
} from "../utils/encoding.js";
import { decodeCctpBurnBody } from "../utils/message.js";
import type {
  ArcMintIndexOptions,
  ArcRawLog,
  IndexerSummary,
} from "./contracts.js";
import { InvalidIndexerRangeError } from "./errors.js";
import { recordInboxOutcomes } from "./inbox.js";

export const messageReceivedEvent = {
  type: "event",
  name: "MessageReceived",
  inputs: [
    { name: "caller", type: "address", indexed: true },
    { name: "sourceDomain", type: "uint32", indexed: false },
    { name: "nonce", type: "bytes32", indexed: true },
    { name: "sender", type: "bytes32", indexed: false },
    { name: "finalityThresholdExecuted", type: "uint32", indexed: true },
    { name: "messageBody", type: "bytes", indexed: false },
  ],
} as const;

export interface MessageReceivedArgs {
  caller: Hex;
  sourceDomain: number;
  nonce: Hex;
  sender: Hex;
  finalityThresholdExecuted: number;
  messageBody: Hex;
}

export interface ArcMintLog {
  transactionHash: Hex;
  blockNumber: bigint;
  blockHash?: Hex;
  logIndex?: number;
  args: MessageReceivedArgs;
}

export function decodeArcMintLog(raw: ArcRawLog): ArcMintLog | undefined {
  if (
    raw.removed ||
    !raw.transactionHash ||
    raw.blockNumber == null ||
    raw.topics.length === 0
  ) {
    return undefined;
  }

  try {
    const decoded = decodeEventLog({
      abi: [messageReceivedEvent],
      data: raw.data,
      topics: raw.topics as [Hex, ...Hex[]],
      strict: true,
    });
    if (decoded.eventName !== "MessageReceived") {
      return undefined;
    }
    return {
      transactionHash: raw.transactionHash,
      blockNumber: raw.blockNumber,
      blockHash: raw.blockHash ?? undefined,
      logIndex: raw.logIndex ?? undefined,
      args: decoded.args as MessageReceivedArgs,
    };
  } catch {
    return undefined;
  }
}

interface ExpectedMint {
  sender: Hex;
  burnToken: Hex;
  mintRecipient: Hex;
  amountRaw: bigint;
}

function sameHex(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function expectedMint(record: TransferRecord): ExpectedMint {
  const stellar = stellarConfig(record.network);
  return {
    sender: stellarAddressToBytes32(stellar.tokenMessengerMinter),
    burnToken: stellarAddressToBytes32(stellar.usdc),
    mintRecipient: evmAddressToBytes32(record.recipient),
    amountRaw: toRawAmount(record.amount, "stellar") / 10n,
  };
}

function matchesMint(
  expected: ExpectedMint,
  args: MessageReceivedArgs,
): boolean {
  if (
    args.sourceDomain !== STELLAR_DOMAIN ||
    !sameHex(args.sender, expected.sender)
  ) {
    return false;
  }

  let body: ReturnType<typeof decodeCctpBurnBody>;
  try {
    body = decodeCctpBurnBody(args.messageBody);
  } catch {
    return false;
  }

  return (
    sameHex(body.burnToken, expected.burnToken) &&
    sameHex(body.mintRecipient, expected.mintRecipient) &&
    body.amountRaw === expected.amountRaw &&
    body.hookData === null
  );
}

function isArcMintCandidate(
  record: TransferRecord,
  network: ArcMintIndexOptions["network"],
): boolean {
  return (
    record.from === "stellar" &&
    record.to === "arc" &&
    record.network === network &&
    record.phase !== "failed" &&
    record.burnTxHash !== undefined &&
    record.mintTxHash === undefined
  );
}

async function readArcMints(
  options: ArcMintIndexOptions,
): Promise<ArcMintLog[]> {
  const arc = arcConfig(options.network);
  if (options.logReader) {
    const topics = encodeEventTopics({
      abi: [messageReceivedEvent],
      eventName: "MessageReceived",
    });
    const rawLogs = await options.logReader.getLogs({
      address: arc.messageTransmitterV2 as Hex,
      topics,
      fromBlock: options.fromBlock,
      toBlock: options.toBlock,
    });
    return rawLogs.flatMap((raw) => {
      const decoded = decodeArcMintLog(raw);
      return decoded ? [decoded] : [];
    });
  }

  const chain =
    options.network === "mainnet" ? arcMainnetChain : arcTestnetChain;
  const client = createPublicClient({
    chain,
    transport: arcTransportFor(options.rpcUrl, arc.rpcUrl),
  });

  const logs = (await client.getLogs({
    address: arc.messageTransmitterV2 as Hex,
    event: messageReceivedEvent,
    fromBlock: options.fromBlock,
    toBlock: options.toBlock,
  })) as Array<{
    transactionHash?: Hex | null;
    blockNumber?: bigint | null;
    blockHash?: Hex | null;
    logIndex?: number | null;
    args?: MessageReceivedArgs;
  }>;

  return logs.flatMap((log) => {
    if (!log.args || !log.transactionHash || log.blockNumber == null) {
      return [];
    }
    return [
      {
        transactionHash: log.transactionHash,
        blockNumber: log.blockNumber,
        blockHash: log.blockHash ?? undefined,
        logIndex: log.logIndex ?? undefined,
        args: log.args,
      },
    ];
  });
}

export async function reconcileArcMintLog(
  store: TransferStore,
  network: Network,
  log: ArcMintLog,
  emit?: TransferEventSink,
): Promise<IndexerSummary> {
  const summary: IndexerSummary = {
    reconciled: [],
    unmatched: [],
    ambiguous: [],
    skipped: [],
    busy: [],
  };

  const candidates = (await store.list()).filter((record) =>
    isArcMintCandidate(record, network),
  );
  if (candidates.length === 0) {
    return summary;
  }

  const matches: TransferRecord[] = [];
  for (const record of candidates) {
    const expected = expectedMint(record);
    if (matchesMint(expected, log.args)) {
      matches.push(record);
    }
  }

  if (matches.length === 0) {
    return summary;
  }
  if (matches.length > 1) {
    for (const record of matches) {
      summary.ambiguous.push(record.idempotencyKey);
    }
    return summary;
  }

  const record = matches[0] as TransferRecord;
  try {
    const outcome: ReconcileTransferOutcome = await reconcileTransfer(
      store,
      {
        idempotencyKey: record.idempotencyKey,
        evidence: { mintTxHash: log.transactionHash },
      },
      emit,
    );
    summary.reconciled.push(outcome);
  } catch (err) {
    if (err instanceof TransferConflictError && err.reason === "in_progress") {
      summary.busy.push(record.idempotencyKey);
      return summary;
    }
    throw err;
  }

  return summary;
}

export async function indexArcMints(
  store: TransferStore,
  options: ArcMintIndexOptions,
  emit?: TransferEventSink,
): Promise<IndexerSummary> {
  if (options.fromBlock > options.toBlock) {
    throw new InvalidIndexerRangeError(options.fromBlock, options.toBlock);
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
    "parabola.indexer.arc_mints",
    {
      "parabola.chain": "arc",
      "parabola.network": options.network,
      "parabola.indexer.operation": "mints",
    },
    options.parentTraceContext,
    async (indexSpan) => {
      const allRecords = await store.list();
      const candidates = allRecords.filter((record) =>
        isArcMintCandidate(record, options.network),
      );
      if (candidates.length === 0 && !options.inboxStore) {
        return summary;
      }

      const logs = await runInSpan(
        options.tracer,
        "parabola.chain.read",
        {
          "parabola.chain": "arc",
          "parabola.network": options.network,
          "parabola.chain.operation": "get_logs",
        },
        indexSpan.context,
        () => readArcMints(options),
      );
      const matchedTxHashes = new Set<string>();
      const ambiguousTxHashes = new Set<string>();
      const knownTxHashes = new Set<string>(
        allRecords
          .filter(
            (record) =>
              record.from === "stellar" &&
              record.to === "arc" &&
              record.network === options.network &&
              record.mintTxHash !== undefined,
          )
          .map((record) => (record.mintTxHash as string).toLowerCase()),
      );

      for (const record of candidates) {
        const expected = expectedMint(record);
        const matches = logs.filter((log) => matchesMint(expected, log.args));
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
                  source: "indexer:arc-mints",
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
          chain: "arc",
          kind: "mint",
          network: options.network,
          observed: logs.map((log) => ({
            transactionHash: log.transactionHash,
            position: log.blockNumber,
            event: {
              chain: "arc",
              kind: "mint",
              ...log.args,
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

const DEFAULT_MINT_LOOKUP_LOOKBACK_BLOCKS = 10_000n;

/**
 * Best-effort lookup for the Arc MessageReceived transaction hash matching a
 * used CCTP V2 nonce in recent blocks. Returns undefined when no matching log
 * is found or the RPC query fails.
 */
export async function findArcMintTxHashByNonce(params: {
  nonce: Hex;
  sourceDomain?: number;
  network: ArcMintIndexOptions["network"];
  rpcUrl?: RpcUrlInput;
  lookbackBlocks?: bigint;
}): Promise<string | undefined> {
  try {
    const arc = arcConfig(params.network);
    const chain =
      params.network === "mainnet" ? arcMainnetChain : arcTestnetChain;
    const client = createPublicClient({
      chain,
      transport: arcTransportFor(params.rpcUrl, arc.rpcUrl),
    });
    const toBlock = await client.getBlockNumber();
    const lookback =
      params.lookbackBlocks ?? DEFAULT_MINT_LOOKUP_LOOKBACK_BLOCKS;
    const fromBlock = toBlock > lookback ? toBlock - lookback : 0n;

    const logs = (await client.getLogs({
      address: arc.messageTransmitterV2 as Hex,
      event: messageReceivedEvent,
      args: { nonce: params.nonce },
      fromBlock,
      toBlock,
    })) as Array<{
      transactionHash?: Hex | null;
      args?: MessageReceivedArgs;
    }>;

    const match = logs.find(
      (log) =>
        log.transactionHash &&
        (params.sourceDomain === undefined ||
          log.args?.sourceDomain === params.sourceDomain),
    );
    return match?.transactionHash ?? undefined;
  } catch {
    return undefined;
  }
}
