import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { build } from "tsup";
import type { Hex } from "viem";
import { afterAll, describe, expect, it } from "vitest";
import {
  runIndexerCursorStoreSuite,
  runTransferStoreSuite,
  runWebhookDeliveryStoreSuite,
  runWebhookEndpointStoreSuite,
} from "../../src/conformance/stores.js";
import {
  FileIndexerCursorStore,
  type IndexerCursor,
} from "../../src/indexer/cursor.js";
import { InvalidIndexerCursorError } from "../../src/indexer/errors.js";
import {
  configureSqlite,
  migrateSqlite,
  SQLITE_SCHEMA_VERSION,
  type SqliteDatabase,
  SqliteIndexerCursorStore,
  SqliteSchemaVersionError,
  SqliteTransferStore,
  SqliteWebhookDeliveryStore,
  SqliteWebhookEndpointStore,
  withSqliteTransaction,
} from "../../src/sqlite/index.js";
import { transferHooks } from "../stores/hooks.js";

type Connection = SqliteDatabase & { close(): void };
type Open = (path: string) => Connection;

// Drivers load through require so a missing one skips instead of failing.
// node:sqlite ships with Node 22 and later; better-sqlite3 is installed only
// in the SQLite CI job, through NODE_PATH, so it stays out of package.json.
const require = createRequire(import.meta.url);
function load<T>(name: string): T | undefined {
  try {
    return require(name) as T;
  } catch {
    return undefined;
  }
}

const nodeSqlite = load<{ DatabaseSync: new (path: string) => Connection }>(
  "node:sqlite",
);
const BetterSqlite = load<new (path: string) => Connection>("better-sqlite3");

const drivers: [string, Open][] = [];
if (nodeSqlite) {
  drivers.push(["node:sqlite", (path) => new nodeSqlite.DatabaseSync(path)]);
}
if (BetterSqlite) {
  drivers.push(["better-sqlite3", (path) => new BetterSqlite(path)]);
}

const directory = await mkdtemp(join(tmpdir(), "parabola-sqlite-"));
const connections: Connection[] = [];
let files = 0;

afterAll(async () => {
  for (const connection of connections) {
    connection.close();
  }
  await rm(directory, { recursive: true, force: true });
});

function fileFor(name: string): string {
  files += 1;
  return join(directory, `${name.replace(/[^a-z0-9]/gi, "_")}-${files}.db`);
}

function connect(open: Open, path: string): Connection {
  const db = open(path);
  connections.push(db);
  configureSqlite(db);
  return db;
}

/** A migrated database on a fresh file. */
function fresh(open: Open, driver: string): Connection {
  const db = connect(open, fileFor(driver));
  migrateSqlite(db);
  return db;
}

const HASH = `0x${"a".repeat(64)}` as Hex;

