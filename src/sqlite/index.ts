import type { Hex } from "viem";
import type {
  TransferClaim,
  TransferRecord,
  TransferStore,
} from "../execution/contracts.js";
import type { IndexerCursor, IndexerCursorStore } from "../indexer/cursor.js";
import { InvalidIndexerCursorError } from "../indexer/errors.js";
import type {
  WebhookDelivery,
  WebhookDeliveryStore,
  WebhookEndpoint,
  WebhookEndpointStore,
  WebhookEvent,
} from "../webhooks/contracts.js";

export type SqliteParam = string | number | bigint | Uint8Array | null;

export interface SqliteRunResult {
  changes: number | bigint;
}

export interface SqliteStatement {
  run(...params: SqliteParam[]): SqliteRunResult;
  get(...params: SqliteParam[]): unknown;
  all(...params: SqliteParam[]): unknown[];
}

/**
 * Shared minimal interface satisfied by both `node:sqlite` (`DatabaseSync`) and
 * `better-sqlite3` with zero runtime dependencies.
 */
export interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  transaction?<T>(fn: () => T): () => T;
}

export const DEFAULT_SQLITE_BUSY_TIMEOUT_MS = 5000;
export const SQLITE_SCHEMA_VERSION = 1;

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

/** Enables Write-Ahead Logging and sets `busy_timeout` for single-host concurrency. */
export function configureSqliteWal(
  db: SqliteDatabase,
  busyTimeoutMs: number = DEFAULT_SQLITE_BUSY_TIMEOUT_MS,
): void {
  const timeout = Math.max(0, Math.trunc(busyTimeoutMs));
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = ${timeout};`);
}

/** Creates all Parabola SQLite tables idempotently and records the schema version. */
export function migrateSqlite(db: SqliteDatabase): number {
  db.exec(`
    CREATE TABLE IF NOT EXISTS parabola_schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS transfers (
      idempotency_key TEXT PRIMARY KEY,
      phase TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      record_json TEXT NOT NULL,
      lease_owner TEXT,
      lease_expires_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_transfers_phase_updated_at
      ON transfers (phase, updated_at);

    CREATE TABLE IF NOT EXISTS indexer_cursors (
      stream TEXT PRIMARY KEY,
      block_number TEXT NOT NULL,
      previous_block_number TEXT,
      block_hash TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS webhook_endpoints (
      id TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      secret TEXT NOT NULL,
      events_json TEXT,
      enabled INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      next_attempt_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      delivery_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_status_next_attempt
      ON webhook_deliveries (status, next_attempt_at);
  `);

  db.prepare(
    `INSERT OR IGNORE INTO parabola_schema_migrations (version, applied_at) VALUES (?, ?)`,
  ).run(SQLITE_SCHEMA_VERSION, Date.now());

  return SQLITE_SCHEMA_VERSION;
}

export class SqliteTransferStore implements TransferStore {
  private readonly db: SqliteDatabase;
  private readonly now: () => number;

  constructor(db: SqliteDatabase, now: () => number = () => Date.now()) {
    this.db = db;
    this.now = now;
  }

  async get(idempotencyKey: string): Promise<TransferRecord | undefined> {
    const row = this.db
      .prepare(`SELECT record_json FROM transfers WHERE idempotency_key = ?`)
      .get(idempotencyKey) as { record_json: string } | undefined;
    return row ? (JSON.parse(row.record_json) as TransferRecord) : undefined;
  }

  async list(): Promise<TransferRecord[]> {
    const rows = this.db
      .prepare(
        `SELECT record_json FROM transfers ORDER BY updated_at DESC, idempotency_key ASC`,
      )
      .all() as Array<{ record_json: string }>;
    return rows.map((r) => JSON.parse(r.record_json) as TransferRecord);
  }

  async create(record: TransferRecord): Promise<boolean> {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO transfers (idempotency_key, phase, updated_at, record_json)
         VALUES (?, ?, ?, ?)`,
      )
      .run(
        record.idempotencyKey,
        record.phase,
        record.updatedAt,
        JSON.stringify(record),
      );
    return Number(res.changes) > 0;
  }

  async put(record: TransferRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO transfers (idempotency_key, phase, updated_at, record_json)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (idempotency_key) DO UPDATE SET
           phase = excluded.phase,
           updated_at = excluded.updated_at,
           record_json = excluded.record_json`,
      )
      .run(
        record.idempotencyKey,
        record.phase,
        record.updatedAt,
        JSON.stringify(record),
      );
  }

  async delete(idempotencyKey: string): Promise<void> {
    this.db
      .prepare(`DELETE FROM transfers WHERE idempotency_key = ?`)
      .run(idempotencyKey);
  }

  async claim(
    idempotencyKey: string,
    owner: string,
    leaseMs: number,
  ): Promise<TransferClaim> {
    const now = this.now();
    const expiresAt = now + leaseMs;
    const res = this.db
      .prepare(
        `UPDATE transfers
         SET lease_owner = ?, lease_expires_at = ?
         WHERE idempotency_key = ?
           AND (lease_owner IS NULL OR lease_owner = ? OR lease_expires_at <= ?)`,
      )
      .run(owner, expiresAt, idempotencyKey, owner, now);
    const record = await this.get(idempotencyKey);
    if (Number(res.changes) > 0) {
      return { status: "claimed", ...(record ? { record } : {}) };
    }
    return { status: "busy", ...(record ? { record } : {}) };
  }

  async renew(
    idempotencyKey: string,
    owner: string,
    leaseMs: number,
  ): Promise<boolean> {
    const now = this.now();
    const expiresAt = now + leaseMs;
    const res = this.db
      .prepare(
        `UPDATE transfers
         SET lease_expires_at = ?
         WHERE idempotency_key = ? AND lease_owner = ? AND lease_expires_at > ?`,
      )
      .run(expiresAt, idempotencyKey, owner, now);
    return Number(res.changes) > 0;
  }

  async release(idempotencyKey: string, owner: string): Promise<void> {
    this.db
      .prepare(
        `UPDATE transfers
         SET lease_owner = NULL, lease_expires_at = NULL
         WHERE idempotency_key = ? AND lease_owner = ?`,
      )
      .run(idempotencyKey, owner);
  }
}

export class SqliteIndexerCursorStore implements IndexerCursorStore {
  private readonly db: SqliteDatabase;

  constructor(db: SqliteDatabase) {
    this.db = db;
  }

  async get(stream: string): Promise<IndexerCursor | undefined> {
    const row = this.db
      .prepare(
        `SELECT stream, block_number, block_hash, updated_at
         FROM indexer_cursors WHERE stream = ?`,
      )
      .get(stream) as
      | {
          stream: string;
          block_number: string;
          block_hash: Hex;
          updated_at: number;
        }
      | undefined;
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
    this.db
      .prepare(
        `INSERT INTO indexer_cursors (stream, block_number, previous_block_number, block_hash, updated_at)
         VALUES (?, ?, NULL, ?, ?)
         ON CONFLICT (stream) DO UPDATE SET
           previous_block_number = indexer_cursors.block_number,
           block_number = excluded.block_number,
           block_hash = excluded.block_hash,
           updated_at = excluded.updated_at`,
      )
      .run(
        cursor.stream,
        cursor.blockNumber.toString(),
        cursor.blockHash,
        cursor.updatedAt,
      );
  }

  async delete(stream: string): Promise<void> {
    this.db.prepare(`DELETE FROM indexer_cursors WHERE stream = ?`).run(stream);
  }
}

export class SqliteWebhookEndpointStore implements WebhookEndpointStore {
  private readonly db: SqliteDatabase;

  constructor(db: SqliteDatabase) {
    this.db = db;
  }

  async get(id: string): Promise<WebhookEndpoint | undefined> {
    const row = this.db
      .prepare(
        `SELECT id, url, secret, events_json, enabled FROM webhook_endpoints WHERE id = ?`,
      )
      .get(id) as
      | {
          id: string;
          url: string;
          secret: string;
          events_json: string | null;
          enabled: number;
        }
      | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      url: row.url,
      secret: row.secret,
      ...(row.events_json
        ? { events: JSON.parse(row.events_json) as string[] }
        : {}),
      enabled: row.enabled !== 0,
    };
  }

  async list(): Promise<WebhookEndpoint[]> {
    const rows = this.db
      .prepare(
        `SELECT id, url, secret, events_json, enabled FROM webhook_endpoints ORDER BY id ASC`,
      )
      .all() as Array<{
      id: string;
      url: string;
      secret: string;
      events_json: string | null;
      enabled: number;
    }>;
    return rows.map((row) => ({
      id: row.id,
      url: row.url,
      secret: row.secret,
      ...(row.events_json
        ? { events: JSON.parse(row.events_json) as string[] }
        : {}),
      enabled: row.enabled !== 0,
    }));
  }

  async create(endpoint: WebhookEndpoint): Promise<boolean> {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO webhook_endpoints (id, url, secret, events_json, enabled)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        endpoint.id,
        endpoint.url,
        endpoint.secret,
        endpoint.events ? JSON.stringify(endpoint.events) : null,
        endpoint.enabled === false ? 0 : 1,
      );
    return Number(res.changes) > 0;
  }

  async put(endpoint: WebhookEndpoint): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO webhook_endpoints (id, url, secret, events_json, enabled)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           url = excluded.url,
           secret = excluded.secret,
           events_json = excluded.events_json,
           enabled = excluded.enabled`,
      )
      .run(
        endpoint.id,
        endpoint.url,
        endpoint.secret,
        endpoint.events ? JSON.stringify(endpoint.events) : null,
        endpoint.enabled === false ? 0 : 1,
      );
  }

  async delete(id: string): Promise<void> {
    this.db.prepare(`DELETE FROM webhook_endpoints WHERE id = ?`).run(id);
  }
}

