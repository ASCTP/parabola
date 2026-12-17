# HTTP Server Hardening & Request Limits

Both the operations API (`createApiServer`) and the remote store server (`createStoreServer`) enforce explicit HTTP server limits and path normalization rules to protect against oversized headers, slowloris/slow-body clients, malformed requests, connection exhaustion, and path traversal attempts.

## Default Limits

All limits are exported via `DEFAULT_HTTP_LIMITS` from `@asctp/parabola/api` and can be overridden through the `limits` option on `createApiServer()` and `createStoreServer()`:

| Option | Default | Violation Status | Behavior |
| --- | --- | --- | --- |
| `maxHeaderSize` | `16_384` bytes (16 KiB) | `431 Request Header Fields Too Large` | Responds with JSON error and `Connection: close` |
| `maxHeadersCount` | `64` headers | `431 Request Header Fields Too Large` | Responds with JSON error and `Connection: close` |
| `headersTimeoutMs` | `10_000` ms (10s) | `408 Request Timeout` | Responds with JSON error and closes socket |
| `requestTimeoutMs` | `30_000` ms (30s) | `408 Request Timeout` | Responds with JSON error and closes socket |
| `keepAliveTimeoutMs` | `5_000` ms (5s) | — | Closes idle keep-alive connections |
| `maxConnections` | `256` connections | — | Caps concurrent TCP sockets on the server |
| `maxBodyBytes` | `65_536` bytes (64 KiB) | `413 Payload Too Large` | Rejects oversized JSON request bodies |

Malformed HTTP frames return `400 Bad Request` with `Connection: close`. Unsupported HTTP methods (anything other than `GET`, `POST`, `PUT`, `DELETE`, `HEAD`) return `405 Method not allowed`. Non-JSON `Content-Type` on JSON routes returns `415 Unsupported Media Type`.

## Path Normalization

`normalizeRequestPath()` runs before `/health`, authentication, and route matching on both servers. Requests containing any of the following are rejected with `400 Bad Request`:

- Repeated slashes (`//`)
- Encoded slashes (`%2f` / `%2F`) or backslashes (`\` / `%5c`)
- Dot-segments (`.`, `..`, `%2e`, `%2e%2e`)
- Null bytes (`\0`, `%00`) or invalid percent-encoding

## Overriding Limits

```ts
import { createApiServer } from "@asctp/parabola/api";

const api = createApiServer({
  store,
  cursorStore,
  limits: {
    maxHeaderSize: 8_192,
    maxHeadersCount: 32,
    headersTimeoutMs: 5_000,
    requestTimeoutMs: 15_000,
    keepAliveTimeoutMs: 5_000,
    maxConnections: 128,
  },
});
```
