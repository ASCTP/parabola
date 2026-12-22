import type {
  WebhookEndpoint,
  WebhookEndpointStore,
  WebhookTransport,
  WebhookTransportRegistry,
} from "./contracts.js";
import {
  assertWebhookEndpoint,
  assertWebhookEndpoints,
} from "./endpoint-validation.js";
import {
  WebhookConfigurationError,
  WebhookEndpointConflictError,
  WebhookEndpointNotFoundError,
} from "./errors.js";
import { defaultWebhookTransports } from "./http-transport.js";

export interface WebhookEndpointManagerOptions {
  transports?: WebhookTransportRegistry;
}

function resolveManagerTransports(
  transports?: WebhookTransportRegistry,
): WebhookTransportRegistry | undefined {
  if (!transports) {
    return undefined;
  }
  const registry: Record<string, WebhookTransport> = defaultWebhookTransports();
  for (const [key, transport] of Object.entries(transports)) {
    if (key.trim() === "" || typeof transport?.send !== "function") {
      throw new WebhookConfigurationError(
        `Webhook transport ${key || "<empty>"} must provide a send function`,
      );
    }
    registry[key] = transport;
  }
  return registry;
}

export interface WebhookEndpointManagerOptions {
  auditLog?: AuditLog;
  actor?: string;
}

export class WebhookEndpointManager {
  private readonly transports?: WebhookTransportRegistry;

  constructor(
    private readonly store: WebhookEndpointStore,
    options: WebhookEndpointManagerOptions = {},
  ) {
    this.transports = resolveManagerTransports(options.transports);
  }

  async list(): Promise<WebhookEndpoint[]> {
    const endpoints = await this.store.list();
    assertWebhookEndpoints(endpoints, { transports: this.transports });
    return endpoints;
  }

  async get(id: string): Promise<WebhookEndpoint | undefined> {
    const endpoint = await this.store.get(id);
    if (endpoint) {
      assertWebhookEndpoint(endpoint, { transports: this.transports });
    }
    return endpoint;
  }

  async create(endpoint: WebhookEndpoint): Promise<WebhookEndpoint> {
    assertWebhookEndpoint(endpoint, { transports: this.transports });
    if (!(await this.store.create(endpoint))) {
      throw new WebhookEndpointConflictError(endpoint.id);
    }
    if (this.auditLog) {
      await this.auditLog.append({
        action: "webhook.endpoint.create",
        actor: actor ?? this.actor ?? defaultCliActor(),
        target: endpoint.id,
        outcome: "ok",
        details: {
          url: endpoint.url,
          enabled: endpoint.enabled ?? true,
          events: endpoint.events,
        },
      });
    }
    return endpoint;
  }

  async update(endpoint: WebhookEndpoint): Promise<WebhookEndpoint> {
    assertWebhookEndpoint(endpoint, { transports: this.transports });
    if (!(await this.store.get(endpoint.id))) {
      throw new WebhookEndpointNotFoundError(endpoint.id);
    }
    await this.store.put(endpoint);
    if (this.auditLog) {
      await this.auditLog.append({
        action: "webhook.endpoint.update",
        actor: actor ?? this.actor ?? defaultCliActor(),
        target: endpoint.id,
        outcome: "ok",
        details: {
          url: endpoint.url,
          enabled: endpoint.enabled ?? true,
          events: endpoint.events,
        },
      });
    }
    return endpoint;
  }

  async remove(id: string, actor?: string): Promise<void> {
    if (!(await this.store.get(id))) {
      throw new WebhookEndpointNotFoundError(id);
    }
    await this.store.delete(id);
    if (this.auditLog) {
      await this.auditLog.append({
        action: "webhook.endpoint.remove",
        actor: actor ?? this.actor ?? defaultCliActor(),
        target: id,
        outcome: "ok",
      });
    }
  }
}
