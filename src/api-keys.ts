import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname } from "node:path";

export const API_KEY_PREFIX = "pbk_";
export const PARABOLA_READ_SCOPE = "parabola:read";
export const PARABOLA_OPERATE_SCOPE = "parabola:operate";
export const API_KEY_SCOPES: readonly string[] = [
  PARABOLA_READ_SCOPE,
  PARABOLA_OPERATE_SCOPE,
];

const ID_PATTERN = /^[0-9a-f]{16}$/;
const KEY_PATTERN = /^pbk_([0-9a-f]{16})_([A-Za-z0-9_-]{43})$/;

/** What a store holds. Never the key itself: only a salted hash of its secret part. */
export interface ApiKeyRecord {
  id: string;
  hash: string;
  salt: string;
  owner: string;
  scopes: string[];
  name?: string;
  createdAt: number;
  expiresAt?: number;
  revokedAt?: number;
  lastUsedAt?: number;
  /** The key this one replaced through rotation. */
  rotatedFrom?: string;
}

/** A record without its hash and salt, for listing and responses. */
export type ApiKeyInfo = Omit<ApiKeyRecord, "hash" | "salt">;

export interface ApiKeyUsage {
  keyId: string;
  routeGroup: string;
  count: number;
  lastUsedAt: number;
}

export interface ApiKeyStore {
  /** Resolves false when a key with the same id exists. */
  create(record: ApiKeyRecord): Promise<boolean>;
  get(id: string): Promise<ApiKeyRecord | undefined>;
  list(): Promise<ApiKeyRecord[]>;
  /** Replaces an existing record. Rejects when the id is unknown. */
  update(record: ApiKeyRecord): Promise<void>;
  /** Adds one request to the key's count for the route group and sets lastUsedAt. */
  recordUsage(id: string, routeGroup: string, at: number): Promise<void>;
  usage(): Promise<ApiKeyUsage[]>;
}

export type ApiKeyVerification =
  | { ok: true; key: ApiKeyInfo }
  | {
      ok: false;
      reason: "malformed" | "unknown" | "mismatch" | "revoked" | "expired";
    };

export class ApiKeyNotFoundError extends Error {
  constructor(readonly id: string) {
    super(`API key ${id} does not exist`);
    this.name = new.target.name;
  }
}

function hashSecret(salt: string, secret: string): string {
  return createHash("sha256").update(salt).update(secret).digest("hex");
}

export function apiKeyInfo(record: ApiKeyRecord): ApiKeyInfo {
  const { hash: _hash, salt: _salt, ...info } = record;
  return info;
}

export function isApiKey(value: string): boolean {
  return value.startsWith(API_KEY_PREFIX);
}

function assertScopes(scopes: readonly string[]): void {
  if (scopes.length === 0) {
    throw new RangeError("An API key needs at least one scope");
  }
  for (const scope of scopes) {
    if (!API_KEY_SCOPES.includes(scope)) {
      throw new RangeError(
        `Unknown scope ${scope}. Use ${API_KEY_SCOPES.join(" or ")}`,
      );
    }
  }
}

export interface CreateApiKeyInput {
  owner: string;
  scopes: readonly string[];
  name?: string;
  expiresAt?: number;
  now?: number;
}

/** Creates a key. The returned `key` is the only time the full value exists. */
export async function createApiKey(
  store: ApiKeyStore,
  input: CreateApiKeyInput & { rotatedFrom?: string },
): Promise<{ key: string; record: ApiKeyInfo }> {
  if (input.owner.trim() === "") {
    throw new RangeError("An API key needs an owner");
  }
  assertScopes(input.scopes);
  const now = input.now ?? Date.now();
  if (input.expiresAt !== undefined && input.expiresAt <= now) {
    throw new RangeError("expiresAt must be in the future");
  }
  for (;;) {
    const id = randomBytes(8).toString("hex");
    const secret = randomBytes(32).toString("base64url");
    const salt = randomBytes(16).toString("hex");
    const record: ApiKeyRecord = {
      id,
      hash: hashSecret(salt, secret),
      salt,
      owner: input.owner,
      scopes: [...new Set(input.scopes)],
      ...(input.name === undefined ? {} : { name: input.name }),
      createdAt: now,
      ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
      ...(input.rotatedFrom === undefined
        ? {}
        : { rotatedFrom: input.rotatedFrom }),
    };
    // A 64-bit id collides almost never, but a collision must not overwrite a key.
    if (await store.create(record)) {
      return {
        key: `${API_KEY_PREFIX}${id}_${secret}`,
        record: apiKeyInfo(record),
      };
    }
  }
}

