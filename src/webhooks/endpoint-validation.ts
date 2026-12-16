import type { WebhookEndpoint } from "./contracts.js";
import { WebhookConfigurationError } from "./errors.js";
import { isWebhookSecretId } from "./secrets.js";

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
  assertWebhookSecrets(endpoint);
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
