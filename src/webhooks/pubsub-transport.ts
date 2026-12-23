import type {
  WebhookEvent,
  WebhookTransport,
  WebhookTransportMessage,
  WebhookTransportResult,
} from "./contracts.js";
import { WebhookConfigurationError } from "./errors.js";

export const PUBSUB_WEBHOOK_TRANSPORT = "pubsub";

/** A message in the shape `Topic.publishMessage()` of `@google-cloud/pubsub` accepts. */
export interface PubSubMessage {
  data: Buffer;
  attributes: Record<string, string>;
  orderingKey: string;
}

/**
 * Minimal publisher contract. The Google client satisfies it through a small
 * adapter, so Parabola does not depend on `@google-cloud/pubsub`:
 *
 * ```ts
 * const pubsub = new PubSub();
 * const publisher: PubSubPublisherLike = {
 *   publish: (topic, message) =>
 *     pubsub.topic(topic, { messageOrdering: true }).publishMessage(message),
 *   resumePublishing: (topic, orderingKey) =>
 *     pubsub.topic(topic, { messageOrdering: true }).resumePublishing(orderingKey),
 * };
 * ```
 */
export interface PubSubPublisherLike {
  /** Publishes one message and resolves with the server-assigned message id. */
  publish(topic: string, message: PubSubMessage): Promise<string>;
  /**
   * Clears the paused state the Google client puts an ordering key into after
   * a failed publish. Called after every failure so a retry can go out.
   */
  resumePublishing?(topic: string, orderingKey: string): void;
}

export interface PubSubWebhookTransportOptions {
  publisher: PubSubPublisherLike;
  /** `parabola-key-id` attribute to send when neither the message nor the endpoint names a key. */
  keyId?: string;
}

export interface PubSubErrorClassification {
  outcome: "retryable_failure" | "terminal_failure" | "rate_limited";
  code?: number;
  reason: string;
}

const PROJECT_ID_PATTERN = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const TOPIC_ID_PATTERN = /^[A-Za-z][A-Za-z0-9\-_.~+%]{2,254}$/;
const TOPIC_NAME_PATTERN = /^projects\/([^/]+)\/topics\/([^/]+)$/;

// gRPC status codes returned by the Pub/Sub publish API.
const GRPC_RESOURCE_EXHAUSTED = 8;
const TERMINAL_GRPC_CODES = new Set([
  3, // INVALID_ARGUMENT
  5, // NOT_FOUND
  7, // PERMISSION_DENIED
  9, // FAILED_PRECONDITION
  12, // UNIMPLEMENTED
  16, // UNAUTHENTICATED
]);
const RETRYABLE_GRPC_CODES = new Set([
  1, // CANCELLED
  2, // UNKNOWN
  4, // DEADLINE_EXCEEDED
  10, // ABORTED
  13, // INTERNAL
  14, // UNAVAILABLE
]);
const GRPC_CODE_NAMES: Record<string, number> = {
  CANCELLED: 1,
  UNKNOWN: 2,
  INVALID_ARGUMENT: 3,
  DEADLINE_EXCEEDED: 4,
  NOT_FOUND: 5,
  PERMISSION_DENIED: 7,
  RESOURCE_EXHAUSTED: 8,
  FAILED_PRECONDITION: 9,
  ABORTED: 10,
  UNIMPLEMENTED: 12,
  INTERNAL: 13,
  UNAVAILABLE: 14,
  UNAUTHENTICATED: 16,
};

/**
 * Validates a full Pub/Sub topic resource name,
 * `projects/<project-id>/topics/<topic-id>`, against Google's naming rules.
 */
export function assertPubSubTopicName(
  topic: string,
  endpointId?: string,
): void {
  const invalid = (reason: string) =>
    new WebhookConfigurationError(
      `Invalid Pub/Sub topic ${JSON.stringify(topic)}: ${reason}`,
      endpointId,
    );
  if (typeof topic !== "string") {
    throw invalid("must be a string");
  }
  const match = TOPIC_NAME_PATTERN.exec(topic);
  if (!match) {
    throw invalid("expected projects/<project-id>/topics/<topic-id>");
  }
  const [, project, topicId] = match as unknown as [string, string, string];
  if (!PROJECT_ID_PATTERN.test(project)) {
    throw invalid(
      "project id must be 6-30 lowercase letters, digits, or hyphens, start with a letter, and not end with a hyphen",
    );
  }
  if (!TOPIC_ID_PATTERN.test(topicId)) {
    throw invalid(
      "topic id must be 3-255 characters, start with a letter, and use only letters, digits, and - _ . ~ + %",
    );
  }
  if (topicId.toLowerCase().startsWith("goog")) {
    throw invalid('topic id must not start with "goog"');
  }
}

