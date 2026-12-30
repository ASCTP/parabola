# Architecture

## Purpose

Parabola is a settlement kernel for moving native USDC across CCTP domains. The public SDK is one interface to that kernel. The kernel owns orchestration and transfer state. Providers own all network I/O. The boundary exists so the same transfer can be driven by the SDK, a durable executor, a CLI, or an HTTP service without rewriting the protocol logic.

## System shape

- `src/kernel/` contains chain-agnostic orchestration, the transfer state machine, kernel errors, and the provider contracts. It performs no network I/O.
- `src/execution/` contains the durable transfer record, the idempotent executor, the evidence reconciler, and in-memory and local-file stores. It depends on the kernel contract rather than the provider implementations.
- `src/indexer/` contains chain-event readers that produce reconciliation evidence, cursor stores for tracking indexed positions, and sync wrappers that advance cursors. The Arc wrapper rewinds on reorgs. The Stellar wrapper verifies ledger hashes and treats a mismatch as a hard error because Stellar ledgers are final. It indexes Arc `DepositForBurn` and `MessageReceived` logs, and Stellar `deposit_for_burn` and `mint_and_forward` contract events.
- `src/providers/` contains the default adapters and the `ChainAdapterRegistry`. The adapters wrap the existing Arc, Stellar, and Iris code behind the provider contracts. The registry validates adapters, rejects duplicate chains, and builds the `chains` record.
- `src/conformance/` contains the shipped provider conformance checks. Static checks validate adapter and dependency shape. The live probe is opt-in and exercises burn, mint, and recipient checks with caller-supplied values.
- `src/chains/` contains chain-specific transaction construction and submission.
- `src/iris/` contains Circle attestation and fee reads.
- `src/utils/` contains pure codecs, amount conversion, and CCTP message decoding.
- `src/transfer.ts` is the stable public entry point. It delegates to a kernel built from the default providers.
- `src/estimate.ts` remains a public fee estimate entry point.
- `src/runtime.ts` composes the default kernel, the durable executor, the reconciler, and the indexers into one operation surface.
- `src/worker.ts` runs the configured indexer streams once or on an interval, isolates per-stream failures, and records task and cycle metrics.
- `src/api.ts` serves the operator HTTP API over the same store and cursor contracts.
- `src/store-server.ts` exposes the store and cursor contracts over HTTP for remote clients.
- `src/store-http.ts` and `src/http-json.ts` provide the remote store client and shared JSON request handling.
- `src/cli.ts` and `src/cli-entry.ts` provide the `parabola` operator CLI.
- `src/observability.ts` defines the metrics, structured logging, and error reporting contracts and reference implementations.
- `src/events.ts` defines the typed transfer event map, event emitter, and per-transfer dispatch queue used by the runtime.
- `src/webhooks/` contains signed outbound delivery, retry policy, endpoint management, dead-letter replay, replay protection, and memory and file endpoint and delivery stores. It depends on execution record types and observability contracts, not on the kernel or providers.
- `src/index.ts` is the root package export surface. `src/execution/index.ts`, `src/indexer/index.ts`, `src/runtime.ts`, `src/api.ts`, `src/observability.ts`, `src/conformance/index.ts`, `src/providers/index.ts`, and `src/webhooks/index.ts` are separate package subpaths.

## Dependency rule

- The kernel depends on contracts, state, errors, protocol constants, and pure utilities. It never imports chain, Iris, HTTP, or runtime I/O.
- The execution layer depends on the kernel contract and public types. It performs no chain, Iris, or HTTP I/O; the file store is the only runtime I/O in this layer.
- The indexer depends on execution records and reconciler outcomes. It reads chain events and writes only through the store and reconciler.
- Providers depend on the kernel contracts. They may import chain, Iris, constants, and utility modules.
- The conformance layer depends on the kernel contracts and public types. It performs no I/O unless the caller invokes the live probe.
- The provider registry depends on the conformance checks and the kernel contracts.
- The runtime is the composition root. It may import the default kernel, providers, execution, indexer, and worker.
- The HTTP API and CLI depend on the runtime, execution, and indexer contracts. The observability layer has no dependency on settlement code.
- The webhook layer depends on execution record types and observability contracts. It performs network I/O only when the dispatcher delivers a queued event.
- The public API depends on the kernel, the default providers, and the runtime composition root.
- No provider imports the kernel implementation.

