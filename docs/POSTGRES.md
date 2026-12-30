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
