# HTTP API & Store Server Authentication

Both the operations API (`createApiServer` / `parabola serve`) and the remote store server (`createStoreServer` / `parabola store`) support static bearer tokens and signed JWT bearer tokens with JWKS verification and scope enforcement.

## Scopes

| Scope | Allowed Routes |
| --- | --- |
| `parabola:read` | All `GET` / `HEAD` routes (`GET /transfers`, `GET /transfers/:idempotencyKey`, `GET /cursors/:stream`) |
| `parabola:operate` | All mutating routes (`POST`, `PUT`, `DELETE`, including reconcile, index, sync, and lease operations) as well as all read routes |

`GET /health` remains unauthenticated for liveness probes.

- **Static bearer token (`--token` / `token`):** Remains fully supported and carries the `parabola:operate` (and `parabola:read`) scope.
- **Missing or invalid credentials:** Returns HTTP `401` with `WWW-Authenticate: Bearer realm="parabola"[, error="invalid_token", error_description="..."]`.
- **Insufficient scope:** Returns HTTP `403` with `WWW-Authenticate: Bearer realm="parabola", error="insufficient_scope", scope="<required>"`.

## JWT Bearer Authentication

`createJwtAuthenticator()` (exported from `@asctp/parabola/api`) verifies JWT signatures using Node's built-in `node:crypto` API with zero external runtime dependencies:

- **Allowed algorithms:** Asymmetric algorithms only (`RS256`, `RS384`, `RS512`, `ES256`, `ES384`, `ES512`, `EdDSA`). `alg: "none"`, HMAC (`HS*`), symmetric JWKs (`kty: "oct"`), and key/algorithm mismatches are rejected.
- **Claims verified:** `exp` (required), `nbf` (if present), `iss`, and `aud`. Scopes are read from `scope` (space-delimited) and/or `scp` (array or space-delimited).
- **JWKS caching & key rotation:** Supports remote `http(s)://` URLs, local file paths, or inline `jwks`. Cached for `jwksRefreshMs` (default 5 minutes). Unknown `kid` triggers an immediate refresh for zero-downtime key rotation. If a JWKS fetch fails, the last good key set is retained for up to `jwksMaxStaleMs` (default 60 minutes).

### Programmatic Usage

```ts
import { createApiServer, createJwtAuthenticator } from "@asctp/parabola/api";

const api = createApiServer({
  store,
  cursorStore,
  authenticator: createJwtAuthenticator({
    issuer: "https://idp.example.com",
    audience: "parabola-api",
    jwksUri: "https://idp.example.com/.well-known/jwks.json",
  }),
});
```

### CLI Flags

```bash
parabola serve \
  --jwt-issuer https://idp.example.com \
  --jwt-audience parabola-api \
  --jwks-uri https://idp.example.com/.well-known/jwks.json

parabola store \
  --jwt-issuer https://idp.example.com \
  --jwt-audience parabola-store \
  --jwks-uri https://idp.example.com/.well-known/jwks.json
```

Environment variable equivalents: `PARABOLA_JWT_ISSUER`, `PARABOLA_JWT_AUDIENCE`, `PARABOLA_JWKS_URI`.