export class SqliteWebhookDeliveryStore implements WebhookDeliveryStore {
  private readonly db: SqliteDatabase;

  constructor(db: SqliteDatabase) {
    this.db = db;
  }

  async get(id: string): Promise<WebhookDelivery | undefined> {
    const row = this.db
      .prepare(`SELECT delivery_json FROM webhook_deliveries WHERE id = ?`)
      .get(id) as { delivery_json: string } | undefined;
    return row
      ? (JSON.parse(row.delivery_json) as WebhookDelivery & {
          event: WebhookEvent;
        })
      : undefined;
  }

  async list(): Promise<WebhookDelivery[]> {
    const rows = this.db
      .prepare(
        `SELECT delivery_json FROM webhook_deliveries ORDER BY updated_at ASC, id ASC`,
      )
      .all() as Array<{ delivery_json: string }>;
    return rows.map((r) => JSON.parse(r.delivery_json) as WebhookDelivery);
  }

  async listDue(now: number, limit?: number): Promise<WebhookDelivery[]> {
    const sql =
      limit !== undefined
        ? `SELECT delivery_json FROM webhook_deliveries
           WHERE status = 'pending' AND next_attempt_at <= ?
           ORDER BY next_attempt_at ASC, id ASC LIMIT ?`
        : `SELECT delivery_json FROM webhook_deliveries
           WHERE status = 'pending' AND next_attempt_at <= ?
           ORDER BY next_attempt_at ASC, id ASC`;
    const rows = (
      limit !== undefined
        ? this.db.prepare(sql).all(now, limit)
        : this.db.prepare(sql).all(now)
    ) as Array<{ delivery_json: string }>;
    return rows.map((r) => JSON.parse(r.delivery_json) as WebhookDelivery);
  }

