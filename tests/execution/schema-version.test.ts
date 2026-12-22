import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hex } from "viem";
import { afterEach, describe, expect, it } from "vitest";
import { main, type CliIo } from "../../src/cli.js";
import type { TransferRecord } from "../../src/execution/contracts.js";
import { FileTransferStore } from "../../src/execution/file-store.js";
import {
  CURRENT_SCHEMA_VERSIONS,
  InvalidSchemaVersionError,
  migrateFileStoreDirectory,
  PACKAGE_VERSION,
  SchemaMigrationRegistry,
  UnsupportedSchemaVersionError,
} from "../../src/execution/schema-version.js";
import { FileIndexerCursorStore } from "../../src/indexer/cursor.js";
import { MemoryTransferStore } from "../../src/execution/memory-store.js";
import { createStoreServer, type StoreServer } from "../../src/store-server.js";
import { FileWebhookEndpointStore } from "../../src/webhooks/endpoint-file-store.js";
import { FileWebhookDeliveryStore } from "../../src/webhooks/file-store.js";

const RECIPIENT = "GCY3PLGZQZWVKQELW7GCHQVLVZGRMGI5R4HODX6QZM7ETJSPHBFVJPY2";
const HASH = `0x${"a".repeat(64)}` as Hex;

const tempDirs: string[] = [];
const servers: StoreServer[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function captureIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      stdout: {
        write(chunk: string) {
          stdout.push(String(chunk));
          return true;
        },
      },
      stderr: {
        write(chunk: string) {
          stderr.push(String(chunk));
          return true;
        },
      },
    },
    stdout,
    stderr,
  };
}

// Historical TransferRecord fixtures representing every persisted shape since v0.2.0
const HISTORICAL_TRANSFER_FIXTURES: Array<{
  release: string;
  raw: Record<string, unknown>;
}> = [
  {
    // v0.2.0 minimal planned record (no sourceAddress, transferMode, fee, hashes, or schemaVersion)
    release: "0.2.0",
    raw: {
      idempotencyKey: "hist-0-2-0",
      phase: "planned",
      from: "arc",
      to: "stellar",
      network: "testnet",
      amount: "10",
      recipient: RECIPIENT,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    },
  },
  {
    // v0.3.0 record with burn & attestation hashes, no schemaVersion
    release: "0.3.0",
    raw: {
      idempotencyKey: "hist-0-3-0",
      phase: "attested",
      from: "arc",
      to: "stellar",
      network: "mainnet",
      amount: "25.5",
      recipient: RECIPIENT,
      burnTxHash: HASH,
      attestationHash: `0x${"b".repeat(64)}`,
      createdAt: 1_710_000_000_000,
      updatedAt: 1_710_000_001_000,
    },
  },
  {
    // v0.4.0 record with sourceAddress, transferMode, fee, mintTxHash, no schemaVersion
    release: "0.4.0",
    raw: {
      idempotencyKey: "hist-0-4-0",
      phase: "minted",
      from: "arc",
      to: "stellar",
      network: "mainnet",
      amount: "100",
      recipient: RECIPIENT,
      sourceAddress: "0x1111111111111111111111111111111111111111",
      transferMode: "fast",
      fee: "0.05",
      burnTxHash: HASH,
      mintTxHash: `0x${"c".repeat(64)}`,
      createdAt: 1_720_000_000_000,
      updatedAt: 1_720_000_005_000,
    },
  },
  {
    // v0.5.0 record with explicit schemaVersion: 1
    release: "0.5.0",
    raw: {
      schemaVersion: 1,
      idempotencyKey: "hist-0-5-0",
      phase: "failed",
      from: "stellar",
      to: "arc",
      network: "testnet",
      amount: "5",
      recipient: "0x2222222222222222222222222222222222222222",
      error: "timeout",
      createdAt: 1_730_000_000_000,
      updatedAt: 1_730_000_002_000,
    },
  },
];

