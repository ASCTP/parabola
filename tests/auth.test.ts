import {
  createHmac,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  CompositeAuthenticator,
  PARABOLA_OPERATE_SCOPE,
  PARABOLA_READ_SCOPE,
  StaticTokenAuthenticator,
  createApiServer,
  createJwtAuthenticator,
  createStoreServer,
  type JsonWebKeySet,
  type JsonWebKeyWithMeta,
  type JwtAlgorithm,
} from "../src/api.js";
import { main as runCli } from "../src/cli.js";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import { MemoryIndexerCursorStore } from "../src/indexer/cursor.js";

function b64url(input: string | Buffer): string {
  return Buffer.from(input).toString("base64url");
}

function makeRsaKey(kid: string) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const jwk = {
    ...(publicKey.export({ format: "jwk" }) as JsonWebKeyWithMeta),
    kid,
    use: "sig",
    alg: "RS256",
  };
  return { publicKey, privateKey, jwk };
}

function makeEcKey(kid: string, namedCurve: "P-256" | "P-384" = "P-256") {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve });
  const jwk = {
    ...(publicKey.export({ format: "jwk" }) as JsonWebKeyWithMeta),
    kid,
    use: "sig",
  };
  return { publicKey, privateKey, jwk };
}

function makeEdKey(kid: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = {
    ...(publicKey.export({ format: "jwk" }) as JsonWebKeyWithMeta),
    kid,
    use: "sig",
  };
  return { publicKey, privateKey, jwk };
}

function signJwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKey: KeyObject,
  alg: JwtAlgorithm = "RS256",
): string {
  const encodedHeader = b64url(JSON.stringify(header));
  const encodedPayload = b64url(JSON.stringify(payload));
  const input = Buffer.from(`${encodedHeader}.${encodedPayload}`, "ascii");

  let sig: Buffer;
  if (alg === "RS256") {
    sig = sign("RSA-SHA256", input, privateKey);
  } else if (alg === "ES256") {
    sig = sign("SHA256", input, { key: privateKey, dsaEncoding: "ieee-p1363" });
  } else if (alg === "EdDSA") {
    sig = sign(null, input, privateKey);
  } else {
    throw new Error(`Helper does not support ${alg}`);
  }
  return `${encodedHeader}.${encodedPayload}.${b64url(sig)}`;
}

