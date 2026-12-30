import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildOpenApiDocument,
  createApiServer,
  type ApiServer,
  type AuditEntry,
} from "../../src/api.js";
import { main, type CliIo } from "../../src/cli.js";
import {
  createApiKey,
  MemoryApiKeyStore,
  PARABOLA_OPERATE_SCOPE,
  PARABOLA_READ_SCOPE,
} from "../../src/api-keys.js";
import { MemoryTransferStore } from "../../src/execution/memory-store.js";
import { MemoryIndexerCursorStore } from "../../src/indexer/cursor.js";
import { MemoryLogger } from "../../src/observability.js";
import type {
  WebhookDelivery,
  WebhookFetch,
} from "../../src/webhooks/contracts.js";
import { MemoryWebhookEndpointStore } from "../../src/webhooks/endpoint-memory-store.js";
import { FileWebhookDeliveryStore } from "../../src/webhooks/file-store.js";
import { MemoryWebhookDeliveryStore } from "../../src/webhooks/memory-store.js";
import { verifyWebhookSignature } from "../../src/webhooks/signature.js";
import { assertWebhookEndpoint } from "../../src/webhooks/endpoint-validation.js";
import {
  MASKED_WEBHOOK_SECRET,
  sendWebhookTestEvent,
} from "../../src/webhooks/test-event.js";

const servers: ApiServer[] = [];

afterEach(async () => {
  await Promise.all(servers.map((server) => server.close()));
  servers.length = 0;
});

function failedDelivery(
  id: string,
  endpointId: string,
  overrides: Partial<WebhookDelivery> = {},
): WebhookDelivery {
  return {
    id,
    eventId: `evt_${id}`,
    endpointId,
    url: `https://example.com/${endpointId}`,
    status: "failed",
    attempts: 5,
    maxAttempts: 5,
    nextAttemptAt: 1_700_000_000_000,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    responseStatus: 500,
    lastError: "HTTP 500",
    event: {
      id: `evt_${id}`,
      type: "transfer.minted",
      createdAt: 1_700_000_000_000,
      data: { idempotencyKey: "order-1" },
    },
    ...overrides,
  };
}

async function requestJson(
  url: string,
  init?: RequestInit,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(url, init);
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
}

