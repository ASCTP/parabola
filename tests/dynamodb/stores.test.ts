import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hex } from "viem";
import { describe, expect, it } from "vitest";
import {
  runIndexerCursorStoreSuite,
  runTransferStoreSuite,
} from "../../src/conformance/stores.js";
import {
  DEFAULT_DYNAMO_INDEX_NAME,
  type DynamoClient,
  DynamoIndexerCursorStore,
  type DynamoStoreOptions,
  DynamoTransferStore,
  DynamoVersionConflictError,
  dynamoClientFromDocumentClient,
  dynamoTableDefinition,
} from "../../src/dynamodb/index.js";
import type { TransferRecord } from "../../src/execution/contracts.js";
import {
  FileIndexerCursorStore,
  type IndexerCursor,
} from "../../src/indexer/cursor.js";
import { InvalidIndexerCursorError } from "../../src/indexer/errors.js";
import { transferHooks } from "../stores/hooks.js";
import { FakeDynamoClient } from "./fake-client.js";

interface Target {
  client: DynamoClient;
  options: DynamoStoreOptions;
  fake?: FakeDynamoClient;
}

async function fakeTarget(): Promise<Target> {
  const fake = new FakeDynamoClient();
  return { client: fake, fake, options: { tableName: "parabola" } };
}

// The AWS SDK loads through require and is installed only in the DynamoDB CI
// job (through NODE_PATH), so it stays out of package.json.
const endpoint = process.env.DYNAMODB_ENDPOINT;
let tables = 0;