/** Looks the key up by id and compares the secret's hash in constant time. */
export async function verifyApiKey(
  store: ApiKeyStore,
  presented: string,
  now = Date.now(),
): Promise<ApiKeyVerification> {
  const match = KEY_PATTERN.exec(presented);
  if (!match) {
    return { ok: false, reason: "malformed" };
  }
  const [, id, secret] = match as unknown as [string, string, string];
  const record = await store.get(id);
  if (!record) {
    return { ok: false, reason: "unknown" };
  }
  const expected = Buffer.from(record.hash, "hex");
  const actual = Buffer.from(hashSecret(record.salt, secret), "hex");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return { ok: false, reason: "mismatch" };
  }
  if (record.revokedAt !== undefined && record.revokedAt <= now) {
    return { ok: false, reason: "revoked" };
  }
  if (record.expiresAt !== undefined && record.expiresAt <= now) {
    return { ok: false, reason: "expired" };
  }
  return { ok: true, key: apiKeyInfo(record) };
}

async function existing(store: ApiKeyStore, id: string): Promise<ApiKeyRecord> {
  const record = ID_PATTERN.test(id) ? await store.get(id) : undefined;
  if (!record) {
    throw new ApiKeyNotFoundError(id);
  }
  return record;
}

export async function revokeApiKey(
  store: ApiKeyStore,
  id: string,
  now = Date.now(),
): Promise<ApiKeyInfo> {
  const record = await existing(store, id);
  if (record.revokedAt === undefined || record.revokedAt > now) {
    record.revokedAt = now;
    await store.update(record);
  }
  return apiKeyInfo(record);
}

/**
 * Issues a replacement with the same owner and scopes. The old key keeps working for
 * `overlapMs` so clients can switch without downtime, then expires.
 */
export async function rotateApiKey(
  store: ApiKeyStore,
  id: string,
  options: { overlapMs?: number; now?: number } = {},
): Promise<{ key: string; record: ApiKeyInfo; previous: ApiKeyInfo }> {
  const now = options.now ?? Date.now();
  const overlapMs = options.overlapMs ?? 0;
  if (!Number.isSafeInteger(overlapMs) || overlapMs < 0) {
    throw new RangeError("overlapMs must be a non-negative integer");
  }
  const previous = await existing(store, id);
  if (previous.revokedAt !== undefined && previous.revokedAt <= now) {
    throw new RangeError(`API key ${id} is revoked and cannot be rotated`);
  }
  const created = await createApiKey(store, {
    owner: previous.owner,
    scopes: previous.scopes,
    ...(previous.name === undefined ? {} : { name: previous.name }),
    ...(previous.expiresAt === undefined || previous.expiresAt <= now
      ? {}
      : { expiresAt: previous.expiresAt }),
    now,
    rotatedFrom: previous.id,
  });
  const overlapEnds = now + overlapMs;
  if (previous.expiresAt === undefined || previous.expiresAt > overlapEnds) {
    previous.expiresAt = overlapEnds;
  }
  await store.update(previous);
  return { ...created, previous: apiKeyInfo(previous) };
}

// ---- Stores ----

const usageKey = (id: string, routeGroup: string) => `${id}\u0000${routeGroup}`;

export class MemoryApiKeyStore implements ApiKeyStore {
  private readonly keys = new Map<string, ApiKeyRecord>();
  private readonly counts = new Map<string, ApiKeyUsage>();

  async create(record: ApiKeyRecord): Promise<boolean> {
    if (this.keys.has(record.id)) {
      return false;
    }
    this.keys.set(record.id, structuredClone(record));
    return true;
  }

  async get(id: string): Promise<ApiKeyRecord | undefined> {
    const record = this.keys.get(id);
    return record ? structuredClone(record) : undefined;
  }

  async list(): Promise<ApiKeyRecord[]> {
    return [...this.keys.values()].map((record) => structuredClone(record));
  }

  async update(record: ApiKeyRecord): Promise<void> {
    if (!this.keys.has(record.id)) {
      throw new ApiKeyNotFoundError(record.id);
    }
    this.keys.set(record.id, structuredClone(record));
  }

  async recordUsage(id: string, routeGroup: string, at: number): Promise<void> {
    const key = usageKey(id, routeGroup);
    const entry = this.counts.get(key);
    this.counts.set(key, {
      keyId: id,
      routeGroup,
      count: (entry?.count ?? 0) + 1,
      lastUsedAt: Math.max(at, entry?.lastUsedAt ?? 0),
    });
    const record = this.keys.get(id);
    if (record && (record.lastUsedAt ?? 0) < at) {
      record.lastUsedAt = at;
    }
  }

