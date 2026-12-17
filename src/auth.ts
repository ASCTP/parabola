import {
  createPublicKey,
  timingSafeEqual,
  verify,
  type KeyObject,
} from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { sendJson } from "./http-json.js";

export const PARABOLA_READ_SCOPE = "parabola:read";
export const PARABOLA_OPERATE_SCOPE = "parabola:operate";

export type ApiScope =
  | typeof PARABOLA_READ_SCOPE
  | typeof PARABOLA_OPERATE_SCOPE;

export type JwtAlgorithm =
  | "RS256"
  | "RS384"
  | "RS512"
  | "ES256"
  | "ES384"
  | "ES512"
  | "EdDSA";

export const SUPPORTED_JWT_ALGORITHMS: readonly JwtAlgorithm[] = [
  "RS256",
  "RS384",
  "RS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA",
];

const DEFAULT_JWKS_REFRESH_MS = 5 * 60_000;
const DEFAULT_JWKS_MAX_STALE_MS = 60 * 60_000;

export interface AuthenticatedCaller {
  subject: string;
  scopes: readonly string[];
  claims?: Record<string, unknown>;
}

export type AuthFailureCode =
  | "missing_token"
  | "invalid_token"
  | "unsupported_algorithm"
  | "invalid_signature"
  | "unknown_key"
  | "expired"
  | "not_yet_valid"
  | "invalid_issuer"
  | "invalid_audience"
  | "jwks_unavailable";

export type AuthResult =
  | { ok: true; caller: AuthenticatedCaller }
  | { ok: false; code: AuthFailureCode; message: string };

export interface Authenticator {
  authenticate(
    authorizationHeader: string | undefined,
  ): Promise<AuthResult> | AuthResult;
}

export interface JsonWebKeyWithMeta {
  kty?: string;
  crv?: string;
  kid?: string;
  use?: string;
  alg?: string;
  n?: string;
  e?: string;
  x?: string;
  y?: string;
  k?: string;
  [key: string]: unknown;
}

export interface JsonWebKeySet {
  keys: readonly JsonWebKeyWithMeta[];
}

export interface JwtAuthenticatorOptions {
  issuer: string;
  audience: string | readonly string[];
  jwksUri?: string;
  jwks?: JsonWebKeySet;
  jwksRefreshMs?: number;
  jwksMaxStaleMs?: number;
  algorithms?: readonly JwtAlgorithm[];
  clockToleranceSeconds?: number;
  now?: () => number;
  fetch?: typeof globalThis.fetch;
}

function extractBearerToken(
  authorizationHeader: string | undefined,
): string | undefined {
  if (!authorizationHeader) {
    return undefined;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim());
  return match?.[1];
}

function safeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

export class StaticTokenAuthenticator implements Authenticator {
  private readonly token: string;

  constructor(token: string) {
    if (!token) {
      throw new RangeError("Static bearer token must not be empty");
    }
    this.token = token;
  }

  authenticate(authorizationHeader: string | undefined): AuthResult {
    const provided = extractBearerToken(authorizationHeader);
    if (!provided) {
      return {
        ok: false,
        code: "missing_token",
        message: "Missing bearer token",
      };
    }
    if (!safeStringEqual(provided, this.token)) {
      return {
        ok: false,
        code: "invalid_token",
        message: "Invalid bearer token",
      };
    }
    return {
      ok: true,
      caller: {
        subject: "static-token",
        scopes: [PARABOLA_OPERATE_SCOPE, PARABOLA_READ_SCOPE],
      },
    };
  }
}

export class CompositeAuthenticator implements Authenticator {
  private readonly authenticators: readonly Authenticator[];

  constructor(authenticators: readonly Authenticator[]) {
    if (authenticators.length === 0) {
      throw new RangeError(
        "CompositeAuthenticator requires at least one authenticator",
      );
    }
    this.authenticators = [...authenticators];
  }