This rule is what makes the kernel testable with fake providers and lets the executor and indexer reuse the same orchestration without the SDK.

## Transfer state machine

- planned -> burning on BURN_STARTED.
- planned -> burned on BURN_CONFIRMED, when the reconciler observes a burn.
- planned -> minted on MINT_CONFIRMED, when the reconciler observes a mint.
- planned -> failed on BURN_FAILED.
- burning -> burned on BURN_CONFIRMED.
- burning -> recoverable on RECOVERY_REQUIRED, when a burn submission times out after a burn hash is known.
- burning -> minted on MINT_CONFIRMED, when the reconciler observes a mint.
- burning -> failed on BURN_FAILED.
- burned -> attesting on ATTESTATION_STARTED.
- burned -> recoverable on RECOVERY_REQUIRED.
- burned -> minted on MINT_CONFIRMED, when the reconciler or a mint indexer observes a mint.
- attesting -> attested on ATTESTATION_READY.
- attesting -> recoverable on RECOVERY_REQUIRED.
- attesting -> minted on MINT_CONFIRMED, when the reconciler observes a mint.
- attested -> minting on MINT_STARTED.
- attested -> pending on DEFERRED.
- attested -> recoverable on RECOVERY_REQUIRED.
- attested -> minted on MINT_CONFIRMED, when the reconciler observes a mint.
- minting -> minted on MINT_CONFIRMED.
- minting -> recoverable on RECOVERY_REQUIRED.
- pending -> minted on MINT_CONFIRMED, when the reconciler observes a mint.
- recoverable -> attesting on ATTESTATION_STARTED, when a resume re-attests the burn.
- recoverable -> minted on MINT_CONFIRMED, when the reconciler observes a mint.

`minted` and `failed` are terminal. `pending` and `recoverable` accept only the edges listed above, which the reconciler and the resume path use. An invalid transition throws `InvalidStateTransitionError` with the phase and event.

`recoverable` means the source-chain burn exists but the transfer did not finish. The executor persists this phase and the recovery hashes.

## Durable execution

`executeTransfer` wraps a `SettlementKernel` with a `TransferStore` keyed by a caller-supplied idempotency key. It creates the record atomically, persists `burning` before calling the kernel, then records each progress event the kernel emits. A repeated key must match the original from, to, network, amount, recipient, and stored source address, or it raises `TransferConflictError` with reason `mismatch`. A repeated key replays the stored result for `minted` or `pending`. `TransferError` maps to `recoverable` because the source-chain burn exists. Any other failure maps to `failed`. The public source address is stored for reconciliation; signers are never written to the store.

The kernel emits progress at the durable boundaries: fee selection, burn confirmation, attestation readiness, mint start, and terminal state. The executor persists each event before the kernel continues, so a confirmed burn is recorded before attestation polling begins. If progress persistence fails, the kernel stops rather than advancing past an unrecorded boundary.

When a record has a burn hash and is in `burned`, `attesting`, `attested`, or `recoverable`, a repeated call with a destination signer resumes through `completeMint` instead of repeating the burn. The resulting record is reconciled into `minted` with the original transfer mode and fee when they were recorded.

`TransferStore.create` must be atomic. `MemoryTransferStore` is for tests and single-process use. `FileTransferStore` coordinates one host with one JSON file per key, atomic creation, and temporary-file rename for updates.

Every execution claims a lease before it reads, creates, resumes, or mutates a transfer record. A busy lease raises `TransferConflictError` with reason `in_progress`. The executor generates a lease owner per call, renews the lease before each persisted progress event, and releases it in a `finally` block. A lost lease raises `TransferLeaseLostError` and stops the run. Terminal records with a stored result can still be replayed without taking a lease.

The file store serializes claim operations with a short-lived lock directory and stores leases in per-key `.lease` files. Expired leases are reclaimable, and every store instance observes the same lease because the files live beside the records. This coordinates processes on one host. Several hosts get one lease authority from the store server.

`createStoreServer` centralizes a `TransferStore` and an optional `IndexerCursorStore` behind an HTTP protocol. `RemoteTransferStore` and `RemoteIndexerCursorStore` implement the same contracts as clients. Record operations, lease claims, renewals, and releases all run against the server's store, so every client observes the same lease. The server is the lease authority for its store, so a deployment runs one per store. Ingress, authentication, and TLS guidance is in the README under Operational notes.

