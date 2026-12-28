import { describe, expect, it, vi } from "vitest";
import {
  MemoryBackfillProgressStore,
  MemoryIndexerCursorStore,
  backfill,
} from "../../src/indexer/index.js";

describe("Resumable historical backfill", () => {
  it("splits ranges into windows, resumes after a failure, and leaves live cursors untouched", async () => {
    const progressStore = new MemoryBackfillProgressStore();
    const liveCursors = new MemoryIndexerCursorStore();
    await liveCursors.put({
      stream: "arc:burns",
      blockNumber: 500n,
      blockHash: `0x${"ab".repeat(32)}`,
      updatedAt: 1_700_000_000_000,
    });

    const seenFirstRun: Array<{ from: bigint; to: bigint }> = [];
    let attempt = 0;

    await expect(
      backfill({
        chain: "arc",
        kind: "burns",
        start: 100n,
        end: 109n,
        windowSize: 4n,
        requestsPerSecond: 1000,
        progressStore,
        sleep: async () => undefined,
        runWindow: async (w) => {
          attempt += 1;
          seenFirstRun.push(w);
          if (attempt === 2) {
            throw new Error("RPC timeout");
          }
          return { matched: 1, unmatched: 2, ambiguous: 0 };
        },
      }),
    ).rejects.toThrow("RPC timeout");

    expect(seenFirstRun).toEqual([
      { from: 100n, to: 103n },
      { from: 104n, to: 107n },
    ]);

    // Resume: must start at 104n without re-running 100n..103n
    const seenSecondRun: Array<{ from: bigint; to: bigint }> = [];
    const result = await backfill({
      chain: "arc",
      kind: "burns",
      start: 100n,
      end: 109n,
      windowSize: 4n,
      requestsPerSecond: 1000,
      progressStore,
      sleep: async () => undefined,
      runWindow: async (w) => {
        seenSecondRun.push(w);
        return { matched: 2, unmatched: 1, ambiguous: 1 };
      },
    });

    expect(seenSecondRun).toEqual([
      { from: 104n, to: 107n },
      { from: 108n, to: 109n },
    ]);
    expect(result.resumed).toBe(true);
    expect(result.windowsProcessed).toBe(3);
    expect(result.matched).toBe(5);
    expect(result.unmatched).toBe(4);
    expect(result.ambiguous).toBe(2);

    // Live cursor must remain completely untouched
    expect((await liveCursors.get("arc:burns"))?.blockNumber).toBe(500n);
  });

  it("enforces requestsPerSecond rate limiting with a fake clock and supports reset", async () => {
    let clock = 1_000;
    const sleeps: number[] = [];
    const progressStore = new MemoryBackfillProgressStore();

    const result = await backfill({
      chain: "stellar",
      kind: "mints",
      start: 1n,
      end: 3n,
      windowSize: 1n,
      requestsPerSecond: 2, // 500ms per window
      progressStore,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      runWindow: async () => {
        clock += 50; // simulate 50ms RPC call
        return { matched: 1, unmatched: 0, ambiguous: 0 };
      },
    });

    expect(result.windowsProcessed).toBe(3);
    // Between window 1->2 and 2->3: 500ms - 50ms = 450ms sleep each
    expect(sleeps).toEqual([450, 450]);

    // Reset runs all windows again
    const runWindow = vi.fn(async () => ({
      matched: 0,
      unmatched: 0,
      ambiguous: 0,
    }));
    const resetResult = await backfill({
      chain: "stellar",
      kind: "mints",
      start: 1n,
      end: 3n,
      windowSize: 1n,
      requestsPerSecond: 1000,
      reset: true,
      progressStore,
      sleep: async () => undefined,
      runWindow,
    });
    expect(resetResult.resumed).toBe(false);
    expect(runWindow).toHaveBeenCalledTimes(3);
  });
});
