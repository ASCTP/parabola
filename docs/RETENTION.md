# Retention, Archival & Pruning of Terminal Transfer Records

`pruneTransfers(store, policy)` (exported from `@asctp/parabola/execution`) safely archives and deletes terminal (`minted` or `failed`) transfer records older than a configured retention window so stores do not grow without bound while preserving the audit trail.

## Safety Guarantees

- **Terminal records only:** Non-terminal records (`planned`, `burning`, `burned`, `attesting`, `attested`, `minting`, `pending`, `recoverable`) are never selected.
- **Lease-aware:** Actively leased records are skipped.
- **Archive-before-delete:** When an `ArchiveSink` is provided, records are written to the sink first; if the sink fails, zero records are deleted.
- **Dry-run by default in CLI:** `parabola store prune` prints what would be removed without modifying the store unless `--yes` is passed.

## Programmatic Usage

```ts
import {
  createDirectoryArchiveSink,
  createFunctionArchiveSink,
  pruneTransfers,
} from "@asctp/parabola/execution";

const summary = await pruneTransfers(store, {
  olderThanDays: 30,
  archive: createDirectoryArchiveSink("./archives"),
  metrics,
  logger,
});
```

## CLI Usage

```bash
# Dry-run: report eligible records without modifying anything
parabola store prune --store-dir .parabola/transfers --older-than 30 --archive-dir ./archives

# Archive to daily NDJSON files (transfers-YYYY-MM-DD.ndjson) and delete from store
parabola store prune --store-dir .parabola/transfers --older-than 30 --archive-dir ./archives --yes

# Re-import archived records from a directory or a single NDJSON file
parabola store import --store-dir .parabola/transfers --from ./archives
```

## Metrics & Logging

- `parabola_transfers_archived_total` (counter)
- `parabola_transfers_pruned_total` (counter)
- Structured log event `transfers.pruned` with `scanned`, `eligible`, `archived`, `deleted`, `skippedNonTerminal`, `skippedTooNew`, `skippedLeased`, `dryRun`, and `cutoffTimestamp`.
