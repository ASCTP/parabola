# Typed Operations API Client

`createApiClient()` (exported from `@asctp/parabola/api-client` and `@asctp/parabola/api`) provides a small, browser-safe typed client for the Parabola HTTP operations API with zero Node-only imports and zero runtime dependencies.

## Quick Start

```ts
import { createApiClient, ApiClientError } from "@asctp/parabola/api-client";

const client = createApiClient({
  baseUrl: "https://parabola.example.com",
  token: process.env.PARABOLA_API_TOKEN,
  timeoutMs: 15_000,
  retryOn429: true,
});

const transfers = await client.listTransfers();
const syncResult = await client.syncArcBurns({
  network: "mainnet",
  startBlock: 1_000_000n,
  confirmations: 12,
});
```

## Features

- **Typed routes:** `health()`, `listTransfers()`, `listTransfersPage()`, `iterateTransfers()`, `getTransfer()`, `reconcileTransfer()`, `indexArcBurns()`, `indexArcMints()`, `indexStellarBurns()`, `indexStellarMints()`, `syncArcBurns()`, `syncArcMints()`, `syncStellarBurns()`, `syncStellarMints()`, and `streamEvents()`.
- **Schema conversions:** Serializes `bigint` fields (`fromBlock`, `toBlock`, `startBlock`, `reorgWindow`) to JSON strings on request and converts `fromBlock`, `toBlock`, and `cursor.blockNumber` back to `bigint` on response; normalizes ISO date strings and numeric timestamps.
- **Typed errors:** Non-2xx responses, timeouts, and network failures throw `ApiClientError` carrying `status`, `code`, `requestId` (from `X-Request-Id`), and `retryAfterSeconds` (from `Retry-After`).
- **Rate-limit retries:** Set `retryOn429: true` (with optional `maxRetries`, default `3`) to automatically honor `Retry-After` on HTTP `429`.
- **Pagination & Streaming:** `iterateTransfers()` yields records across `nextCursor` pages; `streamEvents()` parses Server-Sent Events (SSE) and NDJSON streams with `Last-Event-ID` support.
- **Browser & Node compatible:** Uses only standard Web APIs (`fetch`, `URLSearchParams`, `AbortController`, `TextDecoder`, `ReadableStream`).