describe("Webhook HTTP API", () => {
  it("exposes all webhook routes in the OpenAPI document", async () => {
    const api = createApiServer({
      store: new MemoryTransferStore(),
      cursorStore: new MemoryIndexerCursorStore(),
      host: "127.0.0.1",
      port: 0,
    });
    servers.push(api);
    const address = await api.listen();

    const response = await requestJson(`${address.url}/openapi.json`);
    expect(response.status).toBe(200);
    const doc = buildOpenApiDocument();
    expect(response.body).toEqual(doc);
    expect(Object.keys(doc.paths)).toEqual(
      expect.arrayContaining([
        "/webhooks/endpoints",
        "/webhooks/endpoints/{id}",
        "/webhooks/endpoints/{id}/enable",
        "/webhooks/endpoints/{id}/disable",
        "/webhooks/endpoints/{id}/rotate",
        "/webhooks/endpoints/{id}/test",
        "/webhooks/endpoints/{id}/redeliver",
        "/webhooks/deliveries/failed",
        "/webhooks/deliveries/{id}/redeliver",
      ]),
    );
  });

  it("supports full endpoint lifecycle, masks secrets, emits audits, and sends signed test events", async () => {
    const endpointStore = new MemoryWebhookEndpointStore();
    const deliveryStore = new MemoryWebhookDeliveryStore();
    const audits: AuditEntry[] = [];
    const logger = new MemoryLogger();
    const receivedTestCalls: Array<{
      url: string;
      signature: string | undefined;
      body: string;
    }> = [];

    const webhookHttp: WebhookFetch = async (url, req) => {
      receivedTestCalls.push({
        url,
        signature: req.headers["x-parabola-signature"],
        body: req.body,
      });
      return {
        status: 202,
        ok: true,
        headers: { get: () => null },
      };
    };

    const api = createApiServer({
      store: new MemoryTransferStore(),
      cursorStore: new MemoryIndexerCursorStore(),
      webhookEndpointStore: endpointStore,
      webhookDeliveryStore: deliveryStore,
      webhookHttp,
      token: "admin-token-for-api-cli-tests-0001",
      logger,
      onAudit: (entry) => {
        audits.push(entry);
      },
      host: "127.0.0.1",
      port: 0,
    });
    servers.push(api);
    const address = await api.listen();
    const authHeaders = {
      authorization: "Bearer admin-token-for-api-cli-tests-0001",
      "content-type": "application/json",
    };

    // Create endpoint (returns plaintext secret once)
    const created = await requestJson(`${address.url}/webhooks/endpoints`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        id: "orders",
        url: "https://example.com/hooks",
        events: ["transfer.minted"],
      }),
    });
    expect(created.status).toBe(201);
    const createdEndpoint = created.body.endpoint as Record<string, unknown>;
    const initialSecret = createdEndpoint.secret as string;
    expect(initialSecret).toMatch(/^whsec_[0-9a-f]{64}$/);

    // List endpoints (secret is masked)
    const listed = await requestJson(`${address.url}/webhooks/endpoints`, {
      headers: { authorization: "Bearer admin-token-for-api-cli-tests-0001" },
    });
    expect(listed.status).toBe(200);
    expect(JSON.stringify(listed.body)).not.toContain(initialSecret);
    expect(listed.body.endpoints).toEqual([
      {
        id: "orders",
        url: "https://example.com/hooks",
        secret: MASKED_WEBHOOK_SECRET,
        events: ["transfer.minted"],
        enabled: true,
      },
    ]);

    // Get endpoint (secret is masked)
    const fetched = await requestJson(
      `${address.url}/webhooks/endpoints/orders`,
      {
        headers: { authorization: "Bearer admin-token-for-api-cli-tests-0001" },
      },
    );
    expect(fetched.status).toBe(200);
    expect(JSON.stringify(fetched.body)).not.toContain(initialSecret);
    expect((fetched.body.endpoint as Record<string, unknown>).secret).toBe(
      MASKED_WEBHOOK_SECRET,
    );

    // Update endpoint
    const updated = await requestJson(
      `${address.url}/webhooks/endpoints/orders`,
      {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({
          url: "https://example.com/hooks/v2",
          events: ["transfer.minted", "transfer.failed"],
        }),
      },
    );
    expect(updated.status).toBe(200);
    expect(updated.body.endpoint).toMatchObject({
      id: "orders",
      url: "https://example.com/hooks/v2",
      secret: MASKED_WEBHOOK_SECRET,
    });

    // Disable & enable
    const disabled = await requestJson(
      `${address.url}/webhooks/endpoints/orders/disable`,
      {
        method: "POST",
        headers: { authorization: "Bearer admin-token-for-api-cli-tests-0001" },
      },
    );
    expect(disabled.status).toBe(200);
    expect((disabled.body.endpoint as Record<string, unknown>).enabled).toBe(
      false,
    );

    const enabled = await requestJson(
      `${address.url}/webhooks/endpoints/orders/enable`,
      {
        method: "POST",
        headers: { authorization: "Bearer admin-token-for-api-cli-tests-0001" },
      },
    );
    expect(enabled.status).toBe(200);
    expect((enabled.body.endpoint as Record<string, unknown>).enabled).toBe(
      true,
    );

    // Rotate secret (returns new plaintext secret once)
    const rotated = await requestJson(
      `${address.url}/webhooks/endpoints/orders/rotate`,
      {
        method: "POST",
        headers: { authorization: "Bearer admin-token-for-api-cli-tests-0001" },
      },
    );
    expect(rotated.status).toBe(200);
    const rotatedSecret = (rotated.body.endpoint as Record<string, unknown>)
      .secret as string;
    expect(rotatedSecret).toMatch(/^whsec_[0-9a-f]{64}$/);
    expect(rotatedSecret).not.toBe(initialSecret);

    // Test endpoint (signed with rotated secret)
    const tested = await requestJson(
      `${address.url}/webhooks/endpoints/orders/test`,
      {
        method: "POST",
        headers: { authorization: "Bearer admin-token-for-api-cli-tests-0001" },
      },
    );
    expect(tested.status).toBe(200);
    expect(tested.body.result).toMatchObject({
      endpointId: "orders",
      ok: true,
      responseStatus: 202,
    });
    expect(receivedTestCalls).toHaveLength(1);
    expect(
      verifyWebhookSignature({
        secret: rotatedSecret,
        header: receivedTestCalls[0]?.signature,
        body: receivedTestCalls[0]?.body ?? "",
      }),
    ).toBe(true);

    // Failed deliveries & redelivery (single and all for endpoint)
    await deliveryStore.create(failedDelivery("del_1", "orders"));
    await deliveryStore.create(failedDelivery("del_2", "orders"));
    await deliveryStore.create(failedDelivery("del_3", "other"));

    const failedList = await requestJson(
      `${address.url}/webhooks/deliveries/failed?endpointId=orders&limit=1`,
      {
        headers: { authorization: "Bearer admin-token-for-api-cli-tests-0001" },
      },
    );
    expect(failedList.status).toBe(200);
    expect(failedList.body.deliveries).toHaveLength(1);

    const redeliverOne = await requestJson(
      `${address.url}/webhooks/deliveries/del_1/redeliver`,
      {
        method: "POST",
        headers: { authorization: "Bearer admin-token-for-api-cli-tests-0001" },
      },
    );
    expect(redeliverOne.status).toBe(200);
    expect((redeliverOne.body.delivery as WebhookDelivery).status).toBe(
      "pending",
    );

    const redeliverAll = await requestJson(
      `${address.url}/webhooks/endpoints/orders/redeliver`,
      {
        method: "POST",
        headers: { authorization: "Bearer admin-token-for-api-cli-tests-0001" },
      },
    );
    expect(redeliverAll.status).toBe(200);
    expect(redeliverAll.body.deliveries).toHaveLength(1);

    // Delete endpoint
    const deleted = await requestJson(
      `${address.url}/webhooks/endpoints/orders`,
      {
        method: "DELETE",
        headers: { authorization: "Bearer admin-token-for-api-cli-tests-0001" },
      },
    );
    expect(deleted.status).toBe(200);
    expect(deleted.body).toEqual({ deleted: true, id: "orders" });

    // Audit entries emitted for every mutation and NEVER contain secrets
    const actions = audits.map((entry) => entry.action);
    expect(actions).toEqual([
      "webhook.endpoint.created",
      "webhook.endpoint.updated",
      "webhook.endpoint.disabled",
      "webhook.endpoint.enabled",
      "webhook.endpoint.rotated",
      "webhook.endpoint.tested",
      "webhook.delivery.redelivered",
      "webhook.deliveries.redelivered",
      "webhook.endpoint.deleted",
    ]);
    const serializedAudits = JSON.stringify(audits);
    const serializedLogs = JSON.stringify(logger.snapshot());
    expect(serializedAudits).not.toContain(initialSecret);
    expect(serializedAudits).not.toContain(rotatedSecret);
    expect(serializedLogs).not.toContain(initialSecret);
    expect(serializedLogs).not.toContain(rotatedSecret);
  });

  it("rejects unsafe destination URLs and enforces key scopes", async () => {
    const apiKeys = new MemoryApiKeyStore();
    const reader = await createApiKey(apiKeys, {
      owner: "reader",
      scopes: [PARABOLA_READ_SCOPE],
    });
    const writer = await createApiKey(apiKeys, {
      owner: "writer",
      scopes: [PARABOLA_OPERATE_SCOPE],
    });
    const api = createApiServer({
      store: new MemoryTransferStore(),
      cursorStore: new MemoryIndexerCursorStore(),
      webhookEndpointStore: new MemoryWebhookEndpointStore(),
      webhookDeliveryStore: new MemoryWebhookDeliveryStore(),
      apiKeys,
      host: "127.0.0.1",
      port: 0,
    });
    servers.push(api);
    const address = await api.listen();

    // Unauthenticated -> 401
    const unauth = await requestJson(`${address.url}/webhooks/endpoints`);
    expect(unauth.status).toBe(401);

    // Read-only key may list endpoints but not write them -> 403
    const reads = await requestJson(`${address.url}/webhooks/endpoints`, {
      headers: { authorization: `Bearer ${reader.key}` },
    });
    expect(reads.status).toBe(200);

    const forbiddenWrite = await requestJson(
      `${address.url}/webhooks/endpoints`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${reader.key}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ id: "a", url: "https://example.com/a" }),
      },
    );
    expect(forbiddenWrite.status).toBe(403);

    // Unsafe URLs -> 400
    for (const unsafeUrl of [
      "http://127.0.0.1/hook",
      "http://localhost:8080/hook",
      "http://169.254.169.254/latest/meta-data/",
      "https://user:pass@example.com/hook",
      "ftp://example.com/hook",
    ]) {
      const res = await requestJson(`${address.url}/webhooks/endpoints`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${writer.key}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ id: "unsafe", url: unsafeUrl }),
      });
      expect(res.status).toBe(400);
    }
  });
});

