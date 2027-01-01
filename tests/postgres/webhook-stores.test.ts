import { createRequire } from "node:module";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  runWebhookDeliveryStoreSuite,
  runWebhookEndpointStoreSuite,
} from "../../src/conformance/stores.js";
import {
  migratePostgres,
  POSTGRES_SCHEMA_VERSION,
  type PostgresStoreOptions,
  PostgresWebhookDeliveryStore,
  PostgresWebhookEndpointStore,
  type SqlClient,
  type SqlQueryResult,
} from "../../src/postgres/index.js";
import type {
  WebhookDelivery,
  WebhookDeliveryStore,
  WebhookEndpoint,
  WebhookFetch,
} from "../../src/webhooks/contracts.js";
import { WebhookDispatcher } from "../../src/webhooks/dispatcher.js";
import { MemoryWebhookDeliveryStore } from "../../src/webhooks/memory-store.js";
import { transferHooks } from "../stores/hooks.js";

interface DeliveryRow {
  id: string;
  status: string;
  next_attempt_at: number;
  created_at: number;
  updated_at: number;
  lease_owner: string | null;
  lease_expires_at: number | null;
  record: string;
}

function byDueOrder(a: DeliveryRow, b: DeliveryRow): number {
  return (
    a.next_attempt_at - b.next_attempt_at ||
    a.created_at - b.created_at ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/** Understands exactly the SQL that migratePostgres and the webhook stores send. */
class FakeWebhookClient implements SqlClient {
  readonly versions = new Set<number>();
  readonly created: string[] = [];
  readonly endpoints = new Map<string, string>();
  readonly deliveries = new Map<string, DeliveryRow>();

  async query<Row = Record<string, unknown>>(
    text: string,
    params: readonly unknown[] = [],
  ): Promise<SqlQueryResult<Row>> {
    const sql = text.replace(/\s+/g, " ").trim();
    const records = (rows: readonly { record: string }[]) => ({
      rows: rows.map((row) => ({ record: JSON.parse(row.record) }) as Row),
      rowCount: rows.length,
    });
    const limited = <T>(rows: T[], limit: unknown): T[] =>
      limit === null ? rows : rows.slice(0, Number(limit));

    if (sql.startsWith("CREATE TABLE") || sql.startsWith("CREATE INDEX")) {
      if (!sql.includes("parabola_schema_migrations")) {
        this.created.push(sql);
      }
      return { rows: [], rowCount: 0 };
    }
    if (sql.startsWith("SELECT COALESCE(MAX(version), 0)")) {
      const version = Math.max(0, ...this.versions);
      return { rows: [{ version } as Row], rowCount: 1 };
    }
    if (
      sql.startsWith("INSERT") &&
      sql.includes("parabola_schema_migrations")
    ) {
      this.versions.add(Number(params[0]));
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("parabola_webhook_endpoints")) {
      const id = String(params[0]);
      if (sql.startsWith("SELECT") && sql.endsWith("WHERE id = $1")) {
        const record = this.endpoints.get(id);
        return records(record ? [{ record }] : []);
      }
      if (sql.startsWith("SELECT") && sql.endsWith("ORDER BY id ASC")) {
        return records(
          [...this.endpoints.entries()]
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([, record]) => ({ record })),
        );
      }
      if (sql.startsWith("INSERT")) {
        if (sql.endsWith("DO NOTHING") && this.endpoints.has(id)) {
          return { rows: [], rowCount: 0 };
        }
        this.endpoints.set(id, String(params[1]));
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith("DELETE")) {
        return { rows: [], rowCount: this.endpoints.delete(id) ? 1 : 0 };
      }
    }

    if (sql.includes("parabola_webhook_deliveries")) {
      const isDue = (row: DeliveryRow, now: number) =>
        (row.status === "pending" && row.next_attempt_at <= now) ||
        (row.status === "delivering" &&
          row.lease_expires_at !== null &&
          row.lease_expires_at <= now);

      if (sql.startsWith("UPDATE") && sql.includes("FOR UPDATE SKIP LOCKED")) {
        const [now, limit, owner, expiresAt] = params as [
          number,
          number,
          string,
          number,
        ];
        const claimed = limited(
          [...this.deliveries.values()]
            .filter((row) => isDue(row, now))
            .sort(byDueOrder),
          limit,
        );
        for (const row of claimed) {
          row.status = "delivering";
          row.lease_owner = owner;
          row.lease_expires_at = expiresAt;
          row.record = JSON.stringify({
            ...JSON.parse(row.record),
            status: "delivering",
          });
        }
        return records(claimed);
      }
      if (sql.startsWith("SELECT") && sql.endsWith("WHERE id = $1")) {
        const row = this.deliveries.get(String(params[0]));
        return records(row ? [row] : []);
      }
      if (sql.startsWith("SELECT") && sql.includes("WHERE status = 'failed'")) {
        const failed = [...this.deliveries.values()]
          .filter((row) => row.status === "failed")
          .sort(
            (a, b) => a.updated_at - b.updated_at || (a.id < b.id ? -1 : 1),
          );
        return records(limited(failed, params[0]));
      }
      if (
        sql.startsWith("SELECT") &&
        sql.includes("WHERE (status = 'pending'")
      ) {
        const now = Number(params[0]);
        const due = [...this.deliveries.values()]
          .filter((row) => isDue(row, now))
          .sort(byDueOrder);
        return records(limited(due, params[1]));
      }
      if (
        sql.startsWith("SELECT") &&
        sql.includes("ORDER BY next_attempt_at")
      ) {
        return records([...this.deliveries.values()].sort(byDueOrder));
      }
      if (sql.startsWith("INSERT")) {
        const [id, status, next, created, updated, record] = params as [
          string,
          string,
          number,
          number,
          number,
          string,
        ];
        const existing = this.deliveries.get(id);
        if (existing && sql.endsWith("DO NOTHING")) {
          return { rows: [], rowCount: 0 };
        }
        const keepLease = existing !== undefined && status === "delivering";
        this.deliveries.set(id, {
          id,
          status,
          next_attempt_at: next,
          created_at: created,
          updated_at: updated,
          lease_owner: keepLease ? existing.lease_owner : null,
          lease_expires_at: keepLease ? existing.lease_expires_at : null,
          record,
        });
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith("DELETE")) {
        const existed = this.deliveries.delete(String(params[0]));
        return { rows: [], rowCount: existed ? 1 : 0 };
      }
    }

    throw new Error(`Unsupported fake SQL: ${sql}`);
  }
}

const SCHEMA = "parabola_webhook_test";
const databaseUrl = process.env.DATABASE_URL;

function openPool(): SqlClient & { end(): Promise<void> } {
  const require = createRequire(import.meta.url);
  const pg = require("pg") as {
    Pool: new (opts: {
      connectionString: string;
    }) => SqlClient & { end(): Promise<void> };
  };
  return new pg.Pool({ connectionString: databaseUrl as string });
}

const pool = databaseUrl ? openPool() : undefined;
afterAll(async () => {
  await pool?.end();
});

interface Stores {
  client: SqlClient;
  options: PostgresStoreOptions;
  endpoints: PostgresWebhookEndpointStore;
  deliveries: PostgresWebhookDeliveryStore;
}

function stores(client: SqlClient, options: PostgresStoreOptions): Stores {
  return {
    client,
    options,
    endpoints: new PostgresWebhookEndpointStore(client, options),
    deliveries: new PostgresWebhookDeliveryStore(client, options),
  };
}

async function fakeStores(): Promise<Stores> {
  const client = new FakeWebhookClient();
  await migratePostgres(client);
  return stores(client, {});
}

/** A clean schema per test, so this file never touches the transfer suite's tables. */
async function databaseStores(): Promise<Stores> {
  if (!pool) {
    throw new Error("DATABASE_URL is not set");
  }
  await pool.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
  await pool.query(`CREATE SCHEMA "${SCHEMA}"`);
  await migratePostgres(pool, { schema: SCHEMA });
  return stores(pool, { schema: SCHEMA });
}

const targets: [string, () => Promise<Stores>][] = [
  ["fake client", fakeStores],
];
if (pool) {
  targets.push(["PostgreSQL", databaseStores]);
}

const NOW = 1_700_000_000_000;

function endpoint(overrides: Partial<WebhookEndpoint> = {}): WebhookEndpoint {
  return {
    id: "endpoint_1",
    url: "https://example.com/hooks",
    secret: "whsec_test",
    ...overrides,
  };
}

function delivery(
  id: string,
  overrides: Partial<WebhookDelivery> = {},
): WebhookDelivery {
  return {
    id,
    eventId: `evt_${id}`,
    endpointId: "endpoint_1",
    url: "https://example.com/hooks",
    status: "pending",
    attempts: 0,
    maxAttempts: 5,
    nextAttemptAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
    event: {
      id: `evt_${id}`,
      type: "transfer.minted",
      createdAt: NOW,
      data: { idempotencyKey: id },
    },
    ...overrides,
  };
}

const ok = {
  status: 200,
  ok: true,
  headers: { get: () => null },
};

function dispatcher(
  store: WebhookDeliveryStore,
  http: WebhookFetch,
  overrides: Partial<ConstructorParameters<typeof WebhookDispatcher>[0]> = {},
): WebhookDispatcher {
  return new WebhookDispatcher({
    endpoints: [endpoint()],
    store,
    http,
    now: () => NOW,
    baseDelayMs: 100,
    maxDelayMs: 1_000,
    ...overrides,
  });
}

const ids = (items: readonly { id: string }[]) => items.map((item) => item.id);

for (const [label, factory] of targets) {
  runWebhookEndpointStoreSuite(
    `PostgresWebhookEndpointStore (${label})`,
    async () => (await factory()).endpoints,
    transferHooks,
  );
  runWebhookDeliveryStoreSuite(
    `PostgresWebhookDeliveryStore (${label})`,
    async () => (await factory()).deliveries,
    transferHooks,
  );

  describe(`PostgreSQL webhook stores (${label})`, () => {
    it("keeps endpoint secrets exactly as they were stored", async () => {
      const { endpoints } = await factory();
      const rotated = endpoint({
        secrets: [
          { id: "k2", value: "whsec_new", createdAt: 2, state: "active" },
          {
            id: "k1",
            value: "whsec_old",
            createdAt: 1,
            state: "retiring",
            expiresAt: 9,
          },
        ],
      });
      await endpoints.create(rotated);
      expect(await endpoints.get("endpoint_1")).toEqual(rotated);
    });

    it("claims due deliveries once, in due order, and leases them", async () => {
      const { deliveries } = await factory();
      await deliveries.create(delivery("b", { nextAttemptAt: NOW - 1 }));
      await deliveries.create(delivery("a"));
      await deliveries.create(delivery("later", { nextAttemptAt: NOW + 1 }));
      await deliveries.create(delivery("done", { status: "delivered" }));

      const claimed = await deliveries.claimDue(NOW, 10, "one", 1_000);
      expect(ids(claimed)).toEqual(["b", "a"]);
      expect(claimed.every((item) => item.status === "delivering")).toBe(true);
      expect((await deliveries.get("a"))?.status).toBe("delivering");

      expect(await deliveries.claimDue(NOW, 10, "two", 1_000)).toEqual([]);
      expect(await deliveries.listDue(NOW)).toEqual([]);
      expect(ids(await deliveries.claimDue(NOW + 1, 10, "two", 1_000))).toEqual(
        ["later"],
      );
    });

    it("makes a delivery due again when its lease expires", async () => {
      const { deliveries } = await factory();
      await deliveries.create(delivery("a"));
      await deliveries.claimDue(NOW, 10, "one", 1_000);

      expect(await deliveries.listDue(NOW + 999)).toEqual([]);
      expect(ids(await deliveries.listDue(NOW + 1_000))).toEqual(["a"]);
      expect(
        ids(await deliveries.claimDue(NOW + 1_000, 10, "two", 1_000)),
      ).toEqual(["a"]);
    });

    it("ends the lease on put unless the delivery is still delivering", async () => {
      const { deliveries } = await factory();
      await deliveries.create(delivery("a"));
      const [claimed] = await deliveries.claimDue(NOW, 10, "one", 60_000);
      if (!claimed) {
        throw new Error("expected a claim");
      }

      await deliveries.put({ ...claimed, attempts: 1 });
      expect(await deliveries.claimDue(NOW, 10, "two", 60_000)).toEqual([]);

      await deliveries.put({ ...claimed, status: "pending", attempts: 1 });
      expect(ids(await deliveries.claimDue(NOW, 10, "two", 60_000))).toEqual([
        "a",
      ]);
    });

    it("does not treat an unleased delivering record as due", async () => {
      const { deliveries } = await factory();
      await deliveries.create(delivery("a", { status: "delivering" }));
      expect(await deliveries.listDue(NOW + 10_000_000)).toEqual([]);
      expect(await deliveries.claimDue(NOW + 10_000_000, 5, "one", 1)).toEqual(
        [],
      );
    });

    it("validates claimDue arguments", async () => {
      const { deliveries } = await factory();
      await deliveries.create(delivery("a"));
      await expect(deliveries.claimDue(NOW, -1, "one", 1)).rejects.toThrow(
        RangeError,
      );
      await expect(deliveries.claimDue(NOW, 1.5, "one", 1)).rejects.toThrow(
        RangeError,
      );
      await expect(deliveries.claimDue(NOW, 1, " ", 1)).rejects.toThrow(
        RangeError,
      );
      await expect(deliveries.claimDue(NOW, 1, "one", 0)).rejects.toThrow(
        RangeError,
      );
      expect(await deliveries.claimDue(NOW, 0, "one", 1)).toEqual([]);
      await expect(deliveries.listDue(NOW, -1)).rejects.toThrow(RangeError);
      await expect(deliveries.listFailed(0.5)).rejects.toThrow(RangeError);
    });

    it("never attempts a delivery in two dispatchers at once", async () => {
      const shared = await factory();
      const total = 30;
      for (let i = 0; i < total; i += 1) {
        await shared.deliveries.create(
          delivery(`d${String(i).padStart(2, "0")}`, { createdAt: NOW + i }),
        );
      }

      const inFlight = new Set<string>();
      const attempts = new Map<string, number>();
      const winners = new Map<string, string>();
      let overlaps = 0;
      const httpFor =
        (name: string): WebhookFetch =>
        async (_url, request) => {
          const id = request.headers["x-parabola-delivery-id"] as string;
          if (inFlight.has(id)) {
            overlaps += 1;
          }
          inFlight.add(id);
          attempts.set(id, (attempts.get(id) ?? 0) + 1);
          winners.set(id, name);
          await new Promise((resolve) => setTimeout(resolve, 2));
          inFlight.delete(id);
          return ok;
        };

      // Each dispatcher has its own store object, as separate hosts would.
      const dispatchers = ["one", "two", "three"].map((name) =>
        dispatcher(
          new PostgresWebhookDeliveryStore(shared.client, shared.options),
          httpFor(name),
          { batchSize: 4, concurrency: 2, claimOwner: name },
        ),
      );
      await Promise.all(
        dispatchers.map(async (subject) => {
          for (let round = 0; round < 50; round += 1) {
            const result = await subject.dispatchDue(NOW);
            if (result.deliveries.length === 0) {
              return;
            }
          }
        }),
      );

      expect(overlaps).toBe(0);
      expect(attempts.size).toBe(total);
      expect([...attempts.values()].every((count) => count === 1)).toBe(true);
      expect(new Set(winners.values()).size).toBeGreaterThan(1);
      const stored = await shared.deliveries.list();
      expect(stored.every((item) => item.status === "delivered")).toBe(true);
    });

    it("retries a crashed dispatcher's deliveries after the lease expires", async () => {
      const { deliveries } = await factory();
      await deliveries.create(delivery("a"));
      await deliveries.create(delivery("b", { createdAt: NOW + 1 }));

      // The first dispatcher claims both and dies before sending anything.
      expect(ids(await deliveries.claimDue(NOW, 10, "crashed", 1_000))).toEqual(
        ["a", "b"],
      );

      const sent: string[] = [];
      const survivor = dispatcher(
        deliveries,
        async (_url, request) => {
          sent.push(request.headers["x-parabola-delivery-id"] as string);
          return ok;
        },
        { timeoutMs: 500 },
      );

      expect((await survivor.dispatchDue(NOW + 999)).deliveries).toEqual([]);
      const result = await survivor.dispatchDue(NOW + 1_000);
      expect(
        result.deliveries.map((item) => [item.deliveryId, item.status]),
      ).toEqual([
        ["a", "delivered"],
        ["b", "delivered"],
      ]);
      expect(sent).toEqual(["a", "b"]);
      expect((await deliveries.get("a"))?.attempts).toBe(1);
    });

    it("hands throttled claims back instead of holding them", async () => {
      const { deliveries } = await factory();
      await deliveries.create(delivery("a"));
      await deliveries.create(delivery("b", { createdAt: NOW + 1 }));

      const subject = dispatcher(deliveries, async () => ok, {
        perEndpointRateLimit: { maxDeliveries: 1, windowMs: 60_000 },
      });
      const result = await subject.dispatchDue(NOW);
      expect(result.deliveries.map((item) => item.deliveryId)).toEqual(["a"]);

      const throttled = await deliveries.get("b");
      expect(throttled?.status).toBe("pending");
      expect(ids(await deliveries.claimDue(NOW, 10, "other", 1_000))).toEqual([
        "b",
      ]);
    });
  });
}

describe("WebhookDispatcher store selection", () => {
  it("keeps using listDue for stores without claimDue", async () => {
    const store = new MemoryWebhookDeliveryStore();
    expect("claimDue" in store).toBe(false);
    await store.create(delivery("a"));
    const listDue = vi.spyOn(store, "listDue");

    // A long timeout is fine here: the claim lease only applies to claimDue stores.
    const subject = dispatcher(store, async () => ok, { timeoutMs: 600_000 });
    const result = await subject.dispatchDue(NOW);

    expect(listDue).toHaveBeenCalledWith(NOW, 100);
    expect(result.deliveries.map((item) => item.status)).toEqual(["delivered"]);
  });

  it("uses claimDue with the configured owner and lease", async () => {
    const { deliveries } = await fakeStores();
    await deliveries.create(delivery("a"));
    const claimDue = vi.spyOn(deliveries, "claimDue");
    const listDue = vi.spyOn(deliveries, "listDue");

    const subject = dispatcher(deliveries, async () => ok, {
      batchSize: 7,
      claimOwner: "worker-1",
      claimLeaseMs: 20_000,
    });
    await subject.dispatchDue(NOW);

    expect(claimDue).toHaveBeenCalledWith(NOW, 7, "worker-1", 20_000);
    expect(listDue).not.toHaveBeenCalled();
  });

  it("rejects a claim lease that is not longer than the send timeout", async () => {
    const { deliveries } = await fakeStores();
    expect(() =>
      dispatcher(deliveries, async () => ok, { claimLeaseMs: 10_000 }),
    ).toThrow("claimLeaseMs must be greater than timeoutMs");
    expect(() =>
      dispatcher(deliveries, async () => ok, { claimLeaseMs: 1.5 }),
    ).toThrow(RangeError);
    expect(() =>
      dispatcher(deliveries, async () => ok, { claimOwner: " " }),
    ).toThrow("claimOwner must not be empty");
  });
});

describe("migratePostgres webhook tables", () => {
  it("adds the webhook tables to a version 1 database without redoing version 1", async () => {
    const client = new FakeWebhookClient();
    client.versions.add(1);

    expect(await migratePostgres(client)).toEqual({
      currentVersion: POSTGRES_SCHEMA_VERSION,
      applied: true,
    });
    expect(client.created.map((sql) => sql.split(" (")[0])).toEqual([
      'CREATE TABLE IF NOT EXISTS "public"."parabola_webhook_endpoints"',
      'CREATE TABLE IF NOT EXISTS "public"."parabola_webhook_deliveries"',
      'CREATE INDEX IF NOT EXISTS parabola_webhook_deliveries_due_idx ON "public"."parabola_webhook_deliveries"',
      'CREATE INDEX IF NOT EXISTS parabola_webhook_deliveries_status_updated_idx ON "public"."parabola_webhook_deliveries"',
    ]);
    expect(await migratePostgres(client)).toEqual({
      currentVersion: POSTGRES_SCHEMA_VERSION,
      applied: false,
    });
    expect(client.created).toHaveLength(4);
  });

  it("uses configured table names and rejects unsafe ones", async () => {
    const client = new FakeWebhookClient();
    await migratePostgres(client, {
      webhookEndpointTableName: "hook_targets",
      webhookDeliveryTableName: "hook_queue",
    });
    expect(client.created.join("\n")).toContain('"public"."hook_targets"');
    expect(client.created.join("\n")).toContain('"public"."hook_queue"');

    expect(
      () =>
        new PostgresWebhookDeliveryStore(client, {
          webhookDeliveryTableName: "queue; DROP TABLE x",
        }),
    ).toThrow(RangeError);
    expect(
      () =>
        new PostgresWebhookEndpointStore(client, {
          webhookEndpointTableName: "a-b",
        }),
    ).toThrow(RangeError);
  });
});
