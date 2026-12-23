import { describe, expect, it } from "vitest";
import type {
  WebhookDelivery,
  WebhookEndpoint,
  WebhookEvent,
  WebhookTransportMessage,
} from "../../src/webhooks/contracts.js";
import { WebhookDispatcher } from "../../src/webhooks/dispatcher.js";
import { MemoryWebhookEndpointStore } from "../../src/webhooks/endpoint-memory-store.js";
import { WebhookEndpointManager } from "../../src/webhooks/endpoint-manager.js";
import { assertWebhookEndpoint } from "../../src/webhooks/endpoint-validation.js";
import { WebhookConfigurationError } from "../../src/webhooks/errors.js";
import { MemoryWebhookDeliveryStore } from "../../src/webhooks/memory-store.js";
import {
  assertPubSubTopicName,
  classifyPubSubError,
  type PubSubMessage,
  type PubSubPublisherLike,
  PubSubWebhookTransport,
  pubSubOrderingKey,
} from "../../src/webhooks/pubsub-transport.js";
import {
  signWebhookPayload,
  verifyWebhookSignature,
} from "../../src/webhooks/signature.js";

const NOW = 1_700_000_000_000;
const TIMESTAMP = Math.floor(NOW / 1_000);
const SECRET = "whsec_pubsub_test";
const TOPIC = "projects/parabola-prod/topics/settlements";

function endpoint(overrides: Partial<WebhookEndpoint> = {}): WebhookEndpoint {
  return {
    id: "pubsub_settlements",
    url: TOPIC,
    secret: SECRET,
    transport: "pubsub",
    ...overrides,
  };
}

function event(overrides: Partial<WebhookEvent> = {}): WebhookEvent {
  return {
    id: "evt_1",
    type: "transfer.minted",
    createdAt: NOW,
    data: { idempotencyKey: "order-1", phase: "minted" },
    ...overrides,
  };
}

function request(
  overrides: Partial<WebhookTransportMessage> = {},
  ev: WebhookEvent = event(),
): WebhookTransportMessage {
  const body = JSON.stringify(ev);
  const delivery: WebhookDelivery = {
    id: `5:${ev.id}:pubsub_settlements`,
    eventId: ev.id,
    endpointId: "pubsub_settlements",
    url: TOPIC,
    status: "delivering",
    attempts: 1,
    maxAttempts: 5,
    nextAttemptAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
    event: ev,
  };
  return {
    endpoint: endpoint(),
    delivery,
    timestamp: TIMESTAMP,
    signature: signWebhookPayload(SECRET, TIMESTAMP, body),
    headers: {},
    payload: body,
    ...overrides,
  };
}

interface PublishCall {
  topic: string;
  message: PubSubMessage;
}

function fakePublisher(...results: Array<string | Error>): {
  publisher: PubSubPublisherLike;
  calls: PublishCall[];
  resumed: Array<[string, string]>;
} {
  const calls: PublishCall[] = [];
  const resumed: Array<[string, string]> = [];
  const publisher: PubSubPublisherLike = {
    async publish(topic, message) {
      calls.push({ topic, message });
      const result = results.shift() ?? "msg-default";
      if (result instanceof Error) {
        throw result;
      }
      return result;
    },
    resumePublishing(topic, orderingKey) {
      resumed.push([topic, orderingKey]);
    },
  };
  return { publisher, calls, resumed };
}

