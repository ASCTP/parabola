# Parabola Observability Stack

Importable Grafana dashboards, Prometheus alert rules, and a local Docker Compose stack for viewing live Parabola metrics.

## Included Assets

- `grafana/dashboards/parabola-transfers.json` — Transfer throughput and outcomes by route, failure ratio, duration percentiles by speed (`p50`/`p95`/`p99`), phase occupancy, and stuck transfers.
- `grafana/dashboards/parabola-operations.json` — Indexer lag per stream, worker cycles and task rates, webhook delivery outcomes/retries/latency, and API and store server request rates, errors, and latency.
- `prometheus/alerts.yml` — Alert rules for indexer lag, stuck transfers, rising transfer failure ratio, webhook dead-letter growth, store server 5xx errors, and a worker that stopped cycling.
- `prometheus/prometheus.yml` — Local Prometheus scrape configuration targeting `parabola-api` (`:8080`), `parabola-store` (`:8081`), and `parabola-worker` (`:8082`).

All dashboard JSON and alert rule YAML files are generated from `src/observability-assets.ts`. Regenerate them after editing definitions:

```bash
pnpm build && pnpm generate:observability
```

## Local Viewing with Docker Compose

Start Prometheus (`http://localhost:9090`) and Grafana (`http://localhost:3000`, anonymous admin enabled for local viewing):

```bash
docker compose -f deploy/observability/docker-compose.yml up -d
```

Run your local Parabola servers or smoke script exposing `/metrics` on ports `8080` (API), `8081` (store), or `8082` (worker), then open Grafana at `http://localhost:3000` to view live data in the **Parabola** folder.

To stop the stack:

```bash
docker compose -f deploy/observability/docker-compose.yml down
```
