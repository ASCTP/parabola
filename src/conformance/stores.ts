import type { TransferRecord, TransferStore } from "../execution/contracts.js";
import { CURRENT_SCHEMA_VERSIONS } from "../execution/schema-version.js";
import type { IndexerCursor, IndexerCursorStore } from "../indexer/cursor.js";
import type {
  WebhookEndpoint,
  WebhookEndpointStore,
  WebhookDelivery,
  WebhookDeliveryStore,
} from "../webhooks/contracts.js";

type Factory<T> = () => T | Promise<T>;
export interface StoreSuiteHooks {
  describe(name: string, register: () => void): void;
  it(name: string, run: () => Promise<void>): void;
  expect(value: unknown): {
    toEqual(expected: unknown): void;
    toMatchObject(expected: unknown): void;
    toBe(expected: unknown): void;
    not: { toBe(expected: unknown): void };
  };
}

const RECIPIENT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

function record(overrides: Partial<TransferRecord> = {}): TransferRecord {
  return {
    schemaVersion: CURRENT_SCHEMA_VERSIONS.transfer,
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

export function runTransferStoreSuite(
  name: string,
  factory: Factory<TransferStore>,
  {
    describe,
    it,
    expect,
    advanceTime,
  }: StoreSuiteHooks & { advanceTime(ms: number): void },
) {
  describe(name, () => {
    it("creates once and preserves the original on duplicate", async () => {
      const store = await factory();
      expect(await store.get("order-1")).toBe(undefined);
      expect(await store.create(record())).toBe(true);
      expect(
        await store.create(record({ amount: "99", phase: "minted" })),
      ).toBe(false);
      expect(await store.get("order-1")).toEqual(record());
    });

    it("allows one concurrent create", async () => {
      const store = await factory();
      const results = await Promise.all(
        Array.from({ length: 8 }, () => store.create(record())),
      );
      expect(results.filter(Boolean).length).toBe(1);
    });

    it("replaces a record and ignores missing deletes", async () => {
      const store = await factory();
      await store.create(record());
      const updated = record({ amount: "42", phase: "minted" });
      await store.put(updated);
      expect(await store.delete("missing")).toBe(undefined);
      expect(await store.get("order-1")).toEqual(updated);
    });

    it("lists records in creation order", async () => {
      const store = await factory();
      const later = record({ idempotencyKey: "order-0", createdAt: 2 });
      await store.create(later);
      await store.create(record());
      expect(await store.list()).toEqual([record(), later]);
    });

    it("round trips unusual keys and large results", async () => {
      const store = await factory();
      const item = record({
        idempotencyKey: "invoice/東京 %?#:42",
        phase: "minted",
        result: {
          status: "success",
          transferMode: "standard",
          burnTxHash: "burn",
          attestationHash: "a".repeat(128 * 1024),
          mintTxHash: "mint",
          fee: "1",
          durationMs: 42,
        },
      });
      expect(await store.create(item)).toBe(true);
      expect(await store.get(item.idempotencyKey)).toEqual(item);
    });

    it("blocks a second owner and returns the record", async () => {
      const store = await factory();
      await store.create(record());
      expect(await store.claim("order-1", "a", 60_000)).toMatchObject({
        status: "claimed",
        record: record(),
      });
      expect(await store.claim("order-1", "b", 60_000)).toEqual({
        status: "busy",
        record: record(),
      });
    });

    it("allows exactly one concurrent claimant", async () => {
      const store = await factory();
      const claims = await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          store.claim("order-1", String(i), 60_000),
        ),
      );
      expect(claims.map((c) => c.status).sort()).toEqual([
        ...Array(11).fill("busy"),
        "claimed",
      ]);
    });

    it("renews only for the owner and expires at the extended deadline", async () => {
      const store = await factory();
      advanceTime(0);
      await store.claim("order-1", "a", 1_000);
      advanceTime(500);
      expect(await store.renew("order-1", "a", 1_000)).toBe(true);
      expect(await store.renew("order-1", "b", 2_000)).toBe(false);
      advanceTime(999);
      expect((await store.claim("order-1", "b", 1_000)).status).toBe("busy");
      advanceTime(1);
      expect(await store.renew("order-1", "a", 1_000)).toBe(false);
      expect((await store.claim("order-1", "b", 1_000)).status).toBe("claimed");
      expect(await store.renew("order-1", "a", 1_000)).toBe(false);
    });

    it("only lets the owner release", async () => {
      const store = await factory();
      await store.claim("order-1", "a", 60_000);
      await store.release("order-1", "b");
      expect((await store.claim("order-1", "b", 60_000)).status).toBe("busy");
      await store.release("order-1", "a");
      expect((await store.claim("order-1", "b", 60_000)).status).toBe(
        "claimed",
      );
    });

    it("deletes the record and its lease", async () => {
      const store = await factory();
      await store.create(record());
      await store.claim("order-1", "a", 60_000);
      await store.delete("order-1");
      expect(await store.get("order-1")).toBe(undefined);
      expect(await store.claim("order-1", "b", 60_000)).toMatchObject({
        status: "claimed",
      });
    });
  });
}

function cursor(overrides: Partial<IndexerCursor> = {}): IndexerCursor {
  return {
    schemaVersion: CURRENT_SCHEMA_VERSIONS.cursor,
    stream: "arc:mainnet:burns",
    blockNumber: 100n,
    blockHash: `0x${"a".repeat(64)}`,
    updatedAt: 1,
    ...overrides,
  };
}