  async usage(): Promise<ApiKeyUsage[]> {
    return [...this.counts.values()].map((entry) => ({ ...entry }));
  }
}

interface ApiKeyFile {
  keys: Record<string, ApiKeyRecord>;
  usage: Record<string, ApiKeyUsage>;
}

/**
 * Keeps keys and usage in one JSON file, written with owner-only permissions through a
 * rename so a crash never leaves it half written. Writes are serialized within one
 * process. Use the SQL store when several processes share keys.
 */
const LOCK_ATTEMPTS = 500;
const LOCK_RETRY_MS = 10;
const LOCK_STALE_MS = 30_000;

/** Thrown when the key file lock cannot be acquired within the bounded retry window. */
export class ApiKeyFileLockError extends Error {
  constructor(readonly path: string) {
    super(`API key file ${path} is locked by another process`);
    this.name = new.target.name;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function isStaleLock(lockPath: string): Promise<boolean> {
  try {
    return Date.now() - (await stat(lockPath)).mtimeMs > LOCK_STALE_MS;
  } catch {
    return false;
  }
}

export class FileApiKeyStore implements ApiKeyStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(readonly path: string) {}

  /**
   * Runs `fn` while holding an exclusive lock file beside the key file, so that
   * writes from other processes (for example `parabola keys revoke` while the
   * API server runs) cannot interleave with a read-modify-write.
   */
  private async withFileLock<T>(fn: () => Promise<T>): Promise<T> {
    const lockPath = `${this.path}.lock`;
    await mkdir(dirname(this.path), { recursive: true });
    for (let attempt = 0; ; attempt++) {
      try {
        const handle = await open(lockPath, "wx");
        await handle.close();
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
          throw err;
        }
        if (await isStaleLock(lockPath)) {
          await unlink(lockPath).catch(() => undefined);
          continue;
        }
        if (attempt >= LOCK_ATTEMPTS) {
          throw new ApiKeyFileLockError(this.path);
        }
        await sleep(LOCK_RETRY_MS);
      }
    }
    try {
      return await fn();
    } finally {
      await rm(lockPath, { force: true });
    }
  }

