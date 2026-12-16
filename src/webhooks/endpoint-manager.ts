import { type AuditLog, defaultCliActor } from "../execution/audit.js";
import type { WebhookEndpoint, WebhookEndpointStore } from "./contracts.js";
import {
  assertWebhookEndpoint,
  assertWebhookEndpoints,
} from "./endpoint-validation.js";
import {
  WebhookEndpointConflictError,
  WebhookEndpointNotFoundError,
} from "./errors.js";

export interface WebhookEndpointManagerOptions {
  auditLog?: AuditLog;
  actor?: string;
}

export class WebhookEndpointManager {
  private readonly auditLog?: AuditLog;
  private readonly actor?: string;

  constructor(
    private readonly store: WebhookEndpointStore,
    options: WebhookEndpointManagerOptions = {},
  ) {
    this.auditLog = options.auditLog;
    this.actor = options.actor;
  }

  async list(): Promise<WebhookEndpoint[]> {
    const endpoints = await this.store.list();
    assertWebhookEndpoints(endpoints);
    return endpoints;
  }

  async get(id: string): Promise<WebhookEndpoint | undefined> {
    const endpoint = await this.store.get(id);
    if (endpoint) {
      assertWebhookEndpoint(endpoint);
    }
    return endpoint;
  }

  async create(
    endpoint: WebhookEndpoint,
    actor?: string,
  ): Promise<WebhookEndpoint> {
    assertWebhookEndpoint(endpoint);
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

  async update(
    endpoint: WebhookEndpoint,
    actor?: string,
  ): Promise<WebhookEndpoint> {
    assertWebhookEndpoint(endpoint);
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