  async listFailed(limit?: number): Promise<WebhookDelivery[]> {
    const sql =
      limit !== undefined
        ? `SELECT delivery_json FROM webhook_deliveries
           WHERE status = 'failed'
           ORDER BY updated_at DESC, id ASC LIMIT ?`
        : `SELECT delivery_json FROM webhook_deliveries
           WHERE status = 'failed'
           ORDER BY updated_at DESC, id ASC`;
    const rows = (
      limit !== undefined
        ? this.db.prepare(sql).all(limit)
        : this.db.prepare(sql).all()
    ) as Array<{ delivery_json: string }>;
    return rows.map((r) => JSON.parse(r.delivery_json) as WebhookDelivery);
  }

  async create(delivery: WebhookDelivery): Promise<boolean> {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO webhook_deliveries (id, status, next_attempt_at, updated_at, delivery_json)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        delivery.id,
        delivery.status,
        delivery.nextAttemptAt,
        delivery.updatedAt,
        JSON.stringify(delivery),
      );
    return Number(res.changes) > 0;
  }

  async put(delivery: WebhookDelivery): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO webhook_deliveries (id, status, next_attempt_at, updated_at, delivery_json)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           status = excluded.status,
           next_attempt_at = excluded.next_attempt_at,
           updated_at = excluded.updated_at,
           delivery_json = excluded.delivery_json`,
      )
      .run(
        delivery.id,
        delivery.status,
        delivery.nextAttemptAt,
        delivery.updatedAt,
        JSON.stringify(delivery),
      );
  }

  async delete(id: string): Promise<void> {
    this.db.prepare(`DELETE FROM webhook_deliveries WHERE id = ?`).run(id);
  }
}
