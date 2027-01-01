# PostgreSQL Transfer Store

`@asctp/parabola/postgres` provides `PostgresTransferStore` and `migratePostgres()` over a minimal `SqlClient` interface with zero added runtime dependencies.

## Adapters

### Using `pg` (`node-postgres`)

`pg.Pool` satisfies `SqlClient` directly:

```ts
import { Pool } from "pg";
import { migratePostgres, PostgresTransferStore } from "@asctp/parabola/postgres";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
await migratePostgres(pool);

const store = new PostgresTransferStore(pool);
```

### Using `postgres` (`postgres.js`)

```ts
import postgres from "postgres";
import {
  migratePostgres,
  PostgresTransferStore,
  type SqlClient,
} from "@asctp/parabola/postgres";

const sql = postgres(process.env.DATABASE_URL!);
const client: SqlClient = {
  async query(text, params = []) {
    const rows = await sql.unsafe(text, params as never[]);
    return { rows: [...rows] as never[], rowCount: rows.count };
  },
};

await migratePostgres(client);
const store = new PostgresTransferStore(client);
```

## Lease Semantics

- `claim`, `renew`, and `release` execute as single atomic SQL statements using PostgreSQL's database clock (`NOW()`), ensuring exclusivity across hosts regardless of clock skew or transaction isolation level.
- `migratePostgres()` is idempotent and refuses to run with `PostgresSchemaVersionError` if the database contains a schema version newer than the library supports.

## Indexer Cursor Store

`PostgresIndexerCursorStore` keeps indexer progress in the same database as the transfer records, so a lost cursor file no longer means a rescan from the start. `migratePostgres()` creates its table (`parabola_indexer_cursors` by default, or `cursorTableName`).

```ts
import { Pool } from "pg";
import {
  migratePostgres,
  PostgresIndexerCursorStore,
  PostgresTransferStore,
} from "@asctp/parabola/postgres";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
await migratePostgres(pool);

const transfers = new PostgresTransferStore(pool);
const cursors = new PostgresIndexerCursorStore(pool);
```

- Cursors are validated exactly like the memory and file stores: a non-empty stream, a non-negative block number, a 32-byte hex block hash and a non-negative finite `updatedAt`, with the same `InvalidIndexerCursorError` messages.
- Block numbers are stored as decimal strings, so values above `Number.MAX_SAFE_INTEGER` round trip exactly.
- A `put` may move a cursor backward, because reorg handling rewinds cursors. Each write keeps the block number it replaced, and `previousBlockNumber(stream)` returns it for diagnostics.

## Schema Versions

`migratePostgres()` applies numbered steps in order and records each one, so a database created by an earlier release gains only what it is missing.

| Version | Adds |
| --- | --- |
| 1 | Transfer and lease tables |
| 2 | Indexer cursor table |
