import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  TransferRecord,
  TransferStore,
} from "../../src/execution/contracts.js";
import { FileTransferStore } from "../../src/execution/file-store.js";
import { MemoryTransferStore } from "../../src/execution/memory-store.js";
import {
  MAX_TRANSFER_PAGE_LIMIT,
  queryTransferStore,
} from "../../src/execution/query.js";
import { RemoteTransferStore } from "../../src/execution/remote-store.js";
import { createStoreServer, type StoreServer } from "../../src/store-server.js";

const RECIPIENT_A = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const RECIPIENT_B = "GCY3PLGZQZWVKQELW7GCHQVLVZGRMGI5R4HODX6QZM7ETJSPHBFVJPY2";
const SOURCE_A = "0x1111111111111111111111111111111111111111";
const BURN_HASH_1 = `0x${"1".repeat(64)}`;
const ATTEST_HASH_1 = `0x${"2".repeat(64)}`;
const MINT_HASH_1 = `0x${"3".repeat(64)}`;

function makeRecord(
  key: string,
  overrides: Partial<TransferRecord> = {},
): TransferRecord {
  return {
    idempotencyKey: key,
    phase: "planned",
    from: "arc",
    to: "stellar",
    network: "mainnet",
    amount: "100",
    recipient: RECIPIENT_A,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

const FIXTURES: TransferRecord[] = [
  makeRecord("t1", {
    phase: "planned",
    from: "arc",
    to: "stellar",
    network: "mainnet",
    recipient: RECIPIENT_A,
    sourceAddress: SOURCE_A,
    createdAt: 1_000,
  }),
  makeRecord("t2", {
    phase: "burned",
    from: "arc",
    to: "stellar",
    network: "testnet",
    recipient: RECIPIENT_B,
    burnTxHash: BURN_HASH_1,
    createdAt: 2_000,
  }),
  makeRecord("t3", {
    phase: "minted",
    from: "stellar",
    to: "arc",
    network: "mainnet",
    recipient: RECIPIENT_A,
    attestationHash: ATTEST_HASH_1,
    mintTxHash: MINT_HASH_1,
    createdAt: 3_000,
  }),
  makeRecord("t4", {
    phase: "failed",
    from: "stellar",
    to: "arc",
    network: "testnet",
    recipient: RECIPIENT_B,
    createdAt: 3_000, // same timestamp as t3 to test tie-breaking
  }),
  makeRecord("t5", {
    phase: "minted",
    from: "arc",
    to: "stellar",
    network: "mainnet",
    recipient: RECIPIENT_A,
    createdAt: 5_000,
  }),
];

interface StoreFixture {
  store: TransferStore;
  cleanup: () => Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn();
    }
  }
});

const FACTORIES: Array<{ name: string; create: () => Promise<StoreFixture> }> =
  [
    {
      name: "MemoryTransferStore",
      create: async () => ({
        store: new MemoryTransferStore(),
        cleanup: async () => {},
      }),
    },
    {
      name: "FileTransferStore",
      create: async () => {
        const dir = await mkdtemp(join(tmpdir(), "parabola-query-"));
        return {
          store: new FileTransferStore(dir),
          cleanup: async () => {
            await rm(dir, { recursive: true, force: true });
          },
        };
      },
    },
    {
      name: "RemoteTransferStore",
      create: async () => {
        const backing = new MemoryTransferStore();
        const server: StoreServer = createStoreServer({
          transferStore: backing,
          port: 0,
        });
        const address = await server.listen();
        return {
          store: new RemoteTransferStore({ url: address.url }),
          cleanup: async () => {
            await server.close();
          },
        };
      },
    },
    {
      name: "list-only fallback TransferStore",
      create: async () => {
        const backing = new MemoryTransferStore();
        const store: TransferStore = {
          get: (k) => backing.get(k),
          list: () => backing.list(),
          create: (r) => backing.create(r),
          put: (r) => backing.put(r),
          delete: (k) => backing.delete(k),
          claim: (k, o, l) => backing.claim(k, o, l),
          renew: (k, o, l) => backing.renew(k, o, l),
          release: (k, o) => backing.release(k, o),
        };
        return { store, cleanup: async () => {} };
      },
    },
  ];