A record left in `burning` without a burn hash is indeterminate because the burn may have landed. A record left in `minting` is indeterminate because the mint may have landed. Neither is resumed automatically.

`reconcileTransfer` applies externally observed evidence to those records under the same lease discipline as the executor. Burn evidence promotes `planned` or `burning` to `burned`. Mint evidence promotes any record that has a burn hash to `minted` and reconstructs the result, except `failed` records, which remain terminal. Evidence that contradicts a stored hash raises `TransferEvidenceError`, and `failed` records remain terminal. The reconciler does not scan chains or read Iris.

## Chain event indexing

`indexArcBurns` scans a caller-supplied Arc block range for `DepositForBurn` logs and reconciles `burning` Arc-to-Stellar records. It matches on USDC, depositor, amount, destination domain, mint recipient, and Stellar forward hook. A record must have a stored `sourceAddress`; records without one are reported as skipped. Zero matches are reported as unmatched, multiple matches as ambiguous, and a held lease as busy.

`indexStellarBurns` scans a caller-supplied Soroban ledger range for `deposit_for_burn` contract events and reconciles `burning` Stellar-to-Arc records. It matches on the USDC contract, depositor, canonical six-decimal amount, destination domain, and EVM mint recipient. Event pagination follows the RPC cursor until the ledger range is exhausted. Decoding failures, failed contract calls, and unrelated events are ignored.

`indexArcMints` scans Arc `MessageReceived` logs and reconciles Stellar-to-Arc records that already have a burn hash. It decodes the CCTP burn body, matches the Stellar source domain, source `TokenMessengerMinter`, USDC contract, canonical amount, and EVM mint recipient, and rejects messages that carry hook data. Malformed or unrelated message bodies are ignored rather than treated as matches.

`indexStellarMints` scans Stellar `mint_and_forward` events on the `CctpForwarder` and reconciles Arc-to-Stellar records that already have a burn hash. It matches the forwarded Stellar recipient, USDC contract, and seven-decimal amount. Event pagination follows the RPC cursor until the ledger range is exhausted.

`IndexerCursorStore` persists a stream name, block number, block hash, and update time. The memory store is for tests and embedded use; the file store writes one JSON document per stream with an atomic rename.

`syncArcBurns` and `syncArcMints` read the cursor, compute a safe tip from the latest block minus caller-supplied confirmations, and scan only the uncovered range. They verify the cursor block hash against the canonical chain. A mismatch rewinds by `reorgWindow` blocks, clamped to the start block, then rescans. A cursor ahead of the safe tip is treated the same way. The new cursor is written only after the scan succeeds.

`watchArcBurns` and `watchArcMints` subscribe to Arc `DepositForBurn` and `MessageReceived` logs over WebSocket, decode them with the same decoders, reconcile matches sequentially, suppress duplicates, and advance the cursor only after events are reconciled. On disconnect, they reconnect with exponential backoff and backfill the missed range with `indexArcBurns` or `indexArcMints` before draining buffered live events. Testnet defaults to `ARC_TESTNET.wsUrl`; mainnet falls back to range polling unless a caller supplies `wsUrl` or a custom `transport`.

`syncStellarBurns` and `syncStellarMints` read the cursor, resolve the latest Stellar ledger, and scan only the uncovered ledger range. They verify the cursor ledger hash and throw `IndexerCursorError` when the ledger is missing or no longer canonical. A cursor ahead of the latest ledger is also an error. Stellar ledgers are final, so there is no reorg rewind path. The new cursor is written only after the scan succeeds.

Both sync wrappers advance the cursor even when no candidates exist, so a transfer created after its burn block was scanned needs an explicit cursor reset or backfill.

## Operation surface

