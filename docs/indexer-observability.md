# Indexer Lag, Freshness Metrics, and `/health` Schema

Parabola records stream-level lag, freshness, cycle, failure, and event-outcome metrics on every `syncArcBurns`, `syncArcMints`, `syncStellarBurns`, and `syncStellarMints` call when a `metrics` sink is provided.

## Metric Reference

All stream metrics are labeled by `chain` (`"arc"` or `"stellar"`), `kind` (`"burns"` or `"mints"`), and `network` (`"mainnet"` or `"testnet"`).

| Metric | Kind | Labels | Description |
| --- | --- | --- | --- |
| `parabola_indexer_head_position` | Gauge | `chain`, `kind`, `network` | Latest observed chain head block (Arc) or ledger (Stellar). |
| `parabola_indexer_cursor_position` | Gauge | `chain`, `kind`, `network` | Latest persisted cursor position for the stream. |
| `parabola_indexer_lag` | Gauge | `chain`, `kind`, `network` | Blocks or ledgers behind head (`max(0, head - cursor)`). |
| `parabola_indexer_cursor_age_seconds` | Gauge | `chain`, `kind`, `network` | Seconds elapsed since the cursor was last updated. |
| `parabola_indexer_sync_cycles_total` | Counter | `chain`, `kind`, `network`, `status` | Sync cycles completed (`status="ok"` or `status="error"`). |
| `parabola_indexer_sync_failures_total` | Counter | `chain`, `kind`, `network` | Failed sync cycles per stream. |
| `parabola_indexer_events_total` | Counter | `chain`, `kind`, `network`, `outcome` | Events processed (`outcome="matched"`, `"unmatched"`, or `"ambiguous"`). |

## Recommended Alert Thresholds

| Signal | Warning | Critical | Notes |
| --- | --- | --- | --- |
| Arc block lag (`parabola_indexer_lag{chain="arc"}`) | `> 25` blocks | `> 50` blocks | Default degraded threshold is `50` blocks (`--arc-max-lag`). |
| Stellar ledger lag (`parabola_indexer_lag{chain="stellar"}`) | `> 15` ledgers | `> 30` ledgers | Default degraded threshold is `30` ledgers (`--stellar-max-lag`). |
| Cursor freshness (`parabola_indexer_cursor_age_seconds`) | `> 120s` | `> 300s` | Default degraded threshold is `300s` (`--indexer-max-staleness`). |
| Consecutive sync failures (`rate(parabola_indexer_sync_failures_total[5m])`) | `> 0` for 5m | `> 0` for 15m | Indicates RPC outages, invalid cursors, or stuck workers. |
| Ambiguous events (`increase(parabola_indexer_events_total{outcome="ambiguous"}[15m])`) | `> 0` | n/a | Operator review needed to disambiguate matching transfers. |

## `/health` Response Schema

When `indexerStreams` is omitted on `createApiServer`, `GET /health` continues returning:

```json
{ "status": "ok" }
```

When `indexerStreams` is configured (programmatically or via `parabola serve --health-streams arc:burns,stellar:mints`), `GET /health` evaluates `getIndexerStatus(...)` and returns:

```json
{
  "status": "degraded",
  "reasons": [
    "arc:mainnet:burns lag 120 exceeds threshold 50"
  ],
  "indexer": {
    "status": "degraded",
    "reasons": [
      "arc:mainnet:burns lag 120 exceeds threshold 50"
    ],
    "checkedAt": 1734500000000,
    "streams": [
      {
        "stream": "arc:mainnet:burns",
        "chain": "arc",
        "kind": "burns",
        "network": "mainnet",
        "head": "200",
        "cursor": "80",
        "lag": "120",
        "cursorUpdatedAt": 1734499990000,
        "secondsSinceUpdate": 10,
        "status": "degraded",
        "reasons": ["arc:mainnet:burns lag 120 exceeds threshold 50"]
      }
    ]
  }
}
```
