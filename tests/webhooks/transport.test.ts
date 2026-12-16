import { describe, expect, it } from "vitest";
import type {
  WebhookEndpoint,
  WebhookEvent,
  WebhookHttpResponse,
  WebhookTransport,
  WebhookTransportRequest,
  WebhookTransportResult,
} from "../../src/webhooks/contracts.js";
import {
  WebhookDispatcher,
  webhookDeliveryId,
} from "../../src/webhooks/dispatcher.js";
import { WebhookEndpointManager } from "../../src/webhooks/endpoint-manager.js";
import { MemoryWebhookEndpointStore } from "../../src/webhooks/endpoint-memory-store.js";
import {
  assertWebhookEndpoint,
  assertWebhookEndpoints,
} from "../../src/webhooks/endpoint-validation.js";
import { WebhookConfigurationError } from "../../src/webhooks/errors.js";
import {
  DEFAULT_WEBHOOK_TRANSPORT,
  defaultWebhookTransports,
  HttpWebhookTransport,
} from "../../src/webhooks/http-transport.js";
import { MemoryWebhookDeliveryStore } from "../../src/webhooks/memory-store.js";
import { verifyWebhookSignature } from "../../src/webhooks/signature.js";

const NOW = 1_700_000_000_000;
const SECRET = "whsec_transport_test";

function queueEndpoint(
  overrides: Partial<WebhookEndpoint> = {},
): WebhookEndpoint {
  return {
    id: "queue_orders",
    url: "queue://orders",
    secret: SECRET,
    transport: "queue",
    ...overrides,
  };
}

function sampleEvent(overrides: Partial<WebhookEvent> = {}): WebhookEvent {
  return {
    id: "evt_transport_1",
    type: "transfer.minted",
    createdAt: NOW,
    data: { idempotencyKey: "order-42", amount: 500n },
    ...overrides,
  };
}

class FakeQueueTransport implements WebhookTransport {
  readonly name = "queue";
  readonly requests: WebhookTransportRequest[] = [];
  private readonly outcomes: Array<WebhookTransportResult | Error>;

  constructor(...outcomes: Array<WebhookTransportResult | Error>) {
    this.outcomes = [...outcomes];
  }

  validateDestination(destination: string, endpointId?: string): void {
    if (!destination.startsWith("queue://") || destination === "queue://") {
      throw new WebhookConfigurationError(
        "Queue destination must start with queue://<topic>",
        endpointId,
      );
    }
  }

  async deliver(
    request: WebhookTransportRequest,
  ): Promise<WebhookTransportResult> {
    this.requests.push(request);
    const next = this.outcomes.shift();
    if (!next) {
      throw new Error("No fake transport outcome configured");
    }
    if (next instanceof Error) {
      throw next;
    }
    return next;
  }
}

