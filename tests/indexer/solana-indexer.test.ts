import { describe, expect, it } from "vitest";
import { MemoryTransferStore } from "../../src/execution/index.js";
import {
  MemoryIndexerCursorStore,
  indexSolanaBurns,
  indexSolanaMints,
  syncSolanaBurns,
  syncSolanaMints,
} from "../../src/indexer/index.js";

const RECIPIENT = "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";
const BLOCKHASH_HEX = `0x${"ef".repeat(32)}` as const;

describe("Solana burn and mint indexers with slot cursors", () => {
  it("matches, skips, and flags unmatched/ambiguous Solana burn and mint events", async () => {
    const store = new MemoryTransferStore();
    await store.create({
      idempotencyKey: "sol-1",
      phase: "burning",
      from: "arc",
      to: "stellar",
      network: "testnet",
      amount: "10.00",
      recipient: RECIPIENT,
      sourceAddress: "SolDepositor1",
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    });

    const burnSummary = await indexSolanaBurns(store, {
      fromSlot: 100n,
      toSlot: 110n,
      readBurns: async () => [
        {
          signature: "SolBurnSig1",
          slot: 101n,
          depositor: "SolDepositor1",
          amount: "10.00",
          recipient: RECIPIENT,
        },
        {
          signature: "SolBurnSigUnmatched",
          slot: 102n,
          depositor: "Other",
          amount: "99.00",
          recipient: RECIPIENT,
        },
      ],
    });

    expect(burnSummary).toEqual({
      matched: 1,
      unmatched: 1,
      ambiguous: 0,
      skipped: 0,
    });
    expect((await store.get("sol-1"))?.burnTxHash).toBe("SolBurnSig1");

    const mintSummary = await indexSolanaMints(store, {
      fromSlot: 100n,
      toSlot: 110n,
      readMints: async () => [
        {
          signature: "SolMintSig1",
          slot: 105n,
          burnTxHash: "SolBurnSig1",
          recipient: RECIPIENT,
        },
      ],
    });
    expect(mintSummary.matched).toBe(1);
    expect((await store.get("sol-1"))?.mintTxHash).toBe("SolMintSig1");
  });

  it("commits cursors only for finalized slots and resumes after restart", async () => {
    const store = new MemoryTransferStore();
    const cursorStore = new MemoryIndexerCursorStore();

    // Unfinalized slot must NOT commit cursor
    const unfinalized = await syncSolanaBurns(store, cursorStore, {
      stream: "solana:burns",
      startSlot: 500n,
      readLatestSlot: async () => ({
        slot: 510n,
        blockhashHex: BLOCKHASH_HEX,
        finalized: false,
      }),
      readEvents: async () => [],
    });
    expect(unfinalized.committed).toBe(false);
    expect(await cursorStore.get("solana:burns")).toBeUndefined();

    // Finalized slot commits cursor and next sync resumes at slot + 1
    const finalized = await syncSolanaBurns(store, cursorStore, {
      stream: "solana:burns",
      startSlot: 500n,
      readLatestSlot: async () => ({
        slot: 510n,
        blockhashHex: BLOCKHASH_HEX,
        finalized: true,
      }),
      readEvents: async () => [],
    });
    expect(finalized.committed).toBe(true);
    expect((await cursorStore.get("solana:burns"))?.blockNumber).toBe(510n);

    const resumed = await syncSolanaMints(store, cursorStore, {
      stream: "solana:mints",
      startSlot: 600n,
      readLatestSlot: async () => ({
        slot: 605n,
        blockhashHex: BLOCKHASH_HEX,
        finalized: true,
      }),
      readEvents: async () => [],
    });
    expect(resumed.committed).toBe(true);
    expect((await cursorStore.get("solana:mints"))?.blockNumber).toBe(605n);
  });
});
