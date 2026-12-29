import type { rpc } from "@stellar/stellar-sdk";
import type { Hex } from "viem";
import type { ReconcileTransferOutcome } from "../execution/reconciler.js";
import type { RpcUrlInput } from "../rpc-pool.js";
import type { SettlementTracer, TraceContext } from "../observability.js";
import type { Network } from "../types.js";
import type { InboxWebhookEvent } from "../webhooks/contracts.js";
import type { EventInboxStore } from "./inbox.js";

export interface InboxHookOptions {
  inboxStore?: EventInboxStore;
  onInboxEvent?: (event: InboxWebhookEvent) => void | Promise<void>;
}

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

export interface ArcBurnIndexOptions extends InboxHookOptions {
  network: Network;
  fromBlock: bigint;
  toBlock: bigint;
  rpcUrl?: RpcUrlInput;
  logReader?: ArcLogReader;
  tracer?: SettlementTracer;
  parentTraceContext?: TraceContext;
}

export interface StellarEventReader {
  getEvents(
    request: rpc.Api.GetEventsRequest,
  ): Promise<rpc.Api.GetEventsResponse>;
}

export interface StellarBurnIndexOptions extends InboxHookOptions {
  network: Network;
  startLedger: number;
  endLedger: number;
  rpcUrl?: RpcUrlInput;
  reader?: StellarEventReader;
  tracer?: SettlementTracer;
  parentTraceContext?: TraceContext;
}

export interface ArcMintIndexOptions extends InboxHookOptions {
  network: Network;
  fromBlock: bigint;
  toBlock: bigint;
  rpcUrl?: RpcUrlInput;
  logReader?: ArcLogReader;
  tracer?: SettlementTracer;
  parentTraceContext?: TraceContext;
}

export interface StellarMintIndexOptions extends InboxHookOptions {
  network: Network;
  startLedger: number;
  endLedger: number;
  rpcUrl?: RpcUrlInput;
  reader?: StellarEventReader;
  tracer?: SettlementTracer;
  parentTraceContext?: TraceContext;
}

export interface IndexerSummary {
  reconciled: ReconcileTransferOutcome[];
  unmatched: string[];
  ambiguous: string[];
  skipped: string[];
  busy: string[];
}
