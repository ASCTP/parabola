import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type ApiServer, createApiServer } from "../src/api.js";
import {
  API_KEY_SQL_SCHEMA,
  type ApiKeyStore,
  createApiKey,
  FileApiKeyStore,
  MemoryApiKeyStore,
  PARABOLA_OPERATE_SCOPE,
  PARABOLA_READ_SCOPE,
  revokeApiKey,
  rotateApiKey,
  type SqlClient,
  SqlApiKeyStore,
  verifyApiKey,
} from "../src/api-keys.js";
import { CLI_EXIT_CODES, type CliIo, main } from "../src/cli.js";
import { assertApiKeyStoreConforms } from "../src/conformance/api-key-store.js";
import { ConformanceError } from "../src/conformance/chain-adapter.js";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import { MemoryIndexerCursorStore } from "../src/indexer/cursor.js";
import { MemoryMetrics, type SettlementLogger } from "../src/observability.js";

interface SqliteStatement {
  all(...params: unknown[]): Record<string, unknown>[];
}
interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

// Loaded through require because the test bundler does not resolve node:sqlite.
// Node 20 has no node:sqlite, so the SQL cases skip there and run on Node 22.
function loadSqlite(): (new (path: string) => SqliteDatabase) | undefined {
  try {
    return (
      createRequire(import.meta.url)("node:sqlite") as {
        DatabaseSync: new (path: string) => SqliteDatabase;
      }
    ).DatabaseSync;
  } catch {
    return undefined;
  }
}
const DatabaseSync = loadSqlite();
const itWithSqlite = DatabaseSync ? it : it.skip;

/** A real SQL database behind the `SqlClient` the store expects, as `pg` would give it. */
function sqlite(): { client: SqlClient; db: SqliteDatabase } {
  const Database = DatabaseSync as NonNullable<typeof DatabaseSync>;
  const db = new Database(":memory:");
  db.exec(API_KEY_SQL_SCHEMA);
  const client: SqlClient = {
    async query(text, params = []) {
      const rows = db.prepare(text.replace(/\$(\d+)/g, "?$1")).all(...params);
      return { rows };
    },
  };
  return { client, db };
}

const directories: string[] = [];
const servers: ApiServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function tempDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "parabola-keys-"));
  directories.push(directory);
  return directory;
}

describe("ApiKeyStore conformance", () => {
  it("passes for the memory store", async () => {
    await assertApiKeyStoreConforms(new MemoryApiKeyStore());
  });

  it("passes for the file store", async () => {
    const directory = await tempDir();
    await assertApiKeyStoreConforms(
      new FileApiKeyStore(join(directory, "nested", "keys.json")),
    );
  });

  itWithSqlite("passes for the SQL store on SQLite", async () => {
    const { client, db } = sqlite();
    await assertApiKeyStoreConforms(new SqlApiKeyStore(client));
    db.close();
  });

  itWithSqlite(
    "reads BIGINT columns that arrive as strings, as PostgreSQL sends them",
    async () => {
      const { client, db } = sqlite();
      const stringly: SqlClient = {
        async query(text, params) {
          const { rows } = await client.query(text, params);
          return {
            rows: rows.map((row) =>
              Object.fromEntries(
                Object.entries(row).map(([key, value]) => [
                  key,
                  typeof value === "number" ? String(value) : value,
                ]),
              ),
            ),
          };
        },
      };
      await assertApiKeyStoreConforms(new SqlApiKeyStore(stringly));
      db.close();
    },
  );

  it("names the failed check for a broken store", async () => {
    class ForgetfulStore extends MemoryApiKeyStore {
      override async recordUsage(): Promise<void> {}
    }
    const error = await assertApiKeyStoreConforms(new ForgetfulStore()).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(ConformanceError);
    expect((error as ConformanceError).check).toBe("usage");
  });
});