export function runIndexerCursorStoreSuite(
  name: string,
  factory: Factory<IndexerCursorStore>,
  { describe, it, expect }: StoreSuiteHooks,
) {
  describe(name, () => {
    it("stores and retrieves a cursor", async () => {
      const store = await factory();
      await store.put(cursor());

      expect(await store.get("arc:mainnet:burns")).toEqual(cursor());
    });

    it("overwrites and deletes cursors", async () => {
      const store = await factory();
      await store.put(cursor());
      await store.put(
        cursor({
          blockNumber: 200n,
          blockHash: `0x${"b".repeat(64)}`,
          updatedAt: 2,
        }),
      );

      expect(await store.get("arc:mainnet:burns")).toEqual(
        cursor({
          updatedAt: 2,
          blockNumber: 200n,
          blockHash: `0x${"b".repeat(64)}`,
        }),
      );

      await store.delete("arc:mainnet:burns");
      expect(await store.get("arc:mainnet:burns")).toBe(undefined);
    });

    it("returns undefined for an unknown stream", async () => {
      const store = await factory();
      expect(await store.get("missing")).toBe(undefined);
    });
  });
}

function endpoint(
  id: string,
  overrides: Partial<WebhookEndpoint> = {},
): WebhookEndpoint {
  return {
    schemaVersion: CURRENT_SCHEMA_VERSIONS.webhookEndpoint,
    id,
    url: `https://example.com/${id}`,
    secret: `secret_${id}`,
    events: ["transfer.minted"],
    ...overrides,
  };
}

export function runWebhookEndpointStoreSuite(
  name: string,
  factory: Factory<WebhookEndpointStore>,
  { describe, it, expect }: StoreSuiteHooks,
) {
  describe(name, () => {
    it("creates, reads, updates, and deletes an endpoint", async () => {
      const store = await factory();
      const record = endpoint("orders");

      expect(await store.create(record)).toBe(true);
      expect(await store.create(record)).toBe(false);

      const stored = await store.get("orders");
      expect(stored).toEqual(record);
      expect(stored).not.toBe(record);

      await store.put(endpoint("orders", { enabled: false }));
      expect((await store.get("orders"))?.enabled).toBe(false);

      await store.delete("orders");
      expect(await store.get("orders")).toBe(undefined);
    });

    it("lists endpoints by id", async () => {
      const store = await factory();
      await store.create(endpoint("b"));
      await store.create(endpoint("a"));

      expect((await store.list()).map((item) => item.id)).toEqual(["a", "b"]);
    });
  });
}

function delivery(
  id: string,
  overrides: Partial<WebhookDelivery> = {},
): WebhookDelivery {
  return {
    schemaVersion: CURRENT_SCHEMA_VERSIONS.webhookDelivery,
    id,
    eventId: `evt_${id}`,
    endpointId: "endpoint_1",
    url: "https://example.com/hooks",
    status: "pending",
    attempts: 0,
    maxAttempts: 5,
    nextAttemptAt: 1_000,
    createdAt: 1_000,
    updatedAt: 1_000,
    event: {
      id: `evt_${id}`,
      type: "transfer.minted",
      createdAt: 1_000,
      data: { idempotencyKey: id },
    },
    ...overrides,
  };
}

export function runWebhookDeliveryStoreSuite(
  name: string,
  factory: Factory<WebhookDeliveryStore>,
  { describe, it, expect }: StoreSuiteHooks,
) {
  describe(name, () => {
    it("creates, reads, updates, and deletes a delivery", async () => {
      const store = await factory();
      const record = delivery("delivery_1");

      expect(await store.create(record)).toBe(true);
      expect(await store.create(record)).toBe(false);

      const stored = await store.get("delivery_1");
      expect(stored).toEqual(record);
      expect(stored).not.toBe(record);

      await store.put({
        ...record,
        status: "delivered",
        attempts: 1,
        updatedAt: 2_000,
      });
      expect((await store.get("delivery_1"))?.status).toBe("delivered");

      await store.delete("delivery_1");
      expect(await store.get("delivery_1")).toBe(undefined);
    });

    it("lists deliveries in due order", async () => {
      const store = await factory();
      await store.create(delivery("b", { nextAttemptAt: 2_000 }));
      await store.create(delivery("a", { nextAttemptAt: 1_000 }));
      await store.create(delivery("c", { nextAttemptAt: 1_000 }));

      expect((await store.list()).map((item) => item.id)).toEqual([
        "a",
        "c",
        "b",
      ]);
    });

    it("lists only pending deliveries that are due", async () => {
      const store = await factory();
      await store.create(delivery("due", { nextAttemptAt: 1_000 }));
      await store.create(delivery("future", { nextAttemptAt: 3_000 }));
      await store.create(
        delivery("delivered", {
          status: "delivered",
          nextAttemptAt: 1_000,
        }),
      );

      expect((await store.listDue(2_000)).map((item) => item.id)).toEqual([
        "due",
      ]);
      expect(await store.listDue(2_000, 0)).toEqual([]);
    });

    it("lists failed deliveries in update order", async () => {
      const store = await factory();
      await store.create(
        delivery("later", {
          status: "failed",
          updatedAt: 2_000,
        }),
      );
      await store.create(
        delivery("earlier", {
          status: "failed",
          updatedAt: 1_000,
        }),
      );
      await store.create(delivery("pending"));

      expect((await store.listFailed()).map((item) => item.id)).toEqual([
        "earlier",
        "later",
      ]);
      expect((await store.listFailed(1)).map((item) => item.id)).toEqual([
        "earlier",
      ]);
    });
  });
}
