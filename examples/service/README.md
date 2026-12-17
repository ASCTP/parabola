# Parabola reference service

A runnable reference deployment that combines the durable settlement runtime, the indexer
worker, an authenticated HTTP API, signed webhook delivery, and PostgreSQL-backed stores. It
is a standalone pnpm workspace project under `examples/service`; it adds no runtime
dependencies to `@asctp/parabola` itself.

## Quick start

From the repository root:

```bash
pnpm install
pnpm --filter @asctp/parabola-example-service demo
```

`demo` bundles the example, starts the service against an in-memory simulated network, runs
one indexer cycle, executes an Arc-to-Stellar transfer through the JWT-protected API, verifies
the signed webhook at a local receiver, checks the Prometheus `/metrics` endpoint, and exits.
No network, keys, or database are required.

To run the long-lived service locally in simulated mode (file-backed stores in
`.parabola-service`, ephemeral JWT key, printed demo token):

```bash
pnpm --filter @asctp/parabola-example-service start
```

The startup line is JSON with `mode: "simulated"`, the listen URL, and a `demoToken` that has
`transfers:read`, `transfers:write`, and `webhooks:manage` scopes. Use it against `POST
/transfers` with an `Idempotency-Key` header.

To run the PostgreSQL mode, start the compose stack and point the service at it:

```bash
docker compose -f examples/service/compose.yaml up -d postgres prometheus grafana
DATABASE_URL=postgres://parabola:parabola@127.0.0.1:5432/parabola \
PARABOLA_JWT_KEYS='{"keys":[ ... ]}' \
pnpm --filter @asctp/parabola-example-service start
```

Prometheus scrapes `host.docker.internal:8787/metrics`; Grafana listens on `:3000`
(`admin`/`admin`) with the Prometheus datasource and the `Parabola Service` dashboard
provisioned from `observability/grafana/dashboards/parabola.json`.

## What each part is and which feature it demonstrates

| Part | File | Library feature demonstrated |
| --- | --- | --- |
| Composition root | `src/service.ts` | Wires `createSettlementRuntime()`, `createIndexerWorker()`, the HTTP API, `WebhookDispatcher`, `WebhookEndpointManager`, and `SettlementMetrics`. `start()` / `stop()` manage the API and worker lifecycle. |
| Runtime and transfer execution | `src/service.ts`, `src/api.ts` | `runtime.execute(params, { idempotencyKey })` from `@asctp/parabola/runtime` claims a lease, persists progress, replays completed keys, and resumes recoverable transfers through `completeMint()`. `runtime.reconcile()` is exposed on `POST /transfers/:key/reconcile`. |
| Indexer worker | `src/service.ts` | `createIndexerWorker()` configured with both Arc (`burns`, `mints`) and Stellar (`burns`, `mints`) streams, `intervalMs`, metrics, and per-stream error isolation. Cursors go through `IndexerCursorStore`. |
| HTTP application API | `src/api.ts` | Application routes on top of the runtime: `POST /transfers` executes a transfer with an `Idempotency-Key`, `GET /transfers[/:key]` reads records, `POST /transfers/:key/reconcile` applies evidence, and `DELETE`/`GET`/`POST /webhooks/endpoints` manage endpoints. Every request records `parabola_api_requests_total` and `parabola_api_request_duration_ms`. |
| JWT authentication and scopes | `src/auth.ts` | Bearer JWT verification against a key set (JWKS-style `kid` lookup, RS256/ES256/HS256 signatures, `exp`/`nbf`/`iss`/`aud`, and `scope`/`scp` claims). Scopes: `transfers:write`, `transfers:read`, `webhooks:manage` (or `*`). `/health` and `/metrics` are public. |
| Signer secret loading | `src/secrets.ts`, `src/signers.ts` | `SecretProvider` interface with `EnvSecretProvider` reading `ARC_PRIVATE_KEY` and `STELLAR_SECRET_KEY`, used to build a real viem `ArcSigner` and Stellar `StellarSigner` per request. |
| Webhooks | `src/service.ts`, `src/api.ts` | `WebhookEndpointManager` validates and stores endpoints; `WebhookDispatcher` enqueues `transferWebhookEvent()` events with deterministic event ids, signs bodies with HMAC-SHA256, retries, and dispatches due deliveries. Endpoint changes apply without rebuilding the dispatcher. |
| PostgreSQL stores | `src/postgres-stores.ts`, `src/pg-wire.ts` | `PostgresTransferStore` implements `TransferStore` with atomic keyed inserts and row-level lease claims (`INSERT ... ON CONFLICT ... WHERE expires <= now OR owner = $2`); `PostgresIndexerCursorStore` implements `IndexerCursorStore`. Both run against a dependency-free PostgreSQL wire client (`PgWireClient`) with SCRAM-SHA-256/MD5/cleartext auth and extended-query parameter binding. |
| Prometheus metrics | `src/metrics.ts` | `PrometheusMetrics` implements `SettlementMetrics` and renders Prometheus text 0.0.4 (`# HELP`, `# TYPE`, labels, histogram buckets/sum/count) using `PARABOLA_METRIC_DEFINITIONS` and recommended histogram boundaries. |
| Simulated network | `src/simulated-network.ts` | In-memory `SettlementKernel` and simulated cursor sync for Arc and Stellar streams. It records burns/mints, supports a forced post-burn attestation failure to exercise crash recovery, and keeps the CI test offline. |
| Compose stack | `compose.yaml`, `observability/` | PostgreSQL 16, Prometheus, and Grafana with provisioned datasource, dashboard provider, and the shipped `Parabola Service` dashboard for API, indexer, webhook, and transfer metrics. |

