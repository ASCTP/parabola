# Stuck Transfer Detection and Quarantine

Parabola detects non-terminal transfers that have stopped making progress and quarantines transfers that repeatedly fail in the same phase so automatic retries and reconciliation do not loop indefinitely.

## Default Per-Phase Age Thresholds

`DEFAULT_STUCK_THRESHOLDS` (exported from `@asctp/parabola/execution`) defines the maximum allowed time without progress (`now - record.updatedAt`) for each non-terminal phase when no active lease is held:

| Phase | Default Threshold (ms) | Human Readable |
| --- | --- | --- |
| `planned` | `300_000` | 5 minutes |
| `burning` | `600_000` | 10 minutes |
| `burned` | `900_000` | 15 minutes |
| `attesting` | `1_800_000` | 30 minutes |
| `attested` | `900_000` | 15 minutes |
| `minting` | `600_000` | 10 minutes |
| `pending` | `1_800_000` | 30 minutes |
| `recoverable` | `3_600_000` | 60 minutes |

Terminal phases (`minted` and `failed`) are never reported as stuck. Actively leased records are excluded from `findStuckTransfers()` results.

### Overriding Thresholds

Pass a partial override map to `findStuckTransfers(store, now, overrides)` or `findStuckTransfers(store, now, { thresholds, maxPhaseAttempts, metrics, onEvent })`:

```ts
import { findStuckTransfers } from "@asctp/parabola/execution";

const stuck = await findStuckTransfers(store, Date.now(), {
  attesting: 10 * 60_000,
  minting: 5 * 60_000,
});
```

## Attempt Tracking and Quarantine

- Each `TransferRecord` tracks `phaseAttempts` and `phaseLastErrors` per phase.
- The default attempt limit before quarantine is `DEFAULT_MAX_PHASE_ATTEMPTS = 5` (configurable via `maxPhaseAttempts`).
- When a transfer reaches `maxPhaseAttempts` failed attempts in a phase (via `executeTransfer()` or `recordPhaseFailure()`), Parabola sets `quarantined: true`, `quarantinedAt`, and `quarantineReason` on the record, appends a `source: "quarantine"` timeline entry, and emits a `parabola.transfer.quarantine` tracer span.
- **Automatic retries skip quarantined records**: `executeTransfer()` throws `TransferConflictError("quarantined", record)` without invoking the settlement kernel.
- **Reconciliation skips quarantined records**: `reconcileTransfer()` returns `{ record, result, changed: false }` without mutating the record.
- Operators clear quarantine with `unquarantineTransfer(store, idempotencyKey)`, which clears the quarantine fields, resets the attempt counter for the record's current phase, appends a `source: "quarantine"` "Quarantine cleared" timeline entry, and emits a `parabola.transfer.unquarantine` tracer span.

## Webhook Events and Metrics

Transitions emit webhook events and increment OpenTelemetry-compatible metrics **exactly once per transition**:

- `transfer.stuck` webhook event & `parabola_transfer_stuck_total` counter (`labels: ["phase", "reason"]`) — emitted once when a transfer transitions to stuck (`stuckNotifiedAt` is recorded on the transfer and cleared when the transfer advances phase or is unquarantined).
- `transfer.quarantined` webhook event & `parabola_transfer_quarantined_total` counter (`labels: ["phase"]`) — emitted once when a transfer transitions into quarantine.

## CLI Commands

```bash
# List stuck or quarantined transfers
parabola stuck --store-dir .parabola/transfers
parabola stuck --store-dir .parabola/transfers --json

# Clear quarantine on a transfer
parabola unquarantine --key <idempotencyKey> --store-dir .parabola/transfers
```

## HTTP Operations API

- `GET /transfers/stuck` — Returns `{ stuck: StuckTransfer[] }`.
- `POST /transfers/:idempotencyKey/unquarantine` — Clears quarantine and returns `{ record, cleared }`.
