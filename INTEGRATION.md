# Integrating Parabola

## Who this guide is for

The [README](README.md) covers installation and one-off scripts: import `transfer()`, build a
signer, call it, done. This guide is different: it's for wiring Parabola into a persistent
application, backend service or browser app, where the concerns are different: where do keys
live, what happens when a call fails partway through, and how do you resume a transfer that
didn't finish. If you haven't read the README yet, start there; this guide assumes you have.

## Two integration patterns

### Pattern A: backend-held keys

**When to use:** your service already custodies a hot wallet key server-side for one or both
chains, e.g. an operational treasury wallet, a relayer, anything where the key already lives in
your infrastructure rather than a user's wallet.

**Shape:** build a signer once from an env-stored private key, call `transfer()` from an API
route or background job. This is exactly what [`examples/arc-to-stellar.ts`](examples/arc-to-stellar.ts)
and [`examples/stellar-to-arc.ts`](examples/stellar-to-arc.ts) already show; read those as the
base pattern for this approach.

### Pattern B: non-custodial browser wallet (recommended for user-facing apps)

**When to use:** end users connect their own wallets and your app never touches a private key.

**Shape:**

- `ArcSigner` just wraps a viem `WalletClient`. Build one from an injected wallet with
  `createWalletClient({ account, chain: arcMainnetChain, transport: custom(window.ethereum) })`
  and you have a valid `ArcSigner` (use `arcTestnetChain` for testnet). Nothing Parabola-specific about it.
