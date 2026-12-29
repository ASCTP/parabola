import { describe, expect, it } from "vitest";
import {
  MemoryTransferStore,
  type TransferRecord,
  type TransferStore,
} from "../../src/execution/index.js";
import { auditSettlement } from "../../src/indexer/index.js";

const RECIPIENT_A = "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";
const RECIPIENT_B = "GB3JDWCQJCWMJ3IILWIGDTQJJC5567PGVEVXSCVIAO37OSCHPPTIXZV5";
const OLD_TS = 1_700_000_000_000;
const NOW = 1_700_001_000_000;

function makeRecord(overrides: Partial<TransferRecord>): TransferRecord {
  return {
    idempotencyKey: "k-default",
    phase: "minted",
    from: "arc",
    to: "stellar",
    network: "testnet",
    amount: "10.00",
    recipient: RECIPIENT_A,
    burnTxHash: "0xburn1",
    mintTxHash: "mint1",
    createdAt: OLD_TS,
    updatedAt: OLD_TS,
    ...overrides,
  };
}

describe("Store vs chain settlement drift audit", () => {
  it("produces a clean empty report when store and chain agree and is strictly read-only", async () => {
    const backing = new MemoryTransferStore();
    await backing.create(makeRecord({ idempotencyKey: "k-ok" }));

    // Wrap store so any write method throws, proving auditSettlement is read-only
    const readOnlyStore: TransferStore = {
      get: (k) => backing.get(k),
      list: () => backing.list(),
      create: async () => {
        throw new Error("write forbidden");
      },
      put: async () => {
        throw new Error("write forbidden");
      },
      delete: async () => {
        throw new Error("write forbidden");
      },
      claim: async () => {
        throw new Error("write forbidden");
      },
      renew: async () => {
        throw new Error("write forbidden");
      },
      release: async () => {
        throw new Error("write forbidden");
      },
    };

    const report = await auditSettlement(readOnlyStore, {
      burns: [
        { burnTxHash: "0xburn1", amount: "10.00", recipient: RECIPIENT_A },
      ],
      mints: [{ mintTxHash: "mint1", burnTxHash: "0xburn1" }],
      now: () => NOW,
    });

    expect(report.clean).toBe(true);
    expect(report.recordsChecked).toBe(1);
    expect(report.findings).toEqual([]);
  });

  it("detects every drift finding category", async () => {
    const store = new MemoryTransferStore();
    await store.create(
      makeRecord({
        idempotencyKey: "k-missing-both",
        burnTxHash: "0xghostburn",
        mintTxHash: "ghostmint",
      }),
    );
    await store.create(
      makeRecord({
        idempotencyKey: "k-mismatch",
        burnTxHash: "0xburnmismatch",
        mintTxHash: "mintok",
        amount: "10.00",
        recipient: RECIPIENT_A,
      }),
    );

    const report = await auditSettlement(store, {
      burns: [
        {
          burnTxHash: "0xburnmismatch",
          amount: "25.00",
          recipient: RECIPIENT_B,
        },
        {
          burnTxHash: "0xunrecordedburn",
          amount: "5.00",
          recipient: RECIPIENT_A,
        },
      ],
      mints: [
        { mintTxHash: "mintok" },
        { mintTxHash: "unrecordedmint", burnTxHash: "0xunrecordedburn" },
      ],
      now: () => NOW,
    });

    expect(report.clean).toBe(false);
    expect(report.counts).toEqual({
      unrecorded_burn: 1,
      unrecorded_mint: 1,
      missing_chain_burn: 1,
      missing_chain_mint: 1,
      amount_mismatch: 1,
      recipient_mismatch: 1,
    });
  });
});