  async authenticate(
    authorizationHeader: string | undefined,
  ): Promise<AuthResult> {
    let lastFailure: AuthResult = {
      ok: false,
      code: "missing_token",
      message: "Missing bearer token",
    };
    for (const authenticator of this.authenticators) {
      const result = await authenticator.authenticate(authorizationHeader);
      if (result.ok) {
        return result;
      }
      lastFailure = result;
    }
    return lastFailure;
  }
}

function decodeBase64UrlJson(
  segment: string,
): Record<string, unknown> | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) {
    return undefined;
  }
  try {
    const raw = Buffer.from(segment, "base64url").toString("utf8");
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return undefined;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function algorithmSpec(alg: JwtAlgorithm): {
  kty: string;
  crv?: readonly string[];
  digest: string | null;
  dsaEncoding?: "ieee-p1363";
} {
  switch (alg) {
    case "RS256":
      return { kty: "RSA", digest: "RSA-SHA256" };
    case "RS384":
      return { kty: "RSA", digest: "RSA-SHA384" };
    case "RS512":
      return { kty: "RSA", digest: "RSA-SHA512" };
    case "ES256":
      return {
        kty: "EC",
        crv: ["P-256"],
        digest: "SHA256",
        dsaEncoding: "ieee-p1363",
      };
    case "ES384":
      return {
        kty: "EC",
        crv: ["P-384"],
        digest: "SHA384",
        dsaEncoding: "ieee-p1363",
      };
    case "ES512":
      return {
        kty: "EC",
        crv: ["P-521"],
        digest: "SHA512",
        dsaEncoding: "ieee-p1363",
      };
    case "EdDSA":
      return { kty: "OKP", crv: ["Ed25519", "Ed448"], digest: null };
  }
}

function jwkMatchesAlgorithm(
  jwk: JsonWebKeyWithMeta,
  alg: JwtAlgorithm,
): boolean {
  if (jwk.kty === "oct") {
    return false;
  }
  if (jwk.use !== undefined && jwk.use !== "sig") {
    return false;
  }
  if (jwk.alg !== undefined && jwk.alg !== alg) {
    return false;
  }
  const spec = algorithmSpec(alg);
  if (jwk.kty !== spec.kty) {
    return false;
  }
  if (spec.crv !== undefined && (!jwk.crv || !spec.crv.includes(jwk.crv))) {
    return false;
  }
  return true;
}

function parseScopes(payload: Record<string, unknown>): string[] {
  const scopes = new Set<string>();
  const addFromString = (value: string) => {
    for (const part of value.split(/\s+/)) {
      if (part) {
        scopes.add(part);
      }
    }
  };
  if (typeof payload.scope === "string") {
    addFromString(payload.scope);
  }
  if (typeof payload.scp === "string") {
    addFromString(payload.scp);
  } else if (Array.isArray(payload.scp)) {
    for (const entry of payload.scp) {
      if (typeof entry === "string" && entry.trim() !== "") {
        scopes.add(entry.trim());
      }
    }
  }
  return [...scopes];
}

function audienceMatches(
  tokenAud: unknown,
  expected: readonly string[],
): boolean {
  if (typeof tokenAud === "string") {
    return expected.includes(tokenAud);
  }
  if (Array.isArray(tokenAud)) {
    return tokenAud.some(
      (entry) => typeof entry === "string" && expected.includes(entry),
    );
  }
  return false;
}

interface CachedKeyEntry {
  jwk: JsonWebKeyWithMeta;
  keyObject: KeyObject;
}

export class JwtAuthenticator implements Authenticator {
  private readonly issuer: string;
  private readonly audiences: readonly string[];
  private readonly jwksUri?: string;
  private readonly staticJwks?: JsonWebKeySet;
  private readonly jwksRefreshMs: number;
  private readonly jwksMaxStaleMs: number;
  private readonly allowedAlgorithms: ReadonlySet<JwtAlgorithm>;
  private readonly clockToleranceSeconds: number;
  private readonly now: () => number;
  private readonly fetchImpl: typeof globalThis.fetch;

  private cachedKeys: CachedKeyEntry[] | undefined;
  private lastGoodFetchedAt = -Infinity;
  private inflightFetch: Promise<void> | undefined;

  constructor(options: JwtAuthenticatorOptions) {
    if (!options.issuer || options.issuer.trim() === "") {
      throw new RangeError("JWT issuer must not be empty");
    }
    const rawAudiences: readonly string[] =
      typeof options.audience === "string"
        ? [options.audience]
        : options.audience;
    const audiences = rawAudiences.filter((entry) => entry.trim() !== "");
    if (audiences.length === 0) {
      throw new RangeError("JWT audience must not be empty");
    }
    if (!options.jwksUri && !options.jwks) {
      throw new RangeError("Either jwksUri or jwks must be provided");
    }

    const algorithms = options.algorithms ?? SUPPORTED_JWT_ALGORITHMS;
    if (algorithms.length === 0) {
      throw new RangeError("At least one JWT algorithm must be allowed");
    }
    for (const alg of algorithms) {
      if (!SUPPORTED_JWT_ALGORITHMS.includes(alg)) {
        throw new RangeError(`Unsupported JWT algorithm: ${String(alg)}`);
      }
    }

    this.issuer = options.issuer;
    this.audiences = audiences;
    this.jwksUri = options.jwksUri;
    this.staticJwks = options.jwks;
    this.jwksRefreshMs = options.jwksRefreshMs ?? DEFAULT_JWKS_REFRESH_MS;
    this.jwksMaxStaleMs = options.jwksMaxStaleMs ?? DEFAULT_JWKS_MAX_STALE_MS;
    this.allowedAlgorithms = new Set(algorithms);
    this.clockToleranceSeconds = options.clockToleranceSeconds ?? 0;
    this.now = options.now ?? (() => Date.now());
    this.fetchImpl = options.fetch ?? globalThis.fetch;

    if (this.staticJwks) {
      this.cachedKeys = this.parseKeySet(this.staticJwks);
      this.lastGoodFetchedAt = this.now();
    }
  }

  async authenticate(
    authorizationHeader: string | undefined,
  ): Promise<AuthResult> {
    const token = extractBearerToken(authorizationHeader);
    if (!token) {
      return {
        ok: false,
        code: "missing_token",
        message: "Missing bearer token",
      };
    }

    const parts = token.split(".");
    if (parts.length !== 3) {
      return {
        ok: false,
        code: "invalid_token",
        message: "Malformed JWT",
      };
    }

    const [encodedHeader, encodedPayload, encodedSignature] = parts as [
      string,
      string,
      string,
    ];
    const header = decodeBase64UrlJson(encodedHeader);
    const payload = decodeBase64UrlJson(encodedPayload);
    if (!header || !payload) {
      return {
        ok: false,
        code: "invalid_token",
        message: "Malformed JWT encoding",
      };
    }

    const alg = header.alg;
    if (
      typeof alg !== "string" ||
      !this.allowedAlgorithms.has(alg as JwtAlgorithm)
    ) {
      return {
        ok: false,
        code: "unsupported_algorithm",
        message: `Unsupported JWT algorithm: ${String(alg)}`,
      };
    }
    const jwtAlg = alg as JwtAlgorithm;

    const kid = typeof header.kid === "string" ? header.kid : undefined;

    let keys: CachedKeyEntry[];
    try {
      keys = await this.getKeys(false);
    } catch {
      return {
        ok: false,
        code: "jwks_unavailable",
        message: "Signing key set is unavailable",
      };
    }

    let candidates = this.selectKeys(keys, kid, jwtAlg);
    if (candidates.length === 0 && this.jwksUri !== undefined) {
      try {
        keys = await this.getKeys(true);
        candidates = this.selectKeys(keys, kid, jwtAlg);
      } catch {
        // Keep existing behavior if refresh fails and cache was already stale/missing
      }
    }

    if (candidates.length === 0) {
      return {
        ok: false,
        code: "unknown_key",
        message: kid
          ? `No matching signing key found for kid ${kid}`
          : "No matching signing key found",
      };
    }

    let signature: Buffer;
    try {
      if (!/^[A-Za-z0-9_-]+$/.test(encodedSignature)) {
        return {
          ok: false,
          code: "invalid_signature",
          message: "Invalid JWT signature encoding",
        };
      }
      signature = Buffer.from(encodedSignature, "base64url");
    } catch {
      return {
        ok: false,
        code: "invalid_signature",
        message: "Invalid JWT signature encoding",
      };
    }

    const signingInput = Buffer.from(
      `${encodedHeader}.${encodedPayload}`,
      "ascii",
    );
    const spec = algorithmSpec(jwtAlg);

    const verified = candidates.some((candidate) => {
      try {
        const keyInput =
          spec.dsaEncoding !== undefined
            ? { key: candidate.keyObject, dsaEncoding: spec.dsaEncoding }
            : candidate.keyObject;
        return verify(spec.digest, signingInput, keyInput, signature);
      } catch {
        return false;
      }
    });

    if (!verified) {
      return {
        ok: false,
        code: "invalid_signature",
        message: "JWT signature verification failed",
      };
    }

    const nowSec = Math.floor(this.now() / 1_000);

    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
      return {
        ok: false,
        code: "invalid_token",
        message: "JWT is missing a valid exp claim",
      };
    }
    if (nowSec >= payload.exp + this.clockToleranceSeconds) {
      return {
        ok: false,
        code: "expired",
        message: "JWT has expired",
      };
    }

    if (payload.nbf !== undefined) {
      if (typeof payload.nbf !== "number" || !Number.isFinite(payload.nbf)) {
        return {
          ok: false,
          code: "invalid_token",
          message: "JWT has an invalid nbf claim",
        };
      }
      if (nowSec < payload.nbf - this.clockToleranceSeconds) {
        return {
          ok: false,
          code: "not_yet_valid",
          message: "JWT is not yet valid",
        };
      }
    }

    if (payload.iss !== this.issuer) {
      return {
        ok: false,
        code: "invalid_issuer",
        message: "JWT issuer does not match",
      };
    }

    if (!audienceMatches(payload.aud, this.audiences)) {
      return {
        ok: false,
        code: "invalid_audience",
        message: "JWT audience does not match",
      };
    }

    const subject =
      typeof payload.sub === "string" && payload.sub.trim() !== ""
        ? payload.sub
        : typeof payload.client_id === "string" &&
            payload.client_id.trim() !== ""
          ? payload.client_id
          : "anonymous";

    return {
      ok: true,
      caller: {
        subject,
        scopes: parseScopes(payload),
        claims: payload,
      },
    };
  }

  private parseKeySet(jwks: JsonWebKeySet): CachedKeyEntry[] {
    if (!jwks || !Array.isArray(jwks.keys)) {
      throw new Error("JWKS document must contain a keys array");
    }
    const entries: CachedKeyEntry[] = [];
    for (const jwk of jwks.keys) {
      if (!jwk || typeof jwk !== "object" || jwk.kty === "oct") {
        continue;
      }
      if (jwk.use !== undefined && jwk.use !== "sig") {
        continue;
      }
      try {
        const keyObject = createPublicKey({ key: jwk, format: "jwk" });
        entries.push({ jwk, keyObject });
      } catch {
        // Ignore unparseable/unsupported keys in the set
      }
    }
    return entries;
  }

  private selectKeys(
    keys: readonly CachedKeyEntry[],
    kid: string | undefined,
    alg: JwtAlgorithm,
  ): CachedKeyEntry[] {
    return keys.filter((entry) => {
      if (kid !== undefined && entry.jwk.kid !== kid) {
        return false;
      }
      return jwkMatchesAlgorithm(entry.jwk, alg);
    });
  }

  private async getKeys(forceRefresh: boolean): Promise<CachedKeyEntry[]> {
    if (!this.jwksUri) {
      return this.cachedKeys ?? [];
    }

    const now = this.now();
    const isFresh =
      this.cachedKeys !== undefined &&
      now - this.lastGoodFetchedAt < this.jwksRefreshMs;

    if (!forceRefresh && isFresh) {
      return this.cachedKeys as CachedKeyEntry[];
    }

    try {
      await this.refreshJwks();
      return this.cachedKeys ?? [];
    } catch (err) {
      const withinStaleLimit =
        this.cachedKeys !== undefined &&
        now - this.lastGoodFetchedAt <= this.jwksMaxStaleMs;
      if (withinStaleLimit) {
        return this.cachedKeys as CachedKeyEntry[];
      }
      throw err;
    }
  }

  private async refreshJwks(): Promise<void> {
    if (this.inflightFetch) {
      return this.inflightFetch;
    }
    const uri = this.jwksUri as string;
    this.inflightFetch = (async () => {
      let raw: unknown;
      if (uri.startsWith("http://") || uri.startsWith("https://")) {
        const response = await this.fetchImpl(uri, {
          headers: { accept: "application/json" },
        });
        if (!response.ok) {
          throw new Error(`JWKS fetch failed with status ${response.status}`);
        }
        raw = await response.json();
      } else {
        const filePath = uri.startsWith("file://") ? fileURLToPath(uri) : uri;
        const text = await readFile(filePath, "utf8");
        raw = JSON.parse(text);
      }

      const entries = this.parseKeySet(raw as JsonWebKeySet);
      this.cachedKeys = entries;
      this.lastGoodFetchedAt = this.now();
    })().finally(() => {
      this.inflightFetch = undefined;
    });

    return this.inflightFetch;
  }
}