function grpcError(code: number | string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

describe("Pub/Sub webhook transport", () => {
  it("publishes the event JSON with signed attributes", async () => {
    const { publisher, calls } = fakePublisher("msg-1");
    const transport = new PubSubWebhookTransport({
      publisher,
      keyId: "kid_2026_12",
    });
    const req = request();

    const result = await transport.send(req);

    expect(result).toEqual({
      ok: true,
      metadata: { topic: TOPIC, orderingKey: "order-1" },
    });
    expect(calls).toHaveLength(1);
    const [{ topic, message }] = calls as [PublishCall];
    expect(topic).toBe(TOPIC);
    expect(message.data.toString("utf8")).toBe(req.payload);
    expect(message.attributes).toEqual({
      "parabola-signature": req.signature,
      "parabola-timestamp": String(TIMESTAMP),
      "parabola-event-id": "evt_1",
      "parabola-event-type": "transfer.minted",
      "parabola-delivery-id": req.delivery.id,
      "parabola-attempt": "1",
      "parabola-key-id": "kid_2026_12",
    });
    expect(
      verifyWebhookSignature({
        secret: SECRET,
        header: message.attributes["parabola-signature"],
        body: message.data.toString("utf8"),
        now: TIMESTAMP,
      }),
    ).toBe(true);
  });

  it("prefers a key id supplied by the dispatcher and omits it when absent", async () => {
    const { publisher, calls } = fakePublisher();
    await new PubSubWebhookTransport({
      publisher,
      keyId: "kid_default",
    }).send(request({ keyId: "kid_rotated" }));
    await new PubSubWebhookTransport({ publisher }).send(request());

    expect(calls[0]?.message.attributes["parabola-key-id"]).toBe("kid_rotated");
    expect(calls[1]?.message.attributes).not.toHaveProperty("parabola-key-id");
  });

  it("uses the transfer key as the ordering key", async () => {
    const { publisher, calls } = fakePublisher();
    const transport = new PubSubWebhookTransport({ publisher });

    await transport.send(request({}, event({ id: "evt_a" })));
    await transport.send(
      request({}, event({ id: "evt_b", type: "transfer.updated" })),
    );
    await transport.send(
      request({}, event({ id: "evt_c", data: { idempotencyKey: "order-2" } })),
    );

    expect(calls.map((call) => call.message.orderingKey)).toEqual([
      "order-1",
      "order-1",
      "order-2",
    ]);
  });

  it("falls back to the event id when the event carries no transfer key", () => {
    expect(pubSubOrderingKey(event({ data: { amount: "1" } }))).toBe("evt_1");
    expect(pubSubOrderingKey(event({ data: null }))).toBe("evt_1");
    expect(pubSubOrderingKey(event({ data: { idempotencyKey: "" } }))).toBe(
      "evt_1",
    );
  });

  it.each([
    [4, "deadline exceeded"],
    [14, "service unavailable"],
    [13, "internal"],
    [10, "aborted"],
    ["UNAVAILABLE", "string code"],
  ])("reports gRPC code %s as retryable", async (code, message) => {
    const { publisher, resumed } = fakePublisher(grpcError(code, message));
    const result = await new PubSubWebhookTransport({ publisher }).send(
      request(),
    );

    expect(result).toMatchObject({ ok: false, retryable: true });
    expect(result.error).toContain(message);
    expect(resumed).toEqual([[TOPIC, "order-1"]]);
  });

  it("retries quota exhaustion", async () => {
    const { publisher } = fakePublisher(grpcError(8, "quota exceeded"));
    const result = await new PubSubWebhookTransport({ publisher }).send(
      request(),
    );
    expect(result).toEqual({
      ok: false,
      retryable: true,
      error: "Pub/Sub 8: quota exceeded",
    });
  });

  it.each([
    [7, "permission denied"],
    [16, "unauthenticated"],
    [5, "topic not found"],
    ["NOT_FOUND", "string code"],
  ])("reports gRPC code %s as terminal", async (code, message) => {
    const { publisher } = fakePublisher(grpcError(code, message));
    const result = await new PubSubWebhookTransport({ publisher }).send(
      request(),
    );
    expect(result).toMatchObject({ ok: false, retryable: false });
    expect(result.error).toContain(message);
  });

  it("treats errors without a gRPC code as transient", () => {
    expect(classifyPubSubError(grpcError(8, "quota")).outcome).toBe(
      "rate_limited",
    );
    expect(classifyPubSubError(new Error("socket hang up"))).toEqual({
      outcome: "retryable_failure",
      code: undefined,
      reason: "socket hang up",
    });
    expect(classifyPubSubError("boom").outcome).toBe("retryable_failure");
    expect(classifyPubSubError(grpcError(99, "new code")).outcome).toBe(
      "retryable_failure",
    );
  });

  it("works with a publisher that cannot resume ordering keys", async () => {
    const publisher: PubSubPublisherLike = {
      publish: async () => {
        throw grpcError(14, "unavailable");
      },
    };
    const result = await new PubSubWebhookTransport({ publisher }).send(
      request(),
    );
    expect(result).toMatchObject({ ok: false, retryable: true });
  });

  it("rejects an invalid publisher and an empty key id", () => {
    expect(
      () =>
        new PubSubWebhookTransport({
          publisher: {} as unknown as PubSubPublisherLike,
        }),
    ).toThrow(WebhookConfigurationError);
    expect(
      () =>
        new PubSubWebhookTransport({
          publisher: fakePublisher().publisher,
          keyId: " ",
        }),
    ).toThrow(WebhookConfigurationError);
  });
});

function registry() {
  return {
    pubsub: new PubSubWebhookTransport({
      publisher: fakePublisher().publisher,
    }),
  };
}

describe("Pub/Sub topic validation", () => {
  it.each([
    "projects/parabola-prod/topics/settlements",
    "projects/abcdef/topics/abc",
    "projects/my-project-123/topics/Transfers.v1~blue+green%20",
    `projects/abcdef/topics/a${"b".repeat(254)}`,
  ])("accepts %s", (topic) => {
    expect(() => assertPubSubTopicName(topic)).not.toThrow();
  });

  it.each([
    ["settlements", "expected projects/"],
    ["projects/parabola-prod/subscriptions/settlements", "expected projects/"],
    ["projects/parabola-prod/topics/a/b", "expected projects/"],
    ["projects/abc/topics/settlements", "project id"],
    ["projects/Parabola-Prod/topics/settlements", "project id"],
    ["projects/parabola-prod-/topics/settlements", "project id"],
    ["projects/1parabola/topics/settlements", "project id"],
    ["projects/parabola-prod/topics/ab", "topic id"],
    ["projects/parabola-prod/topics/1settlements", "topic id"],
    ["projects/parabola-prod/topics/settle ments", "topic id"],
    [`projects/parabola-prod/topics/a${"b".repeat(255)}`, "topic id"],
    ["projects/parabola-prod/topics/googSettlements", '"goog"'],
    ["projects/parabola-prod/topics/GOOG-topic", '"goog"'],
  ])("rejects %s", (topic, reason) => {
    expect(() => assertPubSubTopicName(topic, "ep")).toThrow(reason);
    expect(() => assertPubSubTopicName(topic, "ep")).toThrow(
      WebhookConfigurationError,
    );
  });

  it("rejects a non-string topic", () => {
    expect(() => assertPubSubTopicName(42 as unknown as string)).toThrow(
      "must be a string",
    );
  });

  it("validates topic names when endpoints are created", async () => {
    const manager = new WebhookEndpointManager(
      new MemoryWebhookEndpointStore(),
      { transports: registry() },
    );

    await manager.create(endpoint());
    await expect(
      manager.create(
        endpoint({ id: "bad", url: "projects/x/topics/settlements" }),
      ),
    ).rejects.toThrow(WebhookConfigurationError);
    await expect(
      manager.create(
        endpoint({ id: "http_url", url: "https://example.com/hooks" }),
      ),
    ).rejects.toThrow("Invalid Pub/Sub topic");
    expect((await manager.list()).map((item) => item.id)).toEqual([
      "pubsub_settlements",
    ]);
  });

  it("keeps http validation for http endpoints and rejects unknown transports", () => {
    expect(() =>
      assertWebhookEndpoint(
        endpoint({ transport: "http", url: "https://example.com/hooks" }),
      ),
    ).not.toThrow();
    expect(() =>
      assertWebhookEndpoint(endpoint({ transport: undefined, url: TOPIC })),
    ).toThrow("must be a valid URL");
    expect(() =>
      assertWebhookEndpoint(endpoint({ transport: "smtp" }), {
        transports: registry(),
      }),
    ).toThrow("Webhook transport smtp is not registered");
  });
});

describe("dispatcher with the Pub/Sub transport", () => {
  function setup(...results: Array<string | Error>) {
    const fake = fakePublisher(...results);
    let now = NOW;
    const store = new MemoryWebhookDeliveryStore();
    const dispatcher = new WebhookDispatcher({
      endpoints: [endpoint()],
      store,
      transports: {
        pubsub: new PubSubWebhookTransport({ publisher: fake.publisher }),
      },
      maxAttempts: 2,
      now: () => now,
      http: async () => {
        throw new Error("http must not be used for a pubsub endpoint");
      },
    });
    return { ...fake, dispatcher, store, advance: (ms: number) => (now += ms) };
  }

  it("delivers through the registered transport with a dispatcher signature", async () => {
    const { dispatcher, calls } = setup("msg-1");
    await dispatcher.enqueue(event());

    const result = await dispatcher.dispatchDue();

    expect(result.deliveries).toEqual([
      expect.objectContaining({ status: "delivered", attempts: 1 }),
    ]);
    const message = calls[0]?.message as PubSubMessage;
    expect(message.orderingKey).toBe("order-1");
    expect(
      verifyWebhookSignature({
        secret: SECRET,
        header: message.attributes["parabola-signature"],
        body: message.data.toString("utf8"),
        now: TIMESTAMP,
      }),
    ).toBe(true);
  });

  it("retries a transient error and then fails at the attempt budget", async () => {
    const { dispatcher, advance } = setup(
      grpcError(14, "unavailable"),
      grpcError(14, "unavailable"),
    );
    await dispatcher.enqueue(event());

    const first = await dispatcher.dispatchDue();
    expect(first.deliveries[0]).toMatchObject({
      status: "pending",
      error: "Pub/Sub 14: unavailable",
    });

    advance(60_000);
    const second = await dispatcher.dispatchDue();
    expect(second.deliveries[0]).toMatchObject({
      status: "failed",
      attempts: 2,
    });
  });

  it("fails a terminal error without retrying", async () => {
    const { dispatcher, calls } = setup(grpcError(7, "permission denied"));
    await dispatcher.enqueue(event());

    const result = await dispatcher.dispatchDue();

    expect(result.deliveries[0]).toMatchObject({
      status: "failed",
      attempts: 1,
      error: "Pub/Sub 7: permission denied",
    });
    expect(calls).toHaveLength(1);
  });

  it("fails deliveries for a transport that is not registered", async () => {
    const endpointStore = new MemoryWebhookEndpointStore();
    await new WebhookEndpointManager(endpointStore, {
      transports: registry(),
    }).create(endpoint());
    const dispatcher = new WebhookDispatcher({
      endpointStore,
      store: new MemoryWebhookDeliveryStore(),
      now: () => NOW,
    });
    await dispatcher.enqueue(event());

    const result = await dispatcher.dispatchDue();

    expect(result.deliveries[0]).toMatchObject({
      status: "failed",
      error: "Webhook transport pubsub is not registered",
    });
  });

  it("retries when a transport throws instead of returning a result", async () => {
    const dispatcher = new WebhookDispatcher({
      endpoints: [endpoint()],
      store: new MemoryWebhookDeliveryStore(),
      transports: {
        pubsub: {
          name: "pubsub",
          send: async () => {
            throw new Error("adapter bug");
          },
        },
      },
      now: () => NOW,
    });
    await dispatcher.enqueue(event());

    const result = await dispatcher.dispatchDue();

    expect(result.deliveries[0]).toMatchObject({
      status: "pending",
      error: "adapter bug",
    });
  });
});
