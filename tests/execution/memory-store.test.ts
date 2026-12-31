import { describe, expect, it } from "vitest";
import type {
  TransferRecord,
  TransferRecordChange,
} from "../../src/execution/contracts.js";
import { runTransferStoreSuite } from "../../src/conformance/stores.js";
import { MemoryTransferStore } from "../../src/execution/memory-store.js";
import { transferHooks } from "../stores/hooks.js";

const RECIPIENT = "GCY3PLGZQZWVKQELW7GCHQVLVZGRMGI5R4HODX6QZM7ETJSPHBFVJPY2";

function record(overrides: Partial<TransferRecord> = {}): TransferRecord {
  return {
    idempotencyKey: "order-1",
    phase: "planned",
    from: "arc",
    to: "stellar",
    network: "mainnet",
    amount: "10",
    recipient: RECIPIENT,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe("memory transfer store leases", () => {
  it("lists records in creation order", async () => {
    const store = new MemoryTransferStore();
    await store.create(record({ idempotencyKey: "order-2", createdAt: 2 }));
    await store.create(record({ idempotencyKey: "order-1", createdAt: 1 }));

    await expect(store.list()).resolves.toMatchObject([
      { idempotencyKey: "order-1" },
      { idempotencyKey: "order-2" },
    ]);
  });

  it("claims a key and blocks another owner", async () => {
    const store = new MemoryTransferStore();
    await store.create(record());

    await expect(
      store.claim("order-1", "owner-a", 60_000),
    ).resolves.toMatchObject({
      status: "claimed",
      record: { idempotencyKey: "order-1" },
    });
    await expect(
      store.claim("order-1", "owner-b", 60_000),
    ).resolves.toMatchObject({
      status: "busy",
      record: { idempotencyKey: "order-1" },
    });
  });

  it("lets the same owner renew its lease", async () => {
    const store = new MemoryTransferStore();
    await store.claim("order-1", "owner-a", 60_000);

    await expect(store.renew("order-1", "owner-a", 60_000)).resolves.toBe(true);
    await expect(store.renew("order-1", "owner-b", 60_000)).resolves.toBe(
      false,
    );
  });

  it("releases a lease for another owner", async () => {
    const store = new MemoryTransferStore();
    await store.claim("order-1", "owner-a", 60_000);

    await store.release("order-1", "owner-b");

    await expect(
      store.claim("order-1", "owner-b", 60_000),
    ).resolves.toMatchObject({ status: "busy" });
    await store.release("order-1", "owner-a");
    await expect(
      store.claim("order-1", "owner-b", 60_000),
    ).resolves.toMatchObject({ status: "claimed" });
  });

  it("reclaims an expired lease", async () => {
    const store = new MemoryTransferStore();
    await store.claim("order-1", "owner-a", 0);

    await expect(
      store.claim("order-1", "owner-b", 60_000),
    ).resolves.toMatchObject({ status: "claimed" });
    await expect(store.renew("order-1", "owner-a", 60_000)).resolves.toBe(
      false,
    );
  });

  it("removes the lease when a record is deleted", async () => {
    const store = new MemoryTransferStore();
    await store.create(record());
    await store.claim("order-1", "owner-a", 60_000);

    await store.delete("order-1");

    await expect(
      store.claim("order-1", "owner-b", 60_000),
    ).resolves.toMatchObject({
      status: "claimed",
    });
  });

  it("notifies subscribers on create and put with previous phase", async () => {
    const store = new MemoryTransferStore();
    const changes: TransferRecordChange[] = [];
    const unsubscribe = store.subscribe((change) => {
      changes.push(change);
      change.record.amount = "999";
    });
    const throwingUnsub = store.subscribe(() => {
      throw new Error("subscriber failed");
    });

    await store.create(record({ phase: "planned" }));
    await store.create(record({ phase: "burning" }));
    await store.put(record({ phase: "burning" }));
    unsubscribe();
    unsubscribe();
    throwingUnsub();
    await store.put(record({ phase: "minted" }));

    expect(changes).toHaveLength(2);
    expect(changes[0]).toMatchObject({
      previousPhase: undefined,
      record: { idempotencyKey: "order-1", phase: "planned" },
    });
    expect(changes[1]).toMatchObject({
      previousPhase: "planned",
      record: { idempotencyKey: "order-1", phase: "burning" },
    });
    await expect(store.get("order-1")).resolves.toMatchObject({
      amount: "10",
      phase: "minted",
    });
  });

  it("filters records by metadata, tags, and search", async () => {
    const store = new MemoryTransferStore();
    await store.create(
      record({
        idempotencyKey: "order-1",
        metadata: { order_id: "order-123", customer: "acme" },
        tags: ["payroll", "eu-west"],
      }),
    );
    await store.create(
      record({
        idempotencyKey: "order-2",
        metadata: { order_id: "order-456" },
        tags: ["payroll"],
      }),
    );
    await store.create(record({ idempotencyKey: "order-3" }));

    await expect(
      store.list({ metadata: { customer: "acme" } }),
    ).resolves.toMatchObject([{ idempotencyKey: "order-1" }]);
    await expect(
      store.list({ tags: ["payroll", "eu-west"] }),
    ).resolves.toMatchObject([{ idempotencyKey: "order-1" }]);
    await expect(store.list({ search: "ORDER-456" })).resolves.toMatchObject([
      { idempotencyKey: "order-2" },
    ]);
    await expect(store.list({ search: "order-123" })).resolves.toMatchObject([
      { idempotencyKey: "order-1" },
    ]);
    await expect(store.list({ search: "eu-west" })).resolves.toMatchObject([
      { idempotencyKey: "order-1" },
    ]);
    await expect(store.list()).resolves.toHaveLength(3);
  });
});

runTransferStoreSuite(
  "MemoryTransferStore",
  () => new MemoryTransferStore(),
  transferHooks,
);