function localTargetFactory(): (() => Promise<Target>) | undefined {
  if (!endpoint) {
    return undefined;
  }
  const require = createRequire(import.meta.url);
  const sdk = require("@aws-sdk/client-dynamodb");
  const lib = require("@aws-sdk/lib-dynamodb");
  const raw = new sdk.DynamoDBClient({
    endpoint,
    region: process.env.AWS_REGION ?? "us-east-1",
    // DynamoDB Local accepts any credentials.
    credentials: { accessKeyId: "local", secretAccessKey: "local" },
  });
  const client = dynamoClientFromDocumentClient(
    lib.DynamoDBDocumentClient.from(raw),
    lib,
  );
  return async () => {
    tables += 1;
    const tableName = `parabola_${process.pid}_${tables}`;
    await raw.send(
      new sdk.CreateTableCommand(dynamoTableDefinition(tableName)),
    );
    // Tables start CREATING; wait until the table and its index are ACTIVE.
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const { Table } = await raw.send(
        new sdk.DescribeTableCommand({ TableName: tableName }),
      );
      const indexes = Table?.GlobalSecondaryIndexes ?? [];
      if (
        Table?.TableStatus === "ACTIVE" &&
        indexes.every(
          (index: { IndexStatus?: string }) => index.IndexStatus === "ACTIVE",
        )
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return { client, options: { tableName } };
  };
}

const localTarget = localTargetFactory();
const targets: [string, () => Promise<Target>][] = [
  ["fake client", fakeTarget],
];
if (localTarget) {
  targets.push(["DynamoDB Local", localTarget]);
}

const RECIPIENT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

function record(
  idempotencyKey: string,
  overrides: Partial<TransferRecord> = {},
): TransferRecord {
  return {
    idempotencyKey,
    phase: "planned",
    from: "arc",
    to: "stellar",
    network: "testnet",
    amount: "10",
    recipient: RECIPIENT,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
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

/** Holds every put until `readers` gets have finished, so concurrent writers read the same version. */
function afterReads(inner: DynamoClient, readers: number): DynamoClient {
  let reads = 0;
  let release: () => void = () => undefined;
  const allRead = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    get: async (input) => {
      const result = await inner.get(input);
      reads += 1;
      if (reads >= readers) {
        release();
      }
      return result;
    },
    put: async (input) => {
      await allRead;
      return inner.put(input);
    },
    update: (input) => inner.update(input),
    delete: (input) => inner.delete(input),
    query: (input) => inner.query(input),
  };
}

for (const [label, target] of targets) {
  runTransferStoreSuite(
    `DynamoTransferStore (${label})`,
    async () => {
      const { client, options } = await target();
      return new DynamoTransferStore(client, options);
    },
    transferHooks,
  );
  runIndexerCursorStoreSuite(
    `DynamoIndexerCursorStore (${label})`,
    async () => {
      const { client, options } = await target();
      return new DynamoIndexerCursorStore(client, options);
    },
    transferHooks,
  );

  describe(`DynamoDB stores (${label})`, () => {
    it("lists every record in creation order across result pages", async () => {
      const { client, options, fake } = await target();
      const store = new DynamoTransferStore(client, {
        ...options,
        pageSize: 2,
      });
      const created = [
        record("e", { createdAt: 5, phase: "minted", updatedAt: 9 }),
        record("a", { createdAt: 1, phase: "burning", updatedAt: 7 }),
        record("d", { createdAt: 4, phase: "planned", updatedAt: 1 }),
        record("b", { createdAt: 2, phase: "minted", updatedAt: 2 }),
        record("c", { createdAt: 3, phase: "failed", updatedAt: 3 }),
      ];
      for (const item of created) {
        await store.create(item);
      }

      const listed = await store.list();
      expect(listed.map((item) => item.idempotencyKey)).toEqual([
        "a",
        "b",
        "c",
        "d",
        "e",
      ]);
      expect(listed[0]).toEqual(created[1]);
      if (fake) {
        // Five records in pages of two: three pages, plus the empty page a
        // full last page can be followed by.
        expect(fake.queries).toBeGreaterThanOrEqual(3);
      }
    });

    it("lists one phase by update time", async () => {
      const { client, options } = await target();
      const store = new DynamoTransferStore(client, {
        ...options,
        pageSize: 1,
      });
      await store.create(record("late", { phase: "burning", updatedAt: 300 }));
      await store.create(record("early", { phase: "burning", updatedAt: 20 }));
      await store.create(record("other", { phase: "burned", updatedAt: 1 }));

      const burning = await store.listByPhase("burning");
      expect(burning.map((item) => item.idempotencyKey)).toEqual([
        "early",
        "late",
      ]);

      await store.put(record("early", { phase: "burned", updatedAt: 400 }));
      expect(
        (await store.listByPhase("burned")).map((item) => item.idempotencyKey),
      ).toEqual(["other", "early"]);
      expect(
        (await store.listByPhase("burning")).map((item) => item.idempotencyKey),
      ).toEqual(["late"]);
    });

    it("filters list() by metadata, tags and search like the file store", async () => {
      const { client, options } = await target();
      const store = new DynamoTransferStore(client, options);
      await store.create(
        record("payroll-1", {
          metadata: { team: "payroll" },
          tags: ["monthly"],
        }),
      );
      await store.create(
        record("refund-1", { createdAt: 2, metadata: { team: "support" } }),
      );
      const keys = async (query: Parameters<typeof store.list>[0]) =>
        (await store.list(query)).map((item) => item.idempotencyKey);
      expect(await keys({ metadata: { team: "payroll" } })).toEqual([
        "payroll-1",
      ]);
      expect(await keys({ tags: ["monthly"] })).toEqual(["payroll-1"]);
      expect(await keys({ search: "REFUND" })).toEqual(["refund-1"]);
    });

    it("gives a lease to exactly one of many racing claimants on two hosts", async () => {
      const { client, options } = await target();
      const hosts = [
        new DynamoTransferStore(client, options),
        new DynamoTransferStore(client, options),
      ];
      await hosts[0]?.create(record("order-1"));
      const claims = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          (hosts[i % 2] as DynamoTransferStore).claim(
            "order-1",
            `worker-${i}`,
            60_000,
          ),
        ),
      );
      const winners = claims.filter((claim) => claim.status === "claimed");
      expect(winners).toHaveLength(1);
      expect(winners[0]?.record).toEqual(record("order-1"));
    });

    it("refuses to overwrite a record another writer changed", async () => {
      const { client, options } = await target();
      await new DynamoTransferStore(client, options).create(record("order-1"));

      const racing = new DynamoTransferStore(afterReads(client, 2), options);
      const results = await Promise.allSettled([
        racing.put(record("order-1", { phase: "burning", updatedAt: 2 })),
        racing.put(record("order-1", { phase: "failed", updatedAt: 3 })),
      ]);

      const rejected = results.filter((result) => result.status === "rejected");
      expect(rejected).toHaveLength(1);
      const reason = (rejected[0] as PromiseRejectedResult).reason;
      expect(reason).toBeInstanceOf(DynamoVersionConflictError);
      expect((reason as DynamoVersionConflictError).idempotencyKey).toBe(
        "order-1",
      );

      // A writer that reads again can write over the winner.
      const store = new DynamoTransferStore(client, options);
      const winner = await store.get("order-1");
      expect(["burning", "failed"]).toContain(winner?.phase);
      await store.put(record("order-1", { phase: "minted", updatedAt: 4 }));
      expect((await store.get("order-1"))?.phase).toBe("minted");
    });

    it("keeps large block numbers and the block number each write replaced", async () => {
      const { client, options } = await target();
      const store = new DynamoIndexerCursorStore(client, options);
      const big = 2n ** 64n + 1n;
      await store.put(cursor({ blockNumber: big }));
      expect((await store.get("arc:mainnet:burns"))?.blockNumber).toBe(big);
      expect(await store.previousBlockNumber("arc:mainnet:burns")).toBe(
        undefined,
      );

      await store.put(cursor({ blockNumber: 90n, updatedAt: 2.5 }));
      const stored = await store.get("arc:mainnet:burns");
      expect(stored).toEqual(cursor({ blockNumber: 90n, updatedAt: 2.5 }));
      expect(stored && "schemaVersion" in stored).toBe(false);
      expect(await store.previousBlockNumber("arc:mainnet:burns")).toBe(big);

      await store.put(cursor({ schemaVersion: 1 }));
      expect((await store.get("arc:mainnet:burns"))?.schemaVersion).toBe(1);
      await store.put(cursor());
      expect(
        "schemaVersion" in ((await store.get("arc:mainnet:burns")) ?? {}),
      ).toBe(false);
    });

    it("keeps cursors and transfers apart in the shared table", async () => {
      const { client, options } = await target();
      const transfers = new DynamoTransferStore(client, options);
      const cursors = new DynamoIndexerCursorStore(client, options);
      await transfers.create(record("arc:mainnet:burns"));
      await cursors.put(cursor());
      await transfers.claim("arc:mainnet:burns", "a", 60_000);

      expect(
        (await transfers.list()).map((item) => item.idempotencyKey),
      ).toEqual(["arc:mainnet:burns"]);
      await transfers.delete("arc:mainnet:burns");
      expect((await cursors.get("arc:mainnet:burns"))?.blockNumber).toBe(100n);
    });
  });
}

