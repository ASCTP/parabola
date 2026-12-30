import { type AuditLog, defaultCliActor } from "../execution/audit.js";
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
import {
  expireWebhookEndpointSecrets,
  migrateWebhookEndpoint,
  rotateWebhookEndpointSecret,
} from "./secrets.js";

export interface WebhookEndpointManagerOptions {
  /** Milliseconds since the epoch. Defaults to `Date.now`. */
  now?: () => number;
  transports?: WebhookTransportRegistry;
  /** Receives `webhook.endpoint.*` entries for successful writes. */
  auditLog?: AuditLog;
  /** Default actor for audit entries when a call does not pass one. */
  actor?: string;
}

export interface RotateWebhookEndpointOptions {
  /**
   * How long the replaced secret keeps signing alongside the new one, in milliseconds. Receivers
   * holding either secret verify during this time.
   */
  overlapMs: number;
  /** The new secret's value. A random one is generated when omitted. */
  secret?: string;
  /** The new secret's id, as it appears in the signature header. Generated when omitted. */
  id?: string;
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

/** With `secrets` set, `secret` is kept equal to the newest active one; otherwise unchanged. */
function withSecretAlias(endpoint: WebhookEndpoint): WebhookEndpoint {
  // An empty list is left for validation to refuse, rather than read as the legacy secret.
  return endpoint.secrets && endpoint.secrets.length > 0
    ? migrateWebhookEndpoint(endpoint)
    : endpoint;
}

export class WebhookEndpointManager {
  private readonly now: () => number;
  private readonly transports?: WebhookTransportRegistry;
  private readonly auditLog?: AuditLog;
  private readonly actor?: string;

  constructor(
    private readonly store: WebhookEndpointStore,
    options: WebhookEndpointManagerOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.transports = resolveManagerTransports(options.transports);
    this.auditLog = options.auditLog;
    this.actor = options.actor;
  }

  /**
   * Endpoints as stored. A record from before secret rotation has only `secret`; it keeps
   * working as is, and `rotate` (or `migrateWebhookEndpoint`) brings it to the current shape.
   */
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

  async create(
    endpoint: WebhookEndpoint,
    actor?: string,
  ): Promise<WebhookEndpoint> {
    const normalized = withSecretAlias(endpoint);
    assertWebhookEndpoint(normalized, { transports: this.transports });
    if (!(await this.store.create(normalized))) {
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
    return normalized;
  }

  async update(
    endpoint: WebhookEndpoint,
    actor?: string,
  ): Promise<WebhookEndpoint> {
    const normalized = withSecretAlias(endpoint);
    assertWebhookEndpoint(normalized, { transports: this.transports });
    if (!(await this.store.get(endpoint.id))) {
      throw new WebhookEndpointNotFoundError(endpoint.id);
    }
    await this.store.put(normalized);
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
    return normalized;
  }

  /**
   * Replace the endpoint's signing secret without a gap. The new secret becomes the active one and
   * signs every delivery; the secret it replaces becomes retiring and keeps signing alongside it
   * for `overlapMs`, after which it is dropped. Returns the endpoint, whose `secret` is the new
   * value to hand to the receiver.
   */
  async rotate(
    endpointId: string,
    options: RotateWebhookEndpointOptions,
  ): Promise<WebhookEndpoint> {
    const stored = await this.store.get(endpointId);
    if (!stored) {
      throw new WebhookEndpointNotFoundError(endpointId);
    }
    const rotated = rotateWebhookEndpointSecret(stored, {
      ...options,
      now: this.now(),
    });
    assertWebhookEndpoint(rotated, { transports: this.transports });
    await this.store.put(rotated);
    return rotated;
  }

  /**
   * Drop retiring secrets whose overlap has ended, from every endpoint that has any. Signing
   * already ignores them; this removes them from storage. Returns the ids of endpoints changed.
   */
  async expireSecrets(): Promise<string[]> {
    const now = this.now();
    const changed: string[] = [];
    for (const stored of await this.store.list()) {
      if (!stored.secrets) {
        continue;
      }
      const after = expireWebhookEndpointSecrets(stored, now);
      if (after.secrets?.length !== stored.secrets.length) {
        await this.store.put(after);
        changed.push(stored.id);
      }
    }
    return changed;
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