describe("webhook transport contract", () => {
  it("handles delivered, retryable_failure, rate_limited, and terminal_failure outcomes", async () => {
    const store = new MemoryWebhookDeliveryStore();
    const transport = new FakeQueueTransport(
      { outcome: "retryable_failure", error: "broker unavailable" },
      { outcome: "rate_limited", retryDelayMs: 2_500, error: "quota exceeded" },
      { outcome: "delivered" },
      { outcome: "terminal_failure", error: "topic deleted" },
    );
    const dispatcher = new WebhookDispatcher({
      endpoints: [queueEndpoint()],
      store,
      transports: { queue: transport },
      now: () => NOW,
      baseDelayMs: 100,
      maxDelayMs: 10_000,
    });

    await dispatcher.enqueue(sampleEvent({ id: "evt_1" }));

    const attempt1 = await dispatcher.dispatchDue(NOW);
    expect(attempt1.deliveries[0]).toMatchObject({
      status: "pending",
      attempts: 1,
      error: "broker unavailable",
    });
    expect(
      (await store.get(webhookDeliveryId("evt_1", "queue_orders")))
        ?.nextAttemptAt,
    ).toBe(NOW + 100);

    const attempt2 = await dispatcher.dispatchDue(NOW + 100);
    expect(attempt2.deliveries[0]).toMatchObject({
      status: "pending",
      attempts: 2,
      error: "quota exceeded",
    });
    expect(
      (await store.get(webhookDeliveryId("evt_1", "queue_orders")))
        ?.nextAttemptAt,
    ).toBe(NOW + 2_500);

    const attempt3 = await dispatcher.dispatchDue(NOW + 2_500);
    expect(attempt3.deliveries[0]).toMatchObject({
      status: "delivered",
      attempts: 3,
    });
    const deliveredRecord = await store.get(
      webhookDeliveryId("evt_1", "queue_orders"),
    );
    expect(deliveredRecord?.status).toBe("delivered");
    expect(deliveredRecord?.deliveredAt).toBe(NOW);
    expect(deliveredRecord?.lastError).toBeUndefined();
    expect(
      verifyWebhookSignature({
        secret: SECRET,
        header: transport.requests[2]?.headers["x-parabola-signature"],
        body: transport.requests[2]?.body ?? "",
        now: 1_700_000_000,
      }),
    ).toBe(true);

    await dispatcher.enqueue(sampleEvent({ id: "evt_2" }));
    const terminal = await dispatcher.dispatchDue(NOW);
    expect(terminal.deliveries[0]).toMatchObject({
      status: "failed",
      attempts: 1,
      error: "topic deleted",
    });
    expect((await dispatcher.listFailed()).map((item) => item.eventId)).toEqual(
      ["evt_2"],
    );
  });

  it("handles default error messages, attempt exhaustion, and thrown transport errors", async () => {
    const store = new MemoryWebhookDeliveryStore();
    const transport = new FakeQueueTransport(
      { outcome: "rate_limited" },
      new Error("connection reset"),
    );
    const dispatcher = new WebhookDispatcher({
      endpoints: [queueEndpoint()],
      store,
      transports: { queue: transport },
      now: () => NOW,
      maxAttempts: 2,
      baseDelayMs: 100,
      maxDelayMs: 1_000,
    });

    await dispatcher.enqueue(sampleEvent());
    const first = await dispatcher.dispatchDue(NOW);
    expect(first.deliveries[0]).toMatchObject({
      status: "pending",
      attempts: 1,
      error: "Webhook delivery rate limited",
    });

    const second = await dispatcher.dispatchDue(NOW + 100);
    expect(second.deliveries[0]).toMatchObject({
      status: "failed",
      attempts: 2,
      error: "connection reset",
    });
  });

  it("validates destinations through each transport in dispatcher and endpoint manager", async () => {
    const queue = new FakeQueueTransport({ outcome: "delivered" });
    const minimalTransport: WebhookTransport = {
      name: "stream",
      deliver: async () => ({ outcome: "delivered" }),
    };
    const transports = {
      ...defaultWebhookTransports(),
      queue,
      stream: minimalTransport,
    };

    expect(() =>
      assertWebhookEndpoint(queueEndpoint({ url: "https://wrong.scheme" }), {
        transports,
      }),
    ).toThrow("Queue destination must start with queue://<topic>");

    expect(() =>
      assertWebhookEndpoint(
        queueEndpoint({ transport: "unknown", url: "unknown://x" }),
        { transports },
      ),
    ).toThrow(/not registered/);

    expect(() =>
      assertWebhookEndpoint(queueEndpoint({ transport: "   " }), {
        transports,
      }),
    ).toThrow(/transport must not be empty/);

    expect(() =>
      assertWebhookEndpoint(
        queueEndpoint({ transport: "stream", url: "   " }),
        { transports },
      ),
    ).toThrow(/url must not be empty/);

    expect(() =>
      assertWebhookEndpoint(queueEndpoint({ transport: "custom", url: "  " })),
    ).toThrow(/url must not be empty/);

    expect(() =>
      assertWebhookEndpoints([queueEndpoint()], { transports }),
    ).not.toThrow();

    const manager = new WebhookEndpointManager(
      new MemoryWebhookEndpointStore(),
      { transports },
    );
    await manager.create(queueEndpoint());
    expect((await manager.get("queue_orders"))?.transport).toBe("queue");
    await expect(
      manager.create(queueEndpoint({ id: "bad", url: "queue://" })),
    ).rejects.toThrow(WebhookConfigurationError);

    expect(
      () =>
        new WebhookDispatcher({
          endpoints: [queueEndpoint()],
          store: new MemoryWebhookDeliveryStore(),
          transports: { "": queue },
        }),
    ).toThrow(WebhookConfigurationError);

    expect(
      () =>
        new WebhookEndpointManager(new MemoryWebhookEndpointStore(), {
          transports: { "": queue },
        }),
    ).toThrow(WebhookConfigurationError);
  });

  it("treats http as registered by default when a manager or validator registry only specifies custom transports", async () => {
    const queue = new FakeQueueTransport({ outcome: "delivered" });
    const manager = new WebhookEndpointManager(
      new MemoryWebhookEndpointStore(),
      { transports: { queue } },
    );

    const defaultHttpEndpoint: WebhookEndpoint = {
      id: "http_default",
      url: "https://example.com/webhooks/default",
      secret: SECRET,
    };
    const explicitHttpEndpoint: WebhookEndpoint = {
      id: "http_explicit",
      url: "https://example.com/webhooks/explicit",
      secret: SECRET,
      transport: "http",
    };

    await expect(manager.create(defaultHttpEndpoint)).resolves.toEqual(
      defaultHttpEndpoint,
    );
    await expect(manager.create(explicitHttpEndpoint)).resolves.toEqual(
      explicitHttpEndpoint,
    );
    await expect(manager.create(queueEndpoint())).resolves.toEqual(
      queueEndpoint(),
    );
    await expect(
      manager.create({
        id: "http_bad_scheme",
        url: "ftp://example.com/hook",
        secret: SECRET,
      }),
    ).rejects.toThrow(/http or https/);

    expect(() =>
      assertWebhookEndpoint(defaultHttpEndpoint, { transports: { queue } }),
    ).not.toThrow();
  });

  it("classifies HTTP statuses and Retry-After dates in HttpWebhookTransport", async () => {
    expect(DEFAULT_WEBHOOK_TRANSPORT).toBe("http");
    expect(() => new HttpWebhookTransport({ timeoutMs: 0 })).toThrow(
      RangeError,
    );

    const retryDate = new Date(NOW + 4_000).toUTCString();
    const responses: Array<WebhookHttpResponse | string> = [
      {
        status: 429,
        ok: false,
        headers: {
          get: (name) =>
            name.toLowerCase() === "retry-after" ? retryDate : null,
        },
      },
      {
        status: 408,
        ok: false,
        headers: {
          get: (name) =>
            name.toLowerCase() === "retry-after" ? "not-a-date" : null,
        },
      },
      "non-error rejection",
    ];

    const httpTransport = new HttpWebhookTransport({
      now: () => NOW,
      http: async () => {
        const next = responses.shift();
        if (typeof next === "string" || !next) {
          throw next ?? "empty";
        }
        return next;
      },
    });

    const dummyDelivery = {
      id: "1:e:ep",
      eventId: "e",
      endpointId: "ep",
      url: "https://example.com/hook",
      status: "delivering" as const,
      attempts: 1,
      maxAttempts: 3,
      nextAttemptAt: NOW,
      createdAt: NOW,
      updatedAt: NOW,
      event: sampleEvent(),
    };
    const req: WebhookTransportRequest = {
      endpoint: {
        id: "ep",
        url: "https://example.com/hook",
        secret: SECRET,
      },
      delivery: dummyDelivery,
      attempt: 1,
      timestamp: 1_700_000_000,
      signature: "t=1700000000,v1=deadbeef",
      headers: {},
      body: "{}",
    };

    const rateLimited = await httpTransport.deliver(req);
    expect(rateLimited).toEqual({
      outcome: "rate_limited",
      responseStatus: 429,
      error: "HTTP 429",
      retryDelayMs: 4_000,
    });

    const timeoutStatus = await httpTransport.deliver(req);
    expect(timeoutStatus).toEqual({
      outcome: "retryable_failure",
      responseStatus: 408,
      error: "HTTP 408",
      retryDelayMs: undefined,
    });

    const thrownString = await httpTransport.deliver(req);
    expect(thrownString).toEqual({
      outcome: "retryable_failure",
      error: "non-error rejection",
    });
  });
});
