import { describe, expect, it } from "vitest";
import type {
  WebhookDelivery,
  WebhookEndpoint,
  WebhookEvent,
  WebhookTransportMessage,
} from "../../src/webhooks/contracts.js";
import {
  assertKafkaTopicName,
  assertWebhookEndpoint,
} from "../../src/webhooks/endpoint-validation.js";
import { WebhookConfigurationError } from "../../src/webhooks/errors.js";
import {
  classifyKafkaError,
  extractKafkaTransferKey,
  type KafkaProducerLike,
  type KafkaProducerRecord,
  KafkaWebhookTransport,
} from "../../src/webhooks/kafka-transport.js";
import { signWebhookPayload } from "../../src/webhooks/signature.js";

const NOW = 1_700_000_000_000;
const TIMESTAMP = Math.floor(NOW / 1_000);
const SECRET = "whsec_kafka_test";

function makeEndpoint(
  overrides: Partial<WebhookEndpoint> = {},
): WebhookEndpoint {
  return {
    id: "kafka_settlements",
    url: "kafka://broker-1.internal:9092",
    secret: SECRET,
    transport: "kafka",
    topic: "parabola.settlements.v1",
    signingKeyId: "kid_2026_12",
    ...overrides,
  };
}

function makeMessage(
  eventOverrides: Partial<WebhookEvent> = {},
  endpointOverrides: Partial<WebhookEndpoint> = {},
  keyId?: string,
): WebhookTransportMessage {
  const endpoint = makeEndpoint(endpointOverrides);
  const event: WebhookEvent = {
    id: "evt_1",
    type: "transfer.pending",
    createdAt: NOW,
    data: { idempotencyKey: "tx-order-42", phase: "burned" },
    ...eventOverrides,
  };
  const delivery: WebhookDelivery = {
    id: `${event.id.length}:${event.id}:${endpoint.id}`,
    eventId: event.id,
    endpointId: endpoint.id,
    url: endpoint.url,
    status: "delivering",
    attempts: 1,
    maxAttempts: 5,
    nextAttemptAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
    event,
  };
  const payload = JSON.stringify(event);
  const signature = signWebhookPayload(endpoint.secret, TIMESTAMP, payload);

  return {
    delivery,
    endpoint,
    payload,
    timestamp: TIMESTAMP,
    signature,
    keyId,
    headers: {},
  };
}

function createFakeProducer(
  onSend?: (record: KafkaProducerRecord) => Promise<void> | void,
): { producer: KafkaProducerLike; sent: KafkaProducerRecord[] } {
  const sent: KafkaProducerRecord[] = [];
  const producer: KafkaProducerLike = {
    async send(record) {
      sent.push(record);
      if (onSend) {
        await onSend(record);
      }
    },
  };
  return { producer, sent };
}

