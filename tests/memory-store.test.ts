import { describe, expect, it } from "vitest";
import type { TransferRecord } from "../src/execution/contracts.js";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import { queryTransferStore } from "../src/execution/query.js";

const record = (
  key: string,
  phase: TransferRecord["phase"],
): TransferRecord => ({
  idempotencyKey: key,
  phase,
  from: "arc",
  to: "stellar",
  network: "mainnet",
  amount: "1",
  recipient: "G",
  createdAt: 1,
  updatedAt: 1,
});

describe("MemoryTransferStore", () => {
  it("gives a lease to only one of several concurrent claims", async () => {
    const store = new MemoryTransferStore();
    await store.create(record("order-1", "planned"));

    const claims = await Promise.all(
      ["a", "b", "c", "d"].map((owner) => store.claim("order-1", owner, 1_000)),
    );

    expect(claims.filter((claim) => claim.status === "claimed")).toHaveLength(
      1,
    );
  });

  it("queries the pending and recoverable phases", async () => {
    const store = new MemoryTransferStore();
    await store.create(record("pending", "pending"));
    await store.create(record("recoverable", "recoverable"));
    await store.create(record("minted", "minted"));

    const page = await queryTransferStore(store, {
      phase: ["pending", "recoverable"],
    });

    expect(page.transfers.map((entry) => entry.idempotencyKey).sort()).toEqual([
      "pending",
      "recoverable",
    ]);
  });
});