/** The ordering key for an event: the transfer's idempotency key, else the event id. */
export function pubSubOrderingKey(event: WebhookEvent): string {
  const data = event.data;
  if (typeof data === "object" && data !== null) {
    const key = (data as { idempotencyKey?: unknown }).idempotencyKey;
    if (typeof key === "string" && key !== "") {
      return key;
    }
  }
  return event.id;
}

function grpcCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  if (typeof code === "number" && Number.isInteger(code)) {
    return code;
  }
  if (typeof code === "string") {
    return GRPC_CODE_NAMES[code.toUpperCase()];
  }
  return undefined;
}

/**
 * Transient failures are retried; quota exhaustion is reported as rate
 * limited; permission, authentication, and missing-topic errors are terminal.
 * Errors without a recognizable gRPC code are treated as transient.
 */
export function classifyPubSubError(error: unknown): PubSubErrorClassification {
  const reason = error instanceof Error ? error.message : String(error);
  const code = grpcCode(error);
  if (code === GRPC_RESOURCE_EXHAUSTED) {
    return { outcome: "rate_limited", code, reason };
  }
  if (code !== undefined && TERMINAL_GRPC_CODES.has(code)) {
    return { outcome: "terminal_failure", code, reason };
  }
  if (code !== undefined && RETRYABLE_GRPC_CODES.has(code)) {
    return { outcome: "retryable_failure", code, reason };
  }
  return { outcome: "retryable_failure", code, reason };
}

/**
 * Delivers signed webhook events to a Google Cloud Pub/Sub topic. The
 * endpoint `url` is the topic resource name. The event JSON is the message
 * data; the signature, timestamp, event id, and key id travel as attributes;
 * the ordering key is the transfer's idempotency key so updates to one
 * transfer are delivered in order.
 */
export class PubSubWebhookTransport implements WebhookTransport {
  readonly name = PUBSUB_WEBHOOK_TRANSPORT;
  readonly validateDestination = assertPubSubTopicName;
  private readonly publisher: PubSubPublisherLike;
  private readonly keyId?: string;

  constructor(options: PubSubWebhookTransportOptions) {
    if (typeof options.publisher?.publish !== "function") {
      throw new WebhookConfigurationError(
        "PubSubWebhookTransport requires a publisher with publish()",
      );
    }
    if (options.keyId !== undefined && options.keyId.trim() === "") {
      throw new WebhookConfigurationError(
        "PubSubWebhookTransport keyId must not be empty",
      );
    }
    this.publisher = options.publisher;
    this.keyId = options.keyId;
  }

  async send(
    message: WebhookTransportMessage,
  ): Promise<WebhookTransportResult> {
    const topic = message.endpoint.url;
    assertPubSubTopicName(topic, message.endpoint.id);

    const event = message.delivery.event;
    const orderingKey = pubSubOrderingKey(event);
    const keyId = message.keyId ?? message.endpoint.signingKeyId ?? this.keyId;
    const attributes: Record<string, string> = {
      "parabola-signature": message.signature,
      "parabola-timestamp": String(message.timestamp),
      "parabola-event-id": event.id,
      "parabola-event-type": event.type,
      "parabola-delivery-id": message.delivery.id,
      "parabola-attempt": String(message.delivery.attempts),
      ...(keyId !== undefined ? { "parabola-key-id": keyId } : {}),
    };

    try {
      await this.publisher.publish(topic, {
        data: Buffer.from(message.payload, "utf8"),
        attributes,
        orderingKey,
      });
      return { ok: true, metadata: { topic, orderingKey } };
    } catch (err) {
      this.publisher.resumePublishing?.(topic, orderingKey);
      const classified = classifyPubSubError(err);
      return {
        ok: false,
        retryable: classified.outcome !== "terminal_failure",
        error:
          classified.code === undefined
            ? classified.reason
            : `Pub/Sub ${classified.code}: ${classified.reason}`,
      };
    }
  }
}
