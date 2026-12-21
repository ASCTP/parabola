import type { Hex } from "viem";
import type { IndexerCursor, IndexerCursorStore } from "./cursor.js";
import { InvalidIndexerCursorError } from "./errors.js";

export interface PostgresQueryResult<R = Record<string, unknown>> {
  rows: R[];
}

export interface PostgresQueryClient {
  query<R = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<PostgresQueryResult<R>>;
}

export const POSTGRES_INDEXER_CURSORS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS indexer_cursors (
  stream TEXT PRIMARY KEY,
  block_number TEXT NOT NULL,
  previous_block_number TEXT,
  block_hash TEXT NOT NULL,
  updated_at BIGINT NOT NULL
);
`.trim();

const BLOCK_HASH = /^0x[0-9a-fA-F]{64}$/;

function validateCursor(cursor: IndexerCursor): void {
  if (cursor.stream.trim() === "") {
    throw new InvalidIndexerCursorError("stream must be a non-empty string");
  }
  if (cursor.blockNumber < 0n) {
    throw new InvalidIndexerCursorError("blockNumber must not be negative");
  }
  if (!BLOCK_HASH.test(cursor.blockHash)) {
    throw new InvalidIndexerCursorError(
      "blockHash must be a 32-byte hex string",
    );
  }
  if (!Number.isFinite(cursor.updatedAt) || cursor.updatedAt < 0) {
    throw new InvalidIndexerCursorError(
      "updatedAt must be a non-negative finite number",
    );
  }
}

interface CursorRow {
  stream: string;
  block_number: string;
  previous_block_number: string | null;
  block_hash: Hex;
  updated_at: string | number;
}

/**
 * PostgreSQL implementation of `IndexerCursorStore`.
 *
 * Persists `blockNumber` as a decimal string so values above
 * `Number.MAX_SAFE_INTEGER` round-trip without precision loss, and records
 * `previous_block_number` on every upsert so reorg rewinds remain observable.
 */
export class PostgresIndexerCursorStore implements IndexerCursorStore {
  private readonly client: PostgresQueryClient;

  constructor(client: PostgresQueryClient) {
    this.client = client;
  }

  async get(stream: string): Promise<IndexerCursor | undefined> {
    const result = await this.client.query<CursorRow>(
      `SELECT stream, block_number, previous_block_number, block_hash, updated_at
       FROM indexer_cursors
       WHERE stream = $1`,
      [stream],
    );
    const row = result.rows[0];
    if (!row) return undefined;
    return {
      stream: row.stream,
      blockNumber: BigInt(row.block_number),
      blockHash: row.block_hash,
      updatedAt: Number(row.updated_at),
    };
  }

  async put(cursor: IndexerCursor): Promise<void> {
    validateCursor(cursor);
    await this.client.query(
      `INSERT INTO indexer_cursors (stream, block_number, previous_block_number, block_hash, updated_at)
       VALUES ($1, $2, NULL, $3, $4)
       ON CONFLICT (stream) DO UPDATE SET
         previous_block_number = indexer_cursors.block_number,
         block_number = EXCLUDED.block_number,
         block_hash = EXCLUDED.block_hash,
         updated_at = EXCLUDED.updated_at`,
      [
        cursor.stream,
        cursor.blockNumber.toString(),
        cursor.blockHash,
        cursor.updatedAt,
      ],
    );
  }

  async delete(stream: string): Promise<void> {
    await this.client.query(`DELETE FROM indexer_cursors WHERE stream = $1`, [
      stream,
    ]);
  }
}