describe.each(FACTORIES)("transfer queries ($name)", ({ create }) => {
  async function seededStore(): Promise<TransferStore> {
    const fixture = await create();
    cleanups.push(fixture.cleanup);
    for (const item of FIXTURES) {
      await fixture.store.put(item);
    }
    return fixture.store;
  }

  it("filters identically by phase, route, network, addresses, hashes, and time window", async () => {
    const store = await seededStore();

    expect(
      (await queryTransferStore(store, { phase: "minted" })).transfers.map(
        (r) => r.idempotencyKey,
      ),
    ).toEqual(["t3", "t5"]);

    expect(
      (
        await queryTransferStore(store, { phase: ["planned", "failed"] })
      ).transfers.map((r) => r.idempotencyKey),
    ).toEqual(["t1", "t4"]);

    expect(
      (
        await queryTransferStore(store, { from: "stellar", to: "arc" })
      ).transfers.map((r) => r.idempotencyKey),
    ).toEqual(["t3", "t4"]);

    expect(
      (await queryTransferStore(store, { network: "testnet" })).transfers.map(
        (r) => r.idempotencyKey,
      ),
    ).toEqual(["t2", "t4"]);

    expect(
      (
        await queryTransferStore(store, {
          recipient: RECIPIENT_B.toLowerCase(),
        })
      ).transfers.map((r) => r.idempotencyKey),
    ).toEqual(["t2", "t4"]);

    expect(
      (
        await queryTransferStore(store, { sourceAddress: SOURCE_A })
      ).transfers.map((r) => r.idempotencyKey),
    ).toEqual(["t1"]);

    expect(
      (
        await queryTransferStore(store, { burnTxHash: BURN_HASH_1 })
      ).transfers.map((r) => r.idempotencyKey),
    ).toEqual(["t2"]);

    expect(
      (
        await queryTransferStore(store, {
          attestationHash: ATTEST_HASH_1,
          mintTxHash: MINT_HASH_1,
        })
      ).transfers.map((r) => r.idempotencyKey),
    ).toEqual(["t3"]);

    expect(
      (
        await queryTransferStore(store, {
          createdAfter: 2_000,
          createdBefore: 3_000,
        })
      ).transfers.map((r) => r.idempotencyKey),
    ).toEqual(["t2", "t3", "t4"]);
  });

  it("supports ascending and descending keyset pagination that stays stable while records are written", async () => {
    const store = await seededStore();

    // Ascending order with limit 2
    const page1 = await queryTransferStore(
      store,
      {},
      { limit: 2, order: "asc" },
    );
    expect(page1.transfers.map((r) => r.idempotencyKey)).toEqual(["t1", "t2"]);
    expect(page1.nextCursor).toBeTypeOf("string");

    // Insert a brand-new earlier record (createdAt 500) and a newer record (createdAt 6000)
    // while paging: keyset cursor must NOT shift or repeat t2!
    await store.put(makeRecord("t0-inserted", { createdAt: 500 }));
    await store.put(makeRecord("t6-inserted", { createdAt: 6_000 }));

    const page2 = await queryTransferStore(
      store,
      {},
      { limit: 2, order: "asc", cursor: page1.nextCursor },
    );
    expect(page2.transfers.map((r) => r.idempotencyKey)).toEqual(["t3", "t4"]);
    expect(page2.nextCursor).toBeTypeOf("string");

    const page3 = await queryTransferStore(
      store,
      {},
      { limit: 2, order: "asc", cursor: page2.nextCursor },
    );
    expect(page3.transfers.map((r) => r.idempotencyKey)).toEqual([
      "t5",
      "t6-inserted",
    ]);
    expect(page3.nextCursor).toBeUndefined();

    // Descending order with tie-breaking at createdAt = 3000 (t4 before t3)
    const desc1 = await queryTransferStore(
      store,
      {},
      { limit: 3, order: "desc" },
    );
    expect(desc1.transfers.map((r) => r.idempotencyKey)).toEqual([
      "t6-inserted",
      "t5",
      "t4",
    ]);
    const desc2 = await queryTransferStore(
      store,
      {},
      { limit: 10, order: "desc", cursor: desc1.nextCursor },
    );
    expect(desc2.transfers.map((r) => r.idempotencyKey)).toEqual([
      "t3",
      "t2",
      "t1",
      "t0-inserted",
    ]);
  });

  it("enforces maximum page size and rejects invalid cursors and ranges", async () => {
    const store = await seededStore();

    await expect(
      queryTransferStore(store, {}, { limit: MAX_TRANSFER_PAGE_LIMIT + 1 }),
    ).rejects.toThrow(RangeError);
    await expect(queryTransferStore(store, {}, { limit: 0 })).rejects.toThrow(
      RangeError,
    );
    await expect(
      queryTransferStore(store, { createdAfter: 5_000, createdBefore: 1_000 }),
    ).rejects.toThrow(RangeError);
    await expect(
      queryTransferStore(store, {}, { cursor: "not-valid-base64-json" }),
    ).rejects.toThrow(RangeError);

    const ascPage = await queryTransferStore(
      store,
      {},
      { limit: 1, order: "asc" },
    );
    await expect(
      queryTransferStore(
        store,
        {},
        { limit: 1, order: "desc", cursor: ascPage.nextCursor },
      ),
    ).rejects.toThrow(RangeError);
  });
});
