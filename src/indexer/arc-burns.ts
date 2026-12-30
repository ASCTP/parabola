import {
  createPublicClient,
  decodeEventLog,
  encodeEventTopics,
  type Hex,
} from "viem";
import { arcMainnetChain, arcTestnetChain } from "../chains/arc.js";
import { STELLAR_DOMAIN, arcConfig, stellarConfig } from "../constants.js";
import { arcTransportFor } from "../rpc-pool.js";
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
  encodeStellarForwardHook,
  stellarAddressToBytes32,
} from "../utils/encoding.js";
import type {
  ArcBurnIndexOptions,
  ArcRawLog,
  IndexerSummary,
} from "./contracts.js";
import { InvalidIndexerRangeError } from "./errors.js";
import { recordInboxOutcomes } from "./inbox.js";

export const depositForBurnEvent = {
  type: "event",
  name: "DepositForBurn",
  inputs: [
    { name: "burnToken", type: "address", indexed: true },
    { name: "amount", type: "uint256", indexed: false },
    { name: "depositor", type: "address", indexed: true },
    { name: "mintRecipient", type: "bytes32", indexed: false },
    { name: "destinationDomain", type: "uint32", indexed: false },
    { name: "destinationTokenMessenger", type: "bytes32", indexed: false },
    { name: "destinationCaller", type: "bytes32", indexed: false },
    { name: "maxFee", type: "uint256", indexed: false },
    { name: "minFinalityThreshold", type: "uint32", indexed: true },
    { name: "hookData", type: "bytes", indexed: false },
  ],
} as const;

export interface DepositForBurnArgs {
  burnToken: Hex;
  amount: bigint;
  depositor: Hex;
  mintRecipient: Hex;
  destinationDomain: number;
  destinationTokenMessenger: Hex;
  destinationCaller: Hex;
  maxFee: bigint;
  minFinalityThreshold: number;
  hookData: Hex;
}

export interface ArcBurnLog {
  transactionHash: Hex;
  blockNumber: bigint;
  blockHash?: Hex;
  logIndex?: number;
  args: DepositForBurnArgs;
}

export function decodeArcBurnLog(raw: ArcRawLog): ArcBurnLog | undefined {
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
      abi: [depositForBurnEvent],
      data: raw.data,
      topics: raw.topics as [Hex, ...Hex[]],
      strict: true,
    });
    if (decoded.eventName !== "DepositForBurn") {
      return undefined;
    }
    return {
      transactionHash: raw.transactionHash,
      blockNumber: raw.blockNumber,
      blockHash: raw.blockHash ?? undefined,
      logIndex: raw.logIndex ?? undefined,
      args: decoded.args as DepositForBurnArgs,
    };
  } catch {
    return undefined;
  }
}

interface ExpectedBurn {
  depositor: string;
  amountRaw: bigint;
  mintRecipient: Hex;
  hookData: Hex;
}

function sameHex(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function expectedBurn(record: TransferRecord): ExpectedBurn {
  return {
    depositor: record.sourceAddress as string,
    amountRaw: toRawAmount(record.amount, "arc"),
    mintRecipient: stellarAddressToBytes32(
      stellarConfig(record.network).cctpForwarder,
    ),
    hookData: encodeStellarForwardHook(record.recipient),
  };
}

function matchesBurn(
  record: TransferRecord,
  expected: ExpectedBurn,
  args: DepositForBurnArgs,
): boolean {
  return (
    sameHex(args.burnToken, arcConfig(record.network).usdc) &&
    sameHex(args.depositor, expected.depositor) &&
    sameHex(args.mintRecipient, expected.mintRecipient) &&
    sameHex(args.hookData, expected.hookData) &&
    args.amount === expected.amountRaw &&
    args.destinationDomain === STELLAR_DOMAIN
  );
}

function isArcBurnCandidate(
  record: TransferRecord,
  network: ArcBurnIndexOptions["network"],
): boolean {
  return (
    record.from === "arc" &&
    record.to === "stellar" &&
    record.network === network &&
    record.phase === "burning"
  );
}

async function readArcBurns(
  options: ArcBurnIndexOptions,
): Promise<ArcBurnLog[]> {
  const arc = arcConfig(options.network);
  if (options.logReader) {
    const topics = encodeEventTopics({
      abi: [depositForBurnEvent],
      eventName: "DepositForBurn",
    });
    const rawLogs = await options.logReader.getLogs({
      address: arc.tokenMessengerV2 as Hex,
      topics,
      fromBlock: options.fromBlock,
      toBlock: options.toBlock,
    });
    return rawLogs.flatMap((raw) => {
      const decoded = decodeArcBurnLog(raw);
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
    address: arc.tokenMessengerV2 as Hex,
    event: depositForBurnEvent,
    fromBlock: options.fromBlock,
    toBlock: options.toBlock,
  })) as Array<{
    transactionHash?: Hex | null;
    blockNumber?: bigint | null;
    blockHash?: Hex | null;
    logIndex?: number | null;
    args?: DepositForBurnArgs;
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

export async function reconcileArcBurnLog(
  store: TransferStore,
  network: Network,
  log: ArcBurnLog,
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
    isArcBurnCandidate(record, network),
  );
  if (candidates.length === 0) {
    return summary;
  }

  const matches: TransferRecord[] = [];
  for (const record of candidates) {
    if (!record.sourceAddress) {
      summary.skipped.push(record.idempotencyKey);
      continue;
    }
    const expected = expectedBurn(record);
    if (matchesBurn(record, expected, log.args)) {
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
        evidence: { burnTxHash: log.transactionHash },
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

export async function indexArcBurns(
  store: TransferStore,
  options: ArcBurnIndexOptions,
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
    "parabola.indexer.arc_burns",
    {
      "parabola.chain": "arc",
      "parabola.network": options.network,
      "parabola.indexer.operation": "burns",
    },
    options.parentTraceContext,
    async (indexSpan) => {
      const allRecords = await store.list();
      const candidates = allRecords.filter((record) =>
        isArcBurnCandidate(record, options.network),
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
        () => readArcBurns(options),
      );
      const matchedTxHashes = new Set<string>();
      const ambiguousTxHashes = new Set<string>();
      const knownTxHashes = new Set<string>(
        allRecords
          .filter(
            (record) =>
              record.from === "arc" &&
              record.to === "stellar" &&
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
        const matches = logs.filter((log) =>
          matchesBurn(record, expected, log.args),
        );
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
                  source: "indexer:arc-burns",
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
          kind: "burn",
          network: options.network,
          observed: logs.map((log) => ({
            transactionHash: log.transactionHash,
            position: log.blockNumber,
            event: {
              chain: "arc",
              kind: "burn",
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
