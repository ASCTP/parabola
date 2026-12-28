import { describe, expect, it, vi } from "vitest";
import { MemoryTransferStore } from "../src/execution/index.js";
import {
  MemoryIndexerCursorStore,
  type SolanaBurnEvent,
  type SolanaMintEvent,
} from "../src/indexer/index.js";
import { createSettlementRuntime } from "../src/runtime.js";
import {
  createIndexerWorker,
  type IndexerWorkerOptions,
} from "../src/worker.js";

const latest = {
  slot: 120n,
  blockhashHex: `0x${"ab".repeat(32)}` as const,
  finalized: true,
};

function stream<TEvent>(name: string) {
  return {
    stream: name,
    startSlot: 100n,
    readLatestSlot: vi.fn(async () => latest),
    readEvents: vi.fn(async (): Promise<readonly TEvent[]> => []),
  };
}

function setup() {
  const cursorStore = new MemoryIndexerCursorStore();
  const runtime = createSettlementRuntime(new MemoryTransferStore());
  const burns = stream<SolanaBurnEvent>("solana:burns");
  const mints = stream<SolanaMintEvent>("solana:mints");
  const worker = (over: Partial<IndexerWorkerOptions> = {}) =>
    createIndexerWorker({
      runtime,
      cursorStore,
      solana: { burns, mints },
      ...over,
    });
  return { cursorStore, runtime, burns, mints, worker };
}

describe("Solana worker streams", () => {
  it("syncs both streams and saves a cursor for each", async () => {
    const { cursorStore, burns, mints, worker } = setup();
    const { tasks } = await worker().runOnce();

    expect(tasks.map(({ task, ok }) => [task, ok])).toEqual([
      ["solana-burns", true],
      ["solana-mints", true],
    ]);
    expect(tasks[0]?.result).toMatchObject({
      stream: "solana:burns",
      fromSlot: 100n,
      toSlot: 120n,
      committed: true,
    });
    for (const source of [burns, mints]) {
      expect(source.readEvents).toHaveBeenCalledWith({
        fromSlot: 100n,
        toSlot: 120n,
      });
      expect((await cursorStore.get(source.stream))?.blockNumber).toBe(120n);
    }
  });

  it("keeps one stream running when the other fails", async () => {
    const { cursorStore, burns, worker } = setup();
    burns.readEvents.mockRejectedValue(new Error("rpc down"));
    const onError = vi.fn();
    const { tasks } = await worker({ onError }).runOnce();

    expect(tasks.map(({ task, ok }) => [task, ok])).toEqual([
      ["solana-burns", false],
      ["solana-mints", true],
    ]);
    expect(onError).toHaveBeenCalledWith(expect.any(Error), "solana-burns");
    expect(await cursorStore.get("solana:burns")).toBeUndefined();
  });

  it("runs only the configured stream", async () => {
    const { mints, worker } = setup();
    const { tasks } = await worker({ solana: { mints } }).runOnce();
    expect(tasks.map(({ task }) => task)).toEqual(["solana-mints"]);
  });

  it("refuses a runtime without Solana support when it is created", () => {
    const { runtime, worker } = setup();
    expect(() =>
      worker({ runtime: { ...runtime, syncSolanaMints: undefined } }),
    ).toThrow("Runtime does not support syncSolanaMints");
  });
});