describe("parabola webhooks CLI", () => {
  let endpointsDir: string;
  let deliveriesDir: string;

  beforeEach(async () => {
    endpointsDir = await mkdtemp(join(tmpdir(), "parabola-wh-ep-"));
    deliveriesDir = await mkdtemp(join(tmpdir(), "parabola-wh-del-"));
  });

  afterEach(async () => {
    await rm(endpointsDir, { recursive: true, force: true });
    await rm(deliveriesDir, { recursive: true, force: true });
  });

  function capture(fetchOverride?: WebhookFetch): {
    io: CliIo;
    stdout: string[];
    stderr: string[];
  } {
    const stdout: string[] = [];
    const stderr: string[] = [];
    return {
      io: {
        stdout: {
          write(chunk: string) {
            stdout.push(String(chunk));
            return true;
          },
        },
        stderr: {
          write(chunk: string) {
            stderr.push(String(chunk));
            return true;
          },
        },
        fetch: fetchOverride,
      },
      stdout,
      stderr,
    };
  }

  it("supports add, list, rotate, test, failed, redeliver, and remove", async () => {
    // add
    const addOut = capture();
    expect(
      await main(
        [
          "webhooks",
          "add",
          "--endpoints-dir",
          endpointsDir,
          "--id",
          "orders",
          "--url",
          "https://example.com/hooks",
          "--events",
          "transfer.minted,transfer.failed",
          "--json",
        ],
        addOut.io,
      ),
    ).toBe(0);
    const added = JSON.parse(addOut.stdout.join("")) as {
      id: string;
      secret: string;
    };
    expect(added.id).toBe("orders");
    expect(added.secret).toMatch(/^whsec_/);

    // list masks secret
    const listOut = capture();
    expect(
      await main(
        ["webhooks", "list", "--endpoints-dir", endpointsDir, "--json"],
        listOut.io,
      ),
    ).toBe(0);
    expect(listOut.stdout.join("")).not.toContain(added.secret);
    const listed = JSON.parse(listOut.stdout.join("")) as Array<{
      id: string;
      secret: string;
    }>;
    expect(listed[0]?.secret).toBe(MASKED_WEBHOOK_SECRET);

    // rotate returns new secret
    const rotateOut = capture();
    expect(
      await main(
        [
          "webhooks",
          "rotate",
          "--endpoints-dir",
          endpointsDir,
          "--id",
          "orders",
          "--json",
        ],
        rotateOut.io,
      ),
    ).toBe(0);
    const rotated = JSON.parse(rotateOut.stdout.join("")) as {
      secret: string;
    };
    expect(rotated.secret).not.toBe(added.secret);

    // test sends signed event
    const testOut = capture(async (_url, req) => {
      expect(
        verifyWebhookSignature({
          secret: rotated.secret,
          header: req.headers["x-parabola-signature"],
          body: req.body,
        }),
      ).toBe(true);
      return { status: 200, ok: true, headers: { get: () => null } };
    });
    expect(
      await main(
        [
          "webhooks",
          "test",
          "--endpoints-dir",
          endpointsDir,
          "--id",
          "orders",
          "--json",
        ],
        testOut.io,
      ),
    ).toBe(0);
    const testResult = JSON.parse(testOut.stdout.join("")) as {
      ok: boolean;
      responseStatus: number;
    };
    expect(testResult).toMatchObject({ ok: true, responseStatus: 200 });

    // failed & redeliver
    const deliveryStore = new FileWebhookDeliveryStore(deliveriesDir);
    await deliveryStore.create(failedDelivery("del_cli_1", "orders"));

    const failedOut = capture();
    expect(
      await main(
        [
          "webhooks",
          "failed",
          "--endpoints-dir",
          endpointsDir,
          "--deliveries-dir",
          deliveriesDir,
          "--endpoint-id",
          "orders",
          "--json",
        ],
        failedOut.io,
      ),
    ).toBe(0);
    expect(JSON.parse(failedOut.stdout.join(""))).toHaveLength(1);

    const redeliverOut = capture();
    expect(
      await main(
        [
          "webhooks",
          "redeliver",
          "--endpoints-dir",
          endpointsDir,
          "--deliveries-dir",
          deliveriesDir,
          "--endpoint-id",
          "orders",
          "--json",
        ],
        redeliverOut.io,
      ),
    ).toBe(0);
    expect(JSON.parse(redeliverOut.stdout.join(""))).toHaveLength(1);

    // remove
    const removeOut = capture();
    expect(
      await main(
        [
          "webhooks",
          "remove",
          "--endpoints-dir",
          endpointsDir,
          "--id",
          "orders",
        ],
        removeOut.io,
      ),
    ).toBe(0);
    expect(removeOut.stdout.join("")).toContain(
      "Removed webhook endpoint orders",
    );
  });

  it("rejects unsafe URLs and invalid arguments in CLI", async () => {
    const out = capture();
    expect(
      await main(
        [
          "webhooks",
          "add",
          "--endpoints-dir",
          endpointsDir,
          "--id",
          "bad",
          "--url",
          "http://127.0.0.1/hook",
        ],
        out.io,
      ),
    ).toBe(1);
    expect(out.stderr.join("")).toContain("private or loopback");

    const missingSub = capture();
    expect(await main(["webhooks"], missingSub.io)).toBe(1);
    expect(missingSub.stderr.join("")).toContain("Missing webhooks subcommand");

    const unknownSub = capture();
    expect(await main(["webhooks", "bogus"], unknownSub.io)).toBe(1);
    expect(unknownSub.stderr.join("")).toContain("Unknown webhooks subcommand");

    const extraPos = capture();
    expect(await main(["webhooks", "list", "extra"], extraPos.io)).toBe(1);
    expect(extraPos.stderr.join("")).toContain("Unexpected argument");

    const badRedeliver = capture();
    expect(await main(["webhooks", "redeliver"], badRedeliver.io)).toBe(1);
    expect(badRedeliver.stderr.join("")).toContain("Provide exactly one");
  });

  it("formats human-readable output for webhook CLI commands", async () => {
    const emptyList = capture();
    expect(
      await main(
        ["webhooks", "list", "--endpoints-dir", endpointsDir],
        emptyList.io,
      ),
    ).toBe(0);
    expect(emptyList.stdout.join("")).toContain("No webhook endpoints.");

    const emptyFailed = capture();
    expect(
      await main(
        [
          "webhooks",
          "failed",
          "--endpoints-dir",
          endpointsDir,
          "--deliveries-dir",
          deliveriesDir,
        ],
        emptyFailed.io,
      ),
    ).toBe(0);
    expect(emptyFailed.stdout.join("")).toContain(
      "No failed webhook deliveries.",
    );

    const addOut = capture();
    expect(
      await main(
        [
          "webhooks",
          "add",
          "--endpoints-dir",
          endpointsDir,
          "--id",
          "human",
          "--url",
          "https://example.com/human",
        ],
        addOut.io,
      ),
    ).toBe(0);
    expect(addOut.stdout.join("")).toContain("Added webhook endpoint human");

    const listOut = capture();
    expect(
      await main(
        ["webhooks", "list", "--endpoints-dir", endpointsDir],
        listOut.io,
      ),
    ).toBe(0);
    expect(listOut.stdout.join("")).toContain("ID\tURL\tENABLED\tEVENTS");

    const rotateOut = capture();
    expect(
      await main(
        [
          "webhooks",
          "rotate",
          "--endpoints-dir",
          endpointsDir,
          "--id",
          "human",
        ],
        rotateOut.io,
      ),
    ).toBe(0);
    expect(rotateOut.stdout.join("")).toContain("Rotated secret");

    const testFail = capture(async () => ({
      status: 500,
      ok: false,
      headers: { get: () => null },
    }));
    expect(
      await main(
        ["webhooks", "test", "--endpoints-dir", endpointsDir, "--id", "human"],
        testFail.io,
      ),
    ).toBe(1);
    expect(testFail.stdout.join("")).toContain("human: failed (HTTP 500");

    const deliveryStore = new FileWebhookDeliveryStore(deliveriesDir);
    await deliveryStore.create(failedDelivery("del_h_1", "human"));
    const failedOut = capture();
    expect(
      await main(
        [
          "webhooks",
          "failed",
          "--endpoints-dir",
          endpointsDir,
          "--deliveries-dir",
          deliveriesDir,
        ],
        failedOut.io,
      ),
    ).toBe(0);
    expect(failedOut.stdout.join("")).toContain("del_h_1");

    const redeliverOne = capture();
    expect(
      await main(
        [
          "webhooks",
          "redeliver",
          "--endpoints-dir",
          endpointsDir,
          "--deliveries-dir",
          deliveriesDir,
          "--delivery-id",
          "del_h_1",
        ],
        redeliverOne.io,
      ),
    ).toBe(0);
    expect(redeliverOne.stdout.join("")).toContain("Requeued delivery del_h_1");
  });
});

