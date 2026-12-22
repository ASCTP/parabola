import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createApiServer } from "../../src/api.js";
import { main } from "../../src/cli.js";
import { MemoryTransferStore } from "../../src/execution/memory-store.js";
import { MemoryIndexerCursorStore } from "../../src/indexer/cursor.js";
import { MemoryMetrics } from "../../src/observability.js";
import {
  appendAttemptLog,
  migrateWebhookDelivery,
  migrateWebhookDeliveryStore,
  sanitizeAttemptText,
} from "../../src/webhooks/attempt-history.js";
import type {
  WebhookDelivery,
  WebhookDeliveryStore,
  WebhookEndpoint,
  WebhookEvent,
  WebhookFetch,
  WebhookHttpResponse,
} from "../../src/webhooks/contracts.js";
import {
  WebhookDispatcher,
  webhookDeliveryId,
} from "../../src/webhooks/dispatcher.js";
import { FileWebhookDeliveryStore } from "../../src/webhooks/file-store.js";
import { MemoryWebhookDeliveryStore } from "../../src/webhooks/memory-store.js";

const NOW = 1_700_000_000_000;
const SECRET = "whsec_super_secret_key_12345";

function makeEndpoint(
  overrides: Partial<WebhookEndpoint> = {},
): WebhookEndpoint {
  return {
    id: "endpoint_1",
    url: "https://example.com/hooks",
    secret: SECRET,
    ...overrides,
  };
}

function makeEvent(overrides: Partial<WebhookEvent> = {}): WebhookEvent {
  return {
    id: "evt_1",
    type: "transfer.minted",
    createdAt: NOW,
    data: { idempotencyKey: "order-1" },
    ...overrides,
  };
}

function makeResponse(
  status: number,
  body?: string,
  headers: Record<string, string> = {},
): WebhookHttpResponse {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get: (name) => headers[name.toLowerCase()] ?? null,
    },
    ...(body !== undefined ? { text: async () => body } : {}),
  };
}

function legacyDelivery(
  id: string,
  overrides: Partial<WebhookDelivery> = {},
): WebhookDelivery {
  return {
    id,
    eventId: `evt_${id}`,
    endpointId: "endpoint_1",
    url: "https://example.com/hooks",
    status: "pending",
    attempts: 0,
    maxAttempts: 5,
    nextAttemptAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
    event: {
      id: `evt_${id}`,
      type: "transfer.minted",
      createdAt: NOW,
      data: { idempotencyKey: id },
    },
    ...overrides,
  };
}

describe("sanitizeAttemptText", () => {
  it("redacts secrets, signatures, tokens, and strips control characters", () => {
    const raw =
      "\u001b[31mFailed\u001b[0m\u0000 Authorization: Bearer eyJhbGciOi.secret.token " +
      "x-parabola-signature: t=1700000000,v1=0123456789abcdef0123456789abcdef " +
      `whsec_abcd1234 api_key=my_api_secret_999 ${SECRET}`;

    const sanitized = sanitizeAttemptText(raw, 1_024, [SECRET]);

    expect(sanitized).not.toContain("\u001b");
    expect(sanitized).not.toContain("\u0000");
    expect(sanitized).not.toContain("eyJhbGciOi");
    expect(sanitized).not.toContain("0123456789abcdef");
    expect(sanitized).not.toContain("whsec_abcd1234");
    expect(sanitized).not.toContain("my_api_secret_999");
    expect(sanitized).not.toContain(SECRET);
    expect(sanitized).toContain("[REDACTED]");
  });

  it("truncates long text to maxChars", () => {
    const text = "x".repeat(500);
    const truncated = sanitizeAttemptText(text, 64);

    expect(truncated.length).toBe(64);
    expect(truncated.endsWith("...[truncated]")).toBe(true);

    const tiny = sanitizeAttemptText("abcdef", 4);
    expect(tiny).toBe("abcd");
  });

  it("rejects non-positive maxChars and maxEntries", () => {
    expect(() => sanitizeAttemptText("ok", 0)).toThrow(RangeError);
    expect(() => sanitizeAttemptText("ok", -5)).toThrow(RangeError);
    expect(() =>
      appendAttemptLog(
        [],
        {
          attempt: 1,
          startedAt: NOW,
          finishedAt: NOW,
          durationMs: 0,
          outcome: "delivered",
        },
        0,
      ),
    ).toThrow(RangeError);
  });
});

