# Settlement export

`parabola export`, `GET /transfers/export` and `exportTransfers()` write the transfers created in a time range as one row per transfer, in newline-delimited JSON (NDJSON) or CSV, for finance and analytics tools. All three produce the same rows from the same schema.

The rows are streamed: the store is read a page at a time through its indexed `query()` (stores without one are listed once and paged in memory), and output waits for the destination to drain, so a large range is never held in memory.

## Running an export

```sh
# CSV for January, to a file
parabola export --from 2026-01-01T00:00:00Z --to 2026-01-31T23:59:59Z --format csv --out january.csv

# NDJSON on stdout (the default format); bounds may also be epoch milliseconds
parabola export --from 1767225600000 > transfers.ndjson
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--from <time>` | none | Transfers created at or after this time (ISO 8601 or epoch ms) |
| `--to <time>` | none | Transfers created at or before this time (ISO 8601 or epoch ms) |
| `--format <ndjson\|csv>` | `ndjson` | Row format |
| `--out <path>` | stdout | Write to a file instead of stdout |
| `--store-dir <path>` | `.parabola/transfers` | Transfer store directory |
| `--store-url <url>` | `PARABOLA_STORE_URL` | Read from a remote store server instead |
| `--store-token <value>` | `PARABOLA_STORE_TOKEN` | Bearer token for the remote store |

The rows go to stdout or `--out`; the row count goes to stderr.

Over HTTP, `GET /transfers/export?from=<time>&to=<time>&format=<ndjson|csv>` returns the same rows with `Content-Type: application/x-ndjson` or `text/csv`. A bad format or bound, or `from` after `to`, is a `400` before anything is streamed.

```ts
import { exportTransfers } from "@asctp/parabola/execution";

await exportTransfers(store, { format: "csv", output: process.stdout, from: "2026-01-01T00:00:00Z" });
```

## Row schema (version 1.0)

The JSON Schema is [`docs/schemas/settlement-export.v1.schema.json`](./schemas/settlement-export.v1.schema.json), and the tests validate sample output against it. CSV files have a header row with these column names, in this order. Cells containing a comma, a double quote or a line break are quoted, with quotes doubled (RFC 4180). Fields a transfer does not have yet are empty strings.

| # | Column | Type | Meaning |
| --- | --- | --- | --- |
| 1 | `schemaVersion` | string | Always `"1.0"` for this version |
| 2 | `idempotencyKey` | string | The transfer's idempotency key |
| 3 | `route` | string | `from->to`, for example `arc->stellar` |
| 4 | `from` | string | Source chain: `arc` or `stellar` |
| 5 | `to` | string | Destination chain: `arc` or `stellar` |
| 6 | `network` | string | `mainnet` or `testnet` |
| 7 | `amount` | string | Amount as a decimal string |
| 8 | `fee` | string | Fee as a decimal string, or empty |
| 9 | `transferMode` | string | Transfer mode (`fast` or `standard`), or empty |
| 10 | `recipient` | string | Destination address |
| 11 | `sourceAddress` | string | Source address, or empty |
| 12 | `burnTxHash` | string | Burn transaction hash, or empty |
| 13 | `attestationHash` | string | Attestation hash, or empty |
| 14 | `mintTxHash` | string | Mint transaction hash, or empty |
| 15 | `createdAt` | string | When the transfer was created (ISO 8601, UTC) |
| 16 | `updatedAt` | string | When the transfer last changed (ISO 8601, UTC) |
| 17 | `durationMs` | number | `updatedAt` minus `createdAt` in milliseconds, never negative |
| 18 | `phase` | string | The transfer's phase at export time, for example `minted` or `failed` |
| 19 | `error` | string | The recorded error message, or empty |

The time range applies to `createdAt`, the field the stores index.

## Compatibility

Column names and order are part of the public API, as described in [COMPATIBILITY.md](../COMPATIBILITY.md#settlement-export-schema). Within schema version `1.x`, columns are only ever added at the end. Renaming, removing or reordering a column, or changing a column's meaning, ships as a new schema version with its own `schemaVersion` value and schema file.
