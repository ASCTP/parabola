import type {
  TransferClaim,
  TransferRecord,
  TransferStore,
} from "@asctp/parabola/execution";
import {
  InvalidIndexerCursorError,
  type IndexerCursor,
  type IndexerCursorStore,
} from "@asctp/parabola/indexer";
import type { Hex } from "viem";
import type { SqlClient } from "./pg-wire.js";

const BLOCK_HASH = /^0x[0-9a-fA-F]{64}$/;

export async function ensurePostgresSchema(sql: SqlClient): Promise<void> {
  await sql.query(
    `CREATE TABLE IF NOT EXISTS parabola_transfers (
      idempotency_key text PRIMARY KEY,
      record jsonb NOT NULL
    )`,
  );
  await sql.query(
    `CREATE TABLE IF NOT EXISTS parabola_transfer_leases (
      idempotency_key text PRIMARY KEY,
      owner text NOT NULL,
      expires_at_ms bigint NOT NULL
    )`,
  );
  await sql.query(
    `CREATE TABLE IF NOT EXISTS parabola_indexer_cursors (
      stream text PRIMARY KEY,
      block_number text NOT NULL,
      block_hash text NOT NULL,
      updated_at_ms bigint NOT NULL
    )`,
  );
}

function parseRecord(value: unknown): TransferRecord {
  if (typeof value === "string") {
    return JSON.parse(value) as TransferRecord;
  }
  return value as TransferRecord;
}

export class PostgresTransferStore implements TransferStore {
  constructor(private readonly sql: SqlClient) {}

  async get(idempotencyKey: string): Promise<TransferRecord | undefined> {
    const { rows } = await this.sql.query<{ record: unknown }>(
      "SELECT record FROM parabola_transfers WHERE idempotency_key = $1",
      [idempotencyKey],
    );
    const row = rows[0];
    return row ? parseRecord(row.record) : undefined;
  }

  async list(): Promise<TransferRecord[]> {
    const { rows } = await this.sql.query<{ record: unknown }>(
      "SELECT record FROM parabola_transfers",
    );
    return rows
      .map((row) => parseRecord(row.record))
      .sort(
        (a, b) =>
          a.createdAt - b.createdAt ||
          a.idempotencyKey.localeCompare(b.idempotencyKey),
      );
  }

  async create(record: TransferRecord): Promise<boolean> {
    const { rowCount } = await this.sql.query(
      `INSERT INTO parabola_transfers (idempotency_key, record)
       VALUES ($1, $2::jsonb)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [record.idempotencyKey, JSON.stringify(record)],
    );
    return rowCount > 0;
  }

  async put(record: TransferRecord): Promise<void> {
    await this.sql.query(
      `INSERT INTO parabola_transfers (idempotency_key, record)
       VALUES ($1, $2::jsonb)
       ON CONFLICT (idempotency_key)
       DO UPDATE SET record = EXCLUDED.record`,
      [record.idempotencyKey, JSON.stringify(record)],
    );
  }

  async delete(idempotencyKey: string): Promise<void> {
    await this.sql.query(
      "DELETE FROM parabola_transfers WHERE idempotency_key = $1",
      [idempotencyKey],
    );
    await this.sql.query(
      "DELETE FROM parabola_transfer_leases WHERE idempotency_key = $1",
      [idempotencyKey],
    );
  }

  async claim(
    idempotencyKey: string,
    owner: string,
    leaseMs: number,
  ): Promise<TransferClaim> {
    const now = Date.now();
    const { rows } = await this.sql.query<{ owner: string }>(
      `INSERT INTO parabola_transfer_leases (idempotency_key, owner, expires_at_ms)
       VALUES ($1, $2, $3)
       ON CONFLICT (idempotency_key) DO UPDATE
         SET owner = EXCLUDED.owner, expires_at_ms = EXCLUDED.expires_at_ms
         WHERE parabola_transfer_leases.expires_at_ms <= $4
            OR parabola_transfer_leases.owner = $2
       RETURNING owner`,
      [idempotencyKey, owner, String(now + leaseMs), String(now)],
    );
    const record = await this.get(idempotencyKey);
    const claimed = rows[0]?.owner === owner;
    if (claimed) {
      return record ? { status: "claimed", record } : { status: "claimed" };
    }
    return record ? { status: "busy", record } : { status: "busy" };
  }

  async renew(
    idempotencyKey: string,
    owner: string,
    leaseMs: number,
  ): Promise<boolean> {
    const now = Date.now();
    const { rowCount } = await this.sql.query(
      `UPDATE parabola_transfer_leases
       SET expires_at_ms = $3
       WHERE idempotency_key = $1
         AND owner = $2
         AND expires_at_ms > $4`,
      [idempotencyKey, owner, String(now + leaseMs), String(now)],
    );
    return rowCount > 0;
  }

  async release(idempotencyKey: string, owner: string): Promise<void> {
    await this.sql.query(
      `DELETE FROM parabola_transfer_leases
       WHERE idempotency_key = $1 AND owner = $2`,
      [idempotencyKey, owner],
    );
  }
}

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

export class PostgresIndexerCursorStore implements IndexerCursorStore {
  constructor(private readonly sql: SqlClient) {}

  async get(stream: string): Promise<IndexerCursor | undefined> {
    const { rows } = await this.sql.query<{
      stream: string;
      block_number: string;
      block_hash: string;
      updated_at_ms: string;
    }>(
      `SELECT stream, block_number, block_hash, updated_at_ms
       FROM parabola_indexer_cursors WHERE stream = $1`,
      [stream],
    );
    const row = rows[0];
    if (!row) {
      return undefined;
    }
    return {
      stream: row.stream,
      blockNumber: BigInt(row.block_number),
      blockHash: row.block_hash as Hex,
      updatedAt: Number(row.updated_at_ms),
    };
  }

  async put(cursor: IndexerCursor): Promise<void> {
    validateCursor(cursor);
    await this.sql.query(
      `INSERT INTO parabola_indexer_cursors
         (stream, block_number, block_hash, updated_at_ms)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (stream) DO UPDATE
         SET block_number = EXCLUDED.block_number,
             block_hash = EXCLUDED.block_hash,
             updated_at_ms = EXCLUDED.updated_at_ms`,
      [
        cursor.stream,
        cursor.blockNumber.toString(),
        cursor.blockHash,
        String(cursor.updatedAt),
      ],
    );
  }

  async delete(stream: string): Promise<void> {
    await this.sql.query(
      "DELETE FROM parabola_indexer_cursors WHERE stream = $1",
      [stream],
    );
  }
}