describe("versioned record schemas and migrations", () => {
  it("reads and lazily stamps historical TransferRecord fixtures from 0.2.0 through 0.5.0", async () => {
    const dir = await makeTempDir("parabola-hist-");
    for (const fixture of HISTORICAL_TRANSFER_FIXTURES) {
      const file = join(
        dir,
        `${encodeURIComponent(fixture.raw.idempotencyKey as string)}.json`,
      );
      await writeFile(file, JSON.stringify(fixture.raw, null, 2), "utf8");
    }

    const store = new FileTransferStore(dir);
    for (const fixture of HISTORICAL_TRANSFER_FIXTURES) {
      const key = fixture.raw.idempotencyKey as string;
      const loaded = await store.get(key);
      expect(loaded).toMatchObject({
        ...fixture.raw,
        schemaVersion: CURRENT_SCHEMA_VERSIONS.transfer,
      });

      // Verify lazy write-back stamped the current schemaVersion onto disk
      const onDisk = JSON.parse(
        await readFile(join(dir, `${encodeURIComponent(key)}.json`), "utf8"),
      ) as Record<string, unknown>;
      expect(onDisk.schemaVersion).toBe(CURRENT_SCHEMA_VERSIONS.transfer);
    }
  });

  it("lazily upgrades historical IndexerCursor, WebhookEndpoint, and WebhookDelivery records", async () => {
    const cursorDir = await makeTempDir("parabola-cursor-v-");
    await writeFile(
      join(cursorDir, `${encodeURIComponent("arc:mainnet:burns")}.cursor.json`),
      JSON.stringify({
        stream: "arc:mainnet:burns",
        blockNumber: "42",
        blockHash: HASH,
        updatedAt: 1000,
      }),
      "utf8",
    );
    const cursorStore = new FileIndexerCursorStore(cursorDir);
    const cursor = await cursorStore.get("arc:mainnet:burns");
    expect(cursor?.schemaVersion).toBe(1);
    const cursorOnDisk = JSON.parse(
      await readFile(
        join(
          cursorDir,
          `${encodeURIComponent("arc:mainnet:burns")}.cursor.json`,
        ),
        "utf8",
      ),
    ) as Record<string, unknown>;
    expect(cursorOnDisk.schemaVersion).toBe(1);

    const endpointDir = await makeTempDir("parabola-ep-v-");
    await writeFile(
      join(endpointDir, "orders.json"),
      JSON.stringify({
        id: "orders",
        url: "https://example.com/hook",
        secret: "whsec_1",
      }),
      "utf8",
    );
    const endpointStore = new FileWebhookEndpointStore(endpointDir);
    expect((await endpointStore.get("orders"))?.schemaVersion).toBe(1);

    const deliveryDir = await makeTempDir("parabola-del-v-");
    await writeFile(
      join(deliveryDir, "del-1.json"),
      JSON.stringify({
        id: "del-1",
        eventId: "evt-1",
        endpointId: "orders",
        url: "https://example.com/hook",
        status: "pending",
        attempts: 0,
        maxAttempts: 3,
        nextAttemptAt: 1000,
        createdAt: 1000,
        updatedAt: 1000,
        event: {
          id: "evt-1",
          type: "transfer.minted",
          createdAt: 1000,
          data: {},
        },
      }),
      "utf8",
    );
    const deliveryStore = new FileWebhookDeliveryStore(deliveryDir);
    expect((await deliveryStore.get("del-1"))?.schemaVersion).toBe(1);
  });

  it("applies ordered multi-step upgrades in SchemaMigrationRegistry", async () => {
    const registry = new SchemaMigrationRegistry<
      TransferRecord & { note?: string; revision?: number }
    >({
      kind: "transfer",
      currentVersion: 3,
      migrations: [
        {
          fromVersion: 1,
          toVersion: 2,
          migrate: (raw) => ({ ...raw, note: "upgraded-v2" }),
        },
        {
          fromVersion: 2,
          toVersion: 3,
          migrate: (raw) => ({ ...raw, revision: 3 }),
        },
      ],
    });

    const firstFixture = HISTORICAL_TRANSFER_FIXTURES[0];
    if (!firstFixture) {
      throw new Error("Expected at least one fixture");
    }
    const upgraded = registry.upgrade(firstFixture.raw);
    expect(upgraded.migrated).toBe(true);
    expect(upgraded.originalVersion).toBe(1);
    expect(upgraded.targetVersion).toBe(3);
    expect(upgraded.record).toMatchObject({
      schemaVersion: 3,
      note: "upgraded-v2",
      revision: 3,
    });
  });

  it("rejects newer schemaVersion records with UnsupportedSchemaVersionError and never rewrites them", async () => {
    const dir = await makeTempDir("parabola-future-");
    const filePath = join(dir, "future-1.json");
    const futurePayload = JSON.stringify(
      {
        schemaVersion: 99,
        idempotencyKey: "future-1",
        phase: "planned",
        from: "arc",
        to: "stellar",
        network: "mainnet",
        amount: "10",
        recipient: RECIPIENT,
        createdAt: 1,
        updatedAt: 1,
        futureField: "keep-intact",
      },
      null,
      2,
    );
    await writeFile(filePath, futurePayload, "utf8");

    const store = new FileTransferStore(dir);
    await expect(store.get("future-1")).rejects.toThrow(
      UnsupportedSchemaVersionError,
    );
    try {
      await store.get("future-1");
    } catch (err) {
      expect(err).toBeInstanceOf(UnsupportedSchemaVersionError);
      const typed = err as UnsupportedSchemaVersionError;
      expect(typed.foundVersion).toBe(99);
      expect(typed.maxSupportedVersion).toBe(CURRENT_SCHEMA_VERSIONS.transfer);
      expect(typed.packageVersion).toBe(PACKAGE_VERSION);
      expect(typed.message).toContain("99");
      expect(typed.message).toContain(PACKAGE_VERSION);
    }

    // File on disk MUST remain byte-for-byte untouched
    expect(await readFile(filePath, "utf8")).toBe(futurePayload);

    // migrateFileStoreDirectory also rejects without rewriting
    await expect(
      migrateFileStoreDirectory({ directory: dir, kind: "transfer" }),
    ).rejects.toThrow(UnsupportedSchemaVersionError);
    expect(await readFile(filePath, "utf8")).toBe(futurePayload);
  });

  it("rejects invalid non-integer schemaVersion values", () => {
    const registry = new SchemaMigrationRegistry({
      kind: "transfer",
      currentVersion: 1,
    });
    expect(() => registry.upgrade({ schemaVersion: 0 })).toThrow(
      InvalidSchemaVersionError,
    );
    expect(() => registry.upgrade({ schemaVersion: "1" })).toThrow(
      InvalidSchemaVersionError,
    );
  });

  it("rejects newer schemaVersion HTTP payloads in store-server with 422", async () => {
    const server = createStoreServer({
      transferStore: new MemoryTransferStore(),
      port: 0,
    });
    servers.push(server);
    const addr = await server.listen();

    const response = await fetch(`${addr.url}/transfers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        schemaVersion: 7,
        idempotencyKey: "http-future",
        phase: "planned",
        from: "arc",
        to: "stellar",
        network: "mainnet",
        amount: "10",
        recipient: RECIPIENT,
        createdAt: 1,
        updatedAt: 1,
      }),
    });
    expect(response.status).toBe(422);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain("schemaVersion 7");
    expect(body.error).toContain(PACKAGE_VERSION);
  });

  it("parabola store migrate is idempotent and leaves a backup copy", async () => {
    const storeDir = await makeTempDir("parabola-cli-mig-");
    const cursorDir = await makeTempDir("parabola-cli-cur-");
    const backupDir = await makeTempDir("parabola-cli-bak-");

    const legacyFixture = HISTORICAL_TRANSFER_FIXTURES[0];
    if (!legacyFixture) {
      throw new Error("Expected at least one fixture");
    }
    await writeFile(
      join(storeDir, "legacy-1.json"),
      JSON.stringify(legacyFixture.raw, null, 2),
      "utf8",
    );
    await writeFile(
      join(cursorDir, `${encodeURIComponent("arc:mainnet:burns")}.cursor.json`),
      JSON.stringify({
        stream: "arc:mainnet:burns",
        blockNumber: "10",
        blockHash: HASH,
        updatedAt: 100,
      }),
      "utf8",
    );

    // First run migrates both directories and writes backups
    const first = captureIo();
    await expect(
      main(
        [
          "store",
          "migrate",
          "--store-dir",
          storeDir,
          "--cursor-dir",
          cursorDir,
          "--backup-dir",
          backupDir,
          "--json",
        ],
        first.io,
      ),
    ).resolves.toBe(0);

    const firstOut = JSON.parse(first.stdout.join("")) as {
      results: Array<{
        kind: string;
        migratedFiles: number;
        alreadyCurrentFiles: number;
        backupDir?: string;
      }>;
    };
    expect(firstOut.results).toHaveLength(2);
    expect(firstOut.results[0]).toMatchObject({
      kind: "transfer",
      migratedFiles: 1,
      alreadyCurrentFiles: 0,
    });
    expect(firstOut.results[1]).toMatchObject({
      kind: "cursor",
      migratedFiles: 1,
      alreadyCurrentFiles: 0,
    });

    // Backup copy contains original unversioned record
    const transferBackups = await readdir(join(backupDir, "transfer"));
    expect(transferBackups).toEqual(["legacy-1.json"]);
    const backedUp = JSON.parse(
      await readFile(join(backupDir, "transfer", "legacy-1.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(backedUp.schemaVersion).toBeUndefined();

    // Migrated file on disk now has the current schemaVersion
    const migrated = JSON.parse(
      await readFile(join(storeDir, "legacy-1.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(migrated.schemaVersion).toBe(CURRENT_SCHEMA_VERSIONS.transfer);

    // Second run is completely idempotent (0 migrated, 1 already current)
    const second = captureIo();
    await expect(
      main(
        [
          "store",
          "migrate",
          "--store-dir",
          storeDir,
          "--cursor-dir",
          cursorDir,
          "--backup-dir",
          backupDir,
          "--json",
        ],
        second.io,
      ),
    ).resolves.toBe(0);

    const secondOut = JSON.parse(second.stdout.join("")) as {
      results: Array<{
        kind: string;
        migratedFiles: number;
        alreadyCurrentFiles: number;
      }>;
    };
    expect(secondOut.results[0]).toMatchObject({
      kind: "transfer",
      migratedFiles: 0,
      alreadyCurrentFiles: 1,
    });
    expect(secondOut.results[1]).toMatchObject({
      kind: "cursor",
      migratedFiles: 0,
      alreadyCurrentFiles: 1,
    });
  });
});
