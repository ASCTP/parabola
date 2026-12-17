# Threat Model

This document defines the security model for `@asctp/parabola`: the assets it protects, the trust boundaries it crosses, the threats analyzed using STRIDE, and the code-level and operator-level mitigations for each threat.

Every code-level mitigation links to an automated test in `tests/security/threat-model.test.ts`. A documentation-integrity test in that suite parses this file and fails if any referenced test name is missing.

## Assets

| Asset | Sensitivity | Owner |
| --- | --- | --- |
| Caller signing keys / signers (`ArcSigner`, `StellarSigner`) | Critical | Caller / host application |
| CCTP burn messages and Circle Iris attestations | High | Chain / Circle Iris / Runtime |
| Durable transfer records, idempotency keys, and execution leases | High | Operator (`TransferStore`) |
| Webhook signing secrets (`WebhookEndpoint.secret`) | High | Operator / receiver |
| Operations API and Remote Store bearer tokens (`token`) | High | Operator |
| Indexer cursors and chain sync checkpoints | Medium | Operator (`IndexerCursorStore`) |

## Key Handling Rules

1. Parabola **never** stores, serializes, persists, or logs raw private keys. Callers pass signer objects (`ArcSigner` / `StellarSigner`) that perform signing in memory or via an external KMS/HSM.
2. Bearer tokens (`token`) and webhook secrets (`secret`) are compared in constant time (`crypto.timingSafeEqual`) where verified, and are never emitted in structured logs or error messages.
3. Operators are responsible for terminating TLS in front of `createApiServer()` and `createStoreServer()`, storing secrets in a secret manager, and restricting egress from webhook dispatchers to untrusted internal networks.

## Trust Boundaries

```text
+-------------------+      TB-1 (SDK / In-process)      +----------------------+
| Caller / Operator | --------------------------------> | Parabola Runtime/SDK |
+-------------------+                                   +----------------------+
        |                                                  |         |        |
        | TB-2 (HTTP API + Bearer Auth)                    |         |        |
        v                                                  |         |        |
+-------------------+                                      |         |        |
| Operations API    |                                      |         |        |
| (createApiServer) |                                      |         |        |
+-------------------+                                      |         |        |
        |                                                  |         |        |
        | TB-3 (HTTP Store + Bearer Auth)                  |         |        |
        v                                                  v         |        |
+-------------------+      TB-4 (External RPC / Iris)   +---------+  |        |
| Remote Store      |                                   | Arc /   |  |        |
| (createStoreServer)                                   | Stellar |  |        |
+-------------------+                                   | & Iris  |  |        |
                                                        +---------+  |        |
                                                                     v        |
                                                        TB-5 (Signed Webhooks)|
                                                        +-------------------+ |
                                                        | Webhook Receivers | |
                                                        +-------------------+ |
```

- **TB-1 (Caller → SDK/Runtime):** Untrusted or bug-prone caller parameters, duplicate requests, and concurrent workers sharing one `TransferStore`.
- **TB-2 (Client → Operations API):** Network callers hitting `createApiServer()` endpoints.
- **TB-3 (Worker/Client → Remote Store):** Network callers reading/writing transfer records, leases, and indexer cursors via `createStoreServer()`.
- **TB-4 (Runtime/Indexer → Arc/Stellar RPC & Circle Iris):** External network responses, chain reorgs, and conflicting on-chain evidence.
- **TB-5 (Webhook Dispatcher → External Receivers):** Outbound HTTP delivery to configured webhook URLs and inbound verification by receivers.

## Threats and Mitigations

### TM-01: Unauthorized access to Operations API

- **STRIDE:** Spoofing / Elevation of Privilege
- **Boundary:** TB-2 (`createApiServer`)
- **Threat:** An unauthenticated network caller invokes transfer reads, reconciliation, or sync endpoints.
- **Code mitigation:** When `token` is configured, `createApiServer()` requires an `Authorization: Bearer <token>` header on all non-health routes and rejects missing or mismatched tokens with HTTP `401`.
- **Operator responsibility:** Always set `token` in non-local deployments, bind to private interfaces, and terminate TLS at a reverse proxy.
- **Test:** `TM-01: operations API rejects missing or invalid bearer tokens`

### TM-02: Unauthorized access to Remote Store Server

- **STRIDE:** Spoofing / Tampering
- **Boundary:** TB-3 (`createStoreServer`)
- **Threat:** An unauthorized caller reads or mutates transfer records, steals execution leases, or corrupts indexer cursors.
- **Code mitigation:** When `token` is configured, `createStoreServer()` enforces `Authorization: Bearer <token>` on all store and cursor endpoints and returns HTTP `401` on missing or invalid credentials.
- **Operator responsibility:** Always configure `token` and isolate the store server on a private network with TLS.
- **Test:** `TM-02: remote store server rejects missing or invalid bearer tokens`

### TM-03: Webhook payload forgery and signature tampering

- **STRIDE:** Tampering / Spoofing
- **Boundary:** TB-5 (`signWebhookPayload`, `verifyWebhookSignature`)
- **Threat:** An attacker sends forged transfer events to a webhook receiver or modifies an in-flight payload.
- **Code mitigation:** `WebhookDispatcher` signs every delivery with HMAC-SHA256 over `<timestamp>.<payload>` using the endpoint's secret. Receivers verify signatures using `verifyWebhookSignature()`, which uses `crypto.timingSafeEqual` to prevent timing side-channels and rejects tampered payloads or wrong secrets.
- **Operator responsibility:** Use high-entropy per-endpoint secrets and rotate them periodically.
- **Test:** `TM-03: webhook signature verification rejects tampered payloads and wrong secrets`

