# Multi-Endpoint Health-Scored RPC Pool

Parabola provides `createRpcPool(urls, options)` (exported from `@asctp/parabola` and `@asctp/parabola/providers`) so Arc and Stellar chain readers can use multiple RPC endpoints with automatic failover, health scoring, cooldown & background recovery probing, and optional quorum agreement checks.

When a single URL is passed to any existing `rpcUrl`, `arcRpcUrl`, or `stellarRpcUrl` option, Parabola keeps the exact single-endpoint behavior unchanged (`http(url)` for viem and `new rpc.Server(url)` for Stellar). Passing a comma-separated string or an array of URLs automatically enables a health-scored pool.

## Programmatic Usage

```ts
import { createPublicClient } from "viem";
import { arcMainnetChain, createRpcPool } from "@asctp/parabola";

const arcPool = createRpcPool(
  ["https://arc-rpc-1.example.com", "https://arc-rpc-2.example.com"],
  {
    chain: "arc",
    cooldownMs: 30_000,
    failureThreshold: 2,
    quorum: 2,
    metrics,
  },
);

const client = createPublicClient({
  chain: arcMainnetChain,
  transport: arcPool.viemTransport({
    quorum: 2,
    quorumMethods: ["eth_getTransactionReceipt"],
  }),
});
```

### Stellar Reader

```ts
const stellarPool = createRpcPool([
  "https://soroban-1.example.com",
  "https://soroban-2.example.com",
]);

const reader = stellarPool.stellarReader({ quorum: 2 });
const latest = await reader.getLatestLedger();
```

## Health Scoring, Cooldown & Probing

- Endpoints are ordered by Bayesian-smoothed recent success rate, with EWMA latency as tie-breaker.
- After `failureThreshold` (default `2`) consecutive failures, an endpoint enters cooldown for `cooldownMs` (default `30_000` ms) and is skipped while healthy endpoints remain.
- Supply `probe` and `probeIntervalMs` to probe cooled-down endpoints in the background and restore them as soon as they recover. Call `pool.close()` to stop the background timer.
- If all endpoints fail, `RpcPoolExhaustedError` is thrown with per-endpoint error details.
- If `quorum > 1` and responding endpoints disagree, `RpcQuorumError` is thrown.

## CLI Usage

`parabola sync` accepts comma-separated URL lists via `--arc-rpc-url` and `--stellar-rpc-url`:

```bash
parabola sync \
  --arc-start-block 1000 \
  --arc-rpc-url https://arc-1.example.com,https://arc-2.example.com \
  --stellar-start-ledger 50000 \
  --stellar-rpc-url https://soroban-1.example.com,https://soroban-2.example.com
```

## Metrics

- `parabola_rpc_pool_requests_total` (counter, labels: `["chain", "endpoint", "outcome"]`)
- `parabola_rpc_pool_healthy_endpoints` (gauge, labels: `["chain"]`)
