/** A value both drivers bind as a statement parameter. */
export type SqliteValue = string | number | bigint | Uint8Array | null;

export interface SqliteRunResult {
  readonly changes: number | bigint;
}

export interface SqliteStatement {
  run(...params: SqliteValue[]): SqliteRunResult;
  get(...params: SqliteValue[]): unknown;
  all(...params: SqliteValue[]): unknown[];
}

/**
 * The part of the database API that `node:sqlite` (`DatabaseSync`) and
 * `better-sqlite3` (`Database`) share, so either one can be passed directly.
 * Parabola adds no SQLite dependency of its own.
 */
export interface SqliteDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): SqliteStatement;
}

export class SqliteSchemaVersionError extends Error {
  readonly databaseVersion: number;
  readonly supportedVersion: number;

  constructor(databaseVersion: number, supportedVersion: number) {
    super(
      `SQLite schema version ${databaseVersion} is newer than supported version ${supportedVersion}`,
    );
    this.name = "SqliteSchemaVersionError";
    this.databaseVersion = databaseVersion;
    this.supportedVersion = supportedVersion;
  }
}

export const DEFAULT_SQLITE_BUSY_TIMEOUT_MS = 5_000;

export interface SqliteConnectionOptions {
  /** How long a write waits for another connection's lock (default 5 seconds). */
  busyTimeoutMs?: number;
}

/**
 * Turns on write-ahead logging and sets a busy timeout, so readers do not
 * block the writer and processes sharing the file wait for each other's
 * locks instead of failing with `SQLITE_BUSY`. Call it once per connection,
 * before `migrateSqlite`. WAL needs a file on a local disk; it does not work
 * over network file systems.
 */
export function configureSqlite(
  db: SqliteDatabase,
  options: SqliteConnectionOptions = {},
): void {
  const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_SQLITE_BUSY_TIMEOUT_MS;
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new RangeError("busyTimeoutMs must be a non-negative integer");
  }
  db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
  db.exec("PRAGMA journal_mode = WAL");
}

/**
 * Runs `run` in one write transaction (`BEGIN IMMEDIATE`), committing when it
 * returns and rolling back when it throws. Both drivers are synchronous, so
 * `run` must be too.
 */
export function withSqliteTransaction<T>(db: SqliteDatabase, run: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function sqliteChanges(result: SqliteRunResult): number {
  return Number(result.changes);
}

export function serializeJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    typeof item === "bigint" ? item.toString() : item,
  );
}

export function assertLimit(limit: number | undefined): void {
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 0)) {
    throw new RangeError("limit must be a non-negative integer");
  }
}
