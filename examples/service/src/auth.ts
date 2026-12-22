import {
  createHmac,
  createPublicKey,
  generateKeyPairSync,
  sign,
  timingSafeEqual,
  verify,
  type KeyObject,
  type webcrypto,
} from "node:crypto";

export class JwtAuthError extends Error {
  readonly status = 401;

  constructor(message: string) {
    super(message);
    this.name = "JwtAuthError";
  }
}

export interface JwtKey extends webcrypto.JsonWebKey {
  kid?: string;
}

export type JwtAlgorithm = "RS256" | "ES256" | "HS256";

export interface JwtVerifierOptions {
  keys: readonly JwtKey[];
  issuer?: string;
  audience?: string;
  clockToleranceSeconds?: number;
  now?: () => number;
}

export interface AuthenticatedCaller {
  subject: string;
  scopes: string[];
  claims: Record<string, unknown>;
}

function decodeJsonSegment(
  segment: string,
  label: string,
): Record<string, unknown> {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) {
    throw new JwtAuthError(`Invalid JWT ${label} encoding`);
  }
  try {
    const value: unknown = JSON.parse(
      Buffer.from(segment, "base64url").toString("utf8"),
    );
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error("not an object");
    }
    return value as Record<string, unknown>;
  } catch {
    throw new JwtAuthError(`Invalid JWT ${label}`);
  }
}

function base64Url(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

function scopesFromClaims(claims: Record<string, unknown>): string[] {
  const scopes = new Set<string>();
  const scope = claims.scope;
  if (typeof scope === "string") {
    for (const entry of scope.split(/\s+/)) {
      if (entry !== "") {
        scopes.add(entry);
      }
    }
  }
  const scp = claims.scp;
  if (typeof scp === "string") {
    scopes.add(scp);
  } else if (Array.isArray(scp)) {
    for (const entry of scp) {
      if (typeof entry === "string" && entry !== "") {
        scopes.add(entry);
      }
    }
  }
  return [...scopes].sort();
}

function verifySignature(
  key: JwtKey,
  alg: JwtAlgorithm,
  signingInput: string,
  signature: Buffer,
): boolean {
  if (alg === "HS256") {
    if (key.kty !== "oct" || typeof key.k !== "string") {
      throw new JwtAuthError("JWT signing key does not match algorithm");
    }
    const secret = Buffer.from(key.k, "base64url");
    const expected = createHmac("sha256", secret).update(signingInput).digest();
    return (
      signature.length === expected.length &&
      timingSafeEqual(signature, expected)
    );
  }
  let publicKey: KeyObject;
  try {
    publicKey = createPublicKey({ key, format: "jwk" });
  } catch {
    throw new JwtAuthError("JWT signing key is not a valid public key");
  }
  try {
    if (alg === "ES256") {
      return verify(
        "sha256",
        Buffer.from(signingInput),
        { key: publicKey, dsaEncoding: "ieee-p1363" },
        signature,
      );
    }
    return verify("sha256", Buffer.from(signingInput), publicKey, signature);
  } catch {
    return false;
  }
}

export class JwtVerifier {
  private readonly keys: readonly JwtKey[];
  private readonly issuer?: string;
  private readonly audience?: string;
  private readonly clockToleranceSeconds: number;
  private readonly now: () => number;

  constructor(options: JwtVerifierOptions) {
    if (options.keys.length === 0) {
      throw new RangeError("At least one JWT verification key is required");
    }
    this.keys = options.keys;
    this.issuer = options.issuer;
    this.audience = options.audience;
    this.clockToleranceSeconds = options.clockToleranceSeconds ?? 0;
    this.now = options.now ?? Date.now;
  }

  verify(token: string): AuthenticatedCaller {
    const parts = token.split(".");
    if (parts.length !== 3) {
      throw new JwtAuthError("JWT must have three segments");
    }
    const [encodedHeader, encodedPayload, encodedSignature] = parts as [
      string,
      string,
      string,
    ];
    const header = decodeJsonSegment(encodedHeader, "header");
    const claims = decodeJsonSegment(encodedPayload, "payload");
    const alg = header.alg;
    if (alg !== "RS256" && alg !== "ES256" && alg !== "HS256") {
      throw new JwtAuthError("Unsupported JWT algorithm");
    }
    if (!/^[A-Za-z0-9_-]+$/.test(encodedSignature)) {
      throw new JwtAuthError("Invalid JWT signature encoding");
    }

    const kid = typeof header.kid === "string" ? header.kid : undefined;
    const candidates = kid
      ? this.keys.filter((key) => key.kid === kid)
      : this.keys.length === 1
        ? this.keys
        : this.keys.filter((key) => key.kid === undefined);
    if (candidates.length !== 1) {
      throw new JwtAuthError("Unknown JWT signing key");
    }
    const key = candidates[0] as JwtKey;
    if (key.alg !== undefined && key.alg !== alg) {
      throw new JwtAuthError("JWT algorithm does not match signing key");
    }

    const signature = Buffer.from(encodedSignature, "base64url");
    const signingInput = `${encodedHeader}.${encodedPayload}`;
    if (!verifySignature(key, alg, signingInput, signature)) {
      throw new JwtAuthError("Invalid JWT signature");
    }

    const nowSeconds = Math.floor(this.now() / 1_000);
    const tolerance = this.clockToleranceSeconds;
    const exp = claims.exp;
    if (typeof exp !== "number" || !Number.isFinite(exp)) {
      throw new JwtAuthError("JWT is missing exp");
    }
    if (nowSeconds - tolerance >= exp) {
      throw new JwtAuthError("JWT has expired");
    }
    const nbf = claims.nbf;
    if (
      nbf !== undefined &&
      (typeof nbf !== "number" ||
        !Number.isFinite(nbf) ||
        nowSeconds + tolerance < nbf)
    ) {
      throw new JwtAuthError("JWT is not valid yet");
    }
    if (this.issuer !== undefined && claims.iss !== this.issuer) {
      throw new JwtAuthError("JWT issuer mismatch");
    }
    if (this.audience !== undefined) {
      const aud = claims.aud;
      const valid =
        aud === this.audience ||
        (Array.isArray(aud) && aud.includes(this.audience));
      if (!valid) {
        throw new JwtAuthError("JWT audience mismatch");
      }
    }
    const subject = claims.sub;
    if (typeof subject !== "string" || subject.trim() === "") {
      throw new JwtAuthError("JWT is missing sub");
    }

    return {
      subject,
      scopes: scopesFromClaims(claims),
      claims,
    };
  }
}

export function parseJwtKeys(raw: string): JwtKey[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("JWT key set must be valid JSON");
  }
  const candidate =
    typeof parsed === "object" &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    Array.isArray((parsed as { keys?: unknown }).keys)
      ? (parsed as { keys: unknown[] }).keys
      : parsed;
  if (!Array.isArray(candidate) || candidate.length === 0) {
    throw new Error("JWT key set must be a non-empty JWKS object or array");
  }
  for (const key of candidate) {
    if (typeof key !== "object" || key === null || Array.isArray(key)) {
      throw new Error("Each JWT key must be an object");
    }
  }
  return candidate as JwtKey[];
}