- With wagmi, use `useArcSigner(useWalletClient().data, { network })` from
  [`@asctp/parabola-react`](packages/react/README.md#wagmi) instead. It switches the wallet to
  Arc before signing and refuses to sign if the account changes during a transfer.
- `StellarSigner` accepts a `signTransaction` callback instead of a raw `Keypair` for exactly
  this case. Freighter's own `signTransaction(xdr, opts)` resolves to
  `{ signedTxXdr: string; signerAddress: string; error?: FreighterApiError }` (note it's an
  **object**, not a plain string, and it never throws; check `.error` on every call). Your
  callback just needs to unwrap `.signedTxXdr`.

**Reference:** [`demos/wallet-transfer-demo/`](demos/wallet-transfer-demo) is the full working
example of this pattern, specifically
[`src/lib/arcWallet.ts`](demos/wallet-transfer-demo/src/lib/arcWallet.ts) and
[`src/lib/stellarWallet.ts`](demos/wallet-transfer-demo/src/lib/stellarWallet.ts).

## What happens when a call fails partway through

`transfer()` burns on the source chain, then polls Circle's Iris service for an attestation. The burn happens first, so a rejection does not mean nothing happened. Every failure after the burn is thrown as a `TransferError` carrying `burnTxHash`, and `attestationHash` when an attestation had already been retrieved. The hash you need in order to recover survives the rejection.

Those failures are also separable by type, which is what a service needs, since a transfer that is merely slow and one that has failed are opposite instructions to your own caller:

- `AttestationNotReadyError`, or a `TransferError` whose `code` is `"ATTESTATION_NOT_READY"`, means Circle has not signed the attestation yet. The transfer is still going to complete. Answer retryably, typically `409`, and let the caller come back.
- Any other `TransferError` means a real failure after the burn, for example the mint step was rejected. Answer `502`, record `burnTxHash`, and stop.
- `SubmissionTimeoutError` means a transaction was broadcast but not confirmed in time. `hash` names it. Reconcile against the chain instead of claiming nothing was submitted.

Branch on the class and the `code`, never on the message text. Message wording is not part of the API and can change in a patch release:

```typescript
import { transfer, TransferError, SubmissionTimeoutError } from "@asctp/parabola";

try {
  const result = await transfer(params);
  if (result.status === "pending") {
    await ledger.record({ from, to, burnTxHash: result.burnTxHash, network });
  }
} catch (err) {
  if (err instanceof TransferError) {
    await ledger.record({ from, to, burnTxHash: err.burnTxHash, network });
    if (err.code === "ATTESTATION_NOT_READY") {
      return respond(409, { retryable: true, burnTxHash: err.burnTxHash });
    }
  }
  if (err instanceof SubmissionTimeoutError && err.hash) {
    await ledger.record({ from, to, burnTxHash: err.hash, network, uncertain: true });
  }
  return respond(502, { retryable: false });
}
```

A timeout is not the same as a failed attestation. A `404` from Iris means the burn is not indexed yet, which is ordinary during the first seconds after a burn, and polling continues through it. A persistent `5xx` is different again: after five consecutive failures, polling stops with an `IrisRequestError` rather than running out the clock, so an Iris outage does not look identical to a slow attestation. `IrisRequestError.status` holds the HTTP status when there was a response.

## Completing a burn your service did not create

`completeMint()` does not require the burn to have come from this process, or from Parabola at all. It takes `from`, `to`, `burnTxHash`, `network` and a signer for the destination chain, and it keeps no record of burns, so it neither requires nor checks that your service produced the original `transfer()` call. This is the shape a relayer needs.

Read the burn before you spend anything on it. `resolveBurn` returns what the burn already committed to:

```typescript
import { resolveBurn } from "@asctp/parabola";

const burn = await resolveBurn({ from, burnTxHash, network });
// burn.forwardRecipient is the Stellar account the mint will pay, on an arc -> stellar burn
// burn.amountRaw is in the source chain's USDC subunits, 10^6 on Arc
// burn.attestation is null while Circle is still signing
```

`resolveBurn` returns as soon as Iris has indexed the burn, which is before Circle signs, so a populated `forwardRecipient` alongside a null `attestation` is the normal state for the first seconds after a burn. It throws `AttestationNotReadyError` if Iris has not indexed the burn at all yet.

For a service that must answer its own caller immediately rather than holding the request open, `getAttestation` is a single non-blocking read instead of a poll to a deadline:

```typescript
import { getAttestation, AttestationNotReadyError } from "@asctp/parabola";

try {
  const message = await getAttestation({ sourceDomain: 26, transactionHash: burnTxHash, useSandbox: false });
  if (message.status !== "complete" || !message.attestation) {
    return respond(409, { retryable: true });
  }
  // message.message and message.attestation are ready to submit
} catch (err) {
  if (err instanceof AttestationNotReadyError) return respond(409, { retryable: true });
  throw err;
}
```

The Stellar recipient check `transfer()` performs is built into `completeMint()` as well, and it reads the account out of the burn message's forward hook rather than accepting a recipient argument. A relayer therefore cannot accidentally preflight a different account than the one that gets paid.

### Preflight already-minted check and idempotency

Before submitting a destination mint, `completeMint()` and `transfer()` read the destination `MessageTransmitterV2` used-nonce state (`usedNonces` on Arc, `is_nonce_used` on Stellar). If the message was already completed, no destination transaction is submitted and `AlreadyMintedError` is thrown carrying `burnTxHash` and (when found in recent logs/events) `mintTxHash`. Pass `options.treatAlreadyMintedAsSuccess: true` to `completeMint()` to treat an already-minted message as a successful idempotent result.

Keeping a ledger keyed on `(burn hash, network)` is still recommended for relayers so repeat requests return the recorded mint transaction hash immediately without extra RPC reads.

The durable runtime at `@asctp/parabola/runtime` adds idempotency keys, leases, persisted progress, evidence reconciliation, and cursor-backed indexing around the same kernel. If your service can adopt a `TransferStore`, start there instead of rebuilding that ledger. See [README.md's durable execution section](README.md#durable-execution-and-indexing) and [ARCHITECTURE.md](ARCHITECTURE.md#durable-execution).

## Sharing stores across hosts

The file stores coordinate one host. For several worker hosts, run one store server and use the remote clients:

```typescript
import { createStoreServer } from "@asctp/parabola/api";
import {
  FileTransferStore,
  RemoteTransferStore,
} from "@asctp/parabola/execution";
import {
  FileIndexerCursorStore,
  RemoteIndexerCursorStore,
} from "@asctp/parabola/indexer";

const server = createStoreServer({
  transferStore: new FileTransferStore(".parabola/transfers"),
  cursorStore: new FileIndexerCursorStore(".parabola/cursors"),
  token: process.env.PARABOLA_STORE_TOKEN,
});
const address = await server.listen();

const store = new RemoteTransferStore({
  url: address.url,
  token: process.env.PARABOLA_STORE_TOKEN,
});
const cursorStore = new RemoteIndexerCursorStore({
  url: address.url,
  token: process.env.PARABOLA_STORE_TOKEN,
});
```

Every client calls the same server, so lease claims, renewals, and releases share one authority. The server sits in front of a `TransferStore` and an optional `IndexerCursorStore` and is the lease authority for them. It listens on `127.0.0.1:8788` by default. Run one server per store authority, or give it a shared backend that implements those contracts. The README's Operational notes cover ingress, authentication, and TLS. A network failure surfaces as a `RemoteStoreError` with the HTTP status, or as the original fetch error when no response arrives.

## Delivering transfer events to your own systems

There are three places to observe transfer changes in Parabola. They share the same
`TransferWebhookEvent` payload shape, but differ in transport, durability, and who the
consumer is:

| Surface | How it is consumed | Delivery model | Best for |
| --- | --- | --- | --- |
| In-process events | `runtime.on()`, `once()`, `off()` | Awaited per transfer; ordered per transfer; no retries after the process exits | An application embedding the runtime that wants to update its own database or UI |
| Webhooks | `WebhookDispatcher` with signed HTTP requests | At least once over HTTP, with retries, replay protection, and a delivery store | Another service or external system behind an HTTP endpoint |
| Event stream | `SettlementLogger` records (`JsonLogger`, or your own logger) | Structured log records emitted as work happens; no replay or acknowledgement | Shipping events to a log, metrics, or audit pipeline you already run |

In-process subscriptions are the lightest option when the code that updates your state
lives in the same process as the runtime:

```typescript
runtime.on("transfer.minted", async (event) => {
  await database.markMinted(event.data.idempotencyKey, event.data.mintTxHash);
});
runtime.once("transfer.failed", async (event) => {
  await alerts.notify(event.data);
});
```

`on()` and `once()` are typed by event name, so an unknown event name is a compile error.
Events are emitted by the executor, reconciler, and indexers. Each handler is awaited
sequentially for one transfer, while handlers for different transfers run in parallel.
A throwing or slow handler is isolated: it is logged as `transfer.event.handler_failed`
and passed to the configured `errorReporter` instead of failing the transfer or blocking
the remaining handlers. Configure `handlerTimeoutMs` on `createSettlementRuntime` to cap
a slow handler (5000 ms by default). Subscriptions are process-local and disappear on
restart, so persist anything you need to keep before returning from a handler.

The structured event stream through `SettlementLogger` is the observability counterpart:
it records runtime, worker, API, and webhook activity as log entries, including
in-process handler failures, without delivering to an external endpoint. Use it for
auditing and alerting; use webhooks when a remote system needs its own copy with retries.

`@asctp/parabola/webhooks` is the outbound counterpart to the operations API. It signs a JSON event with HMAC-SHA256, retries transient failures, and leaves replay protection to the receiver. It does not watch the store for changes. After an execution or reconciliation step, map the stored record with `transferWebhookEvent()` and call `enqueue()`, or call `enqueue(event)` from an in-process subscription to forward each event.

```typescript
import {
  FileWebhookDeliveryStore,
  FileWebhookEndpointStore,
  WebhookDispatcher,
  WebhookEndpointManager,
  transferWebhookEvent,
} from "@asctp/parabola/webhooks";

const endpointStore = new FileWebhookEndpointStore(
  ".parabola/webhook-endpoints",
);
const endpoints = new WebhookEndpointManager(endpointStore);
await endpoints.create({
  id: "orders",
  url: "https://example.com/parabola/events",
  secret: process.env.PARABOLA_WEBHOOK_SECRET!,
  events: ["transfer.minted", "transfer.failed"],
});

const dispatcher = new WebhookDispatcher({
  endpointStore,
  store: new FileWebhookDeliveryStore(".parabola/webhooks"),
});

const { record } = await runtime.execute(params, {
  idempotencyKey: "order-123",
});
await dispatcher.enqueue(transferWebhookEvent(record));
await dispatcher.dispatchDue();
```

Treat delivery as at least once. Verify `x-parabola-signature` against the raw request body before parsing it, reject timestamps outside your tolerance, then pass the event id to `WebhookReplayGuard` or your own durable dedupe table. The timestamp window blocks old captures. The event id blocks a replay inside the window. A process-local replay guard is enough for one receiver process. Multiple receiver processes need a shared dedupe store.

**Webhook payload change:** `event.data` carries the stored transfer record, including `schemaVersion`, `metadata`, and `tags` when supplied on `TransferParams`. Metadata and tags are stored in the transfer store and sent to webhook receivers; they are never placed on chain. Treat metadata and tags as visible to anyone who can read the store or receives webhooks, and reject strict payload validators that do not allow these additive fields. New records use `schemaVersion: 2`; legacy records are upgraded on read by `migrateTransferRecord()`.

`FileWebhookEndpointStore` and `FileWebhookDeliveryStore` coordinate one host, like the other file stores. For more than one dispatcher process, use shared `WebhookEndpointStore` and `WebhookDeliveryStore` implementations. Endpoints are read on each enqueue and delivery, so manager changes apply without rebuilding the dispatcher. `dispatchDue()` sends one batch of due deliveries, so run it on a timer or at the end of your worker cycle. Failed deliveries stay in the store for inspection. Use `listFailed()` to read them and `redeliver(id)` to reset one to pending with a fresh attempt budget, then call `dispatchDue()` again.

## Network selection in a service

`network` is optional everywhere and defaults to `"mainnet"`. That is convenient for a script and is the wrong failure mode for a long-running process holding a funded key, because an omitted field silently spends real USDC.

Default your own configuration to testnet, make mainnet explicit, and reject any request whose `network` disagrees with the operator's choice. That way a caller cannot push the service onto a network the operator did not select.

## Recovering from a "pending" result: destinationSigner and completeMint

This is a different, sanctioned recovery path from the one above: use it when you deliberately
didn't attach `options.destinationSigner` (for example, your backend only holds the source
chain's key at call time). `transfer()` performs the burn and attestation polling, then returns
`status: "pending"` with a populated `burnTxHash` and an empty `mintTxHash`. `completeMint()`
finishes it later, given that `burnTxHash`.

**Persistence requirement this guide adds:** if your backend could restart between the initial
`transfer()` call and calling `completeMint()`, persist `{ from, to, burnTxHash, network }` to
durable storage before you return from the first call. `CompleteMintParams` requires those as
input, and unlike a failure thrown mid-flight, this is a hash Parabola *does* hand back to you,
so don't let it evaporate in memory. Store `network` alongside it: it decides which Iris
environment and which contract addresses the later call uses, and guessing it wrong on recovery
is silent.

**Reference:**
[`src/components/TransferStatus.tsx`](demos/wallet-transfer-demo/src/components/TransferStatus.tsx)'s
"Complete mint" button is the interactive version of this recovery path.

## Running the demo app locally

```bash
pnpm install
pnpm build      # builds @asctp/parabola: required first, see demos/wallet-transfer-demo/README.md
pnpm dev:wallet-transfer-demo
```

Prerequisites: MetaMask and Freighter browser extensions, and funded Arc + Stellar accounts. On
testnet, fund both via [faucet.circle.com](https://faucet.circle.com). Both integration patterns
above are reachable in the same UI: check or uncheck "Complete the mint automatically" to switch
between them.

## Choosing a pattern for your app

No user-key custody at all, ever -> Pattern B. Already have an operational wallet funded and
ready to sign -> Pattern A is simpler, one fewer moving part. Nothing stops a single application
from using both for different flows (e.g. Pattern A for automated payouts, Pattern B for
user-initiated transfers).

## Health, liveness, and readiness probes

Both `createApiServer` and `createStoreServer` expose three unauthenticated operational endpoints (documented in [`docs/openapi.json`](docs/openapi.json)):

- `GET /health` returns the backward-compatible basic status check (`200 { "status": "ok" }`).
- `GET /livez` is a liveness probe verifying Node.js event-loop responsiveness (`200 { "status": "ok" }`). Point Kubernetes `livenessProbe` here so transient dependency outages do not restart healthy processes.
- `GET /readyz` is a readiness probe running the default store check plus any configured `readinessChecks` (e.g., `createRpcReadinessCheck`, `createIrisReadinessCheck`, `createIndexerFreshnessCheck`, or custom checks). Returns `200` when all required checks pass and `503` when any required check fails or times out. Results are cached (`readinessCacheTtlMs`, default `2000ms`), never expose credentials or raw URLs, and emit `parabola_probe_check_ok` and `parabola_probe_check_duration_ms` gauges.
## Error reporting and context scrubbing

Pass an `errorReporter` (`ErrorReporter` from `@asctp/parabola/observability`) to `createSettlementRuntime`, `createIndexerWorker`, `createApiServer`, `createStoreServer`, or `WebhookDispatcher` to forward unexpected exceptions without leaking secrets. Expected typed errors (such as `TransferConflictError`, `TransferNotFoundError`, or `AttestationNotReadyError`) are not reported; unexpected exceptions and persistence/state-machine failures are reported once with scrubbed `transferKey`, `component`, `phase`, and `traceId` context.

Example Sentry-style adapter:

```typescript
import type { ErrorReporter } from "@asctp/parabola/observability";

export function createSentryErrorReporter(sentry: {
  captureException(
    error: unknown,
    hint?: { tags?: Record<string, string>; extra?: Record<string, unknown> },
  ): void;
}): ErrorReporter {
  return {
    captureException(error, context) {
      const tags: Record<string, string> = { component: context.component };
      if (context.phase) tags.phase = context.phase;
      if (context.traceId) tags.trace_id = context.traceId;
      sentry.captureException(error, {
        tags,
        extra: {
          transferKey: context.transferKey,
          ...context.extra,
        },
      });
    },
  };
}
```

If Parabola is useful to you, consider starring the [ASCTP/parabola](https://github.com/ASCTP/parabola) repository.
