import type { Hex } from "viem";
import type { IndexerCursor, IndexerCursorStore } from "../indexer/cursor.js";
import { validateIndexerCursor } from "../indexer/cursor-validation.js";
import type { SqliteDatabase } from "./contracts.js";

interface CursorRow {
  stream: string;
  block_number: string;
  previous_block_number: string | null;
  block_hash: string;
  updated_at: number;
  schema_version: number | bigint | null;
}

/**
 * `IndexerCursorStore` on the same SQLite file as `SqliteTransferStore`.
 * Block numbers are decimal strings, so values above the safe integer range
 * round trip exactly, and validation is shared with the memory and file
 * stores. A `put` may rewind a cursor (reorg handling); each write keeps the
 * block number it replaced, returned by `previousBlockNumber`.
 */
export class SqliteIndexerCursorStore implements IndexerCursorStore {
  private readonly db: SqliteDatabase;

  constructor(db: SqliteDatabase) {
    this.db = db;
  }

  async get(stream: string): Promise<IndexerCursor | undefined> {
    const row = this.row(stream);
    if (!row) {
      return undefined;
    }
    const cursor: IndexerCursor = {
      stream: row.stream,
      blockNumber: BigInt(row.block_number),
      blockHash: row.block_hash as Hex,
      updatedAt: Number(row.updated_at),
    };
    if (row.schema_version !== null) {
      cursor.schemaVersion = Number(row.schema_version);
    }
    return cursor;
  }

  /** The block number the latest `put` replaced, if the stream was written more than once. */
  async previousBlockNumber(stream: string): Promise<bigint | undefined> {
    const previous = this.row(stream)?.previous_block_number;
    return previous === null || previous === undefined
      ? undefined
      : BigInt(previous);
  }

  async put(cursor: IndexerCursor): Promise<void> {
    validateIndexerCursor(cursor);
    this.db
      .prepare(
        `INSERT INTO parabola_indexer_cursors (
          stream, block_number, previous_block_number, block_hash, updated_at, schema_version
        ) VALUES (?, ?, NULL, ?, ?, ?)
        ON CONFLICT (stream) DO UPDATE SET
          previous_block_number = parabola_indexer_cursors.block_number,
          block_number = excluded.block_number,
          block_hash = excluded.block_hash,
          updated_at = excluded.updated_at,
          schema_version = excluded.schema_version`,
      )
      .run(
        cursor.stream,
        cursor.blockNumber.toString(),
        cursor.blockHash,
        cursor.updatedAt,
        cursor.schemaVersion ?? null,
      );
  }

  async delete(stream: string): Promise<void> {
    this.db
      .prepare("DELETE FROM parabola_indexer_cursors WHERE stream = ?")
      .run(stream);
  }

  private row(stream: string): CursorRow | undefined {
    return this.db
      .prepare(
        `SELECT stream, block_number, previous_block_number, block_hash, updated_at, schema_version
        FROM parabola_indexer_cursors WHERE stream = ?`,
      )
      .get(stream) as CursorRow | undefined;
  }
}
