import type { ApiKeyRecord, ApiKeyStore } from "../api-keys.js";
import { ConformanceError } from "./chain-adapter.js";

function record(id: string, extra: Partial<ApiKeyRecord> = {}): ApiKeyRecord {
  return {
    id,
    hash: "ab".repeat(32),
    salt: "cd".repeat(16),
    owner: "conformance",
    scopes: ["parabola:read"],
    createdAt: 1_000,
    ...extra,
  };
}

function check(condition: boolean, name: string, message: string): void {
  if (!condition) {
    throw new ConformanceError(name, message);
  }
}

/**
 * Runs the behaviour every `ApiKeyStore` must share against an empty store. Throws
 * `ConformanceError` naming the first check that failed.
 */
export async function assertApiKeyStoreConforms(
  store: ApiKeyStore,
): Promise<void> {
  check(
    (await store.list()).length === 0,
    "empty",
    "the conformance suite needs an empty store",
  );

  const full = record("00000000000000a1", {
    name: "ci",
    scopes: ["parabola:read", "parabola:operate"],
    expiresAt: 9_000,
    rotatedFrom: "00000000000000a0",
  });
  check(
    await store.create(full),
    "create",
    "create() of a new id must resolve true",
  );
  check(
    JSON.stringify(await store.get(full.id)) === JSON.stringify(full),
    "round-trip",
    "get() must return every field create() stored, unchanged",
  );
  const minimal = record("00000000000000a2");
  await store.create(minimal);
  const stored = await store.get(minimal.id);
  check(
    stored !== undefined &&
      !("expiresAt" in stored) &&
      !("revokedAt" in stored) &&
      !("name" in stored),
    "optional-fields",
    "get() must leave unset optional fields absent, not null",
  );

  check(
    !(await store.create(record(full.id, { owner: "intruder" }))),
    "duplicate",
    "create() of an existing id must resolve false",
  );
  check(
    (await store.get(full.id))?.owner === "conformance",
    "duplicate",
    "a refused create() must not change the stored key",
  );
  check(
    (await store.get("00000000000000ff")) === undefined,
    "missing",
    "get() of an unknown id must resolve undefined",
  );

  const ids = (await store.list()).map((entry) => entry.id).sort();
  check(
    JSON.stringify(ids) === JSON.stringify([full.id, minimal.id]),
    "list",
    "list() must return every key",
  );

  await store.update({ ...full, revokedAt: 5_000 });
  check(
    (await store.get(full.id))?.revokedAt === 5_000,
    "update",
    "update() must replace the stored record",
  );
  let rejected = false;
  try {
    await store.update(record("00000000000000fe"));
  } catch {
    rejected = true;
  }
  check(rejected, "update", "update() of an unknown id must reject");
  check(
    (await store.get("00000000000000fe")) === undefined,
    "update",
    "update() of an unknown id must not create it",
  );

  await Promise.all(
    Array.from({ length: 20 }, (_, index) =>
      store.recordUsage(full.id, "transfers", 2_000 + index),
    ),
  );
  await store.recordUsage(full.id, "keys", 1_500);
  const usage = await store.usage();
  const transfers = usage.find(
    (entry) => entry.keyId === full.id && entry.routeGroup === "transfers",
  );
  check(
    transfers?.count === 20,
    "usage",
    `recordUsage() must count concurrent requests, counted ${transfers?.count}`,
  );
  check(
    transfers?.lastUsedAt === 2_019,
    "usage",
    "usage lastUsedAt must be the latest request time",
  );
  check(
    usage.find((entry) => entry.routeGroup === "keys")?.count === 1,
    "usage",
    "usage must be counted per route group",
  );
  check(
    (await store.get(full.id))?.lastUsedAt === 2_019,
    "last-used",
    "recordUsage() must move the key's lastUsedAt forward, never back",
  );
}
