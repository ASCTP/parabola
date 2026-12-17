import type { IndexerCursor, IndexerCursorStore } from "./cursor.js";

export const DEFAULT_CURSOR_HISTORY_LIMIT = 50;

export interface CursorHistoryEntry {
  stream: string;
  blockNumber: bigint;
  blockHash: `0x${string}`;
  recordedAt: number;
  kind: "checkpoint" | "rewind";
  reason?: string;
}

export class CursorRewindError extends Error {
  readonly stream: string;
  readonly currentBlock?: bigint;
  readonly targetBlock: bigint;

  constructor(
    stream: string,
    message: string,
    targetBlock: bigint,
    currentBlock?: bigint,
  ) {
    super(message);
    this.name = "CursorRewindError";
    this.stream = stream;
    this.targetBlock = targetBlock;
    this.currentBlock = currentBlock;
  }
}

export interface CursorRewindOptions {
  stream: string;
  targetBlockNumber: bigint;
  targetBlockHash?: `0x${string}`;
  reason: string;
  onRewind?: (entry: CursorHistoryEntry) => void;
}

export interface CursorHistoryManagerOptions {
  store: IndexerCursorStore;
  maxEntries?: number;
  now?: () => number;
}

/**
 * Wraps an `IndexerCursorStore` with a bounded per-stream checkpoint history
 * and audited manual rewind support (rejecting forward rewinds).
 */
export class CursorHistoryManager {
  private readonly store: IndexerCursorStore;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, CursorHistoryEntry[]>();

  constructor(options: CursorHistoryManagerOptions) {
    this.store = options.store;
    this.maxEntries = options.maxEntries ?? DEFAULT_CURSOR_HISTORY_LIMIT;
    this.now = options.now ?? (() => Date.now());
  }

  private append(entry: CursorHistoryEntry): void {
    const list = this.entries.get(entry.stream) ?? [];
    list.push(entry);
    if (list.length > this.maxEntries) {
      list.splice(0, list.length - this.maxEntries);
    }
    this.entries.set(entry.stream, list);
  }

  async recordCheckpoint(cursor: IndexerCursor): Promise<void> {
    await this.store.put(cursor);
    this.append({
      stream: cursor.stream,
      blockNumber: cursor.blockNumber,
      blockHash: cursor.blockHash,
      recordedAt: this.now(),
      kind: "checkpoint",
    });
  }

  history(stream: string): CursorHistoryEntry[] {
    return (this.entries.get(stream) ?? []).map((e) => ({ ...e }));
  }

  async rewind(options: CursorRewindOptions): Promise<CursorHistoryEntry> {
    if (options.reason.trim() === "") {
      throw new CursorRewindError(
        options.stream,
        "Rewind reason must be a non-empty string",
        options.targetBlockNumber,
      );
    }

    const current = await this.store.get(options.stream);
    if (!current) {
      throw new CursorRewindError(
        options.stream,
        `Cannot rewind stream "${options.stream}": no cursor exists`,
        options.targetBlockNumber,
      );
    }

    if (options.targetBlockNumber > current.blockNumber) {
      throw new CursorRewindError(
        options.stream,
        `Cannot rewind stream "${options.stream}" forward from ${current.blockNumber} to ${options.targetBlockNumber}`,
        options.targetBlockNumber,
        current.blockNumber,
      );
    }

    const recordedAt = this.now();
    const blockHash =
      options.targetBlockHash ?? (`0x${"00".repeat(32)}` as `0x${string}`);

    await this.store.put({
      stream: options.stream,
      blockNumber: options.targetBlockNumber,
      blockHash,
      updatedAt: recordedAt,
    });

    const entry: CursorHistoryEntry = {
      stream: options.stream,
      blockNumber: options.targetBlockNumber,
      blockHash,
      recordedAt,
      kind: "rewind",
      reason: options.reason.trim(),
    };
    this.append(entry);
    options.onRewind?.(entry);
    return entry;
  }
}