describe("JwtAuthenticator verification, algorithm confusion, rotation, and stale JWKS", () => {
  const issuer = "https://idp.example.com";
  const audience = "parabola-api";

  it("verifies RS256, ES256, and EdDSA tokens and extracts scopes", async () => {
    const rsa = makeRsaKey("rsa-1");
    const ec = makeEcKey("ec-1", "P-256");
    const ed = makeEdKey("ed-1");
    const nowMs = 1_700_000_000_000;
    const nowSec = Math.floor(nowMs / 1_000);

    const auth = createJwtAuthenticator({
      issuer,
      audience,
      jwks: { keys: [rsa.jwk, ec.jwk, ed.jwk] },
      now: () => nowMs,
    });

    const rsaToken = signJwt(
      { alg: "RS256", typ: "JWT", kid: "rsa-1" },
      {
        iss: issuer,
        aud: audience,
        sub: "alice",
        exp: nowSec + 300,
        nbf: nowSec - 10,
        scope: `${PARABOLA_READ_SCOPE} ${PARABOLA_OPERATE_SCOPE}`,
      },
      rsa.privateKey,
      "RS256",
    );
    const res1 = await auth.authenticate(`Bearer ${rsaToken}`);
    expect(res1.ok).toBe(true);
    if (res1.ok) {
      expect(res1.caller.subject).toBe("alice");
      expect(res1.caller.scopes).toEqual([
        PARABOLA_READ_SCOPE,
        PARABOLA_OPERATE_SCOPE,
      ]);
    }

    const ecToken = signJwt(
      { alg: "ES256", typ: "JWT", kid: "ec-1" },
      {
        iss: issuer,
        aud: [audience, "other"],
        sub: "dashboard",
        exp: nowSec + 300,
        scp: [PARABOLA_READ_SCOPE],
      },
      ec.privateKey,
      "ES256",
    );
    const res2 = await auth.authenticate(`Bearer ${ecToken}`);
    expect(res2.ok).toBe(true);
    if (res2.ok) {
      expect(res2.caller.subject).toBe("dashboard");
      expect(res2.caller.scopes).toEqual([PARABOLA_READ_SCOPE]);
    }

    const edToken = signJwt(
      { alg: "EdDSA", typ: "JWT", kid: "ed-1" },
      {
        iss: issuer,
        aud: audience,
        client_id: "worker-1",
        exp: nowSec + 300,
        scope: PARABOLA_OPERATE_SCOPE,
      },
      ed.privateKey,
      "EdDSA",
    );
    const res3 = await auth.authenticate(`Bearer ${edToken}`);
    expect(res3.ok).toBe(true);
    if (res3.ok) {
      expect(res3.caller.subject).toBe("worker-1");
    }
  });

  it("rejects every invalid token condition with specific failure codes", async () => {
    const rsa = makeRsaKey("rsa-1");
    const otherRsa = makeRsaKey("rsa-other");
    const nowMs = 1_700_000_000_000;
    const nowSec = Math.floor(nowMs / 1_000);

    const auth = createJwtAuthenticator({
      issuer,
      audience,
      jwks: { keys: [rsa.jwk] },
      now: () => nowMs,
    });

    // Missing token
    expect(await auth.authenticate(undefined)).toMatchObject({
      ok: false,
      code: "missing_token",
    });
    expect(await auth.authenticate("Basic abc")).toMatchObject({
      ok: false,
      code: "missing_token",
    });

    // Malformed JWT
    expect(await auth.authenticate("Bearer not-a-jwt")).toMatchObject({
      ok: false,
      code: "invalid_token",
    });
    expect(await auth.authenticate("Bearer a.b.c")).toMatchObject({
      ok: false,
      code: "invalid_token",
    });

    // Unknown kid
    const unknownKid = signJwt(
      { alg: "RS256", kid: "does-not-exist" },
      { iss: issuer, aud: audience, exp: nowSec + 60 },
      rsa.privateKey,
    );
    expect(await auth.authenticate(`Bearer ${unknownKid}`)).toMatchObject({
      ok: false,
      code: "unknown_key",
    });

    // Invalid signature (signed by a different key with matching kid)
    const badSig = signJwt(
      { alg: "RS256", kid: "rsa-1" },
      { iss: issuer, aud: audience, exp: nowSec + 60 },
      otherRsa.privateKey,
    );
    expect(await auth.authenticate(`Bearer ${badSig}`)).toMatchObject({
      ok: false,
      code: "invalid_signature",
    });

    // Missing exp
    const noExp = signJwt(
      { alg: "RS256", kid: "rsa-1" },
      { iss: issuer, aud: audience },
      rsa.privateKey,
    );
    expect(await auth.authenticate(`Bearer ${noExp}`)).toMatchObject({
      ok: false,
      code: "invalid_token",
    });

    // Expired
    const expired = signJwt(
      { alg: "RS256", kid: "rsa-1" },
      { iss: issuer, aud: audience, exp: nowSec - 1 },
      rsa.privateKey,
    );
    expect(await auth.authenticate(`Bearer ${expired}`)).toMatchObject({
      ok: false,
      code: "expired",
    });

    // Not yet valid (nbf in future)
    const notYetValid = signJwt(
      { alg: "RS256", kid: "rsa-1" },
      { iss: issuer, aud: audience, exp: nowSec + 300, nbf: nowSec + 60 },
      rsa.privateKey,
    );
    expect(await auth.authenticate(`Bearer ${notYetValid}`)).toMatchObject({
      ok: false,
      code: "not_yet_valid",
    });

    // Wrong issuer
    const wrongIss = signJwt(
      { alg: "RS256", kid: "rsa-1" },
      { iss: "https://evil.example.com", aud: audience, exp: nowSec + 60 },
      rsa.privateKey,
    );
    expect(await auth.authenticate(`Bearer ${wrongIss}`)).toMatchObject({
      ok: false,
      code: "invalid_issuer",
    });

    // Wrong audience
    const wrongAud = signJwt(
      { alg: "RS256", kid: "rsa-1" },
      { iss: issuer, aud: "wrong-aud", exp: nowSec + 60 },
      rsa.privateKey,
    );
    expect(await auth.authenticate(`Bearer ${wrongAud}`)).toMatchObject({
      ok: false,
      code: "invalid_audience",
    });
  });

  it("rejects alg=none, HS256, and algorithm confusion attempts", async () => {
    const rsa = makeRsaKey("rsa-1");
    const ec384 = makeEcKey("ec-384", "P-384");
    const nowMs = 1_700_000_000_000;
    const nowSec = Math.floor(nowMs / 1_000);

    const auth = createJwtAuthenticator({
      issuer,
      audience,
      jwks: {
        keys: [
          rsa.jwk,
          ec384.jwk,
          { kty: "oct", k: b64url("super-secret"), kid: "sym-1" },
        ],
      },
      now: () => nowMs,
    });

    // alg: none
    const noneToken = `${b64url(JSON.stringify({ alg: "none", typ: "JWT" }))}.${b64url(JSON.stringify({ iss: issuer, aud: audience, exp: nowSec + 60 }))}.`;
    expect(await auth.authenticate(`Bearer ${noneToken}`)).toMatchObject({
      ok: false,
      code: "unsupported_algorithm",
    });

    // HS256 using RSA public key PEM as HMAC secret (classic confusion attack)
    const hsHeader = b64url(JSON.stringify({ alg: "HS256", kid: "rsa-1" }));
    const hsPayload = b64url(
      JSON.stringify({ iss: issuer, aud: audience, exp: nowSec + 60 }),
    );
    const pem = rsa.publicKey.export({ type: "spki", format: "pem" });
    const hmacSig = createHmac("sha256", pem)
      .update(`${hsHeader}.${hsPayload}`)
      .digest("base64url");
    expect(
      await auth.authenticate(`Bearer ${hsHeader}.${hsPayload}.${hmacSig}`),
    ).toMatchObject({
      ok: false,
      code: "unsupported_algorithm",
    });

    // ES256 header referencing RSA kid (key type mismatch)
    const ec = makeEcKey("tmp", "P-256");
    const mismatchedKty = signJwt(
      { alg: "ES256", kid: "rsa-1" },
      { iss: issuer, aud: audience, exp: nowSec + 60 },
      ec.privateKey,
      "ES256",
    );
    expect(await auth.authenticate(`Bearer ${mismatchedKty}`)).toMatchObject({
      ok: false,
      code: "unknown_key",
    });

    // ES256 header referencing P-384 key (curve mismatch)
    const mismatchedCurve = signJwt(
      { alg: "ES256", kid: "ec-384" },
      { iss: issuer, aud: audience, exp: nowSec + 60 },
      ec.privateKey,
      "ES256",
    );
    expect(await auth.authenticate(`Bearer ${mismatchedCurve}`)).toMatchObject({
      ok: false,
      code: "unknown_key",
    });
  });

  it("supports JWKS caching, key rotation on unknown kid, and stale fallback within limit", async () => {
    const key1 = makeRsaKey("k1");
    const key2 = makeRsaKey("k2");
    let nowMs = 1_700_000_000_000;
    let activeJwks: JsonWebKeySet = { keys: [key1.jwk] };
    let failFetch = false;

    const fakeFetch = vi.fn(async () => {
      if (failFetch) {
        return {
          ok: false,
          status: 503,
          json: async () => ({}),
        } as unknown as Response;
      }
      return {
        ok: true,
        status: 200,
        json: async () => activeJwks,
      } as unknown as Response;
    });

    const auth = createJwtAuthenticator({
      issuer,
      audience,
      jwksUri: "https://idp.example.com/.well-known/jwks.json",
      jwksRefreshMs: 60_000,
      jwksMaxStaleMs: 300_000,
      now: () => nowMs,
      fetch: fakeFetch,
    });

    const token1 = signJwt(
      { alg: "RS256", kid: "k1" },
      { iss: issuer, aud: audience, exp: Math.floor(nowMs / 1_000) + 3_600 },
      key1.privateKey,
    );

    // First call fetches JWKS
    expect((await auth.authenticate(`Bearer ${token1}`)).ok).toBe(true);
    expect(fakeFetch).toHaveBeenCalledTimes(1);

    // Cached within jwksRefreshMs
    nowMs += 30_000;
    expect((await auth.authenticate(`Bearer ${token1}`)).ok).toBe(true);
    expect(fakeFetch).toHaveBeenCalledTimes(1);

    // Key rotation: k2 arrives while cache is still fresh -> triggers refresh
    activeJwks = { keys: [key1.jwk, key2.jwk] };
    const token2 = signJwt(
      { alg: "RS256", kid: "k2" },
      { iss: issuer, aud: audience, exp: Math.floor(nowMs / 1_000) + 3_600 },
      key2.privateKey,
    );
    expect((await auth.authenticate(`Bearer ${token2}`)).ok).toBe(true);
    expect(fakeFetch).toHaveBeenCalledTimes(2);

    // JWKS endpoint goes down after refresh interval -> still works within jwksMaxStaleMs
    failFetch = true;
    nowMs += 120_000;
    expect((await auth.authenticate(`Bearer ${token2}`)).ok).toBe(true);
    expect(fakeFetch).toHaveBeenCalledTimes(3);

    // Past jwksMaxStaleMs while endpoint is still down -> fails with jwks_unavailable
    nowMs += 300_000;
    expect(await auth.authenticate(`Bearer ${token2}`)).toMatchObject({
      ok: false,
      code: "jwks_unavailable",
    });
  });

  it("loads JWKS from a local file path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parabola-jwks-"));
    try {
      const rsa = makeRsaKey("file-k1");
      const jwksPath = join(dir, "jwks.json");
      await writeFile(jwksPath, JSON.stringify({ keys: [rsa.jwk] }), "utf8");

      const nowMs = 1_700_000_000_000;
      const auth = createJwtAuthenticator({
        issuer,
        audience,
        jwksUri: jwksPath,
        now: () => nowMs,
      });

      const token = signJwt(
        { alg: "RS256", kid: "file-k1" },
        { iss: issuer, aud: audience, exp: Math.floor(nowMs / 1_000) + 300 },
        rsa.privateKey,
      );
      expect((await auth.authenticate(`Bearer ${token}`)).ok).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("HTTP API and store server scope enforcement and WWW-Authenticate headers", () => {
  const issuer = "https://idp.example.com";
  const audience = "parabola";

  it("enforces parabola:read and parabola:operate scopes on API server routes", async () => {
    const rsa = makeRsaKey("api-k1");
    const nowSec = Math.floor(Date.now() / 1_000);
    const store = new MemoryTransferStore();
    const cursorStore = new MemoryIndexerCursorStore();

    await store.put({
      idempotencyKey: "order-1",
      phase: "burned",
      from: "arc",
      to: "stellar",
      network: "testnet",
      amount: "10",
      recipient: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
      burnTxHash: "0xburn1",
      createdAt: 1_000,
      updatedAt: 1_000,
    });

    const jwtAuth = createJwtAuthenticator({
      issuer,
      audience,
      jwks: { keys: [rsa.jwk] },
    });

    const api = createApiServer({
      store,
      cursorStore,
      port: 0,
      token: "legacy-static-token",
      authenticator: jwtAuth,
    });
    const address = await api.listen();

    try {
      // /health stays unauthenticated
      const health = await fetch(`${address.url}/health`);
      expect(health.status).toBe(200);

      // Missing credentials -> 401 with WWW-Authenticate
      const unauth = await fetch(`${address.url}/transfers`);
      expect(unauth.status).toBe(401);
      expect(unauth.headers.get("www-authenticate")).toContain("Bearer");

      // Read-only JWT -> 200 on GET, 403 on POST mutate with insufficient_scope
      const readToken = signJwt(
        { alg: "RS256", kid: "api-k1" },
        {
          iss: issuer,
          aud: audience,
          sub: "viewer",
          exp: nowSec + 300,
          scope: PARABOLA_READ_SCOPE,
        },
        rsa.privateKey,
      );

      const getList = await fetch(`${address.url}/transfers`, {
        headers: { authorization: `Bearer ${readToken}` },
      });
      expect(getList.status).toBe(200);

      const getOne = await fetch(`${address.url}/transfers/order-1`, {
        headers: { authorization: `Bearer ${readToken}` },
      });
      expect(getOne.status).toBe(200);

      const reconcileDenied = await fetch(
        `${address.url}/transfers/order-1/reconcile`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${readToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            burnTxHash: "0xburn1",
            mintTxHash: "0xmint1",
          }),
        },
      );
      expect(reconcileDenied.status).toBe(403);
      expect(reconcileDenied.headers.get("www-authenticate")).toContain(
        'error="insufficient_scope"',
      );
      expect(reconcileDenied.headers.get("www-authenticate")).toContain(
        `scope="${PARABOLA_OPERATE_SCOPE}"`,
      );

      // Operate JWT -> allowed on both GET and POST
      const operateToken = signJwt(
        { alg: "RS256", kid: "api-k1" },
        {
          iss: issuer,
          aud: audience,
          sub: "operator",
          exp: nowSec + 300,
          scope: PARABOLA_OPERATE_SCOPE,
        },
        rsa.privateKey,
      );

      const reconcileAllowed = await fetch(
        `${address.url}/transfers/order-1/reconcile`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${operateToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            burnTxHash: "0xburn1",
            mintTxHash: "0xmint1",
          }),
        },
      );
      expect(reconcileAllowed.status).toBe(200);

      // Static token still works and carries operate + read scopes
      const staticGet = await fetch(`${address.url}/transfers`, {
        headers: { authorization: "Bearer legacy-static-token" },
      });
      expect(staticGet.status).toBe(200);
    } finally {
      await api.close();
    }
  });

  it("enforces scopes on store server routes", async () => {
    const rsa = makeRsaKey("store-k1");
    const nowSec = Math.floor(Date.now() / 1_000);
    const transferStore = new MemoryTransferStore();
    const cursorStore = new MemoryIndexerCursorStore();

    const storeServer = createStoreServer({
      transferStore,
      cursorStore,
      port: 0,
      authenticator: createJwtAuthenticator({
        issuer,
        audience,
        jwks: { keys: [rsa.jwk] },
      }),
    });
    const address = await storeServer.listen();

    try {
      const readToken = signJwt(
        { alg: "RS256", kid: "store-k1" },
        {
          iss: issuer,
          aud: audience,
          sub: "reader",
          exp: nowSec + 300,
          scope: PARABOLA_READ_SCOPE,
        },
        rsa.privateKey,
      );
      const operateToken = signJwt(
        { alg: "RS256", kid: "store-k1" },
        {
          iss: issuer,
          aud: audience,
          sub: "writer",
          exp: nowSec + 300,
          scope: PARABOLA_OPERATE_SCOPE,
        },
        rsa.privateKey,
      );

      expect(
        (
          await fetch(`${address.url}/transfers`, {
            headers: { authorization: `Bearer ${readToken}` },
          })
        ).status,
      ).toBe(200);

      const createDenied = await fetch(`${address.url}/transfers`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${readToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          idempotencyKey: "k1",
          phase: "planned",
          from: "arc",
          to: "stellar",
          network: "testnet",
          amount: "1",
          recipient: "G1",
          createdAt: 1,
          updatedAt: 1,
        }),
      });
      expect(createDenied.status).toBe(403);
      expect(createDenied.headers.get("www-authenticate")).toContain(
        'error="insufficient_scope"',
      );

      const createAllowed = await fetch(`${address.url}/transfers`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${operateToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          idempotencyKey: "k1",
          phase: "planned",
          from: "arc",
          to: "stellar",
          network: "testnet",
          amount: "1",
          recipient: "G1",
          createdAt: 1,
          updatedAt: 1,
        }),
      });
      expect(createAllowed.status).toBe(200);
    } finally {
      await storeServer.close();
    }
  });

  it("validates partial JWT CLI flags and authenticator constructors", async () => {
    let stderr = "";
    const io = {
      stdout: { write() {} },
      stderr: {
        write(chunk: string) {
          stderr += chunk;
        },
      },
    };
    const code = await runCli(
      ["serve", "--jwt-issuer", "https://idp.example.com"],
      io,
    );
    expect(code).toBe(1);
    expect(stderr).toContain("--jwt-issuer, --jwt-audience, and --jwks-uri");

    expect(() => new StaticTokenAuthenticator("")).toThrow(RangeError);
    expect(() => new CompositeAuthenticator([])).toThrow(RangeError);
  });
});
