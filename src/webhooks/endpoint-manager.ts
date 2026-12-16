import type { WebhookEndpoint, WebhookEndpointStore } from "./contracts.js";
import {
  assertWebhookEndpoint,
  assertWebhookEndpoints,
} from "./endpoint-validation.js";
import {
  WebhookEndpointConflictError,
  WebhookEndpointNotFoundError,
} from "./errors.js";
import {
  expireWebhookEndpointSecrets,
  migrateWebhookEndpoint,
  rotateWebhookEndpointSecret,
} from "./secrets.js";

export interface WebhookEndpointManagerOptions {
  /** Milliseconds since the epoch. Defaults to `Date.now`. */
  now?: () => number;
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

/** With `secrets` set, `secret` is kept equal to the newest active one; otherwise unchanged. */
function withSecretAlias(endpoint: WebhookEndpoint): WebhookEndpoint {
  // An empty list is left for validation to refuse, rather than read as the legacy secret.
  return endpoint.secrets && endpoint.secrets.length > 0
    ? migrateWebhookEndpoint(endpoint)
    : endpoint;
}

export class WebhookEndpointManager {
  private readonly now: () => number;

  constructor(
    private readonly store: WebhookEndpointStore,
    options: WebhookEndpointManagerOptions = {},
  ) {
    this.now = options.now ?? Date.now;
  }

  /**
   * Endpoints as stored. A record from before secret rotation has only `secret`; it keeps
   * working as is, and `rotate` (or `migrateWebhookEndpoint`) brings it to the current shape.
   */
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

  async create(endpoint: WebhookEndpoint): Promise<WebhookEndpoint> {
    const normalized = withSecretAlias(endpoint);
    assertWebhookEndpoint(normalized);
    if (!(await this.store.create(normalized))) {
      throw new WebhookEndpointConflictError(endpoint.id);
    }
    return normalized;
  }

  async update(endpoint: WebhookEndpoint): Promise<WebhookEndpoint> {
    const normalized = withSecretAlias(endpoint);
    assertWebhookEndpoint(normalized);
    if (!(await this.store.get(endpoint.id))) {
      throw new WebhookEndpointNotFoundError(endpoint.id);
    }
    await this.store.put(normalized);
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
    assertWebhookEndpoint(rotated);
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

  async remove(id: string): Promise<void> {
    if (!(await this.store.get(id))) {
      throw new WebhookEndpointNotFoundError(id);
    }
    await this.store.delete(id);
  }
}
