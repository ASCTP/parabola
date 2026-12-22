# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Sanctions and compliance screening before the burn. `ScreeningProvider.screen()` in `@asctp/parabola/providers` returns `allow`, `deny` or `review` with a reference, a reason and an optional expiry, and `LocalListScreeningProvider` is a reference implementation over configured deny, review and allowed lists. `executeTransfer()` and `SettlementRuntime.execute()` accept `screening` and screen last, after any approval hold. A denial throws `ScreeningDeniedError` and makes no chain call, a review holds the transfer in `awaiting_approval`, and an expired decision is screened again. A provider failure or timeout fails closed with `ScreeningUnavailableError` by default. `failOpen` is unsafe and marks the record. Requests carry only the route, amount and addresses. `assertScreeningProviderConforms()` in `@asctp/parabola/conformance` checks any provider, and `parabola_screening_decisions_total` and `parabola_screening_failures_total` count decisions and failures.
- Approval holds for transfers in `@asctp/parabola/execution`. `executeTransfer()` and `SettlementRuntime.execute()` accept `approval: { required, minAmount?, expiresInMs? }` and `requestedBy`. A transfer that needs approval moves to the new `awaiting_approval` phase before any chain call and throws `TransferAwaitingApprovalError`. `approveTransfer()` and `rejectTransfer()` record the approver and time, refuse the requester and repeated approvers, and move the record to `planned` once enough distinct approvers agree, or to `failed` on a rejection. Executing the same key again then burns. `expireApprovals()` fails requests past their expiry, and `listPendingApprovals()` lists the rest. The CLI adds `parabola approvals list|approve|reject`, and webhooks add `transfer.approval_requested` and `transfer.approved`.
- `@asctp/parabola-react` package (`packages/react`) with typed transfer state machine (`transferHookReducer`) and StrictMode/unmount-safe cancellable query runner (`runCancellableQuery`).
- Circle Iris reattestation support for expired fast-transfer attestations (`requestReattestation()`, `isAttestationExpired()`, `reattestAndPoll()`, and `ReattestationError`).
- Arc log subscription streaming with automatic range-polling fallback. `watchArcBurns()` and `watchArcMints()` in `@asctp/parabola/indexer` (and on `SettlementRuntime` in `@asctp/parabola/runtime`) subscribe to Arc `DepositForBurn` and `MessageReceived` logs over WebSocket, decode them with the existing decoders, reconcile matches against the store, suppress duplicate deliveries, and advance the cursor only after events are reconciled. On disconnect, the watcher reconnects with exponential backoff and backfills missed blocks using the existing range indexer before resuming live delivery. Testnet defaults to `ARC_TESTNET.wsUrl` with an optional `wsUrl` override; mainnet has no primary public WebSocket endpoint and falls back to range polling unless a `wsUrl` (or custom `transport`) is supplied.
- Stream observability metrics in `@asctp/parabola/observability`: `parabola_indexer_stream_state` (gauge for `connected`, `reconnecting`, `backfilling`, and `polling`), `parabola_indexer_stream_events_total`, and `parabola_indexer_stream_reconnects_total`.
- Optional per-stream mode (`"poll" | "stream"`) on `createIndexerWorker()` (`arc.mode`, `arc.burns`, `arc.mints`, `arc.wsUrl`) and `--arc-mode` / `--arc-ws-url` flags on `parabola sync`.
- AWS Terraform module in `terraform/modules/parabola-aws` that deploys the API, indexer worker, and store server roles on ECS Fargate behind HTTPS load balancers, an encrypted RDS PostgreSQL instance with backups and an RDS-managed master password secret, least-path security groups, and retained CloudWatch log groups. Includes minimal and high availability examples, mocked-provider plan tests run in CI, a cost-driver guide, and a documented testnet apply procedure. Secret values are never accepted as defaults or exposed as outputs.
- Live transfer event streaming (`GET /events`) and OpenAPI 3.1 specification (`GET /openapi.json`, `createApiOpenApiDocument()`) in `@asctp/parabola/api`. `GET /events` streams `text/event-stream` updates carrying `TransferWebhookEvent` payloads on transfer phase changes, supports `idempotencyKey`, `phase`, and `route` query filters, `Last-Event-ID` resumption from a bounded in-memory replay buffer, periodic keepalives, idle connection timeouts, multi-token (`tokens`) per-token connection limits, and SSE connection/event metrics (`parabola_api_sse_connections_active`, `parabola_api_sse_connections_total`, `parabola_api_sse_events_sent_total`).
- Store-level transfer change notifications via optional `TransferStore.subscribe()`, implemented directly on `MemoryTransferStore`, via modification-time polling on `FileTransferStore` (`FileTransferStoreOptions.pollIntervalMs`), and via the `GET /events` change stream on `createStoreServer()` and `RemoteTransferStore` (`RemoteTransferStoreOptions.reconnectDelayMs`).
- Tree-shaking metadata and per-entrypoint bundle budgets. The bundle audit bundles every published entry point with dependencies, checks Brotli-compressed size limits, and verifies that the browser-facing root entry point builds for a browser target without Node built-ins.
- Helm chart at `deploy/helm/parabola` for the API, indexer worker, and store server. It includes services and optional ingresses for the server roles, health probes with a startup probe for the store server, pod disruption budgets, resource requests and limits, and a service account. Values support exactly one of file (persistent volume), PostgreSQL (existing secret), or remote store modes, reject inline secret values, and reference all tokens and connection strings from existing Kubernetes Secrets. Chart fixtures are covered by `pnpm test:helm`, `tests/helm-chart.test.ts`, and a kind cluster readiness job in CI.
- Remote store configuration in the operator CLI. `list`, `reconcile`, `resolve`, `sync`, `serve`, and `inbox` accept `--store-url` and `--store-token` or `PARABOLA_STORE_URL` and `PARABOLA_STORE_TOKEN`, switching from local file stores to `RemoteTransferStore` and `RemoteIndexerCursorStore`.
- Solana route support in `estimateFee()` via the shared `ROUTE_CAPABILITIES` table (domains, decimals, and fast-transfer availability with automatic standard-mode fallback).
- `destinationCaller` support for binding destination mints to a specific submitter: `encodeDestinationCaller()`, `assertDestinationCallerMatches()`, `ZERO_DESTINATION_CALLER`, `DestinationCallerMismatchError`, and `destinationCaller` on `TransferOptionsBase` and `TransferRecord`.
- Configurable adapter validators, a shared chain adapter test kit, and a Solana devnet live probe in `@asctp/parabola/conformance`. `assertChainAdapterConforms()`, `assertSettlementDependenciesConform()`, and `probeChainAdapter()` now accept `ChainAdapterValidators` hooks (`validateChain`, `validateTransactionHash`, `validateRecipient`) and custom chain sets so non-EVM adapters can declare their own formats. Exported presets (`arcAdapterValidators`, `stellarAdapterValidators`, `solanaAdapterValidators`) and format helpers (`createAllowedChainsValidator`, `isEvmAddress`, `isEvmTransactionHash`, `isStellarAddress`, `isStellarTransactionHash`, `isSolanaAddress`, `isSolanaTransactionSignature`, `isNonEmptyString`), `runChainAdapterTestKit()`, and `probeSolanaDevnet()` (which skips with a clear message when `SOLANA_PRIVATE_KEY` or `SOLANA_RPC_URL` is unset).
- A container image for every CLI role, running as an unprivileged user with a read-only root file system, with a health check for `serve` and `store`, a `compose.yaml` for a store server, API and indexer worker, and a release workflow that scans the image and publishes it for amd64 and arm64 with provenance. See `docs/container.md`.
- Indexed transfer query contract (`TransferQuery`, `TransferPage`, `TransferPageOptions`, optional `TransferStore.query()`, `queryTransferStore`, `MAX_TRANSFER_PAGE_LIMIT = 200`) across `MemoryTransferStore`, `FileTransferStore`, and `RemoteTransferStore` with stable keyset pagination, `GET /transfers` query parameters on both the operations API and store server, and filter/pagination flags on `parabola list`.
- Supervised indexer worker (`src/worker.ts`): per-stream exponential backoff with jitter, circuit breakers (`closed` / `open` / `half_open` periodic probes), interval jitter, `getStatus()`, supervisor metrics (`parabola_indexer_stream_*`), graceful `drain(deadlineMs)` reporting abandoned work, and CLI `SIGINT`/`SIGTERM` drain handling (`--drain-timeout`) returning non-zero when work is abandoned.
- Liveness and readiness probes (#123): both `createApiServer` and `createStoreServer` now expose unauthenticated `GET /livez` and `GET /readyz` alongside backward-compatible `GET /health`, backed by cached, per-check-timeout dependency probes (`createStoreReadinessCheck`, `createRpcReadinessCheck`, `createIrisReadinessCheck`, `createIndexerFreshnessCheck`, and custom `readinessChecks`), per-check metric gauges (`parabola_probe_check_ok`, `parabola_probe_check_duration_ms`), and OpenAPI documentation in `docs/openapi.json`.
- Observed transfer duration estimates (#78): completed `TransferRecord` entries now record `durationMs`, `TransferStore` exposes `listRecentDurations(query)` across `MemoryTransferStore`, `FileTransferStore`, and `RemoteTransferStore` (via `GET /transfers/durations` on `StoreServer`), `createDurationEstimator(store)` computes median and p90 duration seconds with minimum-sample fallback, `FeeEstimate` adds `estimatedDurationSource` (`"default" | "observed"`) and optional `estimatedDurationP90Seconds`, and `SettlementRuntime.estimateFee` uses observed durations automatically when enough samples exist.
- A recurring transfer scheduler in `demos/scheduler`: cron schedules with time zones, a policy for missed runs, per-schedule limits, a kill switch, and an API and page. Each occurrence is a durable transfer keyed by schedule id and time, so restarts and concurrent schedulers do not send it twice.
- OpenAPI 3.1.0 description and interactive API explorer helpers (`buildApiOpenApiDocument()`, `renderApiExplorerHtml()`, `generateCurlExample()`, `generateClientExample()`, `API_ROUTES`) in `@asctp/parabola/api`.
- Unmatched event inbox with operator review and guarded attach (`EventInboxStore`, `MemoryEventInboxStore`, `FileEventInboxStore`, `RemoteEventInboxStore`, `attachInboxEvent`, `verifyInboxEventForRecord`, `inboxWebhookEvent`). Indexers persist unmatched and ambiguous Arc and Stellar events deduplicated by chain and transaction hash, emit `inbox.event.recorded` webhooks on new entries, and remove entries automatically when matched on a later cycle. Exposed via `parabola inbox list|show|attach`, HTTP API routes (`GET /inbox`, `GET /inbox/:eventId`, bearer-token-guarded `POST /inbox/:eventId/attach`), and remote store server `/inbox` endpoints.
- Versioned record schemas and migrations (`schemaVersion: 2` on `TransferRecord`, `IndexerCursor`, `WebhookEndpoint`, and `WebhookDelivery`; `SchemaMigrationRegistry`, `UnsupportedSchemaVersionError`, `migrateFileStoreDirectory`), lazy read-time upgrades and fail-closed future-version rejection across file stores and `createStoreServer`, `parabola store migrate` with automatic backups, and `docs/schema-migrations.md`.
- Indexer lag and freshness observability (`getIndexerStatus`, `recordIndexerSyncMetrics`, `DEFAULT_INDEXER_THRESHOLDS`): sync cycles record head, cursor, lag, and cursor-age gauges plus cycle/failure/event-outcome counters, `GET /health` reports degraded status and reasons when configured streams exceed lag/freshness thresholds, and `parabola serve` accepts `--health-streams`, `--arc-max-lag`, `--stellar-max-lag`, and `--indexer-max-staleness`. Documented in `docs/indexer-observability.md`.
- Prometheus text exposition and `/metrics` endpoints in `@asctp/parabola/observability` and `@asctp/parabola/api`: `renderPrometheus`, `PrometheusMetrics`, `createPrometheusMetrics` (in-place aggregation with bounded label cardinality and overflow reporting), `GET /metrics` on both the HTTP operations API and store server with `metricsPublic` support, and `docs/openapi.yaml`.
- Read-only store-versus-chain settlement drift audit (`auditSettlement()`) in `@asctp/parabola/indexer` detecting unrecorded burns/mints, missing chain burns/mints, and amount/recipient mismatches.
- Reference service example in `examples/service`. It composes the settlement runtime, Arc and Stellar indexer worker, JWT-authenticated HTTP API with application transfer and endpoint routes, signed webhook dispatcher and endpoint manager, PostgreSQL transfer and cursor stores, Prometheus text metrics, a simulated network for offline tests, and a compose stack with PostgreSQL, Prometheus, and Grafana.
- Caller-supplied `metadata` and `tags` on durable runtime transfer parameters. Metadata is limited to 32 entries with keys of 1-64 characters from `A-Za-z0-9._-` and values of up to 256 printable ASCII characters; tags are limited to 32 unique values of 1-64 characters from `A-Za-z0-9._:/-`. Secret-like values (Stellar secret seeds, PEM private key blocks, secret/token assignments, API keys, JWTs) are rejected with `InvalidTransferMetadataError`. They are persisted on the transfer record, surfaced in API responses, CLI `--json` output, exports, reports, and webhook payloads, and available to `TransferStore.list()` filters (`metadata`, `tags`, `search`), `GET /transfers` query parameters, and `parabola list --metadata/--tag/--search`. Metadata is stored in the transfer store and sent to webhook receivers, never placed on chain.
- Transfer record schema versioning. New records carry `schemaVersion: 2`; legacy plain JSON records are upgraded on read by `migrateTransferRecord()`.
- Optional read-only operator console served by `createApiServer({ console: true })` at `/console` with a strict Content-Security-Policy header (`src/console.ts`, disabled by default).
- Error reporting contract with context scrubbing (#125): `@asctp/parabola/observability` exports `ErrorReporter`, `noopErrorReporter`, `MemoryErrorReporter`, `isUnexpectedError`, `scrubErrorContext`, `redactSensitiveValue`, and `reportUnexpectedError`. `createSettlementRuntime`, `createIndexerWorker`, `createApiServer`, `createStoreServer`, and `WebhookDispatcher` accept `errorReporter`, forwarding unexpected exceptions at most once with deeply scrubbed context while ignoring expected typed errors and isolating reporter failures.
- Pre-flight transfer simulation via `simulateTransfer()` on the root SDK (`@asctp/parabola`) and `SettlementRuntime.simulateTransfer()` (`@asctp/parabola/runtime`), plus the `parabola simulate` CLI command (readable table and `--json`) and read-only `GET /simulate` route on `createApiServer()` (`@asctp/parabola/api`). Runs route, Circle Iris reachability, fee and finality mode, source USDC balance against amount plus fee, source USDC allowance and approval requirement, destination recipient readiness, and destination signer checks without invoking any signing method or broadcasting transactions.
- `create-parabola-app` project scaffolder in `packages/create-parabola-app`. It prompts for a template (`backend`, `next`, or `worker`), a store (`file` or `postgres`), and a network, with non-interactive `--template`, `--store`, and `--network` flags. Each generated project includes `parabola.config.ts`, `.env.example` with empty secret placeholders, a `Dockerfile`, scripts, tests, and a README, defaults to testnet, and pins `@asctp/parabola` and its dependencies to current versions.
- Amazon SQS webhook delivery transport (`SqsWebhookTransport`, `SqsClientLike`, `classifySqsError()`, `isFifoQueueUrl()`, `assertSqsQueueUrl()`, and `WebhookTransport` contracts) in `@asctp/parabola/webhooks` with zero added dependencies, SQS message attribute encoding, FIFO deduplication/group IDs, retryable vs terminal AWS error classification, queue URL validation, and receiver-side verification docs (`docs/SQS_WEBHOOKS.md`).
- OpenTelemetry metrics adapter in `@asctp/parabola/observability`. `OpenTelemetryMetrics` and `createOpenTelemetryMetrics()` implement `SettlementMetrics` against a minimal dependency-free `OtelMeter` interface, deduplicating instruments, attaching units/descriptions/recommended histogram boundaries (`PARABOLA_METRIC_DEFINITIONS`, `RECOMMENDED_HISTOGRAM_BOUNDARIES`), and bridging `gauge()` calls through `ObservableGauge` callbacks.

### Changed

- Transfer webhook payloads (documented payload change): `event.data` now includes `schemaVersion`, `metadata`, and `tags` when present. Receivers with strict payload validation must allow these additive fields.
- Development tooling is updated to patched versions. Vitest and its coverage plugin move to 4.1.12, vite in the demo app and website moves to 6.4.6, tsup builds with esbuild 0.28.2 through a scoped override, and the lockfile resolves patched releases of follow-redirects, smol-toml, postcss, and source-map-js. This clears every open Dependabot alert and does not change the published package.

### Fixed

- Transfer queries accept the `pending` and `recoverable` phases. `parabola list --phase recoverable` failed with `Invalid transfer phase`.
- `MemoryTransferStore.claim()` gives a lease to only one of several concurrent callers. It awaited between reading the lease and setting it, so they could all win.

## [0.5.0] - 2026-11-24

### Changed

- The `@stellar/stellar-sdk` dependency range moves from `^16.2.0` to `^17.4.0`. An application that installs its own copy of the SDK next to Parabola should use a 17.x release so both resolve to the same version.

### Fixed

- Stellar RPC ledger reads failed with `unknown StellarValueType member for value 3` on testnet and mainnet, which run protocol 30, because `@stellar/stellar-sdk` 16.2.0 could not parse the ledger header. This broke the approval step of a Stellar to Arc burn and the Stellar indexer. The SDK range is now `^17.4.0`.

### Added

- Durable execution subpaths. `@asctp/parabola/execution` exposes the idempotent executor, evidence reconciler, lease-aware store contracts, and memory and file stores. `@asctp/parabola/runtime` composes the default kernel with durable execution, reconciliation, chain-event indexing, and cursor sync.
- Remote store and lease backends. `createStoreServer()` in `@asctp/parabola/api` exposes transfer records, lease claims, and indexer cursors over HTTP. `RemoteTransferStore` and `RemoteIndexerCursorStore` let multiple hosts share one store authority without adding a database dependency. The server supports optional bearer authentication and request metrics, and `parabola store` starts it from the terminal over file backed stores.
- Chain-event indexing. `@asctp/parabola/indexer` reads Arc `DepositForBurn` and `MessageReceived` logs plus Stellar `deposit_for_burn` and `mint_and_forward` events, matches them against stored transfers, and persists cursors. Arc sync rewinds on reorgs. Stellar sync verifies ledger hashes and treats a mismatch as a hard error.
- An operator CLI. `parabola list`, `reconcile`, `resolve`, `sync`, `serve`, and `store` drive the durable runtime from a terminal, with `--json` and `--watch` support.
- An HTTP operations API at `@asctp/parabola/api`. `createApiServer()` serves health, transfer reads, evidence reconciliation, range indexing, and cursor sync behind optional bearer-token authentication.
- Observability primitives at `@asctp/parabola/observability`. `MemoryMetrics`, `MemoryLogger`, `JsonLogger`, and the `SettlementMetrics` and `SettlementLogger` contracts instrument the API and indexer worker.
- Provider conformance at `@asctp/parabola/conformance`. `assertChainAdapterConforms()` checks the adapter contract, `assertSettlementDependenciesConform()` checks a complete dependency set, and `probeChainAdapter()` runs an opt-in live burn, mint, and recipient check.
- Provider registry at `@asctp/parabola/providers`. `ChainAdapterRegistry` rejects duplicate chains, validates adapters, and builds the `chains` record used by the kernel.
- Signed webhook delivery at `@asctp/parabola/webhooks`. `WebhookDispatcher` sends HMAC-SHA256 signed transfer events with exponential backoff, `Retry-After` support, and terminal client-error handling. `WebhookReplayGuard`, `MemoryWebhookDeliveryStore`, `FileWebhookDeliveryStore`, and `transferWebhookEvent()` cover receiver deduplication, persistence, and event mapping.
- Webhook endpoint management and dead-letter replay. `WebhookEndpointManager`, `MemoryWebhookEndpointStore`, and `FileWebhookEndpointStore` provide validated endpoint CRUD. `WebhookDispatcher.listFailed()` returns terminal deliveries, and `redeliver()` resets a failed delivery to pending with a fresh attempt budget.
- API request metrics and structured request events, plus task and cycle metrics in the indexer worker.
- A coverage gate. `pnpm test:coverage` measures v8 coverage over `src/` and fails when statements, branches, functions, or lines fall below the configured thresholds. CI runs it on Node 22.
- A lint and format gate. `pnpm lint` and `pnpm format:check` run Biome over `src/`, `tests/`, and `scripts/`, and CI runs both before typecheck.
- A compatibility policy in `COMPATIBILITY.md` covering public API, versioning, supported runtimes, and deprecation. The publish workflow now runs the lint, format, and coverage gates, extracts the release notes from this changelog with `scripts/release-notes.mjs`, and creates a GitHub release.
- CodeQL analysis and Renovate dependency updates. CI now cancels superseded runs, applies least-privilege permissions, and checks the publish tarball with `npm pack --dry-run`.

## [0.4.0] - 2026-10-07

### Added

- `resolveBurn()`, which reads back what a burn has already committed to: the source and destination domains, the raw amount, and for a Stellar-bound burn the account the mint will actually pay. It resolves as soon as Circle's Iris service has indexed the burn, which is before Circle has signed, so a service can learn a burn's destination while the attestation is still pending.
- `getAttestation()`, a single non-blocking Iris read for callers that need to answer immediately and finish later, instead of polling to a deadline the way `completeMint()` does.
- `decodeCctpMessage()` and `decodeStellarForwardHook()`, decoders for the CCTP V2 message layout and the Stellar forward-recipient hook. `tests/message.test.ts` pins the byte offsets against a live testnet attestation rather than against the specification alone.
- `AttestationNotReadyError` and `IrisRequestError`, so "Circle has not attested this yet" and "Circle's API is failing" are distinguishable by class instead of by matching message text. `TransferError` also carries a `code`, set to `"ATTESTATION_NOT_READY"` for the retryable case.
- `options.arcRpcUrl`, the Arc counterpart to `options.stellarRpcUrl`, applied to the receipt reads Parabola performs.
- `CompleteMintParams.options`, accepting the same `pollInterval`, `pollTimeout`, `stellarRpcUrl`, and `arcRpcUrl` as `TransferOptions`. The top-level equivalents still resolve, and `options` wins when both are present.
- `decimalsForChain()` and a re-export of `Keypair` from the package root, so a consumer building a `StellarSigner` does not need a second copy of `@stellar/stellar-sdk` in its own manifest.

### Changed

- **Breaking:** `TransferParams` and `CompleteMintParams` are discriminated unions over the transfer direction. `transfer()` requires a signer native to `from` and `completeMint()` one native to `to`, so a mismatched signer that previously compiled now fails to typecheck. Arc-to-Arc and Stellar-to-Stellar are no longer representable, since neither is a CCTP transfer. `transfer()` applies the same rule to `options.destinationSigner` through the new `ArcDestinationOptions` and `StellarDestinationOptions` types, so the destination signer is checked against `to` rather than accepted as a signer for either chain.
- **Breaking:** `StellarSigner` requires at least one signing route. `{ publicKey }` with neither `keypair` nor `signTransaction` no longer compiles. Supplying both remains valid and prefers `signTransaction`.
- **Breaking:** `completeMint()` reads the Stellar recipient out of the burn message's forward hook and checks it before submitting, and refuses to submit when the hook carries no readable recipient. It previously performed no recipient check at all, leaving the less-guarded entry point as the one a relayer uses. A burn whose forward hook cannot be decoded is now rejected rather than minted into an unknown destination.
- Attestation polling distinguishes a `404` from Iris, which means the burn is not indexed yet and is an ordinary early state, from a `5xx`, which is an upstream failure. Five consecutive failures now stop polling with an `IrisRequestError` rather than running the clock to its deadline.
- `decimalsForChain()` reads the USDC scale as a property of the asset rather than of the deployment. No behavior change: Arc USDC is 6 decimals and Stellar USDC is 7 on both networks, and the previous code read the testnet constants for mainnet calls because the values are identical.

### Fixed

- A broken Circle Iris looked identical to a slow one. Non-OK responses were discarded and the polling loop ran to its deadline, so an outage surfaced as a timeout and neither the caller nor the operator's logs could tell the two apart.
- A not-yet-attested burn threw a plain `Error`, leaving a service to match prose to decide between a retryable `409` and a terminal `502`. It is now `AttestationNotReadyError`, or a `TransferError` whose `code` is `"ATTESTATION_NOT_READY"`.

### Documentation

- `README.md` documents the relayer pattern for completing a burn Parabola did not produce, the error taxonomy a service branches on, and the two scales Arc reports USDC at. Arc's native gas asset and its ERC-20 USDC are one balance at 18 and 6 decimals respectively, so a balance floor expressed in the wrong scale is wrong by a factor of 10^12.
- `INTEGRATION.md` replaces the "burnTxHash is lost if attestation polling times out" section, which 0.2.0 had already made obsolete, with the behavior a service now gets: `TransferError` carries the hash, and the retryable state is signalled by type.

## [0.3.1] - 2026-09-30

### Fixed

- Soroban transactions were built with `BASE_FEE` (100 stroops) as the inclusion fee, leaving no headroom for the resource fee to rise between simulation and submission. A mainnet `mint_and_forward` was rejected with `txInsufficientFee`. The inclusion fee is now `STELLAR_INCLUSION_FEE` (1000000 stroops), a per-transaction ceiling the network does not fully charge (it still takes only the resource fee plus the prevailing inclusion fee).

## [0.3.0] - 2026-09-23

### Added

- Mainnet support for both Arc and Stellar. `transfer()`, `estimateFee()`, `completeMint()`, and `checkStellarRecipientReady()` accept an optional `network` parameter (`"mainnet"` or `"testnet"`) that selects contract addresses, RPC endpoints, and the Circle Iris environment.
- `arcMainnetChain`, `ARC_MAINNET`, `STELLAR_MAINNET`, and the `Network` type are exported from the package root alongside the existing testnet values.
- `options.stellarRpcUrl` to override the Soroban RPC per call. Defaults to `https://mainnet.sorobanrpc.com` on mainnet and `https://soroban-testnet.stellar.org` on testnet.
- `scripts/verify-contract-addresses.mjs` now verifies mainnet addresses in addition to testnet.

### Changed

- **Breaking:** `network` defaults to `"mainnet"`. A 0.2.0 caller that upgrades and does not pass `network` will transact on Arc and Stellar mainnet, moving real USDC and spending real Arc gas. Pass `network: "testnet"` to keep the previous testnet behavior.
- **Breaking:** removed `useSandbox` from `TransferOptions` and `CompleteMintParams`. The Iris environment is now derived from `network` (`testnet` uses the Iris sandbox), so `useSandbox` is no longer needed. Callers that set it should pass `network: "testnet"` instead.
- `pnpm smoke` still defaults to testnet for safety; set `NETWORK=mainnet` to smoke against mainnet.

## [0.2.0] - 2026-08-14

### Changed

- **Breaking:** package renamed from `@drydocs/parabola` to `@asctp/parabola`, following the project's move to its own dedicated GitHub organization (`ASCTP`). `@drydocs/parabola` is deprecated; install `@asctp/parabola` going forward.

### Added

- Initial `transfer()` and `estimateFee()` exports for moving USDC between Arc testnet and Stellar testnet via CCTP V2.
- `completeMint()` for finishing a transfer left `"pending"` when no `destinationSigner` was provided.
- Stellar address encoding, `CctpForwarder` routing, and 6/7-decimal precision conversion utilities.
- `TransferError`, carrying `burnTxHash` (and `attestationHash` when available), for any failure that happens after the source-chain burn has already succeeded.
- `SubmissionTimeoutError`, carrying a transaction hash, for a broadcast transaction whose confirmation timed out before its outcome was known. Both are exported from the package root.
- `tests/amount.test.ts`, covering the Arc/Stellar decimal-precision wiring in `src/utils/amount.ts` directly; previously only the lower-level parsing primitives it wraps were tested.
- `checkStellarRecipientReady()`, exported from the package root, to check whether a Stellar address exists on-ledger and holds a USDC trustline before a transfer is attempted. `transfer()` now calls it automatically before any Arc-side approval or burn on an Arc-to-Stellar transfer, throwing a clear pre-burn error instead of letting the burn go through and only failing later at `mint_and_forward` with the USDC stuck at the CctpForwarder.

### Fixed

Found by running the wallet-connected demo app against live testnet in both directions, repeatedly, across many real transfers; none of these were catchable by mocked unit tests either:

- `transfer()` only ever returned `burnTxHash` on success. Any failure after the burn (an attestation-polling timeout, a mint-step error, a burn confirmation that timed out without a definite outcome) threw a bare `Error` and the hash was gone for good, with no way to recover via `completeMint()`. Now rethrown as `TransferError`/`SubmissionTimeoutError` carrying the hash.
- Iris's fees endpoint (`burn/USDC/fees/{source}/{destination}`) returns a bare array, not `{ data: [...] }` as the code assumed. Every fast-transfer fee lookup threw `TypeError: can't access property 'find', body.data is undefined`.
- `approveUsdcOnStellar` confirming (`SUCCESS` status) didn't guarantee a subsequent `deposit_for_burn` call would see that approval: an RPC read-after-write race between the two calls could produce a stale allowance read (`not enough allowance to spend`) or a stale account sequence number (`txBadSeq`), even though the approval had genuinely landed. `approveUsdcOnStellar` now actively polls the real on-chain allowance before returning, and `burnUsdcOnStellar` retries once more on either of those two specific transient errors.
- Stellar's transaction validity window (`.setTimeout(60)`) and confirmation-wait timeout were both tuned for machine-speed signing. Once a human is in the loop approving a wallet popup (Freighter), 60 seconds was routinely too short, failing with `txTooLate` or a confirmation timeout on transactions that had nothing wrong with them. Bumped to 180s and 120s respectively.
- **(security)** `evmAddressToBytes32` and `encodeStellarForwardHook` never validated the recipient address they were given. A truncated, malformed, or otherwise garbage `recipient` string was silently encoded into a syntactically valid but wrong bytes32 value, and `transfer()` would proceed to burn real funds on the source chain toward it, funds effectively unrecoverable. Both now throw before the burn is ever submitted if the recipient isn't a real address for its chain. Found in a dedicated security review, not live testing.

### Changed

- **Breaking:** minimum supported Node.js bumped `>=18` -> `>=20`. The `@stellar/stellar-sdk@16.2.0` upgrade pulled in a `@noble/ed25519` version that requires `globalThis.crypto`, which Node 18 doesn't expose by default (this surfaced as CI failures on the Node 18 matrix job, not a theoretical concern). Node 18 has also been EOL since April 2025.
- Removed `convertAmountBetweenChains`, a thin wrapper around already-exported functions that had no callers anywhere in the SDK, the demo app, or the tests.
