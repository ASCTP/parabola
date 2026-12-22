// Transfer history kept in browser storage, one list per wallet address and network.
// Only hashes, addresses, the route, the amount and the phase are stored.
//
// Everything here tolerates a storage that is missing, full, blocked or holding junk:
// history is a convenience, and must never stop a transfer.

import type { ChainId, Network } from "@asctp/parabola";

export type HistoryPhase = "burned" | "attested" | "complete";

export interface HistoryEntry {
  burnTxHash: string;
  from: ChainId;
  to: ChainId;
  network: Network;
  /** The source-chain wallet that sent the transfer; with the network, this is the storage key. */
  sender: string;
  recipient: string;
  amount: string;
  phase: HistoryPhase;
  attestationHash?: string;
  mintTxHash?: string;
  createdAt: number;
}

export type HistoryStorage = Pick<Storage, "getItem" | "setItem">;

export const HISTORY_VERSION = 1;
export const MAX_ENTRIES = 50;
/** Upper bound on one stored list, in characters. Attestations are the bulk of it. */
export const MAX_STORED_CHARS = 100_000;

const PHASE_RANK: Record<HistoryPhase, number> = { burned: 0, attested: 1, complete: 2 };

export function historyKey(network: Network, address: string): string {
  return `parabola-demo:history:${network}:${address}`;
}

/** `window.localStorage`, or undefined where reading the property itself throws. */
export function browserStorage(): HistoryStorage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

function isEntry(value: unknown): value is HistoryEntry {
  if (typeof value !== "object" || value === null) return false;
  const e = value as Record<string, unknown>;
  const chain = (c: unknown) => c === "arc" || c === "stellar";
  return (
    typeof e.burnTxHash === "string" &&
    chain(e.from) &&
    chain(e.to) &&
    (e.network === "mainnet" || e.network === "testnet") &&
    typeof e.sender === "string" &&
    typeof e.recipient === "string" &&
    typeof e.amount === "string" &&
    typeof e.phase === "string" &&
    Object.hasOwn(PHASE_RANK, e.phase) &&
    (e.attestationHash === undefined || typeof e.attestationHash === "string") &&
    (e.mintTxHash === undefined || typeof e.mintTxHash === "string") &&
    typeof e.createdAt === "number"
  );
}

/** Newest first. Unreadable data, another version and malformed entries are dropped. */
export function loadHistory(
  storage: HistoryStorage | undefined,
  network: Network,
  address: string,
): HistoryEntry[] {
  try {
    const raw = storage?.getItem(historyKey(network, address));
    if (!raw || raw.length > MAX_STORED_CHARS) return [];
    const data = JSON.parse(raw) as { version?: unknown; entries?: unknown };
    if (data?.version !== HISTORY_VERSION || !Array.isArray(data.entries)) return [];
    return data.entries.filter(isEntry).sort((a, b) => b.createdAt - a.createdAt);
  } catch {
    return [];
  }
}

function serialize(entries: HistoryEntry[]): string {
  return JSON.stringify({ version: HISTORY_VERSION, entries });
}

// Finished transfers are evicted first, oldest first, so an unfinished one is not lost to the limit.
function trim(entries: HistoryEntry[]): HistoryEntry[] {
  const kept = [...entries].sort((a, b) => b.createdAt - a.createdAt);
  while (kept.length > 1 && (kept.length > MAX_ENTRIES || serialize(kept).length > MAX_STORED_CHARS)) {
    let index = kept.length - 1;
    while (index >= 0 && kept[index]!.phase !== "complete") index--;
    kept.splice(index >= 0 ? index : kept.length - 1, 1);
  }
  return kept;
}

function write(
  storage: HistoryStorage | undefined,
  network: Network,
  address: string,
  entries: HistoryEntry[],
): void {
  try {
    storage?.setItem(historyKey(network, address), serialize(trim(entries)));
  } catch {
    // Full or blocked storage: the transfer goes on without history.
  }
}

/** Adds or updates one entry. A phase never moves backwards. */
export function saveEntry(storage: HistoryStorage | undefined, entry: HistoryEntry): void {
  const entries = loadHistory(storage, entry.network, entry.sender);
  const previous = entries.find((e) => e.burnTxHash === entry.burnTxHash);
  const merged: HistoryEntry = previous
    ? {
        ...previous,
        ...entry,
        phase: PHASE_RANK[entry.phase] >= PHASE_RANK[previous.phase] ? entry.phase : previous.phase,
        attestationHash: entry.attestationHash ?? previous.attestationHash,
        mintTxHash: entry.mintTxHash ?? previous.mintTxHash,
        createdAt: previous.createdAt,
      }
    : entry;
  write(storage, entry.network, entry.sender, [
    merged,
    ...entries.filter((e) => e.burnTxHash !== entry.burnTxHash),
  ]);
}

export function removeEntry(storage: HistoryStorage | undefined, entry: HistoryEntry): void {
  write(
    storage,
    entry.network,
    entry.sender,
    loadHistory(storage, entry.network, entry.sender).filter((e) => e.burnTxHash !== entry.burnTxHash),
  );
}
