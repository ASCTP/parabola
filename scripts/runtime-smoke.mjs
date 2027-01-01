#!/usr/bin/env node
// Runtime compatibility smoke suite designed to execute against an installed
// @asctp/parabola tarball (never the source tree) under Node.js, Bun, or Deno.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const REQUIRED_ENTRY_POINTS = [
  "@asctp/parabola",
  "@asctp/parabola/execution",
  "@asctp/parabola/indexer",
  "@asctp/parabola/runtime",
  "@asctp/parabola/api",
  "@asctp/parabola/api-client",
  "@asctp/parabola/observability",
  "@asctp/parabola/otel",
  "@asctp/parabola/conformance",
  "@asctp/parabola/providers",
  "@asctp/parabola/webhooks",
  "@asctp/parabola/postgres",
  "@asctp/parabola/redis",
  "@asctp/parabola/sqlite",
];

function detectRuntime() {
  if (typeof globalThis.Deno !== "undefined") {
    return `deno ${globalThis.Deno.version.deno}`;
  }
  if (typeof globalThis.Bun !== "undefined") {
    return `bun ${globalThis.Bun.version}`;
  }
  return `node ${process.versions.node}`;
}

export async function runRuntimeSmoke() {
  const runtime = detectRuntime();
  console.log(`Running @asctp/parabola runtime smoke on ${runtime}`);

  // Import every public entry point from the installed tarball.
  const [
    root,
    execution,
    indexer,
    runtimeMod,
    api,
    apiClient,
    observability,
    otel,
    conformance,
    providers,
    webhooks,
    postgres,
    redis,
    sqlite,
  ] = await Promise.all(
    REQUIRED_ENTRY_POINTS.map((specifier) => import(specifier)),
  );

  assert.equal(typeof root.transfer, "function", "root.transfer");
  assert.equal(typeof root.estimateFee, "function", "root.estimateFee");
  assert.equal(
    typeof execution.FileTransferStore,
    "function",
    "execution.FileTransferStore",
  );
  assert.equal(
    typeof indexer.FileIndexerCursorStore,
    "function",
    "indexer.FileIndexerCursorStore",
  );
  assert.equal(
    typeof runtimeMod.createSettlementRuntime,
    "function",
    "runtime.createSettlementRuntime",
  );
  assert.equal(typeof api.createApiServer, "function", "api.createApiServer");
  assert.equal(
    typeof apiClient.createApiClient,
    "function",
    "apiClient.createApiClient",
  );
  assert.equal(
    typeof api.createStoreServer,
    "function",
    "api.createStoreServer",
  );
  assert.equal(
    typeof observability.MemoryMetrics,
    "function",
    "observability.MemoryMetrics",
  );
  assert.equal(
    typeof conformance.assertChainAdapterConforms,
    "function",
    "conformance.assertChainAdapterConforms",
  );
  assert.equal(
    typeof providers.ChainAdapterRegistry,
    "function",
    "providers.ChainAdapterRegistry",
  );
  assert.equal(
    typeof webhooks.signWebhookPayload,
    "function",
    "webhooks.signWebhookPayload",
  );
  assert.equal(
    typeof otel.createOpenTelemetryMetrics,
    "function",
    "otel.createOpenTelemetryMetrics",
  );
  assert.equal(
    typeof postgres.PostgresTransferStore,
    "function",
    "postgres.PostgresTransferStore",
  );
  assert.equal(
    typeof sqlite.SqliteTransferStore,
    "function",
    "sqlite.SqliteTransferStore",
  );
  assert.equal(typeof sqlite.migrateSqlite, "function", "sqlite.migrateSqlite");
  assert.equal(
    typeof redis.RedisTransferStore,
    "function",
    "redis.RedisTransferStore",
  );
  console.log(
    `  ok  imported all ${REQUIRED_ENTRY_POINTS.length} entry points`,
  );

  // Sign and verify a webhook payload (including tamper rejection).
  const secret = "whsec_runtime_smoke_secret";
  const nowSec = Math.floor(Date.now() / 1_000);
  const payload = JSON.stringify({
    id: "evt_smoke_1",
    type: "transfer.minted",
    amount: "10.00",
  });
  const header = webhooks.signWebhookPayload(secret, nowSec, payload);
  assert.equal(
    webhooks.verifyWebhookSignature({
      secret,
      header,
      body: payload,
      now: nowSec,
    }),
    true,
    "valid webhook signature must verify",
  );
  assert.equal(
    webhooks.verifyWebhookSignature({
      secret,
      header,
      body: `${payload} `,
      now: nowSec,
    }),
    false,
    "tampered webhook payload must be rejected",
  );
  console.log("  ok  signed and verified webhook payload");

  // Exercise every file-based store through CRUD operations.
  const workDir = await mkdtemp(join(tmpdir(), "parabola-runtime-smoke-"));
  try {
    const transferStore = new execution.FileTransferStore(
      join(workDir, "transfers"),
    );
    const now = Date.now();
    const record = {
      idempotencyKey: "smoke-key-1",
      from: "arc",
      to: "stellar",
      network: "testnet",
      amount: "1.00",
      recipient: "GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI",
      speed: "standard",
      phase: "created",
      createdAt: now,
      updatedAt: now,
    };
    assert.equal(await transferStore.create(record), true);
    assert.equal(await transferStore.create(record), false);
    assert.equal((await transferStore.get("smoke-key-1"))?.phase, "created");
    assert.equal((await transferStore.list()).length, 1);
    await transferStore.put({ ...record, phase: "burned", updatedAt: now + 1 });
    assert.equal((await transferStore.get("smoke-key-1"))?.phase, "burned");

    const cursorStore = new indexer.FileIndexerCursorStore(
      join(workDir, "cursors"),
    );
    const blockHash = `0x${"ab".repeat(32)}`;
    await cursorStore.put({
      stream: "arc:burns:testnet",
      blockNumber: 12_345n,
      blockHash,
      updatedAt: now,
    });
    assert.equal(
      (await cursorStore.get("arc:burns:testnet"))?.blockNumber,
      12_345n,
    );
    await cursorStore.delete("arc:burns:testnet");
    assert.equal(await cursorStore.get("arc:burns:testnet"), undefined);

    const endpointStore = new webhooks.FileWebhookEndpointStore(
      join(workDir, "webhook-endpoints"),
    );
    const endpoint = {
      id: "ep_smoke",
      url: "https://example.com/webhooks",
      secret,
      enabled: true,
    };
    assert.equal(await endpointStore.create(endpoint), true);
    assert.equal((await endpointStore.get("ep_smoke"))?.url, endpoint.url);
    assert.equal((await endpointStore.list()).length, 1);
    await endpointStore.delete("ep_smoke");
    assert.equal(await endpointStore.get("ep_smoke"), undefined);

    const deliveryStore = new webhooks.FileWebhookDeliveryStore(
      join(workDir, "webhook-deliveries"),
    );
    const delivery = {
      id: "del_smoke",
      eventId: "evt_smoke_1",
      endpointId: "ep_smoke",
      url: endpoint.url,
      status: "failed",
      attempts: 1,
      maxAttempts: 1,
      nextAttemptAt: now,
      createdAt: now,
      updatedAt: now,
      lastError: "HTTP 500",
      event: {
        id: "evt_smoke_1",
        type: "transfer.minted",
        createdAt: now,
        data: { idempotencyKey: "smoke-key-1" },
      },
    };
    assert.equal(await deliveryStore.create(delivery), true);
    assert.equal((await deliveryStore.get("del_smoke"))?.status, "failed");
    assert.equal((await deliveryStore.listFailed()).length, 1);
    await deliveryStore.delete("del_smoke");
    assert.equal(await deliveryStore.get("del_smoke"), undefined);
    console.log("  ok  exercised all 4 file-based stores");

    // Start API server and make HTTP requests.
    const apiToken = "smoke-api-token-0123456789abcdef";
    const apiServer = api.createApiServer({
      store: transferStore,
      cursorStore,
      port: 0,
      token: apiToken,
    });
    const apiAddress = await apiServer.listen();
    try {
      const healthRes = await fetch(`${apiAddress.url}/health`);
      assert.equal(healthRes.status, 200);
      assert.deepEqual(await healthRes.json(), { status: "ok" });

      const unauthRes = await fetch(`${apiAddress.url}/transfers`);
      assert.equal(unauthRes.status, 401);

      const authRes = await fetch(`${apiAddress.url}/transfers`, {
        headers: { authorization: `Bearer ${apiToken}` },
      });
      assert.equal(authRes.status, 200);
      const body = await authRes.json();
      assert.equal(body.transfers.length, 1);
      assert.equal(body.transfers[0].idempotencyKey, "smoke-key-1");
    } finally {
      await apiServer.close();
    }
    console.log("  ok  started API server and verified HTTP requests");

    // Start Store server and make HTTP requests.
    const storeToken = "smoke-store-token-0123456789abcdef";
    const storeServer = api.createStoreServer({
      transferStore,
      cursorStore,
      port: 0,
      token: storeToken,
    });
    const storeAddress = await storeServer.listen();
    try {
      const healthRes = await fetch(`${storeAddress.url}/health`);
      assert.equal(healthRes.status, 200);

      const listRes = await fetch(`${storeAddress.url}/transfers`, {
        headers: { authorization: `Bearer ${storeToken}` },
      });
      assert.equal(listRes.status, 200);
      const body = await listRes.json();
      assert.equal(body.transfers.length, 1);
    } finally {
      await storeServer.close();
    }
    console.log("  ok  started Store server and verified HTTP requests");
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }

  console.log(`Runtime smoke passed on ${runtime}.`);
}

const isMain =
  typeof process !== "undefined" &&
  process.argv[1] &&
  import.meta.url.endsWith(
    process.argv[1].replaceAll("\\", "/").split("/").pop(),
  );

if (isMain) {
  await runRuntimeSmoke();
}
