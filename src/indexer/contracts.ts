import type { rpc } from "@stellar/stellar-sdk";
import type { ReconcileTransferOutcome } from "../execution/reconciler.js";
import type { Network } from "../types.js";

export interface ArcBurnIndexOptions {
  network: Network;
  fromBlock: bigint;
  toBlock: bigint;
  rpcUrl?: string;
}

export type StellarEventSource = "rpc" | "horizon";

export interface StellarEventReader {
  getEvents(
    request: rpc.Api.GetEventsRequest,
  ): Promise<rpc.Api.GetEventsResponse>;
  getHealth?(): Promise<{ oldestLedger?: number; latestLedger?: number }>;
}

export interface StellarHorizonReader {
  getContractEvents(request: {
    contractId: string;
    startLedger: number;
    endLedger: number;
  }): Promise<rpc.Api.EventResponse[]>;
}

export interface StellarBurnIndexOptions {
  network: Network;
  startLedger: number;
  endLedger: number;
  rpcUrl?: string;
  horizonUrl?: string;
  reader?: StellarEventReader;
  horizonReader?: StellarHorizonReader;
  fetch?: typeof globalThis.fetch;
}

export interface ArcMintIndexOptions {
  network: Network;
  fromBlock: bigint;
  toBlock: bigint;
  rpcUrl?: string;
}

export interface StellarMintIndexOptions {
  network: Network;
  startLedger: number;
  endLedger: number;
  rpcUrl?: string;
  horizonUrl?: string;
  reader?: StellarEventReader;
  horizonReader?: StellarHorizonReader;
  fetch?: typeof globalThis.fetch;
}

export interface IndexerSummary {
  reconciled: ReconcileTransferOutcome[];
  unmatched: string[];
  ambiguous: string[];
  skipped: string[];
  busy: string[];
  sources?: Partial<Record<StellarEventSource, number>>;
}