describe("WebhookDispatcher attempt history and latency metrics", () => {
  it("records every attempt with bounded history, dropping oldest attempts", async () => {
    let clock = NOW;
    const store = new MemoryWebhookDeliveryStore();
    const metrics = new MemoryMetrics();
    const responses = [
      makeResponse(500, "first failure"),
      makeResponse(502, "second failure"),
      makeResponse(503, "third failure"),
      makeResponse(200, "accepted"),
    ];
    const http: WebhookFetch = async () => {
      clock += 25;
      return responses.shift() as WebhookHttpResponse;
    };

    const dispatcher = new WebhookDispatcher({
      endpoints: [makeEndpoint()],
      store,
      http,
      metrics,
      now: () => clock,
      maxAttempts: 5,
      baseDelayMs: 100,
      maxDelayMs: 1_000,
      maxAttemptLogEntries: 3,
    });

    const [created] = await dispatcher.enqueue(makeEvent());
    expect(created?.attemptLog).toEqual([]);

    for (let i = 0; i < 4; i += 1) {
      await dispatcher.dispatchDue(clock);
      clock += 2_000;
    }

    const stored = await store.get(created?.id as string);
    expect(stored?.status).toBe("delivered");
    expect(stored?.attempts).toBe(4);
    expect(stored?.attemptLog).toHaveLength(3);
    expect(stored?.attemptLog?.map((entry) => entry.attempt)).toEqual([
      2, 3, 4,
    ]);
    expect(stored?.attemptLog?.map((entry) => entry.outcome)).toEqual([
      "retry",
      "retry",
      "delivered",
    ]);
    expect(stored?.attemptLog?.map((entry) => entry.responseBody)).toEqual([
      "second failure",
      "third failure",
      "accepted",
    ]);
    expect(stored?.attemptLog?.[0]?.durationMs).toBe(25);

    const latencyMetrics = metrics
      .snapshot()
      .filter(
        (sample) => sample.name === "parabola_webhook_attempt_latency_ms",
      );
    expect(latencyMetrics).toHaveLength(4);
    expect(latencyMetrics[0]?.labels).toEqual({
      endpoint_id: "endpoint_1",
      outcome: "retry",
    });
    expect(latencyMetrics[3]?.labels).toEqual({
      endpoint_id: "endpoint_1",
      outcome: "delivered",
    });
  });

  it("truncates and sanitizes echoed signatures and secrets in response bodies and errors", async () => {
    let clock = NOW;
    const store = new MemoryWebhookDeliveryStore();
    let capturedSignature = "";

    const http: WebhookFetch = async (_url, request) => {
      capturedSignature = request.headers["x-parabola-signature"] ?? "";
      clock += 10;
      if (request.headers["x-parabola-attempt"] === "1") {
        return makeResponse(
          500,
          `echo sig=${capturedSignature} secret=${SECRET} ${"a".repeat(200)}`,
        );
      }
      throw new Error(`network failed with ${SECRET} and ${capturedSignature}`);
    };

    const dispatcher = new WebhookDispatcher({
      endpoints: [makeEndpoint()],
      store,
      http,
      now: () => clock,
      maxAttempts: 2,
      baseDelayMs: 100,
      maxDelayMs: 500,
      maxResponseBodyChars: 80,
    });

    const [created] = await dispatcher.enqueue(makeEvent());
    await dispatcher.dispatchDue(clock);
    clock += 1_000;
    await dispatcher.dispatchDue(clock);

    const stored = await store.get(created?.id as string);
    expect(stored?.status).toBe("failed");
    expect(stored?.attemptLog).toHaveLength(2);

    const serialized = JSON.stringify(stored?.attemptLog);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain(capturedSignature);
    expect(serialized).not.toContain("x-parabola-signature");

    const first = stored?.attemptLog?.[0];
    expect(first?.responseBody?.length).toBeLessThanOrEqual(80);
    expect(first?.responseBody?.endsWith("...[truncated]")).toBe(true);
    expect(first?.responseBody).toContain("[REDACTED]");

    const second = stored?.attemptLog?.[1];
    expect(second?.error).toContain("[REDACTED]");
    expect(second?.error).not.toContain(SECRET);
  });

  it("records an attempt when response.text() rejects and when endpoint is disabled", async () => {
    const store = new MemoryWebhookDeliveryStore();
    const http: WebhookFetch = async () => ({
      status: 502,
      ok: false,
      headers: { get: () => null },
      text: async () => {
        throw new Error("stream closed");
      },
    });

    const dispatcher = new WebhookDispatcher({
      endpoints: [makeEndpoint()],
      store,
      http,
      now: () => NOW,
      maxAttempts: 1,
    });

    const [created] = await dispatcher.enqueue(makeEvent());
    await dispatcher.dispatchDue(NOW);

    const stored = await store.get(created?.id as string);
    expect(stored?.attemptLog).toHaveLength(1);
    expect(stored?.attemptLog?.[0]?.responseBody).toBeUndefined();
    expect(stored?.attemptLog?.[0]?.responseStatus).toBe(502);

    const disabledStore = new MemoryWebhookDeliveryStore();
    await disabledStore.create(legacyDelivery("disabled_delivery"));
    const disabledDispatcher = new WebhookDispatcher({
      endpoints: [makeEndpoint({ enabled: false })],
      store: disabledStore,
      http,
      now: () => NOW,
    });
    await disabledDispatcher.dispatchDue(NOW);
    const disabledRecord = await disabledStore.get("disabled_delivery");
    expect(disabledRecord?.attemptLog).toHaveLength(1);
    expect(disabledRecord?.attemptLog?.[0]?.error).toBe(
      "Webhook endpoint is disabled",
    );
  });
});