## API example

```bash
curl -X POST http://127.0.0.1:8787/transfers \
  -H "authorization: Bearer $TOKEN" \
  -H "content-type: application/json" \
  -H "idempotency-key: order-123" \
  -d '{
    "from": "arc",
    "to": "stellar",
    "amount": "10.00",
    "recipient": "GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI",
    "speed": "standard"
  }'
```

The response contains the stored `transfer` record and the `result`. A repeated request with
the same idempotency key replays the recorded result; a request whose body differs from the
original returns `409`. A post-burn failure returns `502` with `burnTxHash`, and retrying the
same key after a restart resumes the mint instead of repeating the burn. The service rejects
a request whose `network` differs from `PARABOLA_NETWORK` (defaults to `testnet`).

## Environment variables

See `.env.example`. Important values:

- `DATABASE_URL` — when set, uses PostgreSQL stores and requires `PARABOLA_JWT_KEYS`; when
  omitted, runs the simulated network with file stores and an ephemeral JWT key.
- `PARABOLA_JWT_KEYS` — JWKS object `{"keys":[...]}` or JSON array of JWKs.
- `PARABOLA_JWT_ISSUER`, `PARABOLA_JWT_AUDIENCE` — optional expected claims.
- `ARC_PRIVATE_KEY`, `STELLAR_SECRET_KEY` — signer secrets read through `EnvSecretProvider`.
- `PARABOLA_WEBHOOK_URL`, `PARABOLA_WEBHOOK_SECRET` — optional default endpoint seeded through
  `WebhookEndpointManager` on startup.
- `PARABOLA_NETWORK` — `testnet` (default) or explicit `mainnet`.
- `PARABOLA_HOST`, `PARABOLA_PORT`, `PARABOLA_DATA_DIR`, indexer stream settings.

## Dependencies on other issues (status on this baseline)

The referenced foundational issues were not present on this repository baseline, so the
example ships minimal, clearly scoped structural equivalents inside `examples/service` rather
than failing or modifying the core library:

- **#83 PostgreSQL transfer store with row-level leases** — not present in `src/`; implemented
  as `PostgresTransferStore` and `PostgresIndexerCursorStore` here, on the core `TransferStore`
  and `IndexerCursorStore` contracts. The dependency-free `PgWireClient` is intentionally
  minimal (single connection, no TLS/pooling); use a pooled PostgreSQL driver adapter in
  `SqlClient` for production scale.
- **#107 JWT bearer authentication with key sets and scopes** — the core HTTP API only supports
  a single static bearer token. The example adds `JwtVerifier` with key sets, claim validation,
  and scopes around its application routes in `src/auth.ts`.
- **#120 Prometheus text exposition and metrics routes** — core ships `SettlementMetrics` and
  `PARABOLA_METRIC_DEFINITIONS`, not a Prometheus text exporter or route. `PrometheusMetrics`
  and `GET /metrics` in the example provide that exposition.
- **Grafana dashboards** — no dashboard JSON was shipped in the repository, so
  `observability/grafana/dashboards/parabola.json` ships one built from the metric definitions
  for the compose stack.

## Tests

The end-to-end test lives at `tests/service-example.test.ts` and runs as part of the root
`pnpm test` / `pnpm test:coverage` in CI with no network or database. It verifies a transfer,
a simulated crash and resume from persisted stores, webhook signature/replay protection,
endpoint management routes, and Prometheus metrics. A PostgreSQL round-trip test is skipped
unless `PARABOLA_TEST_DATABASE_URL` is set:

```bash
PARABOLA_TEST_DATABASE_URL=postgres://parabola:parabola@127.0.0.1:5432/parabola \
pnpm exec vitest run tests/service-example.test.ts
```
