import type { WebhookEndpoint, WebhookTransportRegistry } from "./contracts.js";
import { WebhookConfigurationError } from "./errors.js";
import {
  assertHttpWebhookDestination,
  DEFAULT_WEBHOOK_TRANSPORT,
} from "./http-transport.js";

export interface WebhookEndpointValidationOptions {
  transports?: WebhookTransportRegistry;
}

export function assertWebhookEndpoint(
  endpoint: WebhookEndpoint,
  options: WebhookEndpointValidationOptions = {},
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
  const transportName = endpoint.transport ?? DEFAULT_WEBHOOK_TRANSPORT;
  if (transportName.trim() === "") {
    throw new WebhookConfigurationError(
      "Webhook endpoint transport must not be empty",
      endpoint.id,
    );
  }

  if (options.transports) {
    const transport = options.transports[transportName];
    if (!transport) {
      if (transportName === DEFAULT_WEBHOOK_TRANSPORT) {
        assertHttpWebhookDestination(endpoint.url, endpoint.id);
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
    return;
  }

  if (transportName === DEFAULT_WEBHOOK_TRANSPORT) {
    assertHttpWebhookDestination(endpoint.url, endpoint.id);
    return;
  }

  if (endpoint.url.trim() === "") {
    throw new WebhookConfigurationError(
      "Webhook endpoint url must not be empty",
      endpoint.id,
    );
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
