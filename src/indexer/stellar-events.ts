import type { rpc } from "@stellar/stellar-sdk";
import { stellarConfig } from "../constants.js";
import { stellarReaderFor, type RpcUrlInput } from "../rpc-pool.js";
import type { Network } from "../types.js";
import type {
  StellarEventReader,
  StellarEventSource,
  StellarHorizonReader,
} from "./contracts.js";
import {
  InvalidLedgerRangeError,
  LedgerRangeUnavailableError,
} from "./errors.js";
import { createHorizonEventReader } from "./stellar-horizon.js";

const PAGE_LIMIT = 200;
const MAX_PAGES = 1_000;

export interface StellarEventRange {
  network: Network;
  startLedger: number;
  endLedger: number;
  rpcUrl?: RpcUrlInput;
  horizonUrl?: string;
  reader?: StellarEventReader;
  horizonReader?: StellarHorizonReader;
  fetch?: typeof globalThis.fetch;
}

export interface TaggedStellarEvent<T> {
  event: T;
  source: StellarEventSource;
}

async function readRpcRange<T>(
  reader: StellarEventReader,
  contractId: string,
  startLedger: number,
  endLedger: number,
  decode: (event: rpc.Api.EventResponse) => T | undefined,
): Promise<TaggedStellarEvent<T>[]> {
  const filters = [
    {
      type: "contract" as const,
      contractIds: [contractId],
    },
  ];

  const decoded: TaggedStellarEvent<T>[] = [];
  let cursor: string | undefined;
  let previousCursor: string | undefined;

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const response = cursor
      ? await reader.getEvents({
          filters,
          cursor,
          limit: PAGE_LIMIT,
        })
      : await reader.getEvents({
          filters,
          startLedger,
          endLedger,
          limit: PAGE_LIMIT,
        });

    for (const event of response.events) {
      if (event.ledger < startLedger || event.ledger > endLedger) {
        continue;
      }
      const value = decode(event);
      if (value !== undefined) {
        decoded.push({ event: value, source: "rpc" });
      }
    }

    if (response.events.some((event) => event.ledger > endLedger)) {
      break;
    }
    if (response.events.length < PAGE_LIMIT) {
      break;
    }

    const nextCursor = response.cursor;
    if (!nextCursor || nextCursor === previousCursor) {
      break;
    }
    previousCursor = nextCursor;
    cursor = nextCursor;
  }

  return decoded;
}

async function readHorizonRange<T>(
  options: StellarEventRange,
  contractId: string,
  startLedger: number,
  endLedger: number,
  decode: (event: rpc.Api.EventResponse) => T | undefined,
): Promise<TaggedStellarEvent<T>[]> {
  const horizonReader =
    options.horizonReader ??
    (options.horizonUrl || options.fetch
      ? createHorizonEventReader({
          network: options.network,
          horizonUrl: options.horizonUrl,
          fetch: options.fetch,
        })
      : undefined);

  if (!horizonReader) {
    throw new LedgerRangeUnavailableError(
      startLedger,
      endLedger,
      "ledgers are older than RPC retention window and no Horizon reader is configured",
    );
  }

  let rawEvents: rpc.Api.EventResponse[];
  try {
    rawEvents = await horizonReader.getContractEvents({
      contractId,
      startLedger,
      endLedger,
    });
  } catch (err) {
    if (err instanceof LedgerRangeUnavailableError) {
      throw err;
    }
    throw new LedgerRangeUnavailableError(
      startLedger,
      endLedger,
      err instanceof Error ? err.message : String(err),
    );
  }

  const decoded: TaggedStellarEvent<T>[] = [];
  for (const event of rawEvents) {
    if (event.ledger < startLedger || event.ledger > endLedger) {
      continue;
    }
    const value = decode(event);
    if (value !== undefined) {
      decoded.push({ event: value, source: "horizon" });
    }
  }
  return decoded;
}

export async function readStellarEventsWithSource<T>(
  options: StellarEventRange,
  contractId: string,
  decode: (event: rpc.Api.EventResponse) => T | undefined,
): Promise<TaggedStellarEvent<T>[]> {
  if (options.startLedger > options.endLedger) {
    throw new InvalidLedgerRangeError(options.startLedger, options.endLedger);
  }

  const reader: StellarEventReader =
    options.reader ??
    stellarReaderFor(
      options.rpcUrl,
      stellarConfig(options.network).sorobanRpcUrl,
    );

  let oldestLedger: number | undefined;
  if (typeof reader.getHealth === "function") {
    try {
      const health = await reader.getHealth();
      if (
        typeof health.oldestLedger === "number" &&
        Number.isInteger(health.oldestLedger) &&
        health.oldestLedger > 0
      ) {
        oldestLedger = health.oldestLedger;
      }
    } catch {
      // Fall back to direct RPC read if health check is unsupported
    }
  }

  // Case 1: Entire range is within RPC retention window (or oldestLedger unknown)
  if (oldestLedger === undefined || options.startLedger >= oldestLedger) {
    return await readRpcRange(
      reader,
      contractId,
      options.startLedger,
      options.endLedger,
      decode,
    );
  }

  // Case 2: Entire range is older than RPC retention window
  if (options.endLedger < oldestLedger) {
    return await readHorizonRange(
      options,
      contractId,
      options.startLedger,
      options.endLedger,
      decode,
    );
  }

  // Case 3: Range crosses the RPC retention boundary — split at oldestLedger
  const horizonPart = await readHorizonRange(
    options,
    contractId,
    options.startLedger,
    oldestLedger - 1,
    decode,
  );
  const rpcPart = await readRpcRange(
    reader,
    contractId,
    oldestLedger,
    options.endLedger,
    decode,
  );
  return [...horizonPart, ...rpcPart];
}

export async function readStellarEvents<T>(
  options: StellarEventRange,
  contractId: string,
  decode: (event: rpc.Api.EventResponse) => T | undefined,
): Promise<T[]> {
  const tagged = await readStellarEventsWithSource(options, contractId, decode);
  return tagged.map((entry) => entry.event);
}