### TM-04: Webhook replay attacks

- **STRIDE:** Repudiation / Tampering
- **Boundary:** TB-5 (`WebhookReplayGuard`, `verifyWebhookSignature`)
- **Threat:** An attacker captures a validly signed webhook delivery and replays it later to trigger duplicate side effects.
- **Code mitigation:** `verifyWebhookSignature()` enforces a configurable timestamp tolerance window (rejecting stale or far-future timestamps), and `WebhookReplayGuard` tracks seen delivery/event IDs within a TTL window and rejects duplicates.
- **Operator responsibility:** Persist replay state across receiver restarts if strict at-most-once processing is required.
- **Test:** `TM-04: webhook replay guard rejects duplicate deliveries and stale timestamps`

### TM-05: Unsafe webhook endpoint configuration

- **STRIDE:** Information Disclosure / Tampering
- **Boundary:** TB-5 (`assertWebhookEndpoint`, `assertWebhookEndpoints`)
- **Threat:** Misconfigured or attacker-influenced webhook endpoints use non-HTTP(S) schemes (e.g. `file://`, `javascript:`), empty secrets, or duplicate IDs.
- **Code mitigation:** `assertWebhookEndpoint()` and `assertWebhookEndpoints()` reject invalid URLs, non-`http:`/`https:` schemes, empty IDs, empty secrets, and duplicate endpoint IDs with `WebhookConfigurationError`.
- **Operator responsibility:** Restrict outbound webhook egress at the network/firewall layer to block private/loopback/metadata IP ranges (SSRF protection) and require `https:` in production.
- **Test:** `TM-05: webhook endpoint validation rejects unsafe schemes, empty secrets, and duplicate IDs`

### TM-06: Denial of service via oversized or malformed HTTP request bodies

- **STRIDE:** Denial of Service
- **Boundary:** TB-2 / TB-3 (`readJson`, `DEFAULT_MAX_BODY_BYTES`)
- **Threat:** A caller sends an unbounded request body to exhaust server memory, or sends non-JSON content types or malformed JSON.
- **Code mitigation:** `readJson()` enforces `Content-Type: application/json` (HTTP `415`), caps request body size at `maxBodyBytes` (default `DEFAULT_MAX_BODY_BYTES` = 1 MiB, returning HTTP `413`), and rejects malformed JSON (HTTP `400`).
- **Operator responsibility:** Configure upstream rate limits and reverse-proxy request size limits.
- **Test:** `TM-06: HTTP JSON parser rejects oversized bodies, wrong content-type, and malformed JSON`

### TM-07: Idempotency key parameter mismatch

- **STRIDE:** Tampering
- **Boundary:** TB-1 (`executeTransfer`, `TransferStore`)
- **Threat:** A caller reuses an existing `idempotencyKey` with different transfer parameters (e.g. a different `amount` or `recipient`), attempting to alter an in-flight or completed transfer.
- **Code mitigation:** `executeTransfer()` fingerprints the canonical transfer parameters against the stored record and throws `TransferConflictError` with reason `"mismatch"` if any parameter differs.
- **Operator responsibility:** Generate unique idempotency keys per distinct business transfer intent.
- **Test:** `TM-07: idempotent executor rejects reused idempotency keys with mismatched parameters`

### TM-08: Conflicting on-chain reconciliation evidence

- **STRIDE:** Tampering
- **Boundary:** TB-4 (`reconcileTransfer`)
- **Threat:** A compromised or buggy caller/indexer submits conflicting burn or mint transaction hashes for a transfer that already recorded verified evidence.
- **Code mitigation:** `reconcileTransfer()` validates incoming evidence against already-recorded hashes and throws `TransferEvidenceError` when conflicting `burnTxHash` or `mintTxHash` values are supplied.
- **Operator responsibility:** Connect indexers only to trusted Arc and Stellar RPC endpoints.
- **Test:** `TM-08: reconciler rejects conflicting burn or mint transaction evidence`

### TM-09: Concurrent double-execution of a transfer

- **STRIDE:** Elevation of Privilege / Tampering
- **Boundary:** TB-1 / TB-3 (`TransferStore.claim`)
- **Threat:** Two workers attempt to execute the same transfer concurrently, risking duplicate burns or inconsistent state updates.
- **Code mitigation:** `TransferStore.claim()` grants a time-bounded exclusive lease to a single `owner`. Concurrent claim attempts by another owner while the lease is active return `{ status: "busy" }` (which `executeTransfer()` surfaces as `TransferConflictError`).
- **Operator responsibility:** Size `leaseDurationMs` larger than expected step latency and synchronize clocks across workers.
- **Test:** `TM-09: transfer store lease mutual exclusion prevents concurrent double-execution`

### TM-10: Illegal transfer state transitions

- **STRIDE:** Tampering
- **Boundary:** TB-1 (`transition`)
- **Threat:** A bug or corrupted update attempts to move a transfer backwards or across an invalid lifecycle edge (e.g., from `minted` back to `burning`, or from `planned` directly to `minted`).
- **Code mitigation:** The settlement kernel enforces a strict finite state machine via `transition()`, throwing `InvalidStateTransitionError` on any disallowed transition.
- **Operator responsibility:** Treat `InvalidStateTransitionError` as an invariant violation and alert on occurrence.
- **Test:** `TM-10: settlement state machine rejects illegal state transitions`
