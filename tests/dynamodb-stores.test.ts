import { describe, expect, it } from "vitest";
import type { Hex } from "viem";
import type { TransferRecord } from "../src/execution/contracts.js";
import {
  type DynamoClient,
  type DynamoItem,
  DynamoIndexerCursorStore,
  DynamoTransferStore,
} from "../src/dynamodb/index.js";

function conditionalFailure(): Error {
  const err = new Error("ConditionalCheckFailedException");
  err.name = "ConditionalCheckFailedException";
  return err;
}

class FakeDynamoClient implements DynamoClient {
  private readonly items = new Map<string, DynamoItem>();
  readonly pageSize: number;

  constructor(pageSize = 2) {
    this.pageSize = pageSize;
  }

  private keyStr(key: DynamoItem): string {
    return `${String(key.pk)}|${String(key.sk)}`;
  }

  async get(params: { TableName: string; Key: DynamoItem }) {
    const item = this.items.get(this.keyStr(params.Key));
    return { Item: item ? { ...item } : undefined };
  }

  async put(params: {
    TableName: string;
    Item: DynamoItem;
    ConditionExpression?: string;
    ExpressionAttributeValues?: DynamoItem;
  }) {
    const k = this.keyStr(params.Item);
    const existing = this.items.get(k);
    if (params.ConditionExpression === "attribute_not_exists(pk)" && existing) {
      throw conditionalFailure();
    }
    if (
      params.ConditionExpression === "version = :expectedVersion" &&
      existing?.version !==
        params.ExpressionAttributeValues?.[":expectedVersion"]
    ) {
      throw conditionalFailure();
    }
    this.items.set(k, { ...params.Item });
  }

  async update(params: {
    TableName: string;
    Key: DynamoItem;
    UpdateExpression: string;
    ConditionExpression?: string;
    ExpressionAttributeValues?: DynamoItem;
  }) {
    const k = this.keyStr(params.Key);
    const existing = this.items.get(k);
    if (!existing) throw conditionalFailure();
    const vals = params.ExpressionAttributeValues ?? {};

    if (params.ConditionExpression?.includes("leaseExpiresAt <= :now")) {
      const owner = existing.leaseOwner;
      const exp = existing.leaseExpiresAt as number | undefined;
      const ok =
        owner === undefined ||
        owner === vals[":owner"] ||
        (exp !== undefined && exp <= Number(vals[":now"]));
      if (!ok) throw conditionalFailure();
      existing.leaseOwner = vals[":owner"];
      existing.leaseExpiresAt = vals[":expiresAt"];
      return { Attributes: { ...existing } };
    }

    if (params.ConditionExpression?.includes("leaseExpiresAt > :now")) {
      if (
        existing.leaseOwner !== vals[":owner"] ||
        Number(existing.leaseExpiresAt ?? 0) <= Number(vals[":now"])
      ) {
        throw conditionalFailure();
      }
      existing.leaseExpiresAt = vals[":expiresAt"];
      return { Attributes: { ...existing } };
    }

    if (params.UpdateExpression.startsWith("REMOVE")) {
      if (existing.leaseOwner !== vals[":owner"]) throw conditionalFailure();
      delete existing.leaseOwner;
      delete existing.leaseExpiresAt;
      return {};
    }

    throw new Error(`Unhandled update: ${params.UpdateExpression}`);
  }

  async delete(params: { TableName: string; Key: DynamoItem }) {
    this.items.delete(this.keyStr(params.Key));
  }

  async query(params: {
    TableName: string;
    ExclusiveStartKey?: DynamoItem;
    ExpressionAttributeValues?: DynamoItem;
  }) {
    const entity = params.ExpressionAttributeValues?.[":entity"];
    const matching = [...this.items.values()]
      .filter((i) => i.gsi1pk === entity)
      .sort((a, b) => String(b.gsi1sk).localeCompare(String(a.gsi1sk)));
    const startIdx = params.ExclusiveStartKey
      ? Number(params.ExclusiveStartKey.offset)
      : 0;
    const slice = matching.slice(startIdx, startIdx + this.pageSize);
    const nextOffset = startIdx + slice.length;
    return {
      Items: slice.map((i) => ({ ...i })),
      ...(nextOffset < matching.length
        ? { LastEvaluatedKey: { offset: nextOffset } }
        : {}),
    };
  }
}

function makeTransfer(id: string, updatedAt: number): TransferRecord {
  return {
    idempotencyKey: id,
    phase: "pending",
    from: "arc",
    to: "stellar",
    network: "testnet",
    amount: "25",
    recipient: "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7",
    createdAt: updatedAt,
    updatedAt,
  };
}

describe("DynamoDB transfer and cursor stores", () => {
  it("enforces exclusive claims under race conditions and paginates list() across pages", async () => {
    let now = 1000;
    const client = new FakeDynamoClient(2);
    const store = new DynamoTransferStore(client, {
      tableName: "parabola-test",
      now: () => now,
    });

    expect(await store.create(makeTransfer("tx-1", 1000))).toBe(true);
    expect(await store.create(makeTransfer("tx-1", 1000))).toBe(false);
    expect(await store.create(makeTransfer("tx-2", 2000))).toBe(true);
    expect(await store.create(makeTransfer("tx-3", 3000))).toBe(true);

    // Multi-page list (3 records with pageSize=2)
    const listed = await store.list();
    expect(listed.map((r) => r.idempotencyKey)).toEqual([
      "tx-3",
      "tx-2",
      "tx-1",
    ]);

    // Race two workers on tx-1
    const [c1, c2] = await Promise.all([
      store.claim("tx-1", "worker-1", 5000),
      store.claim("tx-1", "worker-2", 5000),
    ]);
    const winners = [c1, c2].filter((c) => c.status === "claimed");
    expect(winners).toHaveLength(1);

    // Expired lease can be claimed
    now = 7000;
    expect((await store.claim("tx-1", "worker-3", 5000)).status).toBe(
      "claimed",
    );
    expect(await store.renew("tx-1", "worker-3", 5000)).toBe(true);
    await store.release("tx-1", "worker-3");
  });

  it("persists indexer cursors in the same table under CURSOR# prefix", async () => {
    const client = new FakeDynamoClient();
    const cursorStore = new DynamoIndexerCursorStore(client, {
      tableName: "parabola-test",
    });
    const hash = `0x${"dd".repeat(32)}` as Hex;
    const bigBlock = BigInt(Number.MAX_SAFE_INTEGER) + 999n;

    await cursorStore.put({
      stream: "stellar:burns",
      blockNumber: bigBlock,
      blockHash: hash,
      updatedAt: 5000,
    });
    expect(await cursorStore.get("stellar:burns")).toEqual({
      stream: "stellar:burns",
      blockNumber: bigBlock,
      blockHash: hash,
      updatedAt: 5000,
    });

    await cursorStore.delete("stellar:burns");
    expect(await cursorStore.get("stellar:burns")).toBeUndefined();
  });
});
