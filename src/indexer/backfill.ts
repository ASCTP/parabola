import { setTimeout as delay } from "node:timers/promises";
import type { ChainId } from "../types.js";

export type BackfillKind = "burns" | "mints";

export const DEFAULT_BACKFILL_WINDOW_SIZE: Record<ChainId, bigint> = {
  arc: 1000n,
  stellar: 100n,
};

export const DEFAULT_BACKFILL_RPS: Record<ChainId, number> = {
  arc: 5,
  stellar: 5,
};

export interface BackfillWindow {
  from: bigint;
  to: bigint;
}

export interface BackfillWindowCounts {
  matched: number;
  unmatched: number;
  ambiguous: number;
}

export interface BackfillProgress {
  key: string;
  chain: ChainId;
  kind: BackfillKind;
  start: bigint;
  end: bigint;
  nextStart: bigint;
  windowsProcessed: number;
  matched: number;
  unmatched: number;
  ambiguous: number;
  completed: boolean;
  updatedAt: number;
}

export interface BackfillProgressStore {
  get(key: string): Promise<BackfillProgress | undefined>;
  put(key: string, progress: BackfillProgress): Promise<void>;
  delete(key: string): Promise<void>;
}

export class MemoryBackfillProgressStore implements BackfillProgressStore {
  private readonly entries = new Map<string, BackfillProgress>();

  async get(key: string): Promise<BackfillProgress | undefined> {
    const entry = this.entries.get(key);
    return entry ? { ...entry } : undefined;
  }

  async put(key: string, progress: BackfillProgress): Promise<void> {
    this.entries.set(key, { ...progress });
  }

  async delete(key: string): Promise<void> {
    this.entries.delete(key);
  }
}

export interface BackfillOptions {
  chain: ChainId;
  kind: BackfillKind;
  start: bigint;
  end: bigint;
  windowSize?: bigint;
  requestsPerSecond?: number;
  reset?: boolean;
  progressStore?: BackfillProgressStore;
  runWindow: (window: BackfillWindow) => Promise<BackfillWindowCounts>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface BackfillResult {
  key: string;
  chain: ChainId;
  kind: BackfillKind;
  start: bigint;
  end: bigint;
  windowsProcessed: number;
  matched: number;
  unmatched: number;
  ambiguous: number;
  resumed: boolean;
  completed: true;
}

export function backfillProgressKey(
  chain: ChainId,
  kind: BackfillKind,
  start: bigint,
  end: bigint,
): string {
  return `backfill:${chain}:${kind}:${start}:${end}`;
}

/**
 * Run a resumable, rate-limited historical backfill over `[start, end]`,
 * splitting the range into bounded windows and persisting progress after each
 * window without touching live indexer cursors.
 */
export async function backfill(
  options: BackfillOptions,
): Promise<BackfillResult> {
  if (options.start < 0n || options.end < options.start) {
    throw new RangeError(
      `Invalid backfill range: start (${options.start}) must be >= 0 and <= end (${options.end})`,
    );
  }

  const windowSize =
    options.windowSize ?? DEFAULT_BACKFILL_WINDOW_SIZE[options.chain];
  if (windowSize <= 0n) {
    throw new RangeError("windowSize must be greater than 0");
  }

  const rps = options.requestsPerSecond ?? DEFAULT_BACKFILL_RPS[options.chain];
  if (!Number.isFinite(rps) || rps <= 0) {
    throw new RangeError("requestsPerSecond must be a positive finite number");
  }

  const minIntervalMs = Math.ceil(1000 / rps);
  const progressStore =
    options.progressStore ?? new MemoryBackfillProgressStore();
  const sleepFn = options.sleep ?? ((ms: number) => delay(ms));
  const nowFn = options.now ?? (() => Date.now());
  const key = backfillProgressKey(
    options.chain,
    options.kind,
    options.start,
    options.end,
  );

  if (options.reset) {
    await progressStore.delete(key);
  }

  const existing = await progressStore.get(key);
  const resumed = existing !== undefined && !existing.completed;

  let cursor =
    existing && !existing.completed ? existing.nextStart : options.start;
  let windowsProcessed =
    existing && !existing.completed ? existing.windowsProcessed : 0;
  let matched = existing && !existing.completed ? existing.matched : 0;
  let unmatched = existing && !existing.completed ? existing.unmatched : 0;
  let ambiguous = existing && !existing.completed ? existing.ambiguous : 0;

  let lastWindowAt: number | undefined;

  while (cursor <= options.end) {
    if (lastWindowAt !== undefined) {
      const elapsed = nowFn() - lastWindowAt;
      if (elapsed < minIntervalMs) {
        await sleepFn(minIntervalMs - elapsed);
      }
    }

    const windowEnd =
      cursor + windowSize - 1n < options.end
        ? cursor + windowSize - 1n
        : options.end;

    lastWindowAt = nowFn();
    const counts = await options.runWindow({ from: cursor, to: windowEnd });

    windowsProcessed += 1;
    matched += counts.matched;
    unmatched += counts.unmatched;
    ambiguous += counts.ambiguous;

    const nextStart = windowEnd + 1n;
    const completed = nextStart > options.end;

    await progressStore.put(key, {
      key,
      chain: options.chain,
      kind: options.kind,
      start: options.start,
      end: options.end,
      nextStart,
      windowsProcessed,
      matched,
      unmatched,
      ambiguous,
      completed,
      updatedAt: nowFn(),
    });

    cursor = nextStart;
  }

  return {
    key,
    chain: options.chain,
    kind: options.kind,
    start: options.start,
    end: options.end,
    windowsProcessed,
    matched,
    unmatched,
    ambiguous,
    resumed,
    completed: true,
  };
}