describe("DynamoDB store setup", () => {
  it("rejects the cursors the file store rejects, with the same errors", async () => {
    const store = new DynamoIndexerCursorStore(new FakeDynamoClient(), {
      tableName: "parabola",
    });
    const directory = await mkdtemp(join(tmpdir(), "parabola-ddb-cursor-"));
    const file = new FileIndexerCursorStore(directory);
    try {
      for (const bad of [
        cursor({ stream: " " }),
        cursor({ blockNumber: -1n }),
        cursor({ blockHash: "0x12" as Hex }),
        cursor({ updatedAt: -1 }),
      ]) {
        const fromFile = await thrown(() => file.put(bad));
        const fromDynamo = await thrown(() => store.put(bad));
        expect(fromDynamo).toBeInstanceOf(InvalidIndexerCursorError);
        expect((fromDynamo as Error).message).toBe((fromFile as Error).message);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("validates options and lease arguments", async () => {
    const client = new FakeDynamoClient();
    expect(() => new DynamoTransferStore(client, { tableName: "" })).toThrow(
      RangeError,
    );
    expect(
      () => new DynamoTransferStore(client, { tableName: "t", pageSize: 0 }),
    ).toThrow(RangeError);
    const store = new DynamoTransferStore(client, { tableName: "t" });
    await expect(store.claim("k", " ", 1_000)).rejects.toThrow(RangeError);
    await expect(store.claim("k", "a", 0)).rejects.toThrow(RangeError);
    await expect(store.renew("k", "a", 2.5)).rejects.toThrow(RangeError);
    await expect(store.release("k", "")).rejects.toThrow(RangeError);
  });

  it("passes through errors that are not failed conditions", async () => {
    const failing = new FakeDynamoClient();
    const boom = async () => {
      throw new Error("throughput exceeded");
    };
    failing.put = boom;
    failing.update = boom;
    failing.delete = boom;
    const store = new DynamoTransferStore(failing, { tableName: "t" });
    await expect(store.create(record("k"))).rejects.toThrow(
      "throughput exceeded",
    );
    await expect(store.put(record("k"))).rejects.toThrow("throughput exceeded");
    await expect(store.claim("k", "a", 1_000)).rejects.toThrow(
      "throughput exceeded",
    );
    await expect(store.renew("k", "a", 1_000)).rejects.toThrow(
      "throughput exceeded",
    );
    await expect(store.release("k", "a")).rejects.toThrow(
      "throughput exceeded",
    );
  });

  it("describes the table the stores expect", () => {
    const table = dynamoTableDefinition("transfers");
    expect(table.TableName).toBe("transfers");
    expect(table.KeySchema.map((key) => key.AttributeName)).toEqual([
      "pk",
      "sk",
    ]);
    expect(table.GlobalSecondaryIndexes[0]?.IndexName).toBe(
      DEFAULT_DYNAMO_INDEX_NAME,
    );
    expect(
      dynamoTableDefinition("transfers", "by-phase").GlobalSecondaryIndexes[0]
        ?.IndexName,
    ).toBe("by-phase");
  });

  it("adapts a document client by wrapping each input in its command", async () => {
    const sent: { command: string; input: unknown }[] = [];
    const command = (name: string) =>
      class {
        readonly name = name;
        constructor(readonly input: unknown) {}
      };
    const client = dynamoClientFromDocumentClient(
      {
        send: async (cmd: never) => {
          const { name, input } = cmd as { name: string; input: unknown };
          sent.push({ command: name, input });
          return { Item: { pk: "x" } };
        },
      },
      {
        GetCommand: command("get"),
        PutCommand: command("put"),
        UpdateCommand: command("update"),
        DeleteCommand: command("delete"),
        QueryCommand: command("query"),
      },
    );
    const key = { pk: "x", sk: "y" };
    expect(await client.get({ TableName: "t", Key: key })).toEqual({
      Item: { pk: "x" },
    });
    await client.put({ TableName: "t", Item: key });
    await client.update({
      TableName: "t",
      Key: key,
      UpdateExpression: "SET a = :a",
    });
    await client.delete({ TableName: "t", Key: key });
    await client.query({ TableName: "t", KeyConditionExpression: "pk = :pk" });
    expect(sent.map((item) => item.command)).toEqual([
      "get",
      "put",
      "update",
      "delete",
      "query",
    ]);
    expect(sent[1]?.input).toEqual({ TableName: "t", Item: key });
  });
});