`createSettlementRuntime(store, options?)` binds the default kernel, the executor, the reconciler, and the indexers to one `TransferStore`. It exposes `execute`, `reconcile`, `resolveBurn`, the four range indexers, the four cursor sync wrappers, `watchArcBurns` / `watchArcMints`, and a typed in-process event emitter (`events`, `on`, `once`, `off`) with `transfer.updated`, `transfer.minted`, `transfer.pending`, `transfer.recoverable`, and `transfer.failed` events. Payloads are `TransferWebhookEvent` values produced with `transferWebhookEvent()`. The executor, reconciler, and indexers emit after persisting a change; per-transfer queues keep handlers ordered and sequential for one transfer while different transfers run in parallel. Handler failures and timeouts are isolated and reported through the optional `SettlementLogger` and `ErrorReporter` instead of failing the transfer. A caller can inject a different kernel for testing or a custom deployment.

The runtime is exported from `@asctp/parabola/runtime`. The execution and indexer contracts are exported from `@asctp/parabola/execution` and `@asctp/parabola/indexer` so a service can construct its own composition without importing the root SDK.

`createIndexerWorker` drives the sync wrappers and optional per-stream Arc log watchers. It requires at least one configured Arc or Stellar stream, runs each polling stream independently with `Promise.allSettled`, and reports a cycle result with per-task success or failure. A failure in one stream does not stop the others. Arc streams configured with `"stream"` mode run through `watchArcBurns` / `watchArcMints` when a WebSocket URL (or custom transport) is available and fall back to range polling otherwise. `start()` loops until `stop()` or the caller's abort signal fires. The worker emits task, cycle, and stream metrics when a `SettlementMetrics` implementation is supplied.

`createApiServer` exposes the runtime over HTTP. It uses Node's `http` module, bearer token authentication (`token` or `tokens`) when configured, JSON request bodies, and a shared error mapping. `/health`, `/livez`, `/readyz`, and the OpenAPI 3.1 document (`/openapi.json`) are public. Transfer reads, live Server-Sent Events streaming (`/events` with filtering, `Last-Event-ID` replay, keepalives, idle timeout, and per-token connection limits), evidence reconciliation, range indexing, and cursor sync require a token. Request bodies are bounded, `bigint` values are serialized as strings, and every completed request emits metrics and an optional `onRequest` event. The API serves operators and belongs behind your ingress. See the README under Operational notes.

The CLI wraps the runtime and worker with file-backed stores. `list`, `reconcile`, and `resolve` are one-shot commands. `sync` runs one cycle or watches on an interval (with optional `--arc-mode stream` and `--arc-ws-url`). `serve` starts the HTTP API and shuts down cleanly on `SIGINT` or `SIGTERM`. `--json` makes every command machine-readable.

`@asctp/parabola/observability` defines `SettlementMetrics` and `SettlementLogger`. The API uses `parabola_api_requests_total`, `parabola_api_request_duration_ms`, `parabola_api_sse_connections_active`, `parabola_api_sse_connections_total`, and `parabola_api_sse_events_sent_total`. The store server uses `parabola_store_requests_total` and `parabola_store_request_duration_ms`. The worker uses `parabola_indexer_task_total`, `parabola_indexer_task_duration_ms`, `parabola_indexer_cycle_total`, and `parabola_indexer_cycle_duration_ms`. Arc log watchers use `parabola_indexer_stream_state`, `parabola_indexer_stream_events_total`, and `parabola_indexer_stream_reconnects_total`. The webhook dispatcher uses `parabola_webhook_enqueued_total`, `parabola_webhook_delivery_attempt_total`, `parabola_webhook_delivery_total`, `parabola_webhook_delivery_duration_ms`, and `parabola_webhook_replay_total`. `MemoryMetrics`, `MemoryLogger`, and `JsonLogger` cover tests and structured stdout, and other backends plug in through the contracts.

`@asctp/parabola/webhooks` adds outbound delivery. `WebhookDispatcher` enqueues one delivery per matching endpoint, signs the raw body with HMAC-SHA256, retries `408`, `429`, and `5xx` responses with exponential backoff, honors `Retry-After`, and stops after the configured attempt limit. `WebhookReplayGuard` rejects duplicate event ids at the receiver. `MemoryWebhookEndpointStore`, `FileWebhookEndpointStore`, `MemoryWebhookDeliveryStore`, and `FileWebhookDeliveryStore` provide memory and file backed storage. `WebhookEndpointManager` validates endpoint changes and rejects duplicate ids. `listFailed()` and `redeliver()` expose dead-letter inspection and replay. Delivery is at least once, so receivers must verify the signature and deduplicate on the event id. The dispatcher accepts a caller-supplied fetch implementation, so tests do not need a live endpoint.

