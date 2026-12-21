import { isIP } from "node:net";
import type { WebhookEndpoint } from "./contracts.js";
import { WebhookConfigurationError } from "./errors.js";

const SQS_HOST_PATTERN =
  /^sqs\.[a-z]{2}(?:-[a-z]+)+-\d+\.amazonaws\.com(?:\.cn)?$/i;
const SQS_PATH_PATTERN = /^\/\d{12}\/[a-zA-Z0-9_-]{1,80}(?:\.fifo)?$/;

export function assertSqsQueueUrl(queueUrl: string, endpointId?: string): void {
  let parsed: URL;
  try {
    parsed = new URL(queueUrl);
  } catch {
    throw new WebhookConfigurationError(
      `Invalid SQS queue URL: ${JSON.stringify(queueUrl)}`,
      endpointId,
    );
  }
  if (
    parsed.protocol !== "https:" ||
    !SQS_HOST_PATTERN.test(parsed.hostname) ||
    !SQS_PATH_PATTERN.test(parsed.pathname) ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new WebhookConfigurationError(
      `Invalid SQS queue URL: ${JSON.stringify(queueUrl)}`,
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
  if (endpoint.queueUrl !== undefined) {
    assertSqsQueueUrl(endpoint.queueUrl, endpoint.id);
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
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new WebhookConfigurationError(
      "Webhook endpoint url must use http or https",
      endpoint.id,
    );
  }
  if (!options.allowUnsafeUrls) {
    if (url.username !== "" || url.password !== "") {
      throw new WebhookConfigurationError(
        "Webhook endpoint url must not contain credentials",
        endpoint.id,
      );
    }
    if (isUnsafeHost(url.hostname)) {
      throw new WebhookConfigurationError(
        "Webhook endpoint url must not target a private or loopback host",
        endpoint.id,
      );
    }
  }
}

export function assertWebhookEndpoints(
  endpoints: readonly WebhookEndpoint[],
  options: WebhookEndpointValidationOptions = {},
): void {
  const ids = new Set<string>();
  for (const endpoint of endpoints) {
    assertWebhookEndpoint(endpoint, options);
    if (ids.has(endpoint.id)) {
      throw new WebhookConfigurationError(
        `Webhook endpoint ${endpoint.id} is registered more than once`,
        endpoint.id,
      );
    }
    ids.add(endpoint.id);
  }
}
