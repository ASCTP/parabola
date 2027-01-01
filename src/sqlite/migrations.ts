import {
  type SqliteDatabase,
  SqliteSchemaVersionError,
  withSqliteTransaction,
} from "./contracts.js";

export const SQLITE_SCHEMA_VERSION = 1 as const;

export interface SqliteMigrationResult {
  readonly currentVersion: number;
  readonly applied: boolean;
}

// Times are REAL because the memory and file stores accept any finite number.
const SCHEMA_V1 = `
  CREATE TABLE IF NOT EXISTS parabola_transfers (
    idempotency_key TEXT PRIMARY KEY,
    phase TEXT NOT NULL,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL,
    record TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS parabola_transfers_phase_updated_idx
    ON parabola_transfers (phase, updated_at);
  CREATE INDEX IF NOT EXISTS parabola_transfers_created_key_idx
    ON parabola_transfers (created_at, idempotency_key);
  CREATE TABLE IF NOT EXISTS parabola_transfer_leases (
    idempotency_key TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    expires_at REAL NOT NULL
  );
  CREATE TABLE IF NOT EXISTS parabola_indexer_cursors (
    stream TEXT PRIMARY KEY,
    block_number TEXT NOT NULL,
    previous_block_number TEXT,
    block_hash TEXT NOT NULL,
    updated_at REAL NOT NULL,
    schema_version INTEGER
  );
  CREATE TABLE IF NOT EXISTS parabola_webhook_endpoints (
    id TEXT PRIMARY KEY,
    record TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS parabola_webhook_deliveries (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    next_attempt_at REAL NOT NULL,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL,
    record TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS parabola_webhook_deliveries_due_idx
    ON parabola_webhook_deliveries (status, next_attempt_at, created_at, id);
  CREATE INDEX IF NOT EXISTS parabola_webhook_deliveries_status_updated_idx
    ON parabola_webhook_deliveries (status, updated_at, id);
`;

/**
 * Creates the tables for all four SQLite stores and records the schema
 * version. Safe to run on every start, from several processes at once: the
 * work happens in one write transaction, and a second run changes nothing.
 * Refuses, with `SqliteSchemaVersionError`, a database written by a newer
 * release.
 */
export function migrateSqlite(db: SqliteDatabase): SqliteMigrationResult {
  return withSqliteTransaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS parabola_schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at INTEGER NOT NULL
      )
    `);
    const row = db
      .prepare(
        "SELECT COALESCE(MAX(version), 0) AS version FROM parabola_schema_migrations",
      )
      .get() as { version: number | bigint } | undefined;
    const existingVersion = Number(row?.version ?? 0);

    if (existingVersion > SQLITE_SCHEMA_VERSION) {
      throw new SqliteSchemaVersionError(
        existingVersion,
        SQLITE_SCHEMA_VERSION,
      );
    }
    if (existingVersion === SQLITE_SCHEMA_VERSION) {
      return { currentVersion: existingVersion, applied: false };
    }

    db.exec(SCHEMA_V1);
    db.prepare(
      "INSERT INTO parabola_schema_migrations (version, applied_at) VALUES (?, ?)",
    ).run(SQLITE_SCHEMA_VERSION, Date.now());
    return { currentVersion: SQLITE_SCHEMA_VERSION, applied: true };
  });
}