## Provider contract

`ChainAdapter` owns chain-specific burns and mints. It receives a `BurnRequest` or `MintRequest` and returns a receipt with a transaction hash. A destination adapter may implement `assertCanReceive` when the destination has preconditions, as Stellar does with account existence and the USDC trustline.

`AttestationAdapter` owns Circle Iris reads and polling. It returns an `AttestationRecord` with the attestation bytes, the CCTP message bytes, and the Iris status.

`FeeAdapter` owns fast-transfer fee quotes.

Adapters must not mutate their request objects. They must return a non-empty transaction hash on success. They must surface provider failures as errors rather than returning a synthetic success.

## Provider conformance and registry

`@asctp/parabola/conformance` ships the checks that enforce the provider contract.

`assertChainAdapterConforms` is a static check. It validates the chain identity, the presence of `burn` and `mint`, and the optional `assertCanReceive` method. It performs no I/O and is safe to run in unit tests. Non-EVM and third-party adapters can pass a `ChainAdapterValidators` object (`validateChain`, `validateTransactionHash`, `validateRecipient`, plus optional description labels) or use the exported presets (`arcAdapterValidators`, `stellarAdapterValidators`, `solanaAdapterValidators`) and helpers (`createAllowedChainsValidator`, `isEvmAddress`, `isEvmTransactionHash`, `isStellarAddress`, `isStellarTransactionHash`, `isSolanaAddress`, `isSolanaTransactionSignature`).

`assertSettlementDependenciesConform` validates a complete `SettlementDependencies` value. It requires the configured chain adapters (`requiredChains`, defaulting to `["arc", "stellar"]`) in the correct slots with optional per-chain `validatorsByChain`, the attestation `read` and `poll` methods, and the fee adapter.

`probeChainAdapter` is the opt-in live check. It calls the recipient check first when the adapter implements one, then the burn path, then the mint path. It requires a network, amount, recipient, signer, message, and attestation from the caller, because a live probe must not invent addresses or reuse stale attestations. It accepts optional `validators` and `counterpartyChain`, and rejects empty or malformed transaction hashes with a `ConformanceError` that names the failed check. `probeSolanaDevnet` wraps the Solana devnet burn and recipient check and skips with a clear reason whenever `SOLANA_PRIVATE_KEY` or `SOLANA_RPC_URL` is unset. `runChainAdapterTestKit` provides a shared, test-runner-agnostic conformance suite that runs static checks, enforces request immutability, and executes the probe with the adapter's validators. Running live probes submits real transactions and should use testnet or devnet funds.

`ChainAdapterRegistry` in `@asctp/parabola/providers` validates each adapter, rejects duplicate chain registrations, resolves adapters by chain, and builds the `chains` record. The default dependency set is constructed through the registry, so a malformed default adapter fails at module load rather than on the first transfer.

## Error model

The public error classes in `src/errors.ts` remain the contract for callers. The kernel preserves them:

- `SubmissionTimeoutError` from a source burn becomes a `TransferError` carrying the burn hash.
- `AttestationNotReadyError` after a burn becomes a `TransferError` with `code === "ATTESTATION_NOT_READY"`.
- `completeMint` and `resolveBurn` propagate `AttestationNotReadyError` unwrapped.
- The kernel never discards a burn hash after the source-chain burn has been submitted.

`KernelError` and `InvalidStateTransitionError` are internal. They describe programming errors in the state machine, not protocol failures.

## Scope

Parabola supports Arc and Stellar today. Further CCTP chains are added as providers behind the kernel contracts, with the conformance harness as the acceptance check. The file stores coordinate one host, and the store server gives remote clients one lease authority. Authorization, rate limiting, and TLS termination for the HTTP API and the store server belong to the ingress and identity layer in front of them. The metrics and logging contracts are integration points for the observability stack you already run. A distributed database, a hosted webhook management interface, and automatic dead-letter scheduling are left to the integrator.

## Verification

- `pnpm lint`
- `pnpm format:check`
- `pnpm typecheck`
- `pnpm test:coverage`
- `pnpm build`
- `npm pack --dry-run`

If Parabola is useful to you, consider starring the repository.
