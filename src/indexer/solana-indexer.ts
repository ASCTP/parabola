import type { TransferStore } from "../execution/contracts.js";
import { reconcileTransfer } from "../execution/reconciler.js";
import type { IndexerCursorStore } from "./cursor.js";

export interface SolanaBurnEvent {
  signature: string;
  slot: bigint;
  depositor: string;
  amount: string;
  recipient: string;
}

export interface SolanaMintEvent {
  signature: string;
  slot: bigint;
  burnTxHash?: string;
  recipient: string;
}

export interface SolanaSlotInfo {
  slot: bigint;
  /** 32-byte hex-encoded Solana blockhash compatible with IndexerCursor.blockHash. */
  blockhashHex: `0x${string}`;
  finalized: boolean;
}

export interface SolanaIndexOutcome {
  matched: number;
  unmatched: number;
  ambiguous: number;
  skipped: number;
}

export interface IndexSolanaBurnsOptions {
  fromSlot: bigint;
  toSlot: bigint;
  readBurns: (range: {
    fromSlot: bigint;
    toSlot: bigint;
  }) => Promise<readonly SolanaBurnEvent[]>;
}

export interface IndexSolanaMintsOptions {
  fromSlot: bigint;
  toSlot: bigint;
  readMints: (range: {
    fromSlot: bigint;
    toSlot: bigint;
  }) => Promise<readonly SolanaMintEvent[]>;
}

export async function indexSolanaBurns(
  store: TransferStore,
  options: IndexSolanaBurnsOptions,
): Promise<SolanaIndexOutcome> {
  if (options.toSlot < options.fromSlot) {
    throw new RangeError(
      `Invalid Solana slot range: ${options.fromSlot}..${options.toSlot}`,
    );
  }
  const events = await options.readBurns({
    fromSlot: options.fromSlot,
    toSlot: options.toSlot,
  });
  const records = await store.list();

  let matched = 0;
  let unmatched = 0;
  let ambiguous = 0;
  let skipped = 0;

  for (const event of events) {
    if (records.some((r) => r.burnTxHash === event.signature)) {
      skipped += 1;
      continue;
    }
    const candidates = records.filter(
      (r) =>
        !r.burnTxHash &&
        r.amount === event.amount &&
        r.recipient === event.recipient &&
        (r.sourceAddress === undefined || r.sourceAddress === event.depositor),
    );
    if (candidates.length === 0) {
      unmatched += 1;
      continue;
    }
    if (candidates.length > 1) {
      ambiguous += 1;
      continue;
    }
    const target = candidates[0];
    if (!target) {
      unmatched += 1;
      continue;
    }
    await reconcileTransfer(store, {
      idempotencyKey: target.idempotencyKey,
      evidence: { burnTxHash: event.signature },
    });
    target.burnTxHash = event.signature;
    matched += 1;
  }

  return { matched, unmatched, ambiguous, skipped };
}

export async function indexSolanaMints(
  store: TransferStore,
  options: IndexSolanaMintsOptions,
): Promise<SolanaIndexOutcome> {
  if (options.toSlot < options.fromSlot) {
    throw new RangeError(
      `Invalid Solana slot range: ${options.fromSlot}..${options.toSlot}`,
    );
  }
  const events = await options.readMints({
    fromSlot: options.fromSlot,
    toSlot: options.toSlot,
  });
  const records = await store.list();

  let matched = 0;
  let unmatched = 0;
  let ambiguous = 0;
  let skipped = 0;

  for (const event of events) {
    if (records.some((r) => r.mintTxHash === event.signature)) {
      skipped += 1;
      continue;
    }
    const candidates = records.filter(
      (r) =>
        !r.mintTxHash &&
        r.burnTxHash !== undefined &&
        r.recipient === event.recipient &&
        (event.burnTxHash === undefined || r.burnTxHash === event.burnTxHash),
    );
    if (candidates.length === 0) {
      unmatched += 1;
      continue;
    }
    if (candidates.length > 1) {
      ambiguous += 1;
      continue;
    }
    const target = candidates[0];
    if (!target) {
      unmatched += 1;
      continue;
    }
    await reconcileTransfer(store, {
      idempotencyKey: target.idempotencyKey,
      evidence: { mintTxHash: event.signature },
    });
    target.mintTxHash = event.signature;
    matched += 1;
  }

  return { matched, unmatched, ambiguous, skipped };
}

export interface SyncSolanaOptions<TEvent> {
  stream: string;
  startSlot: bigint;
  readLatestSlot: () => Promise<SolanaSlotInfo>;
  readEvents: (range: {
    fromSlot: bigint;
    toSlot: bigint;
  }) => Promise<readonly TEvent[]>;
  now?: () => number;
}

export interface SyncSolanaResult {
  stream: string;
  fromSlot: bigint;
  toSlot: bigint;
  committed: boolean;
  summary: SolanaIndexOutcome;
}

export async function syncSolanaBurns(
  store: TransferStore,
  cursorStore: IndexerCursorStore,
  options: SyncSolanaOptions<SolanaBurnEvent>,
): Promise<SyncSolanaResult> {
  const existing = await cursorStore.get(options.stream);
  const fromSlot = existing ? existing.blockNumber + 1n : options.startSlot;
  const latest = await options.readLatestSlot();

  if (!latest.finalized || latest.slot < fromSlot) {
    return {
      stream: options.stream,
      fromSlot,
      toSlot: latest.slot,
      committed: false,
      summary: { matched: 0, unmatched: 0, ambiguous: 0, skipped: 0 },
    };
  }

  const summary = await indexSolanaBurns(store, {
    fromSlot,
    toSlot: latest.slot,
    readBurns: options.readEvents,
  });

  await cursorStore.put({
    stream: options.stream,
    blockNumber: latest.slot,
    blockHash: latest.blockhashHex,
    updatedAt: (options.now ?? (() => Date.now()))(),
  });

  return {
    stream: options.stream,
    fromSlot,
    toSlot: latest.slot,
    committed: true,
    summary,
  };
}

export async function syncSolanaMints(
  store: TransferStore,
  cursorStore: IndexerCursorStore,
  options: SyncSolanaOptions<SolanaMintEvent>,
): Promise<SyncSolanaResult> {
  const existing = await cursorStore.get(options.stream);
  const fromSlot = existing ? existing.blockNumber + 1n : options.startSlot;
  const latest = await options.readLatestSlot();

  if (!latest.finalized || latest.slot < fromSlot) {
    return {
      stream: options.stream,
      fromSlot,
      toSlot: latest.slot,
      committed: false,
      summary: { matched: 0, unmatched: 0, ambiguous: 0, skipped: 0 },
    };
  }

  const summary = await indexSolanaMints(store, {
    fromSlot,
    toSlot: latest.slot,
    readMints: options.readEvents,
  });

  await cursorStore.put({
    stream: options.stream,
    blockNumber: latest.slot,
    blockHash: latest.blockhashHex,
    updatedAt: (options.now ?? (() => Date.now()))(),
  });

  return {
    stream: options.stream,
    fromSlot,
    toSlot: latest.slot,
    committed: true,
    summary,
  };
}
