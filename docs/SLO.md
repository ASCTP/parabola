# Transfer Service Level Metrics & Objectives (SLOs)

Parabola emits four bounded-cardinality service-level metrics from the durable executor (`executeTransfer`) and settlement runtime (`createSettlementRuntime`) so operators can define availability and latency SLOs with Prometheus recording rules.

## Metrics & Bounded Labels

| Metric | Kind | Unit | Labels |
| --- | --- | --- | --- |
| `parabola_transfers_total` | Counter | `{transfer}` | `outcome`, `route`, `network`, `speed` |
| `parabola_transfer_duration_seconds` | Histogram | `s` | `outcome`, `route`, `network`, `speed` |
| `parabola_transfer_phase_age_seconds` | Gauge | `s` | `phase`, `route`, `network` |
| `parabola_attestation_wait_seconds` | Histogram | `s` | `route`, `network`, `speed` |

### Bounded Label Values

- `outcome`: `"success" | "pending" | "recoverable" | "failed" | "fallback_standard" | "recovered"`
- `route`: `"arc->stellar" | "stellar->arc"`
- `network`: `"mainnet" | "testnet"`
- `speed`: `"fast" | "standard"`
- `phase`: non-terminal `TransferPhase` values (`"planned" | "burning" | "burned" | "attesting" | "attested" | "minting" | "pending" | "recoverable"`)

### Histogram Buckets

- `parabola_transfer_duration_seconds`: `[1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200]`
- `parabola_attestation_wait_seconds`: `[0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300]`

## Suggested SLOs & Error Budgets

| Objective | SLI | Target (30d) | 30-Day Error Budget |
| --- | --- | --- | --- |
| Transfer completion | `parabola:transfers:success_ratio24h` (`success`, `pending`, `fallback_standard`, `recovered` / total) | **99.5%** | 0.5% failed/unrecovered transfers (~3.6 hours equivalent) |
| Fast transfer latency | `parabola:transfer_duration_seconds:p95_1h{speed="fast"}` | **<= 30s** | 5% of fast transfers may exceed 30s |
| Standard transfer latency | `parabola:transfer_duration_seconds:p95_1h{speed="standard"}` | **<= 300s** | 5% of standard transfers may exceed 300s |
| Attestation wait latency | `parabola:attestation_wait_seconds:p95_5m` | **<= 20s** (fast) / **<= 180s** (standard) | 5% of waits may exceed target |

## Prometheus Recording Rules

Recording rules are shipped in `docs/observability/parabola-slo-rules.yml`. Validate them with Prometheus `promtool`:

```bash
promtool check rules docs/observability/parabola-slo-rules.yml
```

## Migration Note

These transfer-level SLO metrics are additive and do not replace any existing API, store, indexer, or webhook metrics (`parabola_api_*`, `parabola_store_*`, `parabola_indexer_*`, `parabola_webhook_*`).