describe("schema migration and shared store conformance for attemptLog", () => {
  it("migrates legacy deliveries idempotently", () => {
    const pendingLegacy = legacyDelivery("d_pending");
    const migratedPending = migrateWebhookDelivery(pendingLegacy);
    expect(migratedPending.attemptLog).toEqual([]);

    const failedLegacy = legacyDelivery("d_failed", {
      status: "failed",
      attempts: 3,
      responseStatus: 503,
      lastError: `HTTP 503 ${SECRET}`,
      updatedAt: NOW + 5_000,
    });
    const migratedFailed = migrateWebhookDelivery(failedLegacy);
    expect(migratedFailed.attemptLog).toHaveLength(1);
    expect(migratedFailed.attemptLog?.[0]).toEqual({
      attempt: 3,
      startedAt: NOW + 5_000,
      finishedAt: NOW + 5_000,
      durationMs: 0,
      outcome: "failed",
      responseStatus: 503,
      error: "HTTP 503 [REDACTED]",
    });

    const deliveredLegacy = legacyDelivery("d_delivered", {
      status: "delivered",
      attempts: 1,
      responseStatus: 200,
      updatedAt: NOW + 1_000,
    });
    expect(
      migrateWebhookDelivery(deliveredLegacy).attemptLog?.[0]?.outcome,
    ).toBe("delivered");

    const retryingLegacy = legacyDelivery("d_retry", {
      status: "pending",
      attempts: 1,
      lastError: "timeout",
      updatedAt: NOW + 2_000,
    });
    expect(
      migrateWebhookDelivery(retryingLegacy).attemptLog?.[0]?.outcome,
    ).toBe("retry");

    // Idempotent on already-migrated deliveries
    expect(migrateWebhookDelivery(migratedFailed)).toEqual(migratedFailed);
  });

  const storeFactories: Array<{
    name: string;
    create: () => Promise<{
      store: WebhookDeliveryStore;
      cleanup: () => Promise<void>;
    }>;
  }> = [
    {
      name: "MemoryWebhookDeliveryStore",
      create: async () => ({
        store: new MemoryWebhookDeliveryStore(),
        cleanup: async () => undefined,
      }),
    },
    {
      name: "FileWebhookDeliveryStore",
      create: async () => {
        const dir = await mkdtemp(join(tmpdir(), "parabola-wh-history-"));
        return {
          store: new FileWebhookDeliveryStore(dir),
          cleanup: () => rm(dir, { recursive: true, force: true }),
        };
      },
    },
  ];

  for (const factory of storeFactories) {
    it(`persists, clones, and migrates attemptLog in ${factory.name}`, async () => {
      const { store, cleanup } = await factory.create();
      try {
        const withLog = legacyDelivery("with_log", {
          status: "failed",
          attempts: 1,
          attemptLog: [
            {
              attempt: 1,
              startedAt: NOW,
              finishedAt: NOW + 15,
              durationMs: 15,
              outcome: "failed",
              responseStatus: 400,
              responseBody: "bad request",
              error: "HTTP 400",
            },
          ],
        });
        const withoutLog = legacyDelivery("without_log", {
          status: "failed",
          attempts: 2,
          responseStatus: 500,
          lastError: "HTTP 500",
        });

        await store.create(withLog);
        await store.create(withoutLog);

        const loaded = await store.get("with_log");
        expect(loaded?.attemptLog).toEqual(withLog.attemptLog);
        if (loaded?.attemptLog?.[0]) {
          loaded.attemptLog[0].responseBody = "mutated";
        }
        const reloaded = await store.get("with_log");
        expect(reloaded?.attemptLog?.[0]?.responseBody).toBe("bad request");

        const result = await migrateWebhookDeliveryStore(store);
        expect(result).toEqual({ scanned: 2, migrated: 1 });

        const migrated = await store.get("without_log");
        expect(migrated?.attemptLog).toHaveLength(1);
        expect(migrated?.attemptLog?.[0]?.responseStatus).toBe(500);

        const secondRun = await migrateWebhookDeliveryStore(store);
        expect(secondRun).toEqual({ scanned: 2, migrated: 0 });
      } finally {
        await cleanup();
      }
    });
  }
});

