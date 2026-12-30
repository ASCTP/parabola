import { describe, expect, it, vi } from "vitest";
import {
  CursorHistoryManager,
  CursorRewindError,
  MemoryIndexerCursorStore,
} from "../../src/indexer/index.js";

const HASH_A = `0x${"aa".repeat(32)}` as const;
const HASH_B = `0x${"bb".repeat(32)}` as const;

describe("Cursor history and manual rewind", () => {
  it("keeps bounded ordered history and rewinds backwards with audit callback", async () => {
    const store = new MemoryIndexerCursorStore();
    const manager = new CursorHistoryManager({ store, maxEntries: 3 });

    for (let i = 1; i <= 4; i += 1) {
      await manager.recordCheckpoint({
        stream: "arc:burns",
        blockNumber: BigInt(i * 10),
        blockHash: HASH_A,
        updatedAt: 1_700_000_000_000 + i,
      });
    }

    // Bounded to last 3 checkpoints (20, 30, 40)
    expect(manager.history("arc:burns").map((e) => e.blockNumber)).toEqual([
      20n,
      30n,
      40n,
    ]);

    const onRewind = vi.fn();
    const entry = await manager.rewind({
      stream: "arc:burns",
      targetBlockNumber: 25n,
      targetBlockHash: HASH_B,
      reason: "reprocess after bug fix",
      onRewind,
    });

    expect(entry.kind).toBe("rewind");
    expect(entry.blockNumber).toBe(25n);
    expect(entry.reason).toBe("reprocess after bug fix");
    expect(onRewind).toHaveBeenCalledWith(entry);
    expect((await store.get("arc:burns"))?.blockNumber).toBe(25n);
  });

  it("rejects forward rewind, missing stream, and blank reason with CursorRewindError", async () => {
    const store = new MemoryIndexerCursorStore();
    const manager = new CursorHistoryManager({ store });

    await expect(
      manager.rewind({
        stream: "arc:burns",
        targetBlockNumber: 10n,
        reason: "no cursor yet",
      }),
    ).rejects.toBeInstanceOf(CursorRewindError);

    await manager.recordCheckpoint({
      stream: "arc:burns",
      blockNumber: 50n,
      blockHash: HASH_A,
      updatedAt: 1_700_000_000_000,
    });

    await expect(
      manager.rewind({
        stream: "arc:burns",
        targetBlockNumber: 60n,
        reason: "invalid forward jump",
      }),
    ).rejects.toBeInstanceOf(CursorRewindError);

    await expect(
      manager.rewind({
        stream: "arc:burns",
        targetBlockNumber: 40n,
        reason: "   ",
      }),
    ).rejects.toBeInstanceOf(CursorRewindError);
  });
});
