import type { rpc } from "@stellar/stellar-sdk";
import type { ReconcileTransferOutcome } from "../execution/reconciler.js";
import type { RpcUrlInput } from "../rpc-pool.js";
import type { Network } from "../types.js";

export interface ArcBurnIndexOptions {
  network: Network;
  fromBlock: bigint;
  toBlock: bigint;
  rpcUrl?: RpcUrlInput;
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
  rpcUrl?: RpcUrlInput;
  reader?: StellarEventReader;
}

export interface ArcMintIndexOptions {
  network: Network;
  fromBlock: bigint;
  toBlock: bigint;
  rpcUrl?: RpcUrlInput;
}

export interface StellarMintIndexOptions {
  network: Network;
  startLedger: number;
  endLedger: number;
  rpcUrl?: RpcUrlInput;
  reader?: StellarEventReader;
}

export interface IndexerSummary {
  reconciled: ReconcileTransferOutcome[];
  unmatched: string[];
  ambiguous: string[];
  skipped: string[];
  busy: string[];
}
