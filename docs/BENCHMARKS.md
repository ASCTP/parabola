# Performance Benchmarks

Parabola tracks latency and throughput across its performance-sensitive paths:

- **Stores:** `MemoryTransferStore`, `FileTransferStore`, `MemoryWebhookDeliveryStore`, `FileWebhookDeliveryStore`, `MemoryIndexerCursorStore`, and `FileIndexerCursorStore`
- **Decoding:** `decodeCctpMessage()` and `decodeStellarForwardHook()`
- **Webhooks:** `signWebhookPayload()` and `verifyWebhookSignature()`
- **Serialization:** JSON round-trip of `TransferRecord`
- **HTTP API:** `GET /transfers` against a `MemoryTransferStore`

## Running locally

Build the package first, then run the benchmark suite:

```bash
pnpm build
pnpm bench
```

To save a local baseline and compare a branch against it:

```bash
# On main
pnpm build && pnpm bench -- --out bench-baseline.json

# On your branch
pnpm build && pnpm bench -- --out bench-current.json
pnpm bench:compare -- --baseline bench-baseline.json --current bench-current.json --tolerance 25
```

## Interpreting noise

- **Warm-up and steady-state:** Every benchmark runs a short warm-up phase before timing so V8 JIT compilation is amortized out of the measured loop.
- **Mean vs p50/p95:** `meanMs` is used for CI regression checks, while `p50Ms` and `p95Ms` help spot GC pauses or filesystem jitter.
- **Shared CI runners:** GitHub-hosted runners exhibit ±10–15% run-to-run variance on microbenchmarks and disk I/O. The default CI tolerance is `+25%` to catch real regressions without flapping on normal host noise.
- **Local comparisons:** Close heavy background apps, run on AC power, and compare two back-to-back runs on the same machine when investigating small changes.
