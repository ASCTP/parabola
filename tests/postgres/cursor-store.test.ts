import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hex } from "viem";
import { afterAll, describe, expect, it } from "vitest";
import { runIndexerCursorStoreSuite } from "../../src/conformance/stores.js";
import {
  FileIndexerCursorStore,
  type IndexerCursor,
} from "../../src/indexer/cursor.js";
import { InvalidIndexerCursorError } from "../../src/indexer/errors.js";
import {
  migratePostgres,
  POSTGRES_SCHEMA_VERSION,
  PostgresIndexerCursorStore,
  type SqlClient,
  type SqlQueryResult,
} from "../../src/postgres/index.js";
import { transferHooks } from "../stores/hooks.js";

interface CursorRow {
  stream: string;
  block_number: string;
  previous_block_number: string | null;
  block_hash: string;
  updated_at: number;
  schema_version: number | null;
}

/** Understands exactly the SQL that migratePostgres and the cursor store send. */
class FakeCursorClient implements SqlClient {
  readonly versions = new Set<number>();
  readonly created: string[] = [];
  readonly rows = new Map<string, CursorRow>();

  async query<Row = Record<string, unknown>>(
    text: string,
    params: readonly unknown[] = [],
  ): Promise<SqlQueryResult<Row>> {
    const sql = text.replace(/\s+/g, " ").trim();
    const empty = { rows: [] as Row[], rowCount: 0 };

    if (sql.startsWith("CREATE TABLE") || sql.startsWith("CREATE INDEX")) {
      if (!sql.includes("parabola_schema_migrations")) {
        this.created.push(sql);
      }
      return empty;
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
    if (sql.startsWith("INSERT") && sql.includes("ON CONFLICT (stream)")) {
      const [stream, blockNumber, blockHash, updatedAt, schemaVersion] =
        params as [string, string, string, number, number | null];
      this.rows.set(stream, {
        stream,
        block_number: blockNumber,
        previous_block_number: this.rows.get(stream)?.block_number ?? null,
        block_hash: blockHash,
        updated_at: updatedAt,
        schema_version: schemaVersion,
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("SELECT stream,") && sql.endsWith("WHERE stream = $1")) {
      const row = this.rows.get(String(params[0]));
      return row
        ? { rows: [{ ...row } as Row], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }
    if (sql.startsWith("DELETE FROM") && sql.endsWith("WHERE stream = $1")) {
      const existed = this.rows.delete(String(params[0]));
      return { rows: [], rowCount: existed ? 1 : 0 };
    }
    throw new Error(`Unsupported fake SQL: ${sql}`);
  }
}

const SCHEMA = "parabola_cursor_test";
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

async function fakeStore(): Promise<PostgresIndexerCursorStore> {
  const client = new FakeCursorClient();
  await migratePostgres(client);
  return new PostgresIndexerCursorStore(client);
}

/** A clean schema per test, so this file never touches the transfer suite's tables. */
async function databaseStore(): Promise<PostgresIndexerCursorStore> {
  if (!pool) {
    throw new Error("DATABASE_URL is not set");
  }
  await pool.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
  await pool.query(`CREATE SCHEMA "${SCHEMA}"`);
  await migratePostgres(pool, { schema: SCHEMA });
  return new PostgresIndexerCursorStore(pool, { schema: SCHEMA });
}

const targets: [string, () => Promise<PostgresIndexerCursorStore>][] = [
  ["fake client", fakeStore],
];
if (pool) {
  targets.push(["PostgreSQL", databaseStore]);
}

const HASH_A = `0x${"a".repeat(64)}` as Hex;
const HASH_B = `0x${"b".repeat(64)}` as Hex;

function cursor(overrides: Partial<IndexerCursor> = {}): IndexerCursor {
  return {
    stream: "arc:mainnet:burns",
    blockNumber: 100n,
    blockHash: HASH_A,
    updatedAt: 1,
    ...overrides,
  };
}

async function thrown(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (err) {
    return err;
  }
  throw new Error("expected a rejection");
}

for (const [label, factory] of targets) {
  runIndexerCursorStoreSuite(
    `PostgresIndexerCursorStore (${label})`,
    factory,
    transferHooks,
  );

  describe(`PostgresIndexerCursorStore (${label})`, () => {
    it("rejects the cursors the file store rejects, with the same errors", async () => {
      const store = await factory();
      const directory = await mkdtemp(join(tmpdir(), "parabola-pg-cursor-"));
      const file = new FileIndexerCursorStore(directory);
      const invalid: IndexerCursor[] = [
        cursor({ stream: "  " }),
        cursor({ blockNumber: -1n }),
        cursor({ blockHash: "0x1234" as Hex }),
        cursor({ blockHash: `0x${"g".repeat(64)}` as Hex }),
        cursor({ blockHash: `0x${"a".repeat(66)}` as Hex }),
        cursor({ updatedAt: -1 }),
        cursor({ updatedAt: Number.NaN }),
        cursor({ updatedAt: Number.POSITIVE_INFINITY }),
      ];
      try {
        for (const bad of invalid) {
          const fromFile = await thrown(() => file.put(bad));
          const fromPostgres = await thrown(() => store.put(bad));
          expect(fromFile).toBeInstanceOf(InvalidIndexerCursorError);
          expect(fromPostgres).toBeInstanceOf(InvalidIndexerCursorError);
          expect((fromPostgres as Error).message).toBe(
            (fromFile as Error).message,
          );
        }
        expect(await store.get("arc:mainnet:burns")).toBe(undefined);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });

    it("keeps block numbers above the safe integer range exactly", async () => {
      const store = await factory();
      for (const blockNumber of [
        BigInt(Number.MAX_SAFE_INTEGER) + 2n,
        2n ** 64n + 1n,
        10n ** 30n + 7n,
      ]) {
        await store.put(cursor({ blockNumber }));
        expect((await store.get("arc:mainnet:burns"))?.blockNumber).toBe(
          blockNumber,
        );
      }
    });

    it("lets a cursor move backward and keeps the block number it replaced", async () => {
      const store = await factory();
      await store.put(cursor({ blockNumber: 200n }));
      expect(await store.previousBlockNumber("arc:mainnet:burns")).toBe(
        undefined,
      );

      await store.put(cursor({ blockNumber: 2n ** 60n, blockHash: HASH_B }));
      expect(await store.previousBlockNumber("arc:mainnet:burns")).toBe(200n);

      // A reorg rewind is a normal write, not an error.
      await store.put(cursor({ blockNumber: 150n, updatedAt: 3 }));
      expect(await store.get("arc:mainnet:burns")).toEqual(
        cursor({ blockNumber: 150n, updatedAt: 3 }),
      );
      expect(await store.previousBlockNumber("arc:mainnet:burns")).toBe(
        2n ** 60n,
      );

      await store.delete("arc:mainnet:burns");
      expect(await store.previousBlockNumber("arc:mainnet:burns")).toBe(
        undefined,
      );
    });

    it("leaves schemaVersion off a cursor written without one", async () => {
      const store = await factory();
      await store.put(cursor({ updatedAt: 1_700_000_000_000.5 }));
      const stored = await store.get("arc:mainnet:burns");
      expect(stored).toEqual(cursor({ updatedAt: 1_700_000_000_000.5 }));
      expect(stored && "schemaVersion" in stored).toBe(false);
    });

    it("keeps streams apart", async () => {
      const store = await factory();
      await store.put(cursor({ stream: "arc:mainnet:burns" }));
      await store.put(cursor({ stream: "stellar:mainnet:mints" }));
      await store.delete("arc:mainnet:burns");
      expect(await store.get("arc:mainnet:burns")).toBe(undefined);
      expect((await store.get("stellar:mainnet:mints"))?.stream).toBe(
        "stellar:mainnet:mints",
      );
    });
  });
}

describe("migratePostgres cursor table", () => {
  it("adds the cursor table to a version 1 database without redoing version 1", async () => {
    const client = new FakeCursorClient();
    client.versions.add(1);

    expect(await migratePostgres(client)).toEqual({
      currentVersion: POSTGRES_SCHEMA_VERSION,
      applied: true,
    });
    expect(client.created).toHaveLength(1);
    expect(client.created[0]).toContain(
      'CREATE TABLE IF NOT EXISTS "public"."parabola_indexer_cursors"',
    );
    expect([...client.versions].sort()).toEqual([1, 2]);

    expect(await migratePostgres(client)).toEqual({
      currentVersion: POSTGRES_SCHEMA_VERSION,
      applied: false,
    });
    expect(client.created).toHaveLength(1);
  });

  it("creates every table on an empty database and records each version", async () => {
    const client = new FakeCursorClient();
    await migratePostgres(client);
    expect([...client.versions].sort()).toEqual([1, 2]);
    expect(
      client.created.filter((sql) => sql.startsWith("CREATE TABLE")),
    ).toHaveLength(3);
  });

  it("uses the configured cursor table and rejects unsafe names", async () => {
    const client = new FakeCursorClient();
    await migratePostgres(client, { cursorTableName: "chain_cursors" });
    expect(client.created.at(-1)).toContain('"public"."chain_cursors"');

    const store = new PostgresIndexerCursorStore(client, {
      cursorTableName: "chain_cursors",
    });
    await store.put(cursor());
    expect((await store.get("arc:mainnet:burns"))?.blockNumber).toBe(100n);

    expect(
      () =>
        new PostgresIndexerCursorStore(client, {
          cursorTableName: "cursors; DROP TABLE x",
        }),
    ).toThrow(RangeError);
  });
});
