import type { rpc } from "@stellar/stellar-sdk";
import type { Hex } from "viem";
import type { ReconcileTransferOutcome } from "../execution/reconciler.js";
import type { Network } from "../types.js";

export interface ArcRawLog {
  address?: Hex;
  blockHash: Hex | null;
  blockNumber: bigint | null;
  data: Hex;
  logIndex: number | null;
  removed?: boolean;
  topics: readonly Hex[];
  transactionHash: Hex | null;
}

export interface ArcLogReader {
  getLogs(params: {
    address: Hex;
    topics?: readonly (Hex | readonly Hex[] | null)[];
    fromBlock: bigint;
    toBlock: bigint;
  }): Promise<readonly ArcRawLog[]>;
}

export interface ArcBurnIndexOptions {
  network: Network;
  fromBlock: bigint;
  toBlock: bigint;
  rpcUrl?: string;
  logReader?: ArcLogReader;
}

export interface StellarEventReader {
  getEvents(
    request: rpc.Api.GetEventsRequest,
  ): Promise<rpc.Api.GetEventsResponse>;
}

export interface StellarBurnIndexOptions {
  network: Network;
  startLedger: number;
  endLedger: number;
  rpcUrl?: string;
  reader?: StellarEventReader;
}

export interface ArcMintIndexOptions {
  network: Network;
  fromBlock: bigint;
  toBlock: bigint;
  rpcUrl?: string;
  logReader?: ArcLogReader;
}

export interface StellarMintIndexOptions {
  network: Network;
  startLedger: number;
  endLedger: number;
  rpcUrl?: string;
  reader?: StellarEventReader;
}

export interface IndexerSummary {
  reconciled: ReconcileTransferOutcome[];
  unmatched: string[];
  ambiguous: string[];
  skipped: string[];
  busy: string[];
}
