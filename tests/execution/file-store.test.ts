import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  TransferRecord,
  TransferRecordChange,
} from "../../src/execution/contracts.js";
import { FileTransferStore } from "../../src/execution/file-store.js";
import { runTransferStoreSuite } from "../../src/conformance/stores.js";
import { transferHooks } from "../stores/hooks.js";

const RECIPIENT = "GCY3PLGZQZWVKQELW7GCHQVLVZGRMGI5R4HODX6QZM7ETJSPHBFVJPY2";

function record(overrides: Partial<TransferRecord> = {}): TransferRecord {
  return {
    schemaVersion: 3,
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

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "parabola-execution-"));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("file transfer store", () => {
  it("returns undefined for an unknown key", async () => {
    const store = new FileTransferStore(directory);

    await expect(store.get("missing")).resolves.toBeUndefined();
  });

  it("creates a record that survives reopening the store", async () => {
    const expected = record();
    const store = new FileTransferStore(directory);

    await expect(store.create(expected)).resolves.toBe(true);
    await expect(
      new FileTransferStore(directory).get("order-1"),
    ).resolves.toEqual(expected);
  });

  it("does not overwrite a record that already exists", async () => {
    const store = new FileTransferStore(directory);
    await store.create(record());

    await expect(
      store.create(record({ amount: "99", phase: "minted" })),
    ).resolves.toBe(false);
    await expect(store.get("order-1")).resolves.toEqual(record());
  });

  it("replaces a record through an atomic temporary file", async () => {
    const store = new FileTransferStore(directory);
    await store.create(record());
    const updated = record({ phase: "minted", amount: "42" });

    await store.put(updated);

    await expect(store.get("order-1")).resolves.toEqual(updated);
    await expect(readdir(directory)).resolves.toEqual([
      `${encodeURIComponent("order-1")}.json`,
    ]);
  });

  it("deletes a record and treats a missing delete as a no-op", async () => {
    const store = new FileTransferStore(directory);
    await store.create(record());

    await store.delete("order-1");

    await expect(store.get("order-1")).resolves.toBeUndefined();
    await expect(store.delete("order-1")).resolves.toBeUndefined();
  });

  it("encodes unsafe keys and creates nested directories", async () => {
    const nested = join(directory, "records", "mainnet");
    const store = new FileTransferStore(nested);
    const expected = record({ idempotencyKey: "../order:1?batch=a/b" });

    await expect(store.create(expected)).resolves.toBe(true);

    await expect(store.get(expected.idempotencyKey)).resolves.toEqual(expected);
    await expect(readdir(nested)).resolves.toHaveLength(1);
  });

  it("lists records across store instances and ignores lease files", async () => {
    const store = new FileTransferStore(directory);
    await store.create(record({ idempotencyKey: "order-2", createdAt: 2 }));
    await store.create(record({ idempotencyKey: "order-1", createdAt: 1 }));
    await store.claim("order-1", "owner-a", 60_000);

    await expect(
      new FileTransferStore(directory).list(),
    ).resolves.toMatchObject([
      { idempotencyKey: "order-1" },
      { idempotencyKey: "order-2" },
    ]);
  });

  it("returns no records when the directory does not exist", async () => {
    const store = new FileTransferStore(join(directory, "missing"));

    await expect(store.list()).resolves.toEqual([]);
  });

  it("allows exactly one concurrent create for the same key", async () => {
    const store = new FileTransferStore(directory);

    const outcomes = await Promise.all([
      store.create(record({ amount: "1" })),
      store.create(record({ amount: "2" })),
    ]);

    expect(outcomes.sort()).toEqual([false, true]);
    const stored = await store.get("order-1");
    expect(["1", "2"]).toContain(stored?.amount);
  });

  it("propagates a malformed record instead of hiding it", async () => {
    const store = new FileTransferStore(directory);
    await store.create(record());
    const path = join(directory, `${encodeURIComponent("order-1")}.json`);
    await writeFile(path, "{", "utf8");

    await expect(store.get("order-1")).rejects.toBeInstanceOf(SyntaxError);
  });

  it("claims a key and blocks another store instance", async () => {
    const store = new FileTransferStore(directory);
    await store.create(record());

    await expect(
      store.claim("order-1", "owner-a", 60_000),
    ).resolves.toMatchObject({
      status: "claimed",
      record: { idempotencyKey: "order-1" },
    });
    await expect(
      new FileTransferStore(directory).claim("order-1", "owner-b", 60_000),
    ).resolves.toMatchObject({ status: "busy" });
  });

  it("renews a lease only for its owner", async () => {
    const store = new FileTransferStore(directory);
    await store.claim("order-1", "owner-a", 60_000);

    await expect(store.renew("order-1", "owner-a", 60_000)).resolves.toBe(true);
    await expect(store.renew("order-1", "owner-b", 60_000)).resolves.toBe(
      false,
    );
  });

  it("releases a lease and allows another owner to claim", async () => {
    const store = new FileTransferStore(directory);
    await store.claim("order-1", "owner-a", 60_000);

    await store.release("order-1", "owner-a");

    await expect(
      store.claim("order-1", "owner-b", 60_000),
    ).resolves.toMatchObject({ status: "claimed" });
  });

  it("reclaims an expired lease", async () => {
    const store = new FileTransferStore(directory);
    await store.claim("order-1", "owner-a", 0);

    await expect(
      store.claim("order-1", "owner-b", 60_000),
    ).resolves.toMatchObject({ status: "claimed" });
    await expect(store.renew("order-1", "owner-a", 60_000)).resolves.toBe(
      false,
    );
  });

  it("serializes concurrent claims across store instances", async () => {
    const first = new FileTransferStore(directory);
    const second = new FileTransferStore(directory);

    const claims = await Promise.all([
      first.claim("order-1", "owner-a", 60_000),
      second.claim("order-1", "owner-b", 60_000),
    ]);

    expect(claims.map((claim) => claim.status).sort()).toEqual([
      "busy",
      "claimed",
    ]);
  });

  it("removes the lease when a record is deleted", async () => {
    const store = new FileTransferStore(directory);
    await store.create(record());
    await store.claim("order-1", "owner-a", 60_000);

    await store.delete("order-1");

    await expect(
      store.claim("order-1", "owner-b", 60_000),
    ).resolves.toMatchObject({
      status: "claimed",
    });
  });

  it("rejects an invalid pollIntervalMs option", () => {
    expect(
      () => new FileTransferStore(directory, { pollIntervalMs: 0 }),
    ).toThrow(RangeError);
    expect(
      () => new FileTransferStore(directory, { pollIntervalMs: 1.5 }),
    ).toThrow(RangeError);
  });

  it("notifies subscribers of local writes and external file modifications", async () => {
    const watcher = new FileTransferStore(directory, { pollIntervalMs: 20 });
    const writer = new FileTransferStore(directory);
    await writer.create(
      record({ idempotencyKey: "preexisting", phase: "planned" }),
    );

    const changes: TransferRecordChange[] = [];
    const unsubscribe = watcher.subscribe((change) => {
      changes.push(change);
    });
    const throwingUnsub = watcher.subscribe(() => {
      throw new Error("boom");
    });

    try {
      await watcher.create(
        record({ idempotencyKey: "local-1", phase: "planned" }),
      );
      await watcher.put(
        record({ idempotencyKey: "local-1", phase: "burning" }),
      );
      await writer.create(
        record({ idempotencyKey: "ext-1", phase: "planned" }),
      );
      await writer.put(
        record({
          idempotencyKey: "preexisting",
          phase: "minted",
          updatedAt: 2,
          mintTxHash: "0xmint",
        }),
      );

      const deadline = Date.now() + 2_000;
      while (changes.length < 4 && Date.now() < deadline) {
        await delay(20);
      }

      expect(changes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            previousPhase: undefined,
            record: expect.objectContaining({
              idempotencyKey: "local-1",
              phase: "planned",
            }),
          }),
          expect.objectContaining({
            previousPhase: "planned",
            record: expect.objectContaining({
              idempotencyKey: "local-1",
              phase: "burning",
            }),
          }),
          expect.objectContaining({
            previousPhase: undefined,
            record: expect.objectContaining({
              idempotencyKey: "ext-1",
              phase: "planned",
            }),
          }),
          expect.objectContaining({
            previousPhase: "planned",
            record: expect.objectContaining({
              idempotencyKey: "preexisting",
              phase: "minted",
            }),
          }),
        ]),
      );
      expect(
        changes.some(
          (entry) =>
            entry.record.idempotencyKey === "preexisting" &&
            entry.record.phase === "planned",
        ),
      ).toBe(false);
    } finally {
      throwingUnsub();
      unsubscribe();
      unsubscribe();
    }
  });

  it("handles subscribing before the directory exists and stops after unsubscribe", async () => {
    const nested = join(directory, "not-yet-created");
    const watcher = new FileTransferStore(nested, { pollIntervalMs: 20 });
    const writer = new FileTransferStore(nested);
    const changes: TransferRecordChange[] = [];
    const unsubscribe = watcher.subscribe((change) => {
      changes.push(change);
    });

    await writer.create(record({ idempotencyKey: "late-1", phase: "planned" }));
    const deadline = Date.now() + 2_000;
    while (changes.length < 1 && Date.now() < deadline) {
      await delay(20);
    }
    expect(changes).toHaveLength(1);

    unsubscribe();
    await writer.put(record({ idempotencyKey: "late-1", phase: "burning" }));
    await delay(60);
    expect(changes).toHaveLength(1);
  });

  it("filters records by metadata, tags, and search", async () => {
    const store = new FileTransferStore(directory);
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
  "FileTransferStore",
  () => new FileTransferStore(directory),
  transferHooks,
);