function cursor(overrides: Partial<IndexerCursor> = {}): IndexerCursor {
  return {
    stream: "arc:mainnet:burns",
    blockNumber: 100n,
    blockHash: HASH,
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

it("loads the SQLite drivers this environment provides", () => {
  // Node 20 has no node:sqlite, so this file only checks the setup there.
  const major = Number(process.versions.node.split(".")[0]);
  expect(drivers.length > 0 || major < 22).toBe(true);

  // CI names the drivers it installed, so a driver that fails to load fails
  // the job instead of skipping its suites.
  const required = (process.env.PARABOLA_SQLITE_DRIVERS ?? "")
    .split(",")
    .filter(Boolean);
  const loaded = drivers.map(([name]) => name);
  expect(required.filter((name) => !loaded.includes(name))).toEqual([]);
});

for (const [driver, open] of drivers) {
  runTransferStoreSuite(
    `SqliteTransferStore (${driver})`,
    () => new SqliteTransferStore(fresh(open, driver)),
    transferHooks,
  );
  runIndexerCursorStoreSuite(
    `SqliteIndexerCursorStore (${driver})`,
    () => new SqliteIndexerCursorStore(fresh(open, driver)),
    transferHooks,
  );
  runWebhookEndpointStoreSuite(
    `SqliteWebhookEndpointStore (${driver})`,
    () => new SqliteWebhookEndpointStore(fresh(open, driver)),
    transferHooks,
  );
  runWebhookDeliveryStoreSuite(
    `SqliteWebhookDeliveryStore (${driver})`,
    () => new SqliteWebhookDeliveryStore(fresh(open, driver)),
    transferHooks,
  );

  describe(`SQLite setup (${driver})`, () => {
    it("migrates once, idempotently, and refuses a newer schema", () => {
      const db = connect(open, fileFor(driver));
      expect(migrateSqlite(db)).toEqual({
        currentVersion: SQLITE_SCHEMA_VERSION,
        applied: true,
      });
      expect(migrateSqlite(db)).toEqual({
        currentVersion: SQLITE_SCHEMA_VERSION,
        applied: false,
      });

      // A second connection to the same file sees the migrated schema.
      const path = fileFor(driver);
      const first = connect(open, path);
      const second = connect(open, path);
      expect(migrateSqlite(first).applied).toBe(true);
      expect(migrateSqlite(second).applied).toBe(false);

      db.prepare(
        "INSERT INTO parabola_schema_migrations (version, applied_at) VALUES (?, ?)",
      ).run(SQLITE_SCHEMA_VERSION + 1, 0);
      expect(() => migrateSqlite(db)).toThrow(SqliteSchemaVersionError);
    });

    it("turns on WAL with a busy timeout", () => {
      const db = connect(open, fileFor(driver));
      const mode = db.prepare("PRAGMA journal_mode").get() as {
        journal_mode: string;
      };
      expect(mode.journal_mode.toLowerCase()).toBe("wal");
      const timeout = db.prepare("PRAGMA busy_timeout").get() as Record<
        string,
        number | bigint
      >;
      expect(Number(Object.values(timeout)[0])).toBe(5_000);

      configureSqlite(db, { busyTimeoutMs: 250 });
      const changed = db.prepare("PRAGMA busy_timeout").get() as Record<
        string,
        number | bigint
      >;
      expect(Number(Object.values(changed)[0])).toBe(250);
      expect(() => configureSqlite(db, { busyTimeoutMs: -1 })).toThrow(
        RangeError,
      );
    });

    it("commits a transaction that returns and rolls back one that throws", async () => {
      const db = fresh(open, driver);
      const endpoints = new SqliteWebhookEndpointStore(db);
      const endpoint = {
        id: "kept",
        url: "https://example.com/kept",
        secret: "whsec_kept",
      };

      expect(
        withSqliteTransaction(db, () => {
          db.prepare(
            "INSERT INTO parabola_webhook_endpoints (id, record) VALUES (?, ?)",
          ).run("kept", JSON.stringify(endpoint));
          return "done";
        }),
      ).toBe("done");
      expect(() =>
        withSqliteTransaction(db, () => {
          db.prepare(
            "INSERT INTO parabola_webhook_endpoints (id, record) VALUES (?, ?)",
          ).run("dropped", JSON.stringify({ ...endpoint, id: "dropped" }));
          throw new Error("abort");
        }),
      ).toThrow("abort");

      expect((await endpoints.list()).map((item) => item.id)).toEqual(["kept"]);
    });

    it("filters list() by metadata, tags and search like the file store", async () => {
      const store = new SqliteTransferStore(fresh(open, driver));
      const base = {
        phase: "planned" as const,
        from: "arc" as const,
        to: "stellar" as const,
        network: "testnet" as const,
        amount: "1",
        recipient: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
        updatedAt: 1,
      };
      await store.create({
        ...base,
        idempotencyKey: "payroll-1",
        createdAt: 1,
        metadata: { team: "payroll" },
        tags: ["monthly"],
      });
      await store.create({
        ...base,
        idempotencyKey: "refund-1",
        createdAt: 2,
        metadata: { team: "support" },
      });

      const keys = async (query: Parameters<typeof store.list>[0]) =>
        (await store.list(query)).map((record) => record.idempotencyKey);
      expect(await keys({ metadata: { team: "payroll" } })).toEqual([
        "payroll-1",
      ]);
      expect(await keys({ tags: ["monthly"] })).toEqual(["payroll-1"]);
      expect(await keys({ search: "REFUND" })).toEqual(["refund-1"]);
      expect(await keys(undefined)).toEqual(["payroll-1", "refund-1"]);
    });

    it("validates lease arguments", async () => {
      const store = new SqliteTransferStore(fresh(open, driver));
      await expect(store.claim("k", "", 1_000)).rejects.toThrow(RangeError);
      await expect(store.claim("k", "a", 0)).rejects.toThrow(RangeError);
      await expect(store.renew("k", "a", 1.5)).rejects.toThrow(RangeError);
      await expect(store.release("k", " ")).rejects.toThrow(RangeError);
    });

    it("shares leases between connections to one file", async () => {
      const path = fileFor(driver);
      let now = 1_000;
      const clock = { now: () => now };
      const one = new SqliteTransferStore(connect(open, path), clock);
      migrateSqlite(connect(open, path));
      const two = new SqliteTransferStore(connect(open, path), clock);

      expect((await one.claim("order-1", "a", 500)).status).toBe("claimed");
      expect((await two.claim("order-1", "b", 500)).status).toBe("busy");
      expect(await two.renew("order-1", "b", 500)).toBe(false);
      now = 1_500;
      expect((await two.claim("order-1", "b", 500)).status).toBe("claimed");
      expect(await one.renew("order-1", "a", 500)).toBe(false);
    });

    it("rejects the cursors the file store rejects, with the same errors", async () => {
      const store = new SqliteIndexerCursorStore(fresh(open, driver));
      const fileDirectory = await mkdtemp(join(tmpdir(), "parabola-cursor-"));
      const file = new FileIndexerCursorStore(fileDirectory);
      try {
        for (const bad of [
          cursor({ stream: " " }),
          cursor({ blockNumber: -1n }),
          cursor({ blockHash: "0x12" as Hex }),
          cursor({ updatedAt: Number.NaN }),
        ]) {
          const fromFile = await thrown(() => file.put(bad));
          const fromSqlite = await thrown(() => store.put(bad));
          expect(fromSqlite).toBeInstanceOf(InvalidIndexerCursorError);
          expect((fromSqlite as Error).message).toBe(
            (fromFile as Error).message,
          );
        }
      } finally {
        await rm(fileDirectory, { recursive: true, force: true });
      }
    });

    it("keeps large block numbers and the block number each write replaced", async () => {
      const store = new SqliteIndexerCursorStore(fresh(open, driver));
      const big = 2n ** 64n + 1n;
      await store.put(cursor({ blockNumber: big }));
      expect((await store.get("arc:mainnet:burns"))?.blockNumber).toBe(big);
      expect(await store.previousBlockNumber("arc:mainnet:burns")).toBe(
        undefined,
      );

      await store.put(cursor({ blockNumber: 90n, updatedAt: 2.5 }));
      expect(await store.get("arc:mainnet:burns")).toEqual(
        cursor({ blockNumber: 90n, updatedAt: 2.5 }),
      );
      expect(await store.previousBlockNumber("arc:mainnet:burns")).toBe(big);
    });

    it("keeps endpoint secrets exactly as they were stored", async () => {
      const store = new SqliteWebhookEndpointStore(fresh(open, driver));
      const endpoint = {
        id: "rotating",
        url: "https://example.com/hooks",
        secret: "whsec_new",
        secrets: [
          {
            id: "k1",
            value: "whsec_old",
            createdAt: 1,
            state: "retiring" as const,
            expiresAt: 9,
          },
        ],
        events: ["transfer.minted"],
        enabled: false,
      };
      await store.create(endpoint);
      expect(await store.get("rotating")).toEqual(endpoint);
    });
  });
}

const childScript = `
const { pathToFileURL } = await import("node:url");
const { DatabaseSync } = await import("node:sqlite");
const { SqliteTransferStore, configureSqlite } = await import(
  pathToFileURL(process.env.PARABOLA_STORE_FILE).href
);
const db = new DatabaseSync(process.env.PARABOLA_DB_FILE);
configureSqlite(db);
const store = new SqliteTransferStore(db);
const owner = process.env.PARABOLA_OWNER;
while (Date.now() < Number(process.env.PARABOLA_START_AT)) {}
const claim = await store.claim("order-1", owner, 60000);
const renewed = await store.renew("order-1", owner, 60000);
db.close();
process.stdout.write(JSON.stringify({ owner, status: claim.status, renewed }));
`;

const itWithNodeSqlite = nodeSqlite ? it : it.skip;

describe("SqliteTransferStore across processes", () => {
  itWithNodeSqlite(
    "gives a lease to exactly one of several processes sharing the file",
    async () => {
      if (!nodeSqlite) {
        return;
      }
      // Children import the real store, bundled to plain JavaScript.
      const bundleDirectory = join(directory, "bundle");
      await build({
        entry: { store: "src/sqlite/index.ts" },
        format: ["esm"],
        outDir: bundleDirectory,
        platform: "node",
        target: "es2022",
        bundle: true,
        dts: false,
        sourcemap: false,
        splitting: false,
        silent: true,
        config: false,
      });
      const storeFile = join(bundleDirectory, "store.js");

      const path = fileFor("processes");
      const parent = connect((file) => new nodeSqlite.DatabaseSync(file), path);
      migrateSqlite(parent);

      const run = promisify(execFile);
      const startAt = Date.now() + 2_000;
      const owners = Array.from({ length: 6 }, (_, i) => `process-${i}`);
      const outputs = await Promise.all(
        owners.map((owner) =>
          run(
            process.execPath,
            ["--no-warnings", "--input-type=module", "-e", childScript],
            {
              env: {
                ...process.env,
                PARABOLA_STORE_FILE: storeFile,
                PARABOLA_DB_FILE: path,
                PARABOLA_OWNER: owner,
                PARABOLA_START_AT: String(startAt),
              },
            },
          ),
        ),
      );
      const results = outputs.map(
        (output) =>
          JSON.parse(output.stdout) as {
            owner: string;
            status: string;
            renewed: boolean;
          },
      );

      const winners = results.filter((result) => result.status === "claimed");
      expect(winners).toHaveLength(1);
      expect(results.filter((result) => result.renewed)).toEqual(winners);

      const store = new SqliteTransferStore(parent);
      expect((await store.claim("order-1", "parent", 1_000)).status).toBe(
        "busy",
      );
      const winner = winners[0]?.owner as string;
      expect((await store.claim("order-1", winner, 1_000)).status).toBe(
        "claimed",
      );
    },
    60_000,
  );
});
