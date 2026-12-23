import { randomBytes } from "node:crypto";
import { registerSecret } from "../error-reporting.js";
import type { WebhookEndpoint, WebhookSecret } from "./contracts.js";
import { WebhookConfigurationError } from "./errors.js";

/** The id given to the secret of an endpoint stored before secrets had ids. */
export const LEGACY_WEBHOOK_SECRET_ID = "legacy";

const SECRET_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Whether `id` can name a secret in the signature header. */
export function isWebhookSecretId(id: string): boolean {
  return SECRET_ID.test(id);
}

/**
 * The endpoint's secrets, oldest first. An endpoint stored before secrets had ids has only
 * `secret`; it reads as one active secret with the id `legacy`, so nothing has to be rewritten for
 * it to keep working.
 */
export function webhookEndpointSecrets(
  endpoint: WebhookEndpoint,
): WebhookSecret[] {
  if (endpoint.secrets && endpoint.secrets.length > 0) {
    return endpoint.secrets.map((secret) => ({ ...secret }));
  }
  return [
    {
      id: LEGACY_WEBHOOK_SECRET_ID,
      value: endpoint.secret,
      createdAt: 0,
      state: "active",
    },
  ];
}

/** Masks every secret of these endpoints in whatever this process logs. */
export function registerWebhookSecrets(
  endpoints: readonly WebhookEndpoint[],
): void {
  registerSecret(
    endpoints.flatMap(webhookEndpointSecrets).map((secret) => secret.value),
  );
}

/** Whether a retiring secret's overlap has ended at `now`. An active secret never expires. */
export function isWebhookSecretExpired(
  secret: WebhookSecret,
  now: number,
): boolean {
  return (
    secret.state === "retiring" &&
    secret.expiresAt !== undefined &&
    secret.expiresAt <= now
  );
}

/**
 * The secrets a delivery is signed with at `now`: the newest active secret first, then every
 * retiring secret still inside its overlap. Expired secrets are left out.
 */
export function webhookSigningSecrets(
  endpoint: WebhookEndpoint,
  now: number,
): WebhookSecret[] {
  const live = webhookEndpointSecrets(endpoint).filter(
    (secret) => !isWebhookSecretExpired(secret, now),
  );
  const active = newestActive(live);
  if (!active) {
    throw new WebhookConfigurationError(
      "Webhook endpoint has no active secret",
      endpoint.id,
    );
  }
  return [
    active,
    ...live.filter(
      (secret) => secret !== active && secret.state === "retiring",
    ),
  ];
}

function newestActive(
  secrets: readonly WebhookSecret[],
): WebhookSecret | undefined {
  let newest: WebhookSecret | undefined;
  for (const secret of secrets) {
    if (
      secret.state === "active" &&
      (newest === undefined || secret.createdAt >= newest.createdAt)
    ) {
      newest = secret;
    }
  }
  return newest;
}

/**
 * The endpoint in the current shape: `secrets` filled in from `secret` for a record stored before
 * secrets had ids, and `secret` kept equal to the newest active secret's value, as a read alias.
 * Nothing else changes.
 */
export function migrateWebhookEndpoint(
  endpoint: WebhookEndpoint,
): WebhookEndpoint {
  const secrets = webhookEndpointSecrets(endpoint);
  const active = newestActive(secrets);
  return {
    ...endpoint,
    secret: active?.value ?? endpoint.secret,
    secrets,
  };
}

/** A new random secret value: 32 bytes, hex. */
export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString("hex")}`;
}

export interface RotateWebhookSecretOptions {
  /** How long the replaced secrets keep signing alongside the new one, in milliseconds. */
  overlapMs: number;
  /** The new secret's value. Generated when omitted. */
  secret?: string;
  /** The new secret's id. Generated from the time when omitted. */
  id?: string;
  now: number;
}

/**
 * The endpoint with a new active secret. Every active secret becomes retiring until
 * `now + overlapMs`, and secrets whose overlap has already ended are dropped.
 */
export function rotateWebhookEndpointSecret(
  endpoint: WebhookEndpoint,
  options: RotateWebhookSecretOptions,
): WebhookEndpoint {
  const { overlapMs, now } = options;
  if (!Number.isInteger(overlapMs) || overlapMs < 0) {
    throw new RangeError("overlapMs must be a non-negative integer");
  }
  const value = options.secret ?? generateWebhookSecret();
  if (value === "") {
    throw new WebhookConfigurationError(
      "Webhook endpoint secret must not be empty",
      endpoint.id,
    );
  }
  const current = webhookEndpointSecrets(endpoint).filter(
    (secret) => !isWebhookSecretExpired(secret, now),
  );
  const id = options.id ?? uniqueId(`s${now}`, current);
  if (!isWebhookSecretId(id) || current.some((secret) => secret.id === id)) {
    throw new WebhookConfigurationError(
      `Webhook secret id ${id} is invalid or already used`,
      endpoint.id,
    );
  }
  const secrets: WebhookSecret[] = [
    ...current.map((secret) =>
      secret.state === "active"
        ? { ...secret, state: "retiring" as const, expiresAt: now + overlapMs }
        : secret,
    ),
    { id, value, createdAt: now, state: "active" },
  ];
  return { ...endpoint, secret: value, secrets };
}

function uniqueId(base: string, taken: readonly WebhookSecret[]): string {
  let id = base;
  for (let n = 1; taken.some((secret) => secret.id === id); n++) {
    id = `${base}_${n}`;
  }
  return id;
}

/** The endpoint without the retiring secrets whose overlap has ended at `now`. */
export function expireWebhookEndpointSecrets(
  endpoint: WebhookEndpoint,
  now: number,
): WebhookEndpoint {
  const secrets = webhookEndpointSecrets(endpoint).filter(
    (secret) => !isWebhookSecretExpired(secret, now),
  );
  return migrateWebhookEndpoint({ ...endpoint, secrets });
}