describe("API and CLI inspection of webhook attempt history", () => {
  it("exposes delivery history on GET /webhooks/deliveries and GET /webhooks/deliveries/:id", async () => {
    const webhookStore = new MemoryWebhookDeliveryStore();
    const deliveryId = webhookDeliveryId("evt_api_1", "endpoint_1");
    await webhookStore.create(
      legacyDelivery(deliveryId, {
        status: "failed",
        attempts: 2,
        responseStatus: 500,
        lastError: "HTTP 500",
        attemptLog: [
          {
            attempt: 1,
            startedAt: NOW,
            finishedAt: NOW + 12,
            durationMs: 12,
            outcome: "retry",
            responseStatus: 503,
            responseBody: "temporarily unavailable",
            error: "HTTP 503",
          },
          {
            attempt: 2,
            startedAt: NOW + 1_000,
            finishedAt: NOW + 1_020,
            durationMs: 20,
            outcome: "failed",
            responseStatus: 500,
            responseBody: "internal error",
            error: "HTTP 500",
          },
        ],
      }),
    );

    const api = createApiServer({
      store: new MemoryTransferStore(),
      cursorStore: new MemoryIndexerCursorStore(),
      webhookDeliveryStore: webhookStore,
      port: 0,
    });
    const address = await api.listen();

    try {
      const listRes = await fetch(
        `${address.url}/webhooks/deliveries?status=failed`,
      );
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as {
        deliveries: WebhookDelivery[];
      };
      expect(listBody.deliveries).toHaveLength(1);
      expect(listBody.deliveries[0]?.attemptLog).toHaveLength(2);

      const detailRes = await fetch(
        `${address.url}/webhooks/deliveries/${encodeURIComponent(deliveryId)}`,
      );
      expect(detailRes.status).toBe(200);
      const detailBody = (await detailRes.json()) as {
        delivery: WebhookDelivery;
      };
      expect(detailBody.delivery.id).toBe(deliveryId);
      expect(detailBody.delivery.attemptLog).toHaveLength(2);
      expect(detailBody.delivery.attemptLog?.[0]?.responseBody).toBe(
        "temporarily unavailable",
      );

      const missingRes = await fetch(
        `${address.url}/webhooks/deliveries/does-not-exist`,
      );
      expect(missingRes.status).toBe(404);

      const badMethod = await fetch(`${address.url}/webhooks/deliveries`, {
        method: "POST",
      });
      expect(badMethod.status).toBe(405);
    } finally {
      await api.close();
    }
  });

  it("prints attempt history with parabola webhooks failed --show", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parabola-cli-wh-"));
    try {
      const store = new FileWebhookDeliveryStore(dir);
      await store.create(
        legacyDelivery("del_cli_1", {
          status: "failed",
          attempts: 2,
          responseStatus: 500,
          lastError: "HTTP 500",
          attemptLog: [
            {
              attempt: 1,
              startedAt: NOW,
              finishedAt: NOW + 15,
              durationMs: 15,
              outcome: "retry",
              responseStatus: 503,
              responseBody: "try again later",
              error: "HTTP 503",
            },
            {
              attempt: 2,
              startedAt: NOW + 1_000,
              finishedAt: NOW + 1_030,
              durationMs: 30,
              outcome: "failed",
              responseStatus: 500,
              responseBody: "server crashed",
              error: "HTTP 500",
            },
          ],
        }),
      );

      const run = async (argv: string[]) => {
        let stdout = "";
        let stderr = "";
        const code = await main(argv, {
          stdout: {
            write(chunk: string) {
              stdout += chunk;
            },
          },
          stderr: {
            write(chunk: string) {
              stderr += chunk;
            },
          },
        });
        return { code, stdout, stderr };
      };

      const shown = await run([
        "webhooks",
        "failed",
        "--webhook-dir",
        dir,
        "--show",
      ]);
      expect(shown.code).toBe(0);
      expect(shown.stdout).toContain("del_cli_1");
      expect(shown.stdout).toContain("attempt #1");
      expect(shown.stdout).toContain("try again later");
      expect(shown.stdout).toContain("attempt #2");
      expect(shown.stdout).toContain("server crashed");

      const asJson = await run([
        "webhooks",
        "failed",
        "--webhook-dir",
        dir,
        "--json",
      ]);
      expect(asJson.code).toBe(0);
      const parsed = JSON.parse(asJson.stdout) as WebhookDelivery[];
      expect(parsed).toHaveLength(1);
      expect(parsed[0]?.attemptLog).toHaveLength(2);

      const badSub = await run(["webhooks", "unknown"]);
      expect(badSub.code).toBe(1);
      expect(badSub.stderr).toContain("Unknown webhooks subcommand");

      const missingSub = await run(["webhooks"]);
      expect(missingSub.code).toBe(1);
      expect(missingSub.stderr).toContain("Missing webhooks subcommand");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
