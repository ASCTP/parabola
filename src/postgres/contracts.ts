export interface SqlQueryResult<Row = Record<string, unknown>> {
  readonly rows: readonly Row[];
  readonly rowCount: number | null;
}

/**
 * Minimal PostgreSQL client contract satisfied by `pg` (`Pool` / `Client`)
 * directly and by `postgres` (postgres.js) through a one-line adapter.
 */
export interface SqlClient {
  query<Row = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[],
  ): Promise<SqlQueryResult<Row>>;
}

export interface PostgresStoreOptions {
  /** PostgreSQL schema name (default: `"public"`). */
  schema?: string;
  /** Table storing transfer records (default: `"parabola_transfers"`). */
  tableName?: string;
  /** Table storing row-level leases (default: `"parabola_transfer_leases"`). */
  leaseTableName?: string;
  /** Table storing schema migration versions (default: `"parabola_schema_migrations"`). */
  migrationsTableName?: string;
  /** Table storing webhook endpoints (default: `"parabola_webhook_endpoints"`). */
  webhookEndpointTableName?: string;
  /** Table storing webhook deliveries (default: `"parabola_webhook_deliveries"`). */
  webhookDeliveryTableName?: string;
}

export class PostgresSchemaVersionError extends Error {
  readonly databaseVersion: number;
  readonly supportedVersion: number;

  constructor(databaseVersion: number, supportedVersion: number) {
    super(
      `PostgreSQL schema version ${databaseVersion} is newer than supported version ${supportedVersion}`,
    );
    this.name = "PostgresSchemaVersionError";
    this.databaseVersion = databaseVersion;
    this.supportedVersion = supportedVersion;
  }
}

const IDENTIFIER_PATTERN = /^[a-z_][a-z0-9_]*$/i;

export function assertSqlIdentifier(name: string, label: string): string {
  if (!IDENTIFIER_PATTERN.test(name)) {
    throw new RangeError(
      `Invalid SQL identifier for ${label}: ${JSON.stringify(name)}`,
    );
  }
  return name;
}

export interface ResolvedPostgresTables {
  readonly schema: string;
  readonly transfers: string;
  readonly leases: string;
  readonly migrations: string;
  readonly webhookEndpoints: string;
  readonly webhookDeliveries: string;
}

export function resolvePostgresTables(
  options: PostgresStoreOptions = {},
): ResolvedPostgresTables {
  const schema = assertSqlIdentifier(options.schema ?? "public", "schema");
  const tableName = assertSqlIdentifier(
    options.tableName ?? "parabola_transfers",
    "tableName",
  );
  const leaseTableName = assertSqlIdentifier(
    options.leaseTableName ?? "parabola_transfer_leases",
    "leaseTableName",
  );
  const migrationsTableName = assertSqlIdentifier(
    options.migrationsTableName ?? "parabola_schema_migrations",
    "migrationsTableName",
  );
  const webhookEndpointTableName = assertSqlIdentifier(
    options.webhookEndpointTableName ?? "parabola_webhook_endpoints",
    "webhookEndpointTableName",
  );
  const webhookDeliveryTableName = assertSqlIdentifier(
    options.webhookDeliveryTableName ?? "parabola_webhook_deliveries",
    "webhookDeliveryTableName",
  );

  return {
    schema,
    transfers: `"${schema}"."${tableName}"`,
    leases: `"${schema}"."${leaseTableName}"`,
    migrations: `"${schema}"."${migrationsTableName}"`,
    webhookEndpoints: `"${schema}"."${webhookEndpointTableName}"`,
    webhookDeliveries: `"${schema}"."${webhookDeliveryTableName}"`,
  };
}