describe("KafkaWebhookTransport", () => {
  it("sends event JSON with transfer key, signed headers, and preserves ordering per transfer", async () => {
    const { producer, sent } = createFakeProducer();
    const transport = new KafkaWebhookTransport({ producer });

    const first = makeMessage({
      id: "evt_1",
      type: "transfer.pending",
      data: { idempotencyKey: "transfer-abc", phase: "burned" },
    });
    const second = makeMessage({
      id: "evt_2",
      type: "transfer.minted",
      data: { idempotencyKey: "transfer-abc", phase: "minted" },
    });

    const res1 = await transport.send(first);
    const res2 = await transport.send(second);

    expect(res1).toEqual({
      ok: true,
      metadata: { topic: "parabola.settlements.v1", key: "transfer-abc" },
    });
    expect(res2).toEqual({
      ok: true,
      metadata: { topic: "parabola.settlements.v1", key: "transfer-abc" },
    });

    expect(sent).toHaveLength(2);
    expect(sent[0]?.topic).toBe("parabola.settlements.v1");
    expect(sent[0]?.messages[0]?.key).toBe("transfer-abc");
    expect(sent[1]?.messages[0]?.key).toBe("transfer-abc");
    expect(sent[0]?.messages[0]?.value).toBe(first.payload);
    expect(sent[1]?.messages[0]?.value).toBe(second.payload);

    expect(sent[0]?.messages[0]?.headers).toEqual({
      "x-parabola-signature": first.signature,
      "x-parabola-timestamp": String(TIMESTAMP),
      "x-parabola-event-id": "evt_1",
      "x-parabola-event-type": "transfer.pending",
      "x-parabola-delivery-id": first.delivery.id,
      "x-parabola-key-id": "kid_2026_12",
    });
  });

  it("falls back to event.id when data has no idempotencyKey and respects message.keyId / defaultTopic", async () => {
    const { producer, sent } = createFakeProducer();
    const transport = new KafkaWebhookTransport({
      producer,
      defaultTopic: "parabola.default",
      defaultKeyId: "kid_default",
    });

    const msg = makeMessage(
      { id: "evt_no_key", data: { foo: "bar" } },
      { topic: undefined, signingKeyId: undefined },
      "kid_override",
    );
    expect(extractKafkaTransferKey(msg.delivery.event)).toBe("evt_no_key");

    const res = await transport.send(msg);
    expect(res.ok).toBe(true);
    expect(sent[0]?.topic).toBe("parabola.default");
    expect(sent[0]?.messages[0]?.key).toBe("evt_no_key");
    expect(sent[0]?.messages[0]?.headers["x-parabola-key-id"]).toBe(
      "kid_override",
    );
  });

  it("classifies broker unavailable and leader errors as retryable, and auth/unknown-topic errors as terminal", async () => {
    expect(
      classifyKafkaError(
        Object.assign(new Error("Leader not available"), { code: 5 }),
      ).retryable,
    ).toBe(true);
    expect(
      classifyKafkaError(
        Object.assign(new Error("Broker unavailable"), {
          type: "BROKER_NOT_AVAILABLE",
        }),
      ).retryable,
    ).toBe(true);
    expect(
      classifyKafkaError(new Error("Not leader for partition 3")).retryable,
    ).toBe(true);
    expect(
      classifyKafkaError(new Error("ECONNREFUSED 10.0.0.1:9092")).retryable,
    ).toBe(true);
    expect(classifyKafkaError("transient glitch").retryable).toBe(true);

    expect(
      classifyKafkaError(Object.assign(new Error("Unknown topic"), { code: 3 }))
        .retryable,
    ).toBe(false);
    expect(
      classifyKafkaError(
        Object.assign(new Error("Topic auth failed"), {
          type: "TOPIC_AUTHORIZATION_FAILED",
        }),
      ).retryable,
    ).toBe(false);
    expect(
      classifyKafkaError(new Error("SASL authentication failed")).retryable,
    ).toBe(false);

    const retryableTransport = new KafkaWebhookTransport({
      producer: createFakeProducer(() => {
        throw Object.assign(new Error("Leader election in progress"), {
          code: 6,
        });
      }).producer,
    });
    const retryableResult = await retryableTransport.send(makeMessage());
    expect(retryableResult).toEqual({
      ok: false,
      retryable: true,
      error: "Leader election in progress",
    });

    const terminalTransport = new KafkaWebhookTransport({
      producer: createFakeProducer(() => {
        throw Object.assign(new Error("Topic authorization failed"), {
          code: 29,
        });
      }).producer,
    });
    const terminalResult = await terminalTransport.send(makeMessage());
    expect(terminalResult).toEqual({
      ok: false,
      retryable: false,
      error: "Topic authorization failed",
    });
  });

  it("validates topic names on endpoint creation and transport configuration", async () => {
    expect(() =>
      assertKafkaTopicName("parabola.settlements-v1_prod"),
    ).not.toThrow();
    expect(() => assertKafkaTopicName("")).toThrow(WebhookConfigurationError);
    expect(() => assertKafkaTopicName(".")).toThrow(WebhookConfigurationError);
    expect(() => assertKafkaTopicName("..")).toThrow(WebhookConfigurationError);
    expect(() => assertKafkaTopicName("bad topic/name")).toThrow(
      WebhookConfigurationError,
    );
    expect(() => assertKafkaTopicName("a".repeat(250))).toThrow(
      WebhookConfigurationError,
    );

    const { producer } = createFakeProducer();
    const transports = { kafka: new KafkaWebhookTransport({ producer }) };
    expect(() =>
      assertWebhookEndpoint(makeEndpoint(), { transports }),
    ).not.toThrow();
    expect(() =>
      assertWebhookEndpoint(makeEndpoint({ url: "kafka+ssl://broker:9093" }), {
        transports,
      }),
    ).not.toThrow();
    expect(() =>
      assertWebhookEndpoint(makeEndpoint({ topic: "invalid topic!" }), {
        transports,
      }),
    ).toThrow(WebhookConfigurationError);
    expect(() =>
      assertWebhookEndpoint(makeEndpoint({ url: "ftp://broker:21" }), {
        transports,
      }),
    ).toThrow(WebhookConfigurationError);
    expect(() => assertWebhookEndpoint(makeEndpoint())).toThrow(
      WebhookConfigurationError,
    );
    expect(() =>
      assertWebhookEndpoint(makeEndpoint(), { transports: {} }),
    ).toThrow("Webhook transport kafka is not registered");

    expect(
      () => new KafkaWebhookTransport({ producer, defaultTopic: "bad topic" }),
    ).toThrow(WebhookConfigurationError);

    const noTopicTransport = new KafkaWebhookTransport({ producer });
    await expect(
      noTopicTransport.send(makeMessage({}, { topic: undefined })),
    ).rejects.toThrow(WebhookConfigurationError);
  });
});
