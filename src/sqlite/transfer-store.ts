import type {
  TransferClaim,
  TransferListQuery,
  TransferRecord,
  TransferStore,
} from "../execution/contracts.js";
import { matchesTransferQuery } from "../execution/record.js";
import {
  type SqliteDatabase,
  serializeJson,
  sqliteChanges,
} from "./contracts.js";

export interface SqliteTransferStoreOptions {
  /** Clock for lease expiry (default `Date.now`). Processes sharing a file share this host's clock. */
  now?: () => number;
}

function assertOwner(owner: string): void {
  if (typeof owner !== "string" || owner.trim() === "") {
    throw new RangeError("owner must not be empty");
  }
}

function assertLeaseMs(leaseMs: number): void {
  if (!Number.isInteger(leaseMs) || leaseMs <= 0) {
    throw new RangeError("leaseMs must be a positive integer");
  }
}

/**
 * `TransferStore` on one SQLite file, for single host deployments. Leases
 * live in their own table, and `claim`, `renew` and `release` are each one
 * conditional statement, so processes sharing the file (with `configureSqlite`)
 * never hold the same lease at once.
 */
export class SqliteTransferStore implements TransferStore {
  private readonly db: SqliteDatabase;
  private readonly now: () => number;

  constructor(db: SqliteDatabase, options: SqliteTransferStoreOptions = {}) {
    this.db = db;
    this.now = options.now ?? (() => Date.now());
  }

  async get(idempotencyKey: string): Promise<TransferRecord | undefined> {
    const row = this.db
      .prepare(
        "SELECT record FROM parabola_transfers WHERE idempotency_key = ?",
      )
      .get(idempotencyKey) as { record: string } | undefined;
    return row ? (JSON.parse(row.record) as TransferRecord) : undefined;
  }

  /** All records in creation order, filtered like the memory and file stores. */
  async list(query: TransferListQuery = {}): Promise<TransferRecord[]> {
    const rows = this.db
      .prepare(
        "SELECT record FROM parabola_transfers ORDER BY created_at ASC, idempotency_key ASC",
      )
      .all() as { record: string }[];
    return rows
      .map((row) => JSON.parse(row.record) as TransferRecord)
      .filter((record) => matchesTransferQuery(record, query));
  }

  async create(record: TransferRecord): Promise<boolean> {
    const result = this.db
      .prepare(
        `INSERT INTO parabola_transfers (idempotency_key, phase, created_at, updated_at, record)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (idempotency_key) DO NOTHING`,
      )
      .run(...this.params(record));
    return sqliteChanges(result) > 0;
  }

  async put(record: TransferRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO parabola_transfers (idempotency_key, phase, created_at, updated_at, record)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (idempotency_key) DO UPDATE SET
          phase = excluded.phase,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at,
          record = excluded.record`,
      )
      .run(...this.params(record));
  }

  async delete(idempotencyKey: string): Promise<void> {
    this.db
      .prepare("DELETE FROM parabola_transfers WHERE idempotency_key = ?")
      .run(idempotencyKey);
    this.db
      .prepare("DELETE FROM parabola_transfer_leases WHERE idempotency_key = ?")
      .run(idempotencyKey);
  }

  async claim(
    idempotencyKey: string,
    owner: string,
    leaseMs: number,
  ): Promise<TransferClaim> {
    assertOwner(owner);
    assertLeaseMs(leaseMs);
    const now = this.now();
    const result = this.db
      .prepare(
        `INSERT INTO parabola_transfer_leases (idempotency_key, owner, expires_at)
        VALUES (?, ?, ?)
        ON CONFLICT (idempotency_key) DO UPDATE SET
          owner = excluded.owner,
          expires_at = excluded.expires_at
        WHERE parabola_transfer_leases.owner = excluded.owner
           OR parabola_transfer_leases.expires_at <= ?`,
      )
      .run(idempotencyKey, owner, now + leaseMs, now);
    const status = sqliteChanges(result) > 0 ? "claimed" : "busy";
    const record = await this.get(idempotencyKey);
    return record ? { status, record } : { status };
  }

  async renew(
    idempotencyKey: string,
    owner: string,
    leaseMs: number,
  ): Promise<boolean> {
    assertOwner(owner);
    assertLeaseMs(leaseMs);
    const now = this.now();
    const result = this.db
      .prepare(
        `UPDATE parabola_transfer_leases SET expires_at = ?
        WHERE idempotency_key = ? AND owner = ? AND expires_at > ?`,
      )
      .run(now + leaseMs, idempotencyKey, owner, now);
    return sqliteChanges(result) > 0;
  }

  async release(idempotencyKey: string, owner: string): Promise<void> {
    assertOwner(owner);
    this.db
      .prepare(
        "DELETE FROM parabola_transfer_leases WHERE idempotency_key = ? AND owner = ?",
      )
      .run(idempotencyKey, owner);
  }

  private params(record: TransferRecord) {
    return [
      record.idempotencyKey,
      record.phase,
      record.createdAt,
      record.updatedAt,
      serializeJson(record),
    ] as const;
  }
}
