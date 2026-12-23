import { describe, expect, it } from "vitest";
import type { Hex } from "viem";
import { InvalidIndexerCursorError } from "../src/indexer/errors.js";
import {
  POSTGRES_INDEXER_CURSORS_TABLE_SQL,
  PostgresIndexerCursorStore,
  type PostgresQueryClient,
  type PostgresQueryResult,
} from "../src/indexer/postgres-cursor-store.js";

interface StoredRow {
  stream: string;
  block_number: string;
  previous_block_number: string | null;
  block_hash: Hex;
  updated_at: number;
}

class FakePostgresCursorClient implements PostgresQueryClient {
  readonly rows = new Map<string, StoredRow>();

  async query<R = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<PostgresQueryResult<R>> {
    const normalized = sql.trim().toUpperCase();
    if (normalized.startsWith("SELECT")) {
      const stream = String(params[0]);
      const row = this.rows.get(stream);
      return { rows: row ? ([{ ...row }] as R[]) : [] };
    }
    if (normalized.startsWith("INSERT")) {
      const [stream, blockNumber, blockHash, updatedAt] = params as [
        string,
        string,
        Hex,
        number,
      ];
      const existing = this.rows.get(stream);
      this.rows.set(stream, {
        stream,
        block_number: blockNumber,
        previous_block_number: existing ? existing.block_number : null,
        block_hash: blockHash,
        updated_at: updatedAt,
      });
      return { rows: [] };
    }
    if (normalized.startsWith("DELETE")) {
      this.rows.delete(String(params[0]));
      return { rows: [] };
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  }
}

const HASH_A = `0x${"aa".repeat(32)}` as Hex;
const HASH_B = `0x${"bb".repeat(32)}` as Hex;

describe("PostgresIndexerCursorStore", () => {
  it("exposes DDL for indexer_cursors including previous_block_number diagnostics", () => {
    expect(POSTGRES_INDEXER_CURSORS_TABLE_SQL).toContain("indexer_cursors");
    expect(POSTGRES_INDEXER_CURSORS_TABLE_SQL).toContain(
      "previous_block_number",
    );
  });

  it("round-trips block numbers above Number.MAX_SAFE_INTEGER as decimal strings", async () => {
    const client = new FakePostgresCursorClient();
    const store = new PostgresIndexerCursorStore(client);
    const bigBlock = BigInt(Number.MAX_SAFE_INTEGER) + 123_456_789n;

    await store.put({
      stream: "arc:burns",
      blockNumber: bigBlock,
      blockHash: HASH_A,
      updatedAt: 1_700_000_000_000,
    });

    expect(client.rows.get("arc:burns")?.block_number).toBe(
      bigBlock.toString(),
    );
    const loaded = await store.get("arc:burns");
    expect(loaded).toEqual({
      stream: "arc:burns",
      blockNumber: bigBlock,
      blockHash: HASH_A,
      updatedAt: 1_700_000_000_000,
    });
  });

  it("permits backward rewinds while preserving previous_block_number", async () => {
    const client = new FakePostgresCursorClient();
    const store = new PostgresIndexerCursorStore(client);

    await store.put({
      stream: "stellar:mints",
      blockNumber: 500n,
      blockHash: HASH_A,
      updatedAt: 100,
    });
    await store.put({
      stream: "stellar:mints",
      blockNumber: 495n,
      blockHash: HASH_B,
      updatedAt: 200,
    });

    expect(client.rows.get("stellar:mints")?.previous_block_number).toBe("500");
    expect((await store.get("stellar:mints"))?.blockNumber).toBe(495n);

    await store.delete("stellar:mints");
    expect(await store.get("stellar:mints")).toBeUndefined();
  });

  it("matches FileIndexerCursorStore validation errors", async () => {
    const store = new PostgresIndexerCursorStore(
      new FakePostgresCursorClient(),
    );

    await expect(
      store.put({
        stream: " ",
        blockNumber: 1n,
        blockHash: HASH_A,
        updatedAt: 1,
      }),
    ).rejects.toThrow(InvalidIndexerCursorError);

    await expect(
      store.put({
        stream: "arc:burns",
        blockNumber: -1n,
        blockHash: HASH_A,
        updatedAt: 1,
      }),
    ).rejects.toThrow("blockNumber must not be negative");

    await expect(
      store.put({
        stream: "arc:burns",
        blockNumber: 1n,
        blockHash: "0x1234",
        updatedAt: 1,
      }),
    ).rejects.toThrow("blockHash must be a 32-byte hex string");

    await expect(
      store.put({
        stream: "arc:burns",
        blockNumber: 1n,
        blockHash: HASH_A,
        updatedAt: Number.NaN,
      }),
    ).rejects.toThrow("updatedAt must be a non-negative finite number");
  });
});