describe("API key lifecycle", () => {
  it("creates a prefixed key that verifies once and stores only a hash", async () => {
    const store = new MemoryApiKeyStore();
    const { key, record } = await createApiKey(store, {
      owner: "billing",
      scopes: [PARABOLA_READ_SCOPE],
    });

    expect(key).toMatch(/^pbk_[0-9a-f]{16}_[A-Za-z0-9_-]{43}$/);
    expect(record).not.toHaveProperty("hash");
    expect(await verifyApiKey(store, key)).toMatchObject({
      ok: true,
      key: { id: record.id, owner: "billing" },
    });
    const secret = key.split("_").slice(2).join("_");
    expect(JSON.stringify(await store.list())).not.toContain(secret);
  });

  it("refuses malformed, unknown, and wrong keys", async () => {
    const store = new MemoryApiKeyStore();
    const { key } = await createApiKey(store, {
      owner: "o",
      scopes: [PARABOLA_READ_SCOPE],
    });
    const wrong = `${key.slice(0, -1)}${key.endsWith("A") ? "B" : "A"}`;
    expect(await verifyApiKey(store, "pbk_nope")).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(
      await verifyApiKey(store, `pbk_${"0".repeat(16)}_${key.slice(-43)}`),
    ).toEqual({ ok: false, reason: "unknown" });
    expect(await verifyApiKey(store, wrong)).toEqual({
      ok: false,
      reason: "mismatch",
    });
  });

  it("expires a key at its expiry time", async () => {
    const store = new MemoryApiKeyStore();
    const { key } = await createApiKey(store, {
      owner: "o",
      scopes: [PARABOLA_READ_SCOPE],
      now: 1_000,
      expiresAt: 2_000,
    });
    expect((await verifyApiKey(store, key, 1_999)).ok).toBe(true);
    expect(await verifyApiKey(store, key, 2_000)).toEqual({
      ok: false,
      reason: "expired",
    });
  });

  it("revokes a key immediately", async () => {
    const store = new MemoryApiKeyStore();
    const { key, record } = await createApiKey(store, {
      owner: "o",
      scopes: [PARABOLA_READ_SCOPE],
    });
    await revokeApiKey(store, record.id, 5_000);
    expect(await verifyApiKey(store, key, 5_000)).toEqual({
      ok: false,
      reason: "revoked",
    });
    expect((await verifyApiKey(store, key, 4_999)).ok).toBe(true);
  });

  it("keeps a revoke made through another store instance when usage is recorded", async () => {
    const directory = await tempDir();
    const file = join(directory, "keys.json");
    const server = new FileApiKeyStore(file);
    const cli = new FileApiKeyStore(file);
    const { key, record } = await createApiKey(server, {
      owner: "o",
      scopes: [PARABOLA_READ_SCOPE],
    });

    await Promise.all([
      ...Array.from({ length: 25 }, (_, index) =>
        server.recordUsage(record.id, "transfers", 1_000 + index),
      ),
      revokeApiKey(cli, record.id, 5_000),
    ]);
    await server.recordUsage(record.id, "transfers", 6_000);

    expect((await cli.get(record.id))?.revokedAt).toBe(5_000);
    expect(await verifyApiKey(cli, key, 6_000)).toEqual({
      ok: false,
      reason: "revoked",
    });
    const [usage] = await cli.usage();
    expect(usage?.count).toBe(26);
  });

  it("keeps the old key working through the rotation overlap", async () => {
    const store = new MemoryApiKeyStore();
    const old = await createApiKey(store, {
      owner: "o",
      scopes: [PARABOLA_OPERATE_SCOPE],
      now: 0,
    });
    const rotated = await rotateApiKey(store, old.record.id, {
      overlapMs: 60_000,
      now: 10_000,
    });

    expect(rotated.record).toMatchObject({
      owner: "o",
      scopes: [PARABOLA_OPERATE_SCOPE],
      rotatedFrom: old.record.id,
    });
    expect(rotated.previous.expiresAt).toBe(70_000);
    expect((await verifyApiKey(store, old.key, 69_999)).ok).toBe(true);
    expect((await verifyApiKey(store, old.key, 70_000)).ok).toBe(false);
    expect((await verifyApiKey(store, rotated.key, 70_000)).ok).toBe(true);
  });

  it("never extends an expiry by rotating, and refuses a revoked key", async () => {
    const store = new MemoryApiKeyStore();
    const soon = await createApiKey(store, {
      owner: "o",
      scopes: [PARABOLA_READ_SCOPE],
      now: 0,
      expiresAt: 20_000,
    });
    const rotated = await rotateApiKey(store, soon.record.id, {
      overlapMs: 60_000,
      now: 10_000,
    });
    expect(rotated.previous.expiresAt).toBe(20_000);
    expect(rotated.record.expiresAt).toBe(20_000);

    await revokeApiKey(store, rotated.record.id, 11_000);
    await expect(
      rotateApiKey(store, rotated.record.id, { now: 12_000 }),
    ).rejects.toThrow("revoked");
  });

  it("validates scopes and owner", async () => {
    const store = new MemoryApiKeyStore();
    await expect(
      createApiKey(store, { owner: "o", scopes: ["parabola:admin"] }),
    ).rejects.toThrow("Unknown scope");
    await expect(
      createApiKey(store, { owner: "o", scopes: [] }),
    ).rejects.toThrow("at least one scope");
    await expect(
      createApiKey(store, { owner: " ", scopes: [PARABOLA_READ_SCOPE] }),
    ).rejects.toThrow("owner");
  });
});

