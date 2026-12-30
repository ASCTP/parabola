# HTTP API & Store Server Rate Limiting

Both the operations API (`createApiServer` / `parabola serve`) and the remote store server (`createStoreServer` / `parabola store`) support per-caller token-bucket rate limiting with separate quotas for `read` (`GET`/`HEAD`) and `operate` (`POST`/`PUT`/`DELETE`/`PATCH`) routes.

By default (`rateLimit` omitted), **no rate limit is applied**, preserving existing behavior.

## Response Headers & Status Codes

When a rate limit rule applies to a request's route group:

- Every response includes standard draft IETF rate-limit headers:
  - `RateLimit-Limit`: Burst capacity (maximum tokens).
  - `RateLimit-Remaining`: Whole tokens remaining after the request.
  - `RateLimit-Reset`: Seconds until the bucket refills to full capacity.
- Exceeding the limit returns HTTP `429 Too Many Requests` with `Retry-After: <seconds>` and increments the `parabola_rate_limit_rejected_total` counter labeled with `{ route_group: "read" | "operate" }`.
- Limits apply to requests that pass authentication. Requests with rejected credentials, and routes that need no authentication such as `GET /health`, are not counted.

## Identity & Memory Bounds

- The default `identity` extractor identifies callers by a SHA-256 fingerprint of their `Bearer` token when authenticated, falling back to `request.socket.remoteAddress`. You can supply a custom `identity(request)` function (for example, to key off a JWT `sub` claim or a trusted proxy header).
- Tracked buckets are stored in an LRU-bounded map (`maxIdentities`, default `10_000`) so memory stays constant even under high-cardinality traffic.

## Programmatic Usage

```ts
import { createApiServer } from "@asctp/parabola/api";

const api = createApiServer({
  store,
  cursorStore,
  rateLimit: {
    read: { requests: 120, intervalMs: 60_000, burst: 30 },
    operate: { requests: 20, intervalMs: 60_000, burst: 5 },
    maxIdentities: 10_000,
  },
});
```

## CLI Flags

```bash
parabola serve \
  --rate-limit-read 120 \
  --rate-limit-read-burst 30 \
  --rate-limit-operate 20 \
  --rate-limit-operate-burst 5 \
  --rate-limit-interval 60000 \
  --rate-limit-max-identities 10000
```

The same flags are supported on `parabola store`.

## Relationship to Ingress-Level Limits

In-process rate limiting protects single-process deployments and shields downstream RPC nodes and chain endpoints from runaway loops or misbehaving callers even when no reverse proxy is present.

In multi-replica deployments behind an ingress or API gateway (such as NGINX, Envoy, Cloudflare, or AWS API Gateway):

- **In-process limits are per-process:** Each replica maintains its own in-memory bucket table. Effective cluster-wide throughput scales with replica count (`limit * replicas`).
- **Use ingress limits for global edge protection:** Enforce coarse global/IP DDoS and bandwidth caps at the ingress layer, and keep Parabola's in-process `operate` and `read` limits enabled as defense-in-depth per replica to protect chain RPC quotas and store leases.
- **Trusted proxy headers:** If traffic passes through a reverse proxy and callers are unauthenticated, supply a custom `identity` function that reads your proxy's verified client-IP header instead of `socket.remoteAddress`.