export interface EphemeralJwtKey {
  kid: string;
  alg: "ES256";
  privateKey: KeyObject;
  publicJwk: JwtKey;
}

export function createEphemeralJwtKey(kid = "example-key-1"): EphemeralJwtKey {
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "P-256",
  });
  const jwk = publicKey.export({ format: "jwk" }) as webcrypto.JsonWebKey;
  return {
    kid,
    alg: "ES256",
    privateKey,
    publicJwk: { ...jwk, kid, alg: "ES256", use: "sig" },
  };
}

export function signJwt(
  payload: Record<string, unknown>,
  options: { privateKey: KeyObject; kid: string; alg?: JwtAlgorithm },
): string {
  const alg = options.alg ?? "ES256";
  const header = { alg, typ: "JWT", kid: options.kid };
  const signingInput = `${base64Url(JSON.stringify(header))}.${base64Url(
    JSON.stringify(payload),
  )}`;
  let signature: Buffer;
  if (alg === "HS256") {
    signature = createHmac("sha256", options.privateKey)
      .update(signingInput)
      .digest();
  } else if (alg === "ES256") {
    signature = sign("sha256", Buffer.from(signingInput), {
      key: options.privateKey,
      dsaEncoding: "ieee-p1363",
    });
  } else {
    signature = sign("sha256", Buffer.from(signingInput), options.privateKey);
  }
  return `${signingInput}.${base64Url(signature)}`;
}
