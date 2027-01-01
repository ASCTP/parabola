# SQLite Stores

`@asctp/parabola/sqlite` keeps transfers, indexer cursors, webhook endpoints and webhook deliveries in one SQLite file, for single host deployments that want durable state without running a database server. It adds no dependency: pass a connection from `node:sqlite` (Node 22 and later) or `better-sqlite3`, which share the small `SqliteDatabase` interface the stores use (`prepare` and `exec`).

## Setup

### Using `node:sqlite`

```ts
import { DatabaseSync } from "node:sqlite";
import {
  configureSqlite,
  migrateSqlite,
  SqliteIndexerCursorStore,
  SqliteTransferStore,
  SqliteWebhookDeliveryStore,
  SqliteWebhookEndpointStore,
} from "@asctp/parabola/sqlite";

const db = new DatabaseSync("./parabola.db");
configureSqlite(db); // WAL and a 5 second busy timeout
migrateSqlite(db);

const transfers = new SqliteTransferStore(db);
const cursors = new SqliteIndexerCursorStore(db);
const endpoints = new SqliteWebhookEndpointStore(db);
const deliveries = new SqliteWebhookDeliveryStore(db);
```

### Using `better-sqlite3`

```ts
import Database from "better-sqlite3";
import { configureSqlite, migrateSqlite, SqliteTransferStore } from "@asctp/parabola/sqlite";

const db = new Database("./parabola.db");
configureSqlite(db);
migrateSqlite(db);

const transfers = new SqliteTransferStore(db);
```

## Helpers

- `configureSqlite(db, { busyTimeoutMs })` turns on write-ahead logging (`PRAGMA journal_mode = WAL`) and sets `PRAGMA busy_timeout`, 5 seconds by default (`DEFAULT_SQLITE_BUSY_TIMEOUT_MS`). With WAL, readers do not block the writer. With the busy timeout, a process waits for another's lock instead of failing with `SQLITE_BUSY`. Call it once per connection. WAL needs the file on a local disk, not a network file system.
- `migrateSqlite(db)` creates every table in one write transaction and records the schema version (`SQLITE_SCHEMA_VERSION`). It is safe to run on every start and from several processes at once. It throws `SqliteSchemaVersionError` for a database written by a newer release.
- `withSqliteTransaction(db, run)` runs a synchronous function in `BEGIN IMMEDIATE` … `COMMIT`, and rolls back if it throws. It works the same with both drivers (`node:sqlite` has no transaction helper of its own).

## Leases across processes

`SqliteTransferStore` keeps leases in their own table. `claim`, `renew` and `release` are each one conditional statement: an upsert that only takes over an expired or already-owned lease, an update that only extends a live lease for its owner, and a delete that only removes the owner's lease. SQLite runs each statement atomically, so processes sharing the file never hold the same lease at once. Expiry uses the host clock (`Date.now`, or the `now` option), which every process on one host shares.

## Stored values

- Records are JSON text. `bigint` values are written as decimal strings, as in the file stores.
- Cursor block numbers are decimal strings, so values above `Number.MAX_SAFE_INTEGER` round trip exactly. Cursors are validated exactly like the memory and file stores. A `put` may rewind a cursor, and `previousBlockNumber(stream)` returns the block number the latest write replaced.
- Webhook endpoints, signing secrets included, are stored as given, the same as the file store. Protect the database file, and its `-wal` and `-shm` companions, as you would the secrets.
