import {
  PostgresSchemaVersionError,
  type PostgresStoreOptions,
  type ResolvedPostgresTables,
  resolvePostgresTables,
  type SqlClient,
} from "./contracts.js";

export const POSTGRES_SCHEMA_VERSION = 2 as const;

export interface PostgresMigrationResult {
  readonly currentVersion: number;
  readonly applied: boolean;
}

interface PostgresMigration {
  readonly version: number;
  statements(tables: ResolvedPostgresTables): readonly string[];
}

/**
 * Schema steps in version order. A database at version N runs every step
 * above N, so upgrading from any earlier release creates only what is missing.
 */
const MIGRATIONS: readonly PostgresMigration[] = [
  {
    version: 1,
    statements: (tables) => [
      `CREATE TABLE IF NOT EXISTS ${tables.transfers} (
        idempotency_key TEXT PRIMARY KEY,
        phase TEXT NOT NULL,
        from_chain TEXT NOT NULL,
        to_chain TEXT NOT NULL,
        network TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL,
        record JSONB NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS parabola_transfers_phase_updated_idx
      ON ${tables.transfers} (phase, updated_at)`,
      `CREATE INDEX IF NOT EXISTS parabola_transfers_route_network_idx
      ON ${tables.transfers} (from_chain, to_chain, network)`,
      `CREATE INDEX IF NOT EXISTS parabola_transfers_created_key_idx
      ON ${tables.transfers} (created_at, idempotency_key)`,
      `CREATE TABLE IF NOT EXISTS ${tables.leases} (
        idempotency_key TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS parabola_transfer_leases_expires_idx
      ON ${tables.leases} (expires_at)`,
    ],
  },
  {
    version: 2,
    // Block numbers are decimal strings so values above 2^53 survive;
    // updated_at is a double because the file store accepts any finite
    // non-negative number there.
    statements: (tables) => [
      `CREATE TABLE IF NOT EXISTS ${tables.cursors} (
        stream TEXT PRIMARY KEY,
        block_number TEXT NOT NULL,
        previous_block_number TEXT,
        block_hash TEXT NOT NULL,
        updated_at DOUBLE PRECISION NOT NULL,
        schema_version INTEGER
      )`,
    ],
  },
];

export async function migratePostgres(
  client: SqlClient,
  options: PostgresStoreOptions = {},
): Promise<PostgresMigrationResult> {
  const tables = resolvePostgresTables(options);

  await client.query(`
    CREATE TABLE IF NOT EXISTS ${tables.migrations} (
      version INTEGER PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  const versionRes = await client.query<{ version: number | string }>(
    `SELECT COALESCE(MAX(version), 0) AS version FROM ${tables.migrations}`,
  );
  const existingVersion = Number(versionRes.rows[0]?.version ?? 0);

  if (existingVersion > POSTGRES_SCHEMA_VERSION) {
    throw new PostgresSchemaVersionError(
      existingVersion,
      POSTGRES_SCHEMA_VERSION,
    );
  }

  const pending = MIGRATIONS.filter(
    (migration) => migration.version > existingVersion,
  );
  for (const migration of pending) {
    for (const statement of migration.statements(tables)) {
      await client.query(statement);
    }
    await client.query(
      `INSERT INTO ${tables.migrations} (version) VALUES ($1) ON CONFLICT (version) DO NOTHING`,
      [migration.version],
    );
  }

  return {
    currentVersion: POSTGRES_SCHEMA_VERSION,
    applied: pending.length > 0,
  };
}
