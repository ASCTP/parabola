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

## Webhook Stores

`PostgresWebhookEndpointStore` and `PostgresWebhookDeliveryStore` keep webhook endpoints and deliveries in the same database as the transfer records. `migratePostgres()` creates their tables (`parabola_webhook_endpoints` and `parabola_webhook_deliveries` by default, or `webhookEndpointTableName` and `webhookDeliveryTableName`).

```ts
import { Pool } from "pg";
import {
  migratePostgres,
  PostgresWebhookDeliveryStore,
  PostgresWebhookEndpointStore,
} from "@asctp/parabola/postgres";
import { WebhookDispatcher } from "@asctp/parabola/webhooks";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
await migratePostgres(pool);

const dispatcher = new WebhookDispatcher({
  endpointStore: new PostgresWebhookEndpointStore(pool),
  store: new PostgresWebhookDeliveryStore(pool),
});
```

### Several dispatchers, one queue

`PostgresWebhookDeliveryStore` implements the optional `claimDue(now, limit, owner, leaseMs)` method of `WebhookDeliveryStore`, and `WebhookDispatcher` uses it whenever the store has it:

- One statement selects the due deliveries with `FOR UPDATE SKIP LOCKED`, marks them `delivering` and leases them to the dispatcher. Two dispatchers polling at the same moment get different deliveries, so no delivery is attempted twice at once.
- The dispatcher writes each delivery back when it finishes (`delivered`, `pending` with a retry time, or `failed`), which ends the lease. Deliveries it skips because of a rate limit or adaptive backoff are written back as `pending` at once.
- If a dispatcher dies, its deliveries become due again when the lease expires, in `listDue` and `claimDue` alike, and the next dispatcher retries them.
- `claimLeaseMs` (default 5 minutes) sets the lease and must be greater than `timeoutMs`. A delivery that takes longer than the lease can be claimed by another dispatcher. `claimOwner` names the lease holder in the table and defaults to a random id per dispatcher.

Lease times use the `now` passed by the dispatcher, the same clock as `nextAttemptAt`, so keep dispatcher hosts' clocks in sync (NTP).

### Secrets

Endpoint records, signing secrets included, are stored as you pass them in, the same as the file store. Encryption at rest belongs to the database layer: disk or tablespace encryption, or your managed service's storage encryption. Restrict access to the endpoint table as you would to the secrets themselves.