const TOKEN = "static-token-0123456789abcdef0123456789";

async function serve(apiKeys: ApiKeyStore, extra = {}) {
  const logs: string[] = [];
  const logger: SettlementLogger = {
    log: (entry) => {
      logs.push(JSON.stringify(entry));
    },
  };
  const metrics = new MemoryMetrics();
  const requests: string[] = [];
  const api = createApiServer({
    store: new MemoryTransferStore(),
    cursorStore: new MemoryIndexerCursorStore(),
    host: "127.0.0.1",
    port: 0,
    token: TOKEN,
    apiKeys,
    auth: { baseDelayMs: 0 },
    logger,
    metrics,
    onRequest: (event) => {
      requests.push(JSON.stringify(event));
    },
    ...extra,
  });
  servers.push(api);
  const { url } = await api.listen();
  const call = async (
    path: string,
    key: string,
    init: { method?: string; body?: unknown } = {},
  ) => {
    const response = await fetch(`${url}${path}`, {
      method: init.method ?? "GET",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      body: text === "" ? undefined : JSON.parse(text),
    };
  };
  return { call, logs, metrics, requests, url };
}

describe("API keys on the HTTP API", () => {
  it("enforces scopes and keeps accepting the static token", async () => {
    const store = new MemoryApiKeyStore();
    const reader = await createApiKey(store, {
      owner: "dashboard",
      scopes: [PARABOLA_READ_SCOPE],
    });
    const operator = await createApiKey(store, {
      owner: "ops",
      scopes: [PARABOLA_OPERATE_SCOPE],
    });
    const { call } = await serve(store);

    expect((await call("/transfers", reader.key)).status).toBe(200);
    const denied = await call("/nope", reader.key, {
      method: "POST",
      body: {},
    });
    expect(denied.status).toBe(403);
    expect(denied.headers.get("www-authenticate")).toContain(
      'scope="parabola:operate"',
    );
    expect((await call("/keys", reader.key)).status).toBe(403);

    expect((await call("/transfers", operator.key)).status).toBe(200);
    expect(
      (await call("/nope", operator.key, { method: "POST", body: {} })).status,
    ).toBe(404);
    expect((await call("/keys", TOKEN)).status).toBe(200);
  });

  it("refuses revoked and expired keys", async () => {
    const store = new MemoryApiKeyStore();
    const revoked = await createApiKey(store, {
      owner: "o",
      scopes: [PARABOLA_READ_SCOPE],
    });
    await revokeApiKey(store, revoked.record.id);
    const expiring = await createApiKey(store, {
      owner: "o",
      scopes: [PARABOLA_READ_SCOPE],
      expiresAt: Date.now() + 50,
    });
    const { call } = await serve(store);

    expect((await call("/transfers", revoked.key)).status).toBe(401);
    expect((await call("/transfers", expiring.key)).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect((await call("/transfers", expiring.key)).status).toBe(401);
  });

  it("allows a rotate call with no body and no Content-Type, and rejects a malformed id", async () => {
    const store = new MemoryApiKeyStore();
    const { record } = await createApiKey(store, {
      owner: "ops",
      scopes: [PARABOLA_OPERATE_SCOPE],
    });
    const { url } = await serve(store);

    const rotated = await fetch(`${url}/keys/${record.id}/rotate`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(rotated.status).toBe(201);

    const malformed = await fetch(`${url}/keys/%E0%A4%A/revoke`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(malformed.status).toBe(400);
  });

  it("manages keys through /keys and counts usage per route group", async () => {
    const store = new MemoryApiKeyStore();
    const { call, metrics } = await serve(store);

    const created = await call("/keys", TOKEN, {
      method: "POST",
      body: { owner: "partner", scopes: [PARABOLA_READ_SCOPE], name: "acme" },
    });
    expect(created.status).toBe(201);
    expect(created.headers.get("cache-control")).toBe("no-store");
    const { key, record } = created.body as {
      key: string;
      record: { id: string };
    };

    await call("/transfers", key);
    await call("/transfers", key);
    await call("/health", key);
    await call("/simulate", key);

    const usage = (await call("/keys/usage", TOKEN)).body as {
      usage: Array<{ keyId: string; routeGroup: string; count: number }>;
    };
    expect(
      usage.usage
        .filter((entry) => entry.keyId === record.id)
        .map((entry) => [entry.routeGroup, entry.count]),
    ).toEqual([
      ["transfers", 2],
      ["simulate", 1],
    ]);
    const counted: Record<string, number> = {};
    for (const sample of metrics.snapshot()) {
      if (sample.name === "parabola_api_key_requests_total") {
        const group = String(sample.labels?.route_group);
        counted[group] = (counted[group] ?? 0) + sample.value;
      }
    }
    expect(counted).toEqual({ transfers: 2, simulate: 1 });

    const listed = (await call("/keys", TOKEN)).body as {
      keys: Array<Record<string, unknown>>;
    };
    expect(listed.keys[0]).toMatchObject({ id: record.id, name: "acme" });
    expect(listed.keys[0]).not.toHaveProperty("hash");
    expect(listed.keys[0]).not.toHaveProperty("salt");

    const rotated = await call(`/keys/${record.id}/rotate`, TOKEN, {
      method: "POST",
      body: { overlapMs: 0 },
    });
    expect(rotated.status).toBe(201);
    expect((await call("/transfers", key)).status).toBe(401);
    const next = (rotated.body as { key: string }).key;
    expect((await call("/transfers", next)).status).toBe(200);

    const nextId = (rotated.body as { record: { id: string } }).record.id;
    expect(
      (await call(`/keys/${nextId}/revoke`, TOKEN, { method: "POST" })).status,
    ).toBe(200);
    expect((await call("/transfers", next)).status).toBe(401);
    expect(
      (await call("/keys/00000000000000ff/revoke", TOKEN, { method: "POST" }))
        .status,
    ).toBe(404);
    expect(
      (
        await call("/keys", TOKEN, {
          method: "POST",
          body: { owner: "x", scopes: ["root"] },
        })
      ).status,
    ).toBe(400);
  });

  it("never writes a full key to logs, request events, metrics, or stored data", async () => {
    const directory = await tempDir();
    const file = join(directory, "keys.json");
    const sql = DatabaseSync ? sqlite() : undefined;
    const stores: ApiKeyStore[] = [
      new FileApiKeyStore(file),
      new MemoryApiKeyStore(),
      ...(sql ? [new SqlApiKeyStore(sql.client)] : []),
    ];
    for (const store of stores) {
      const { call, logs, metrics, requests } = await serve(store);
      const created = await call("/keys", TOKEN, {
        method: "POST",
        body: { owner: "canary", scopes: [PARABOLA_READ_SCOPE] },
      });
      const canary = (created.body as { key: string }).key;
      const secret = canary.slice(-43);
      await call("/transfers", canary);
      await call("/keys", canary);
      await call("/transfers", `${canary.slice(0, -2)}xx`);
      await call(
        `/keys/${(created.body as { record: { id: string } }).record.id}/rotate`,
        TOKEN,
        { method: "POST", body: {} },
      );

      const stored =
        store instanceof FileApiKeyStore
          ? await readFile(file, "utf8")
          : store instanceof SqlApiKeyStore
            ? JSON.stringify(
                sql?.db.prepare("SELECT * FROM parabola_api_keys").all(),
              ) +
              JSON.stringify(
                sql?.db.prepare("SELECT * FROM parabola_api_key_usage").all(),
              )
            : JSON.stringify([await store.list(), await store.usage()]);
      for (const surface of [
        logs.join("\n"),
        requests.join("\n"),
        JSON.stringify(metrics.snapshot()),
        stored,
      ]) {
        expect(surface).not.toContain(canary);
        expect(surface).not.toContain(secret);
      }
      expect(logs.length).toBeGreaterThan(0);
      expect(requests.length).toBeGreaterThan(0);
    }
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    sql?.db.close();
  });
});

describe("parabola keys", () => {
  async function run(argv: string[], file: string) {
    const stdout: string[] = [];
    const io = {
      stdout: { write: (chunk: string) => stdout.push(String(chunk)) > 0 },
      stderr: { write: () => true },
    } as unknown as CliIo;
    const code = await main(
      [...argv, "--keys-file", file, "--structured-exit-codes"],
      io,
    );
    return { code, stdout: stdout.join("") };
  }

  it("creates, lists, rotates, revokes, and reports usage", async () => {
    const file = join(await tempDir(), "keys.json");
    const created = await run(
      [
        "keys",
        "create",
        "--owner",
        "ci",
        "--scope",
        PARABOLA_READ_SCOPE,
        "--scope",
        PARABOLA_OPERATE_SCOPE,
        "--expires-in",
        "3600",
        "--json",
      ],
      file,
    );
    expect(created.code).toBe(CLI_EXIT_CODES.OK);
    const { key, record } = JSON.parse(created.stdout) as {
      key: string;
      record: { id: string; scopes: string[]; expiresAt: number };
    };
    expect(record.scopes).toEqual([
      PARABOLA_READ_SCOPE,
      PARABOLA_OPERATE_SCOPE,
    ]);
    expect(record.expiresAt).toBeGreaterThan(Date.now());
    expect(await readFile(file, "utf8")).not.toContain(key);

    const rotated = await run(
      ["keys", "rotate", record.id, "--overlap", "60"],
      file,
    );
    expect(rotated.code).toBe(CLI_EXIT_CODES.OK);
    expect(rotated.stdout).toContain("it is not shown again");

    expect((await run(["keys", "revoke", record.id], file)).stdout).toBe(
      `revoked ${record.id}\n`,
    );
    const listed = await run(["keys", "list"], file);
    expect(listed.stdout).toContain(`${record.id}  ci  `);
    expect(listed.stdout).toContain("revoked");
    expect(listed.stdout).toContain("active");

    expect((await run(["keys", "usage"], file)).code).toBe(CLI_EXIT_CODES.OK);
    expect((await run(["keys", "revoke", "0000000000000000"], file)).code).toBe(
      CLI_EXIT_CODES.NOT_FOUND,
    );
    expect((await run(["keys", "rotate"], file)).code).toBe(
      CLI_EXIT_CODES.USAGE,
    );
  });
});
