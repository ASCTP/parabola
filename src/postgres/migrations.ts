import {
  PostgresSchemaVersionError,
  type PostgresStoreOptions,
  resolvePostgresTables,
  type SqlClient,
} from "./contracts.js";

export const POSTGRES_SCHEMA_VERSION = 1 as const;

export interface PostgresMigrationResult {
  readonly currentVersion: number;
  readonly applied: boolean;
}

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

  if (existingVersion === POSTGRES_SCHEMA_VERSION) {
    return {
      currentVersion: existingVersion,
      applied: false,
    };
  }

  await client.query(`
    CREATE TABLE IF NOT EXISTS ${tables.transfers} (
      idempotency_key TEXT PRIMARY KEY,
      phase TEXT NOT NULL,
      from_chain TEXT NOT NULL,
      to_chain TEXT NOT NULL,
      network TEXT NOT NULL,
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL,
      record JSONB NOT NULL
    )
  `);

  await client.query(`
    CREATE INDEX IF NOT EXISTS parabola_transfers_phase_updated_idx
    ON ${tables.transfers} (phase, updated_at)
  `);

  await client.query(`
    CREATE INDEX IF NOT EXISTS parabola_transfers_route_network_idx
    ON ${tables.transfers} (from_chain, to_chain, network)
  `);

  await client.query(`
    CREATE INDEX IF NOT EXISTS parabola_transfers_created_key_idx
    ON ${tables.transfers} (created_at, idempotency_key)
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS ${tables.leases} (
      idempotency_key TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL
    )
  `);

  await client.query(`
    CREATE INDEX IF NOT EXISTS parabola_transfer_leases_expires_idx
    ON ${tables.leases} (expires_at)
  `);

  await client.query(
    `INSERT INTO ${tables.migrations} (version) VALUES ($1) ON CONFLICT (version) DO NOTHING`,
    [POSTGRES_SCHEMA_VERSION],
  );

  return {
    currentVersion: POSTGRES_SCHEMA_VERSION,
    applied: true,
  };
}
