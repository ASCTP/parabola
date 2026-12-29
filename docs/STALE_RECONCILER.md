# Bulk Stale Transfer Reconciler

`reconcileStale(store, options)` (exported from `@asctp/parabola/execution`) sweeps non-terminal transfer records that have not been updated within `staleAfterMs`, reconciling them safely with bounded concurrency, a shared rate limiter, and lease coordination.

## Summary Shape

`reconcileStale()` returns a stable `StaleReconcileSummary`:

```ts
export interface StaleReconcileSummary {
  scanned: number;
  repaired: number;
  unchanged: number;
  failed: number;
  skipped: number;
  startedAt: number;
  finishedAt: number;
  results: StaleReconcileRecordResult[];
}
```

- `repaired`: Record phase or evidence was updated in the store.
- `unchanged`: Evidence was evaluated and matched existing state without changes.
- `skipped`: Record was skipped because another worker held an active lease (`reason: "leased"`), no usable evidence was available (`reason: "no_evidence"`), or the sweep was aborted (`reason: "aborted"`).
- `failed`: Reconciling the record threw an error; failures are captured in `results` and never abort the rest of the sweep.

## Defaults & Options

| Option | Default | Description |
| --- | --- | --- |
| `staleAfterMs` | `300_000` (5 min) | Minimum age since `updatedAt` before a record is swept |
| `concurrency` | `4` | Maximum concurrent record reconciliations |
| `rateLimitPerSecond` | `10` | Shared rate limit across all concurrent workers (`0` or `Infinity` disables) |
| `phases` | All non-terminal phases | Phases included in the sweep |
| `limit` | Unlimited | Maximum candidate records per sweep |
| `onProgress` | — | Callback invoked after each record completes |
| `metrics` | — | Records `parabola_reconcile_stale_records_total` and `parabola_reconcile_stale_sweep_duration_ms` |

`reconcileStale()` reads candidates page by page through `queryTransferStore()`, which calls `store.query()` when the store implements it and falls back to `store.list()` otherwise. Candidates are ordered by `(createdAt, idempotencyKey)`.

## Worker Task Integration

```ts
import { createIndexerWorker } from "@asctp/parabola/runtime";

const worker = createIndexerWorker({
  runtime,
  cursorStore,
  staleReconcile: {
    store,
    staleAfterMs: 5 * 60_000,
    concurrency: 4,
    rateLimitPerSecond: 10,
    intervalMs: 60_000,
    resolveEvidence: async (record) => /* lookup burn/mint evidence */ undefined,
  },
});
```

## CLI Usage

```bash
parabola reconcile --stale \
  --store-dir .parabola/transfers \
  --stale-after 300000 \
  --concurrency 4 \
  --rate-limit 10 \
  --json
```

If Parabola is useful to you, consider starring [ASCTP/parabola](https://github.com/ASCTP/parabola).