describe("webhook validation and test event edge cases", () => {
  it("validates IPv4, IPv6, and allowUnsafeUrls", () => {
    for (const unsafe of [
      "http://10.0.0.1/hook",
      "http://172.16.0.1/hook",
      "http://192.168.1.1/hook",
      "http://100.64.0.1/hook",
      "http://0.0.0.0/hook",
      "http://[::1]/hook",
      "http://[fc00::1]/hook",
      "http://[fe80::1]/hook",
      "http://[::ffff:127.0.0.1]/hook",
      "http://service.internal/hook",
    ]) {
      expect(() =>
        assertWebhookEndpoint({ id: "ep", url: unsafe, secret: "s" }),
      ).toThrow(/private or loopback/);
    }

    expect(() =>
      assertWebhookEndpoint(
        { id: "ep", url: "http://127.0.0.1/hook", secret: "s" },
        { allowUnsafeUrls: true },
      ),
    ).not.toThrow();

    expect(() =>
      assertWebhookEndpoint({
        id: "ep",
        url: "https://93.184.216.34/hook",
        secret: "s",
      }),
    ).not.toThrow();

    expect(() =>
      assertWebhookEndpoint({
        id: "ep",
        url: "https://[2606:2800:220:1:248:1893:25c8:1946]/hook",
        secret: "s",
      }),
    ).not.toThrow();
  });

  it("handles non-ok responses, network errors, and invalid timeouts in sendWebhookTestEvent", async () => {
    const ep = { id: "ep", url: "https://example.com/hook", secret: "sec" };

    const nonOk = await sendWebhookTestEvent(ep, {
      http: async () => ({
        status: 503,
        ok: false,
        headers: { get: () => null },
      }),
    });
    expect(nonOk).toMatchObject({
      ok: false,
      responseStatus: 503,
      error: "HTTP 503",
    });

    const netErr = await sendWebhookTestEvent(ep, {
      http: async () => {
        throw new Error("connection refused");
      },
    });
    expect(netErr).toMatchObject({
      ok: false,
      error: "connection refused",
    });

    await expect(sendWebhookTestEvent(ep, { timeoutMs: 0 })).rejects.toThrow(
      RangeError,
    );
  });

  it("returns 501 when webhook stores are not configured and handles API error codes", async () => {
    const api = createApiServer({
      store: new MemoryTransferStore(),
      cursorStore: new MemoryIndexerCursorStore(),
      host: "127.0.0.1",
      port: 0,
    });
    servers.push(api);
    const address = await api.listen();

    const notConfigured = await requestJson(
      `${address.url}/webhooks/endpoints`,
    );
    expect(notConfigured.status).toBe(501);

    const notConfiguredFailed = await requestJson(
      `${address.url}/webhooks/deliveries/failed`,
    );
    expect(notConfiguredFailed.status).toBe(501);

    const badMethod = await requestJson(`${address.url}/openapi.json`, {
      method: "POST",
    });
    expect(badMethod.status).toBe(405);
  });
});
