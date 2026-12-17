import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import type { TransferRecord } from "../../src/execution/contracts.js";
import {
  assertSqlIdentifier,
  migratePostgres,
  POSTGRES_SCHEMA_VERSION,
  PostgresSchemaVersionError,
  PostgresTransferStore,
  type SqlClient,
  type SqlQueryResult,
} from "../../src/postgres/index.js";

function makeRecord(
  idempotencyKey: string,
  overrides: Partial<TransferRecord> = {},
): TransferRecord {
  return {
    idempotencyKey,
    phase: "burning",
    from: "arc",
    to: "stellar",
    network: "testnet",
    amount: "10.00",
    recipient: "GCY3PLGZQZWVKQELW7GCHQVLVZGRMGI5R4HODX6QZM7ETJSPHBFVJPY2",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

class FakePostgresClient implements SqlClient {
  private readonly migrations = new Set<number>();
  private readonly transfers = new Map<
    string,
    {
      idempotency_key: string;
      phase: string;
      from_chain: string;
      to_chain: string;
      network: string;
      created_at: number;
      updated_at: number;
      record: string;
    }
  >();
  private readonly leases = new Map<
    string,
    { owner: string; expiresAt: number }
  >();
  nowMs = 1_700_000_000_000;

  setSchemaVersion(version: number): void {
    this.migrations.add(version);
  }

  async query<Row = Record<string, unknown>>(
    text: string,
    params: readonly unknown[] = [],
  ): Promise<SqlQueryResult<Row>> {
    const sql = text.replace(/\s+/g, " ").trim();

    if (sql.startsWith("CREATE TABLE") || sql.startsWith("CREATE INDEX")) {
      return { rows: [], rowCount: 0 };
    }

    if (sql.startsWith("SELECT COALESCE(MAX(version), 0)")) {
      const max =
        this.migrations.size === 0 ? 0 : Math.max(...this.migrations.values());
      return { rows: [{ version: max } as Row], rowCount: 1 };
    }

    if (
      sql.includes("parabola_schema_migrations") &&
      sql.startsWith("INSERT")
    ) {
      this.migrations.add(Number(params[0]));
      return { rows: [], rowCount: 1 };
    }

    if (
      sql.startsWith("SELECT record FROM") &&
      sql.includes("WHERE idempotency_key = $1")
    ) {
      const row = this.transfers.get(String(params[0]));
      return row
        ? { rows: [{ record: JSON.parse(row.record) } as Row], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }

    if (
      sql.startsWith("SELECT record FROM") &&
      sql.includes("ORDER BY created_at ASC")
    ) {
      const rows = [...this.transfers.values()]
        .sort(
          (a, b) =>
            a.created_at - b.created_at ||
            a.idempotency_key.localeCompare(b.idempotency_key),
        )
        .map((row) => ({ record: JSON.parse(row.record) }) as Row);
      return { rows, rowCount: rows.length };
    }

    if (sql.startsWith("INSERT INTO") && sql.includes("parabola_transfers")) {
      const key = String(params[0]);
      const entry = {
        idempotency_key: key,
        phase: String(params[1]),
        from_chain: String(params[2]),
        to_chain: String(params[3]),
        network: String(params[4]),
        created_at: Number(params[5]),
        updated_at: Number(params[6]),
        record: String(params[7]),
      };
      if (sql.includes("DO NOTHING")) {
        if (this.transfers.has(key)) {
          return { rows: [], rowCount: 0 };
        }
        this.transfers.set(key, entry);
        return { rows: [], rowCount: 1 };
      }
      this.transfers.set(key, entry);
      return { rows: [], rowCount: 1 };
    }

    if (sql.startsWith("DELETE FROM") && sql.includes("parabola_transfers")) {
      const existed = this.transfers.delete(String(params[0]));
      return { rows: [], rowCount: existed ? 1 : 0 };
    }

    if (
      sql.startsWith("INSERT INTO") &&
      sql.includes("parabola_transfer_leases")
    ) {
      const key = String(params[0]);
      const owner = String(params[1]);
      const leaseMs = Number(params[2]);
      const existing = this.leases.get(key);
      if (
        existing &&
        existing.owner !== owner &&
        existing.expiresAt > this.nowMs
      ) {
        return { rows: [], rowCount: 0 };
      }
      this.leases.set(key, { owner, expiresAt: this.nowMs + leaseMs });
      return { rows: [{ owner } as Row], rowCount: 1 };
    }

    if (sql.startsWith("UPDATE") && sql.includes("parabola_transfer_leases")) {
      const key = String(params[0]);
      const owner = String(params[1]);
      const leaseMs = Number(params[2]);
      const existing = this.leases.get(key);
      if (
        !existing ||
        existing.owner !== owner ||
        existing.expiresAt <= this.nowMs
      ) {
        return { rows: [], rowCount: 0 };
      }
      this.leases.set(key, { owner, expiresAt: this.nowMs + leaseMs });
      return { rows: [], rowCount: 1 };
    }

    if (
      sql.startsWith("DELETE FROM") &&
      sql.includes("parabola_transfer_leases")
    ) {
      const key = String(params[0]);
      if (params.length === 1) {
        const existed = this.leases.delete(key);
        return { rows: [], rowCount: existed ? 1 : 0 };
      }
      const owner = String(params[1]);
      const existing = this.leases.get(key);
      if (existing && existing.owner === owner) {
        this.leases.delete(key);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    throw new Error(`Unsupported fake SQL: ${sql}`);
  }
}

async function createTestClient(): Promise<{
  client: SqlClient;
  fake?: FakePostgresClient;
  cleanup: () => Promise<void>;
}> {
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl) {
    const require = createRequire(import.meta.url);
    const pg = require("pg") as {
      Pool: new (opts: {
        connectionString: string;
      }) => SqlClient & {
        end(): Promise<void>;
      };
    };
    const pool = new pg.Pool({ connectionString: databaseUrl });
    await pool.query(
      'DROP TABLE IF EXISTS "public"."parabola_transfers", "public"."parabola_transfer_leases", "public"."parabola_schema_migrations"',
    );
    return {
      client: pool,
      cleanup: () => pool.end(),
    };
  }

  const fake = new FakePostgresClient();
  return {
    client: fake,
    fake,
    cleanup: async () => undefined,
  };
}

describe("PostgresTransferStore and migrations", () => {
  it("runs migrations idempotently and refuses a newer schema version", async () => {
    const fake = new FakePostgresClient();

    const first = await migratePostgres(fake);
    expect(first).toEqual({
      currentVersion: POSTGRES_SCHEMA_VERSION,
      applied: true,
    });

    const second = await migratePostgres(fake);
    expect(second).toEqual({
      currentVersion: POSTGRES_SCHEMA_VERSION,
      applied: false,
    });

    fake.setSchemaVersion(POSTGRES_SCHEMA_VERSION + 1);
    await expect(migratePostgres(fake)).rejects.toBeInstanceOf(
      PostgresSchemaVersionError,
    );
  });

  it("rejects invalid SQL identifiers and invalid lease parameters", async () => {
    expect(() => assertSqlIdentifier("valid_name_1", "table")).not.toThrow();
    expect(() => assertSqlIdentifier("bad; DROP TABLE x", "table")).toThrow(
      RangeError,
    );

    const store = new PostgresTransferStore(new FakePostgresClient());
    await expect(store.claim("k", "", 1_000)).rejects.toThrow(RangeError);
    await expect(store.claim("k", "w1", 0)).rejects.toThrow(RangeError);
    await expect(store.renew("k", "w1", -5)).rejects.toThrow(RangeError);
    await expect(store.release("k", "")).rejects.toThrow(RangeError);
  });

  it("passes full TransferStore CRUD, lease lifecycle, and database-clock expiry checks", async () => {
    const { client, fake, cleanup } = await createTestClient();
    try {
      await migratePostgres(client);
      const store = new PostgresTransferStore(client);

      const recA = makeRecord("key-a", { createdAt: 1_000, updatedAt: 1_000 });
      const recB = makeRecord("key-b", { createdAt: 2_000, updatedAt: 2_000 });

      expect(await store.create(recB)).toBe(true);
      expect(await store.create(recB)).toBe(false);
      expect(await store.create(recA)).toBe(true);

      expect(await store.get("key-a")).toEqual(recA);
      expect(await store.get("missing")).toBeUndefined();
      expect((await store.list()).map((r) => r.idempotencyKey)).toEqual([
        "key-a",
        "key-b",
      ]);

      await store.put({ ...recA, phase: "minted", updatedAt: 3_000 });
      expect((await store.get("key-a"))?.phase).toBe("minted");

      // Claim, renew, block competing owner, release
      const claimed = await store.claim("key-a", "worker-1", 200);
      expect(claimed.status).toBe("claimed");
      expect(claimed.record?.phase).toBe("minted");

      const blocked = await store.claim("key-a", "worker-2", 200);
      expect(blocked.status).toBe("busy");

      expect(await store.renew("key-a", "worker-1", 200)).toBe(true);
      expect(await store.renew("key-a", "worker-2", 200)).toBe(false);

      // Re-claim by same owner succeeds
      expect((await store.claim("key-a", "worker-1", 100)).status).toBe(
        "claimed",
      );

      // Advance DB clock past expiry (or wait in real PG)
      if (fake) {
        fake.nowMs += 150;
      } else {
        await new Promise((resolve) => setTimeout(resolve, 150));
      }

      expect(await store.renew("key-a", "worker-1", 100)).toBe(false);
      expect((await store.claim("key-a", "worker-2", 1_000)).status).toBe(
        "claimed",
      );

      // Release by non-owner is a no-op; release by owner frees the lease
      await store.release("key-a", "worker-1");
      expect((await store.claim("key-a", "worker-3", 1_000)).status).toBe(
        "busy",
      );
      await store.release("key-a", "worker-2");
      expect((await store.claim("key-a", "worker-3", 1_000)).status).toBe(
        "claimed",
      );

      await store.delete("key-a");
      expect(await store.get("key-a")).toBeUndefined();
    } finally {
      await cleanup();
    }
  });

  it("guarantees exactly one winner under 25 parallel claimers", async () => {
    const { client, cleanup } = await createTestClient();
    try {
      await migratePostgres(client);
      const store = new PostgresTransferStore(client);
      await store.create(makeRecord("contested-key"));

      const claims = await Promise.all(
        Array.from({ length: 25 }, (_, i) =>
          store.claim("contested-key", `worker-${i}`, 10_000),
        ),
      );

      const winners = claims.filter((c) => c.status === "claimed");
      const busy = claims.filter((c) => c.status === "busy");
      expect(winners).toHaveLength(1);
      expect(busy).toHaveLength(24);
    } finally {
      await cleanup();
    }
  });
});
