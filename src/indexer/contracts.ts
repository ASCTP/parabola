import type { rpc } from "@stellar/stellar-sdk";
import type { ReconcileTransferOutcome } from "../execution/reconciler.js";
import type { Network } from "../types.js";
import type { InboxWebhookEvent } from "../webhooks/contracts.js";
import type { EventInboxStore } from "./inbox.js";

export interface InboxHookOptions {
  inboxStore?: EventInboxStore;
  onInboxEvent?: (event: InboxWebhookEvent) => void | Promise<void>;
}

export interface ArcBurnIndexOptions extends InboxHookOptions {
  network: Network;
  fromBlock: bigint;
  toBlock: bigint;
  rpcUrl?: string;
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
  rpcUrl?: string;
  reader?: StellarEventReader;
}

export interface ArcMintIndexOptions extends InboxHookOptions {
  network: Network;
  fromBlock: bigint;
  toBlock: bigint;
  rpcUrl?: string;
}

export interface StellarMintIndexOptions extends InboxHookOptions {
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