export function createJwtAuthenticator(
  options: JwtAuthenticatorOptions,
): JwtAuthenticator {
  return new JwtAuthenticator(options);
}

export function hasScope(
  caller: AuthenticatedCaller,
  requiredScope: ApiScope,
): boolean {
  if (caller.scopes.includes(requiredScope)) {
    return true;
  }
  if (
    requiredScope === PARABOLA_READ_SCOPE &&
    caller.scopes.includes(PARABOLA_OPERATE_SCOPE)
  ) {
    return true;
  }
  return false;
}

export function requiredScopeForMethod(method: string | undefined): ApiScope {
  const normalized = (method ?? "GET").toUpperCase();
  return normalized === "GET" || normalized === "HEAD"
    ? PARABOLA_READ_SCOPE
    : PARABOLA_OPERATE_SCOPE;
}

function sanitizeHeaderParam(value: string): string {
  return value.replace(/["\\\r\n]/g, "");
}

export function resolveAuthenticator(options: {
  token?: string;
  authenticator?: Authenticator;
}): Authenticator | undefined {
  if (options.authenticator && options.token !== undefined) {
    return new CompositeAuthenticator([
      new StaticTokenAuthenticator(options.token),
      options.authenticator,
    ]);
  }
  if (options.authenticator) {
    return options.authenticator;
  }
  if (options.token !== undefined) {
    return new StaticTokenAuthenticator(options.token);
  }
  return undefined;
}

export async function authorizeHttpRequest(
  request: IncomingMessage,
  response: ServerResponse,
  authenticator: Authenticator | undefined,
  requiredScope: ApiScope,
): Promise<AuthenticatedCaller | undefined> {
  if (!authenticator) {
    return {
      subject: "anonymous",
      scopes: [PARABOLA_OPERATE_SCOPE, PARABOLA_READ_SCOPE],
    };
  }

  const result = await authenticator.authenticate(
    request.headers.authorization,
  );
  if (!result.ok) {
    const challenge =
      result.code === "missing_token"
        ? 'Bearer realm="parabola"'
        : `Bearer realm="parabola", error="invalid_token", error_description="${sanitizeHeaderParam(result.message)}"`;
    response.setHeader("WWW-Authenticate", challenge);
    sendJson(response, 401, { error: "Unauthorized" });
    return undefined;
  }

  if (!hasScope(result.caller, requiredScope)) {
    response.setHeader(
      "WWW-Authenticate",
      `Bearer realm="parabola", error="insufficient_scope", scope="${requiredScope}"`,
    );
    sendJson(response, 403, { error: "Insufficient scope" });
    return undefined;
  }

  return result.caller;
}
