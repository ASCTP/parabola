import type {
  WebhookEvent,
  WebhookTransport,
  WebhookTransportMessage,
  WebhookTransportResult,
} from "./contracts.js";
import { assertKafkaTopicName } from "./endpoint-validation.js";
import { WebhookConfigurationError } from "./errors.js";

export interface KafkaRecordMessage {
  key: string;
  value: string;
  headers: Record<string, string>;
}

export interface KafkaProducerRecord {
  topic: string;
  messages: KafkaRecordMessage[];
}

/**
 * Minimal producer contract satisfied directly by KafkaJS (`producer.send`)
 * or via a thin adapter over node-rdkafka / @platformatic/kafka.
 */
export interface KafkaProducerLike {
  send(record: KafkaProducerRecord): Promise<unknown>;
}

export interface KafkaWebhookTransportOptions {
  producer: KafkaProducerLike;
  defaultTopic?: string;
  defaultKeyId?: string;
}

export interface KafkaErrorClassification {
  retryable: boolean;
  reason: string;
}

const TERMINAL_KAFKA_CODES = new Set<number | string>([
  3, // UNKNOWN_TOPIC_OR_PARTITION
  10, // MESSAGE_TOO_LARGE
  17, // INVALID_TOPIC_EXCEPTION
  29, // TOPIC_AUTHORIZATION_FAILED
  30, // GROUP_AUTHORIZATION_FAILED
  31, // CLUSTER_AUTHORIZATION_FAILED
  58, // SASL_AUTHENTICATION_FAILED
  "UNKNOWN_TOPIC_OR_PARTITION",
  "MESSAGE_TOO_LARGE",
  "INVALID_TOPIC_EXCEPTION",
  "TOPIC_AUTHORIZATION_FAILED",
  "GROUP_AUTHORIZATION_FAILED",
  "CLUSTER_AUTHORIZATION_FAILED",
  "SASL_AUTHENTICATION_FAILED",
]);

const RETRYABLE_KAFKA_CODES = new Set<number | string>([
  5, // LEADER_NOT_AVAILABLE
  6, // NOT_LEADER_FOR_PARTITION
  7, // REQUEST_TIMED_OUT
  8, // BROKER_NOT_AVAILABLE
  13, // NETWORK_EXCEPTION
  19, // NOT_ENOUGH_REPLICAS
  20, // NOT_ENOUGH_REPLICAS_AFTER_APPEND
  "LEADER_NOT_AVAILABLE",
  "NOT_LEADER_FOR_PARTITION",
  "REQUEST_TIMED_OUT",
  "BROKER_NOT_AVAILABLE",
  "NETWORK_EXCEPTION",
  "NOT_ENOUGH_REPLICAS",
  "NOT_ENOUGH_REPLICAS_AFTER_APPEND",
]);

export function extractKafkaTransferKey(event: WebhookEvent): string {
  if (typeof event.data === "object" && event.data !== null) {
    const data = event.data as Record<string, unknown>;
    if (
      typeof data.idempotencyKey === "string" &&
      data.idempotencyKey.trim() !== ""
    ) {
      return data.idempotencyKey;
    }
  }
  return event.id;
}

export function classifyKafkaError(error: unknown): KafkaErrorClassification {
  const message = error instanceof Error ? error.message : String(error);
  const record =
    typeof error === "object" && error !== null
      ? (error as Record<string, unknown>)
      : {};
  const code = record.code ?? record.type;

  if (
    (typeof code === "number" || typeof code === "string") &&
    TERMINAL_KAFKA_CODES.has(code)
  ) {
    return { retryable: false, reason: message };
  }
  if (
    (typeof code === "number" || typeof code === "string") &&
    RETRYABLE_KAFKA_CODES.has(code)
  ) {
    return { retryable: true, reason: message };
  }

  const lower = message.toLowerCase();
  if (
    lower.includes("authorization") ||
    lower.includes("unauthorized") ||
    lower.includes("authentication") ||
    lower.includes("unknown topic") ||
    lower.includes("invalid topic")
  ) {
    return { retryable: false, reason: message };
  }

  if (
    lower.includes("leader") ||
    lower.includes("broker") ||
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    lower.includes("unavailable") ||
    lower.includes("econnrefused") ||
    lower.includes("econnreset") ||
    lower.includes("disconnected")
  ) {
    return { retryable: true, reason: message };
  }

  return { retryable: true, reason: message };
}

const KAFKA_URL_PROTOCOLS = new Set(["kafka:", "kafka+ssl:"]);

function validateKafkaDestination(
  destination: string,
  endpointId?: string,
): void {
  let url: URL;
  try {
    url = new URL(destination);
  } catch {
    throw new WebhookConfigurationError(
      "Webhook endpoint url must be a valid URL",
      endpointId,
    );
  }
  if (!KAFKA_URL_PROTOCOLS.has(url.protocol)) {
    throw new WebhookConfigurationError(
      "Kafka webhook endpoint url must use kafka or kafka+ssl",
      endpointId,
    );
  }
}

export class KafkaWebhookTransport implements WebhookTransport {
  readonly name = "kafka";
  readonly validateDestination = validateKafkaDestination;
  private readonly producer: KafkaProducerLike;
  private readonly defaultTopic?: string;
  private readonly defaultKeyId?: string;

  constructor(options: KafkaWebhookTransportOptions) {
    if (options.defaultTopic !== undefined) {
      assertKafkaTopicName(options.defaultTopic);
    }
    this.producer = options.producer;
    this.defaultTopic = options.defaultTopic;
    this.defaultKeyId = options.defaultKeyId;
  }

  async send(
    message: WebhookTransportMessage,
  ): Promise<WebhookTransportResult> {
    const topic = message.endpoint.topic ?? this.defaultTopic;
    if (topic === undefined) {
      throw new WebhookConfigurationError(
        "Kafka webhook delivery requires an endpoint topic or defaultTopic",
        message.endpoint.id,
      );
    }
    assertKafkaTopicName(topic, message.endpoint.id);

    const key = extractKafkaTransferKey(message.delivery.event);
    const keyId =
      message.keyId ?? message.endpoint.signingKeyId ?? this.defaultKeyId;
    const headers: Record<string, string> = {
      "x-parabola-signature": message.signature,
      "x-parabola-timestamp": String(message.timestamp),
      "x-parabola-event-id": message.delivery.event.id,
      "x-parabola-event-type": message.delivery.event.type,
      "x-parabola-delivery-id": message.delivery.id,
      ...(keyId !== undefined ? { "x-parabola-key-id": keyId } : {}),
    };

    try {
      await this.producer.send({
        topic,
        messages: [
          {
            key,
            value: message.payload,
            headers,
          },
        ],
      });
      return {
        ok: true,
        metadata: { topic, key },
      };
    } catch (err) {
      const classified = classifyKafkaError(err);
      return {
        ok: false,
        retryable: classified.retryable,
        error: classified.reason,
      };
    }
  }
}
