# Load Testing the HTTP API and Store Server

Parabola ships repeatable load test scenarios for both `createApiServer()` and `createStoreServer()` to measure throughput, latency percentiles, and error rates under concurrency and detect regressions in CI.

## Scenarios

All k6 scenarios live under `load-tests/k6/`:

| Scenario | File | Target | Workload |
| :--- | :--- | :--- | :--- |
| API reads | `load-tests/k6/api-reads.js` | `createApiServer()` | Pre-seeded 500-record store, ramped 5 → 20 → 50 VUs hitting `/health`, `/transfers/:key`, and `/transfers` |
| API mutations | `load-tests/k6/api-mutations.js` | `createApiServer()` | Low-rate `POST /transfers/:key/reconcile` ramped 2 → 5 → 10 VUs |
| Concurrent clients | `load-tests/k6/api-clients.js` | `createApiServer()` | Ramped 10 → 30 → 60 concurrent clients polling transfer state |
| Store leases | `load-tests/k6/store-leases.js` | `createStoreServer()` | Ramped 5 → 15 → 30 workers executing `claim → renew → release` lease cycles |

## Enforced Thresholds

Both the k6 scripts and `scripts/run-load-tests.mjs` fail the run when any threshold is exceeded:

| Scenario | Max Error Rate | Max p95 Latency | Max p99 Latency |
| :--- | :---: | :---: | :---: |
| `api-reads` | `< 1.0%` | `< 250 ms` | `< 500 ms` |
| `api-mutations` | `< 1.0%` | `< 300 ms` | `< 600 ms` |
| `api-clients` | `< 1.0%` | `< 300 ms` | `< 600 ms` |
| `store-leases` | `< 1.0%` | `< 250 ms` | `< 500 ms` |

## Running Locally

Build the package first, then run the unattended harness (which starts local API and store servers on ephemeral ports, seeds 500 transfer records, runs k6 if installed or falls back to the built-in Node runner, and shuts both servers down cleanly):

```bash
pnpm build
pnpm test:load                           # uses k6 if installed, otherwise built-in Node runner
pnpm test:load -- --builtin --out load-results.json
```

CI runs the nightly workflow (`.github/workflows/load-tests.yml`) with k6 and uploads `load-results.json` as an artifact.

## Measured Capacity Baseline

Measured against a single-process in-memory server pair seeded with 500 transfer records using `pnpm test:load -- --builtin`:

- **Hardware:** Intel Core i7-8850H @ 2.60 GHz (12 logical CPUs), 15.8 GB RAM
- **Runtime / OS:** Node.js 24.19.0 (`win32` / `x64`), loopback networking

| Scenario | Concurrency | Requests | Throughput (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Error Rate |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `api-reads` | 5 | 75 | 551.4 | 4.74 | 49.92 | 55.53 | 0.00% |
| `api-reads` | 20 | 300 | 1872.7 | 9.81 | 18.56 | 21.24 | 0.00% |
| `api-reads` | 40 | 600 | 2595.0 | 11.81 | 28.82 | 31.45 | 0.00% |
| `api-mutations` | 2 | 20 | 166.5 | 15.31 | 26.69 | 26.69 | 0.00% |
| `api-mutations` | 5 | 50 | 1183.5 | 2.94 | 15.24 | 16.18 | 0.00% |
| `api-clients` | 10 | 100 | 2241.3 | 3.22 | 9.54 | 10.34 | 0.00% |
| `api-clients` | 30 | 300 | 3513.9 | 8.45 | 9.13 | 9.22 | 0.00% |
| `store-leases` | 5 | 50 | 1552.4 | 2.69 | 6.05 | 7.06 | 0.00% |
| `store-leases` | 15 | 150 | 1958.7 | 6.90 | 11.07 | 12.32 | 0.00% |
| `store-leases` | 30 | 300 | 2065.3 | 13.16 | 21.36 | 22.43 | 0.00% |
