import type { Hex } from "viem";
import type { IndexerCursor, IndexerCursorStore } from "../indexer/cursor.js";
import { validateIndexerCursor } from "../indexer/cursor-validation.js";
import {
  type PostgresStoreOptions,
  type ResolvedPostgresTables,
  resolvePostgresTables,
  type SqlClient,
} from "./contracts.js";

interface CursorRow {
  stream: string;
  block_number: string;
  previous_block_number: string | null;
  block_hash: string;
  updated_at: number | string;
  schema_version: number | string | null;
}

/**
 * `IndexerCursorStore` in the same database as `PostgresTransferStore`.
 *
 * Run `migratePostgres()` first; it creates the cursor table. Block numbers
 * are stored as decimal strings, so values above `Number.MAX_SAFE_INTEGER`
 * round trip exactly. A `put` may move a cursor backward, because reorg
 * handling rewinds cursors, and every write keeps the block number it
 * replaced (see `previousBlockNumber`).
 */
export class PostgresIndexerCursorStore implements IndexerCursorStore {
  private readonly client: SqlClient;
  private readonly tables: ResolvedPostgresTables;

  constructor(client: SqlClient, options: PostgresStoreOptions = {}) {
    this.client = client;
    this.tables = resolvePostgresTables(options);
  }

  async get(stream: string): Promise<IndexerCursor | undefined> {
    const row = await this.row(stream);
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

  /**
   * The block number the latest `put` replaced, or `undefined` when the
   * stream has no cursor or has been written only once. A value above the
   * current block number shows the cursor was rewound.
   */
  async previousBlockNumber(stream: string): Promise<bigint | undefined> {
    const previous = (await this.row(stream))?.previous_block_number;
    return previous === null || previous === undefined
      ? undefined
      : BigInt(previous);
  }

  async put(cursor: IndexerCursor): Promise<void> {
    validateIndexerCursor(cursor);
    await this.client.query(
      `INSERT INTO ${this.tables.cursors} (
        stream, block_number, previous_block_number, block_hash, updated_at, schema_version
      ) VALUES ($1, $2, NULL, $3, $4, $5)
      ON CONFLICT (stream) DO UPDATE SET
        previous_block_number = ${this.tables.cursors}.block_number,
        block_number = EXCLUDED.block_number,
        block_hash = EXCLUDED.block_hash,
        updated_at = EXCLUDED.updated_at,
        schema_version = EXCLUDED.schema_version`,
      [
        cursor.stream,
        cursor.blockNumber.toString(),
        cursor.blockHash,
        cursor.updatedAt,
        cursor.schemaVersion ?? null,
      ],
    );
  }

  async delete(stream: string): Promise<void> {
    await this.client.query(
      `DELETE FROM ${this.tables.cursors} WHERE stream = $1`,
      [stream],
    );
  }

  private async row(stream: string): Promise<CursorRow | undefined> {
    const res = await this.client.query<CursorRow>(
      `SELECT stream, block_number, previous_block_number, block_hash, updated_at, schema_version
      FROM ${this.tables.cursors} WHERE stream = $1`,
      [stream],
    );
    return res.rows[0];
  }
}
