import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { Hex } from "viem";
import type { TransferRecord } from "../src/execution/contracts.js";
import {
  SQLITE_SCHEMA_VERSION,
  SqliteIndexerCursorStore,
  SqliteTransferStore,
  SqliteWebhookDeliveryStore,
  SqliteWebhookEndpointStore,
  configureSqliteWal,
  migrateSqlite,
  type SqliteDatabase,
} from "../src/sqlite/index.js";

function openMemoryDb(): SqliteDatabase {
  const db = new DatabaseSync(":memory:") as unknown as SqliteDatabase;
  configureSqliteWal(db);
  expect(migrateSqlite(db)).toBe(SQLITE_SCHEMA_VERSION);
  // Idempotent second call
  expect(migrateSqlite(db)).toBe(SQLITE_SCHEMA_VERSION);
  return db;
}

describe("SQLite stores (node:sqlite)", () => {
  it("supports transfer CRUD, exclusive claim/renew/release, and lease expiry", async () => {
    let now = 1000;
    const db = openMemoryDb();
    const store = new SqliteTransferStore(db, () => now);

    const rec: TransferRecord = {
      idempotencyKey: "tx-1",
      phase: "pending",
      from: "arc",
      to: "stellar",
      network: "testnet",
      amount: "10",
      recipient: "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7",
      createdAt: 1000,
      updatedAt: 1000,
    };

    expect(await store.create(rec)).toBe(true);
    expect(await store.create(rec)).toBe(false);
    expect(await store.get("tx-1")).toEqual(rec);

    const claimA = await store.claim("tx-1", "worker-a", 5000);
    expect(claimA.status).toBe("claimed");
    const claimB = await store.claim("tx-1", "worker-b", 5000);
    expect(claimB.status).toBe("busy");

    expect(await store.renew("tx-1", "worker-b", 5000)).toBe(false);
    expect(await store.renew("tx-1", "worker-a", 5000)).toBe(true);

    now = 7000;
    const claimBAfterExpiry = await store.claim("tx-1", "worker-b", 5000);
    expect(claimBAfterExpiry.status).toBe("claimed");

    await store.release("tx-1", "worker-b");
    expect((await store.claim("tx-1", "worker-c", 5000)).status).toBe(
      "claimed",
    );
  });

  it("persists indexer cursors, webhook endpoints, and webhook deliveries", async () => {
    const db = openMemoryDb();
    const cursorStore = new SqliteIndexerCursorStore(db);
    const endpointStore = new SqliteWebhookEndpointStore(db);
    const deliveryStore = new SqliteWebhookDeliveryStore(db);

    const hash = `0x${"cc".repeat(32)}` as Hex;
    const bigBlock = BigInt(Number.MAX_SAFE_INTEGER) + 42n;
    await cursorStore.put({
      stream: "arc:burns",
      blockNumber: bigBlock,
      blockHash: hash,
      updatedAt: 1234,
    });
    expect(await cursorStore.get("arc:burns")).toEqual({
      stream: "arc:burns",
      blockNumber: bigBlock,
      blockHash: hash,
      updatedAt: 1234,
    });

    expect(
      await endpointStore.create({
        id: "ep-1",
        url: "https://hooks.example.com",
        secret: "sec",
        events: ["transfer.minted"],
        enabled: true,
      }),
    ).toBe(true);
    expect(await endpointStore.list()).toHaveLength(1);

    expect(
      await deliveryStore.create({
        id: "del-1",
        eventId: "evt-1",
        endpointId: "ep-1",
        url: "https://hooks.example.com",
        status: "pending",
        attempts: 0,
        maxAttempts: 3,
        nextAttemptAt: 500,
        createdAt: 400,
        updatedAt: 400,
        event: {
          id: "evt-1",
          type: "transfer.minted",
          createdAt: 400,
          data: {},
        },
      }),
    ).toBe(true);
    expect(await deliveryStore.listDue(500)).toHaveLength(1);
    expect(await deliveryStore.listDue(499)).toHaveLength(0);
    expect(await deliveryStore.listFailed()).toHaveLength(0);
  });
});
