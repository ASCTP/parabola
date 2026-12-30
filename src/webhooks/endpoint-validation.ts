import type { WebhookEndpoint, WebhookTransportRegistry } from "./contracts.js";
import { WebhookConfigurationError } from "./errors.js";
import { isWebhookSecretId } from "./secrets.js";
import {
  assertHttpWebhookDestination,
  DEFAULT_WEBHOOK_TRANSPORT,
} from "./http-transport.js";

const KAFKA_TRANSPORT = "kafka";
const KAFKA_TOPIC_PATTERN = /^[a-zA-Z0-9._-]+$/;
const MAX_KAFKA_TOPIC_LENGTH = 249;

const SQS_HOST_PATTERN =
  /^sqs\.[a-z]{2}(?:-[a-z]+)+-\d+\.amazonaws\.com(?:\.cn)?$/i;
const SQS_PATH_PATTERN = /^\/\d{12}\/[a-zA-Z0-9_-]{1,80}(?:\.fifo)?$/;

export interface AssertWebhookEndpointOptions {
  transports?: WebhookTransportRegistry;
  /**
   * When true, an endpoint whose transport is not in the registry is accepted
   * once its URL is checked. Stored endpoints use this so a process that lacks
   * a transport can still load the store; only deliveries that need the missing
   * transport fail at dispatch time.
   */
  allowUnregisteredTransport?: boolean;
  /**
   * When true, credentials in the URL and private, loopback or link-local hosts are accepted.
   * Intended for local development and tests only.
   */
  allowUnsafeUrls?: boolean;
}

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

function assertNonEmptyUrl(endpoint: WebhookEndpoint): void {
  if (endpoint.url.trim() === "") {
    throw new WebhookConfigurationError(
      "Webhook endpoint url must not be empty",
      endpoint.id,
    );
  }
}

function assertWebhookSecrets(endpoint: WebhookEndpoint): void {
  if (endpoint.secrets === undefined) {
    return;
  }
  if (endpoint.secrets.length === 0) {
    throw new WebhookConfigurationError(
      "Webhook endpoint secrets must not be empty",
      endpoint.id,
    );
  }
  const ids = new Set<string>();
  let active = 0;
  for (const secret of endpoint.secrets) {
    if (!isWebhookSecretId(secret.id) || ids.has(secret.id)) {
      throw new WebhookConfigurationError(
        `Webhook secret id ${secret.id} is invalid or used twice`,
        endpoint.id,
      );
    }
    ids.add(secret.id);
    if (secret.value === "") {
      throw new WebhookConfigurationError(
        `Webhook secret ${secret.id} must not be empty`,
        endpoint.id,
      );
    }
    if (secret.state !== "active" && secret.state !== "retiring") {
      throw new WebhookConfigurationError(
        `Webhook secret ${secret.id} must be active or retiring`,
        endpoint.id,
      );
    }
    if (!Number.isFinite(secret.createdAt)) {
      throw new WebhookConfigurationError(
        `Webhook secret ${secret.id} needs a creation time`,
        endpoint.id,
      );
    }
    if (secret.state === "active") {
      active++;
    }
  }
  if (active === 0) {
    throw new WebhookConfigurationError(
      "Webhook endpoint needs an active secret",
      endpoint.id,
    );
  }
}

export function assertWebhookEndpoint(
  endpoint: WebhookEndpoint,
  options: AssertWebhookEndpointOptions = {},
): void {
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
  assertWebhookSecrets(endpoint);
  if (endpoint.queueUrl !== undefined) {
    assertSqsQueueUrl(endpoint.queueUrl, endpoint.id);
  }

  const transportName = endpoint.transport ?? DEFAULT_WEBHOOK_TRANSPORT;
  if (typeof transportName !== "string" || transportName.trim() === "") {
    throw new WebhookConfigurationError(
      "Webhook endpoint transport must not be empty",
      endpoint.id,
    );
  }
  if (transportName === KAFKA_TRANSPORT && endpoint.topic !== undefined) {
    assertKafkaTopicName(endpoint.topic, endpoint.id);
  }

  const transports = options.transports;
  if (!transports) {
    // Without a registry the transport's own destination rules are unknown,
    // so every endpoint must use an http(s) URL.
    assertNonEmptyUrl(endpoint);
    assertHttpWebhookDestination(endpoint.url, endpoint.id);
    assertPublicDestination(endpoint, options);
    return;
  }

  const transport = Object.hasOwn(transports, transportName)
    ? transports[transportName]
    : undefined;

  if (!transport) {
    if (transportName === DEFAULT_WEBHOOK_TRANSPORT) {
      assertHttpWebhookDestination(endpoint.url, endpoint.id);
      assertPublicDestination(endpoint, options);
      return;
    }
    if (options.allowUnregisteredTransport) {
      assertNonEmptyUrl(endpoint);
      return;
    }
    throw new WebhookConfigurationError(
      `Webhook transport ${transportName} is not registered`,
      endpoint.id,
    );
  }

  if (transport.validateDestination) {
    transport.validateDestination(endpoint.url, endpoint.id);
  } else if (endpoint.url.trim() === "") {
    throw new WebhookConfigurationError(
      "Webhook endpoint url must not be empty",
      endpoint.id,
    );
  }
  assertPublicDestination(endpoint, options);
}

function assertPublicDestination(
  endpoint: WebhookEndpoint,
  options: AssertWebhookEndpointOptions,
): void {
  if (options.allowUnsafeUrls) {
    return;
  }
  let url: URL;
  try {
    url = new URL(endpoint.url);
  } catch {
    // Transports with their own destination format are checked by their validateDestination hook.
    return;
  }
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

function isUnsafeIPv4(octets: readonly number[]): boolean {
  const [a, b] = octets as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

/**
 * Returns true for hostnames and IP literals that resolve to private, loopback,
 * link-local or otherwise internal address space.
 */
export function isUnsafeHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".internal") ||
    host.endsWith(".local")
  ) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    return isUnsafeIPv4(ipv4.slice(1).map(Number));
  }
  if (!host.includes(":")) {
    return false;
  }
  if (host === "::" || host === "::1") {
    return true;
  }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mapped) {
    const high = Number.parseInt(mapped[1] as string, 16);
    const low = Number.parseInt(mapped[2] as string, 16);
    return isUnsafeIPv4([high >> 8, high & 0xff, low >> 8, low & 0xff]);
  }
  const mappedDotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(
    host,
  );
  if (mappedDotted) {
    return isUnsafeHost(mappedDotted[1] as string);
  }
  const firstGroup = Number.parseInt(host.split(":")[0] || "0", 16);
  return (
    (firstGroup & 0xfe00) === 0xfc00 || // fc00::/7 unique local
    (firstGroup & 0xffc0) === 0xfe80 // fe80::/10 link local
  );
}

export function assertWebhookEndpoints(
  endpoints: readonly WebhookEndpoint[],
  options: AssertWebhookEndpointOptions = {},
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
