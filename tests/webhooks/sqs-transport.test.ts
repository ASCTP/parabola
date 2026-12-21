import { describe, expect, it } from "vitest";
import type {
  WebhookDelivery,
  WebhookEndpoint,
  WebhookEvent,
  WebhookTransportMessage,
} from "../../src/webhooks/contracts.js";
import {
  assertSqsQueueUrl,
  assertWebhookEndpoint,
} from "../../src/webhooks/endpoint-validation.js";
import { WebhookConfigurationError } from "../../src/webhooks/errors.js";
import {
  signWebhookPayload,
  verifyWebhookSignature,
} from "../../src/webhooks/signature.js";
import {
  classifySqsError,
  isFifoQueueUrl,
  type SqsClientLike,
  type SqsSendMessageInput,
  SqsWebhookTransport,
} from "../../src/webhooks/sqs-transport.js";

const NOW = 1_700_000_000_000;
const TIMESTAMP = Math.floor(NOW / 1_000);
const SECRET = "whsec_sqs_test";
const STANDARD_QUEUE =
  "https://sqs.us-east-1.amazonaws.com/123456789012/parabola-events";
const FIFO_QUEUE =
  "https://sqs.us-east-1.amazonaws.com/123456789012/parabola-events.fifo";

function makeMessage(
  endpointOverrides: Partial<WebhookEndpoint> = {},
  keyId?: string,
): WebhookTransportMessage {
  const endpoint: WebhookEndpoint = {
    id: "sqs_orders",
    url: STANDARD_QUEUE,
    queueUrl: STANDARD_QUEUE,
    secret: SECRET,
    signingKeyId: "kid_sqs_1",
    ...endpointOverrides,
  };
  const event: WebhookEvent = {
    id: "evt_sqs_1",
    type: "transfer.minted",
    createdAt: NOW,
    data: { idempotencyKey: "order-99" },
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

function fakeClient(
  onSend?: (input: SqsSendMessageInput) => Promise<{ MessageId?: string }>,
): { client: SqsClientLike; sent: SqsSendMessageInput[] } {
  const sent: SqsSendMessageInput[] = [];
  return {
    sent,
    client: {
      async sendMessage(input) {
        sent.push(input);
        if (onSend) {
          return await onSend(input);
        }
        return { MessageId: "msg-123" };
      },
    },
  };
}

describe("SqsWebhookTransport", () => {
  it("sends JSON body with encoded message attributes verifiable on the receiver side", async () => {
    const { client, sent } = fakeClient();
    const transport = new SqsWebhookTransport({ client });
    const msg = makeMessage();

    const result = await transport.send(msg);

    expect(result).toEqual({
      ok: true,
      metadata: { queueUrl: STANDARD_QUEUE, messageId: "msg-123" },
    });
    expect(sent).toHaveLength(1);
    const input = sent[0] as SqsSendMessageInput;
    expect(input.QueueUrl).toBe(STANDARD_QUEUE);
    expect(input.MessageBody).toBe(msg.payload);
    expect(input.MessageDeduplicationId).toBeUndefined();
    expect(input.MessageGroupId).toBeUndefined();
    expect(input.MessageAttributes).toEqual({
      "x-parabola-signature": {
        DataType: "String",
        StringValue: msg.signature,
      },
      "x-parabola-timestamp": {
        DataType: "String",
        StringValue: String(TIMESTAMP),
      },
      "x-parabola-event-id": { DataType: "String", StringValue: "evt_sqs_1" },
      "x-parabola-event-type": {
        DataType: "String",
        StringValue: "transfer.minted",
      },
      "x-parabola-delivery-id": {
        DataType: "String",
        StringValue: msg.delivery.id,
      },
      "x-parabola-key-id": { DataType: "String", StringValue: "kid_sqs_1" },
    });

    // Receiver-side signature verification from SQS message attributes
    expect(
      verifyWebhookSignature({
        secret: SECRET,
        header: input.MessageAttributes["x-parabola-signature"]?.StringValue,
        body: input.MessageBody,
        now: TIMESTAMP,
      }),
    ).toBe(true);
  });

  it("sets MessageDeduplicationId and MessageGroupId on FIFO queues", async () => {
    expect(isFifoQueueUrl(FIFO_QUEUE)).toBe(true);
    expect(isFifoQueueUrl(STANDARD_QUEUE)).toBe(false);

    const { client, sent } = fakeClient();
    const transport = new SqsWebhookTransport({ client });
    const msg = makeMessage({ url: FIFO_QUEUE, queueUrl: FIFO_QUEUE });

    const result = await transport.send(msg);
    expect(result.ok).toBe(true);
    expect(sent[0]?.MessageDeduplicationId).toBe(msg.delivery.id);
    expect(sent[0]?.MessageGroupId).toBe("sqs_orders");
  });

  it("classifies throttling and 5xx errors as retryable, and auth/missing-queue errors as terminal", async () => {
    expect(
      classifySqsError(
        Object.assign(new Error("Rate exceeded"), {
          name: "ThrottlingException",
        }),
      ).retryable,
    ).toBe(true);
    expect(
      classifySqsError(
        Object.assign(new Error("Internal error"), {
          $metadata: { httpStatusCode: 503 },
        }),
      ).retryable,
    ).toBe(true);
    expect(
      classifySqsError(
        Object.assign(new Error("Queue missing"), {
          name: "QueueDoesNotExist",
        }),
      ).retryable,
    ).toBe(false);
    expect(
      classifySqsError(
        Object.assign(new Error("Forbidden"), {
          $metadata: { httpStatusCode: 403 },
        }),
      ).retryable,
    ).toBe(false);
    expect(classifySqsError("Access denied to queue").retryable).toBe(false);
    expect(classifySqsError("ECONNRESET").retryable).toBe(true);

    const throttledTransport = new SqsWebhookTransport({
      client: fakeClient(() => {
        throw Object.assign(new Error("Throttled"), {
          name: "RequestThrottled",
          $metadata: { httpStatusCode: 429 },
        });
      }).client,
    });
    expect(await throttledTransport.send(makeMessage())).toEqual({
      ok: false,
      retryable: true,
      statusCode: 429,
      error: "Throttled",
    });

    const timeoutTransport = new SqsWebhookTransport({
      client: fakeClient(() => {
        throw Object.assign(new Error("Request timeout"), {
          name: "RequestTimeout",
          $metadata: { httpStatusCode: 408 },
        });
      }).client,
    });
    expect(await timeoutTransport.send(makeMessage())).toEqual({
      ok: false,
      retryable: true,
      statusCode: 408,
      error: "Request timeout",
    });

    const missingTransport = new SqsWebhookTransport({
      client: fakeClient(() => {
        throw Object.assign(new Error("The specified queue does not exist"), {
          name: "QueueDoesNotExist",
          $metadata: { httpStatusCode: 400 },
        });
      }).client,
    });
    expect(await missingTransport.send(makeMessage())).toEqual({
      ok: false,
      retryable: false,
      statusCode: 400,
      error: "The specified queue does not exist",
    });
  });

  it("validates SQS queue URLs on endpoints and transport options", () => {
    expect(() => assertSqsQueueUrl(STANDARD_QUEUE)).not.toThrow();
    expect(() => assertSqsQueueUrl(FIFO_QUEUE)).not.toThrow();
    expect(() => assertSqsQueueUrl("not-a-url")).toThrow(
      WebhookConfigurationError,
    );
    expect(() =>
      assertSqsQueueUrl("http://sqs.us-east-1.amazonaws.com/123456789012/q"),
    ).toThrow(WebhookConfigurationError);
    expect(() =>
      assertSqsQueueUrl("https://example.com/123456789012/q"),
    ).toThrow(WebhookConfigurationError);
    expect(() =>
      assertSqsQueueUrl("https://sqs.us-east-1.amazonaws.com/bad-acct/q"),
    ).toThrow(WebhookConfigurationError);

    expect(() =>
      assertWebhookEndpoint({
        id: "ep_sqs",
        url: STANDARD_QUEUE,
        queueUrl: "https://example.com/not-sqs",
        secret: SECRET,
      }),
    ).toThrow(WebhookConfigurationError);

    const { client } = fakeClient();
    expect(
      () => new SqsWebhookTransport({ client, defaultQueueUrl: "bad-url" }),
    ).toThrow(WebhookConfigurationError);
  });
});
