import type { WebhookEndpoint } from "./contracts.js";
import { WebhookConfigurationError } from "./errors.js";

const KAFKA_TOPIC_PATTERN = /^[a-zA-Z0-9._-]+$/;
const MAX_KAFKA_TOPIC_LENGTH = 249;

export function assertKafkaTopicName(topic: string, endpointId?: string): void {
  if (
    typeof topic !== "string" ||
    topic.length === 0 ||
    topic.length > MAX_KAFKA_TOPIC_LENGTH ||
    topic === "." ||
    topic === ".." ||
    !KAFKA_TOPIC_PATTERN.test(topic)
  ) {
    throw new WebhookConfigurationError(
      `Invalid Kafka topic name: ${JSON.stringify(topic)}`,
      endpointId,
    );
  }
}

export function assertWebhookEndpoint(endpoint: WebhookEndpoint): void {
  if (endpoint.id.trim() === "") {
    throw new WebhookConfigurationError(
      "Webhook endpoint id must not be empty",
    );
  }
  if (endpoint.secret === "") {
    throw new WebhookConfigurationError(
      "Webhook endpoint secret must not be empty",
      endpoint.id,
    );
  }
  if (endpoint.topic !== undefined) {
    assertKafkaTopicName(endpoint.topic, endpoint.id);
  }
  let url: URL;
  try {
    url = new URL(endpoint.url);
  } catch {
    throw new WebhookConfigurationError(
      "Webhook endpoint url must be a valid URL",
      endpoint.id,
    );
  }
  const allowedProtocols =
    endpoint.topic !== undefined
      ? ["http:", "https:", "kafka:", "kafka+ssl:"]
      : ["http:", "https:"];
  if (!allowedProtocols.includes(url.protocol)) {
    throw new WebhookConfigurationError(
      endpoint.topic !== undefined
        ? "Webhook endpoint url must use http, https, kafka, or kafka+ssl"
        : "Webhook endpoint url must use http or https",
      endpoint.id,
    );
  }
}

export function assertWebhookEndpoints(
  endpoints: readonly WebhookEndpoint[],
): void {
  const ids = new Set<string>();
  for (const endpoint of endpoints) {
    assertWebhookEndpoint(endpoint);
    if (ids.has(endpoint.id)) {
      throw new WebhookConfigurationError(
        `Webhook endpoint ${endpoint.id} is registered more than once`,
        endpoint.id,
      );
    }
    ids.add(endpoint.id);
  }
}