  private async read(): Promise<ApiKeyFile> {
    try {
      return JSON.parse(await readFile(this.path, "utf8")) as ApiKeyFile;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { keys: {}, usage: {} };
      }
      throw err;
    }
  }

  private async write(data: ApiKeyFile): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const temp = `${this.path}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, {
      mode: 0o600,
    });
    await rename(temp, this.path);
  }

  private exclusive<T>(fn: (data: ApiKeyFile) => Promise<T>): Promise<T> {
    const run = this.queue.then(() =>
      this.withFileLock(async () => fn(await this.read())),
    );
    this.queue = run.catch(() => undefined);
    return run;
  }

  create(record: ApiKeyRecord): Promise<boolean> {
    return this.exclusive(async (data) => {
      if (data.keys[record.id]) {
        return false;
      }
      data.keys[record.id] = record;
      await this.write(data);
      return true;
    });
  }

  async get(id: string): Promise<ApiKeyRecord | undefined> {
    return (await this.read()).keys[id];
  }

  async list(): Promise<ApiKeyRecord[]> {
    return Object.values((await this.read()).keys);
  }

  update(record: ApiKeyRecord): Promise<void> {
    return this.exclusive(async (data) => {
      if (!data.keys[record.id]) {
        throw new ApiKeyNotFoundError(record.id);
      }
      data.keys[record.id] = record;
      await this.write(data);
    });
  }

  recordUsage(id: string, routeGroup: string, at: number): Promise<void> {
    return this.exclusive(async (data) => {
      const key = usageKey(id, routeGroup);
      const entry = data.usage[key];
      data.usage[key] = {
        keyId: id,
        routeGroup,
        count: (entry?.count ?? 0) + 1,
        lastUsedAt: Math.max(at, entry?.lastUsedAt ?? 0),
      };
      const record = data.keys[id];
      if (record && (record.lastUsedAt ?? 0) < at) {
        record.lastUsedAt = at;
      }
      await this.write(data);
    });
  }

  async usage(): Promise<ApiKeyUsage[]> {
    return Object.values((await this.read()).usage);
  }
}

/** The one method the SQL store needs. `pg`'s `Pool` and `Client` fit as they are. */
export interface SqlClient {
  query(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
}

/** Tables for `SqlApiKeyStore`. Runs on PostgreSQL and on SQLite 3.35 or later. */
export const API_KEY_SQL_SCHEMA = `
CREATE TABLE IF NOT EXISTS parabola_api_keys (
  id TEXT PRIMARY KEY,
  hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  owner TEXT NOT NULL,
  scopes TEXT NOT NULL,
  name TEXT,
  created_at BIGINT NOT NULL,
  expires_at BIGINT,
  revoked_at BIGINT,
  last_used_at BIGINT,
  rotated_from TEXT
);
CREATE TABLE IF NOT EXISTS parabola_api_key_usage (
  key_id TEXT NOT NULL,
  route_group TEXT NOT NULL,
  count BIGINT NOT NULL,
  last_used_at BIGINT NOT NULL,
  PRIMARY KEY (key_id, route_group)
);
`;

// PostgreSQL returns BIGINT as a string.
const optionalNumber = (value: unknown) =>
  value === null || value === undefined ? undefined : Number(value);

function fromRow(row: Record<string, unknown>): ApiKeyRecord {
  const optional = {
    name: row.name ?? undefined,
    expiresAt: optionalNumber(row.expires_at),
    revokedAt: optionalNumber(row.revoked_at),
    lastUsedAt: optionalNumber(row.last_used_at),
    rotatedFrom: row.rotated_from ?? undefined,
  };
  return {
    id: String(row.id),
    hash: String(row.hash),
    salt: String(row.salt),
    owner: String(row.owner),
    scopes: JSON.parse(String(row.scopes)) as string[],
    createdAt: Number(row.created_at),
    ...(Object.fromEntries(
      Object.entries(optional).filter(([, value]) => value !== undefined),
    ) as Partial<ApiKeyRecord>),
  };
}

const COLUMNS =
  "id, hash, salt, owner, scopes, name, created_at, expires_at, revoked_at, last_used_at, rotated_from";

export class SqlApiKeyStore implements ApiKeyStore {
  constructor(private readonly client: SqlClient) {}

  private values(record: ApiKeyRecord): unknown[] {
    return [
      record.id,
      record.hash,
      record.salt,
      record.owner,
      JSON.stringify(record.scopes),
      record.name ?? null,
      record.createdAt,
      record.expiresAt ?? null,
      record.revokedAt ?? null,
      record.lastUsedAt ?? null,
      record.rotatedFrom ?? null,
    ];
  }

  async create(record: ApiKeyRecord): Promise<boolean> {
    const result = await this.client.query(
      `INSERT INTO parabola_api_keys (${COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT (id) DO NOTHING RETURNING id`,
      this.values(record),
    );
    return result.rows.length === 1;
  }

  async get(id: string): Promise<ApiKeyRecord | undefined> {
    const result = await this.client.query(
      `SELECT ${COLUMNS} FROM parabola_api_keys WHERE id = $1`,
      [id],
    );
    const row = result.rows[0];
    return row ? fromRow(row) : undefined;
  }

  async list(): Promise<ApiKeyRecord[]> {
    const result = await this.client.query(
      `SELECT ${COLUMNS} FROM parabola_api_keys ORDER BY created_at, id`,
    );
    return result.rows.map(fromRow);
  }

  async update(record: ApiKeyRecord): Promise<void> {
    const result = await this.client.query(
      "UPDATE parabola_api_keys SET hash = $2, salt = $3, owner = $4, scopes = $5, name = $6, created_at = $7, expires_at = $8, revoked_at = $9, last_used_at = $10, rotated_from = $11 WHERE id = $1 RETURNING id",
      this.values(record),
    );
    if (result.rows.length !== 1) {
      throw new ApiKeyNotFoundError(record.id);
    }
  }

  async recordUsage(id: string, routeGroup: string, at: number): Promise<void> {
    await this.client.query(
      "INSERT INTO parabola_api_key_usage (key_id, route_group, count, last_used_at) VALUES ($1, $2, 1, $3) ON CONFLICT (key_id, route_group) DO UPDATE SET count = parabola_api_key_usage.count + 1, last_used_at = CASE WHEN excluded.last_used_at > parabola_api_key_usage.last_used_at THEN excluded.last_used_at ELSE parabola_api_key_usage.last_used_at END",
      [id, routeGroup, at],
    );
    await this.client.query(
      "UPDATE parabola_api_keys SET last_used_at = $2 WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < $2)",
      [id, at],
    );
  }

  async usage(): Promise<ApiKeyUsage[]> {
    const result = await this.client.query(
      "SELECT key_id, route_group, count, last_used_at FROM parabola_api_key_usage ORDER BY key_id, route_group",
    );
    return result.rows.map((row) => ({
      keyId: String(row.key_id),
      routeGroup: String(row.route_group),
      count: Number(row.count),
      lastUsedAt: Number(row.last_used_at),
    }));
  }
}
