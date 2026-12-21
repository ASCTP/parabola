import type {
  WebhookDelivery,
  WebhookDeliveryStatus,
  WebhookDeliveryStore,
  WebhookEndpoint,
  WebhookEndpointStore,
  WebhookEvent,
} from "./contracts.js";

export interface PostgresQueryResult<R = Record<string, unknown>> {
  rows: R[];
  rowCount?: number | null;
}

export interface PostgresQueryClient {
  query<R = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<PostgresQueryResult<R>>;
}

export const POSTGRES_WEBHOOK_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS webhook_endpoints (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  events JSONB,
  enabled BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  endpoint_id TEXT NOT NULL,
  url TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  max_attempts INTEGER NOT NULL,
  next_attempt_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  delivered_at BIGINT,
  response_status INTEGER,
  last_error TEXT,
  event_json JSONB NOT NULL,
  lease_owner TEXT,
  lease_expires_at BIGINT
);

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_status_next_attempt
  ON webhook_deliveries (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_lease_expires
  ON webhook_deliveries (lease_expires_at);
`.trim();

interface EndpointRow {
  id: string;
  url: string;
  secret: string;
  events: string[] | string | null;
  enabled: boolean;
}

interface DeliveryRow {
  id: string;
  event_id: string;
  endpoint_id: string;
  url: string;
  status: WebhookDeliveryStatus;
  attempts: number;
  max_attempts: number;
  next_attempt_at: string | number;
  created_at: string | number;
  updated_at: string | number;
  delivered_at: string | number | null;
  response_status: number | null;
  last_error: string | null;
  event_json: WebhookEvent | string;
}

function rowToEndpoint(row: EndpointRow): WebhookEndpoint {
  const events =
    typeof row.events === "string"
      ? (JSON.parse(row.events) as string[])
      : row.events;
  return {
    id: row.id,
    url: row.url,
    secret: row.secret,
    ...(events ? { events } : {}),
    enabled: row.enabled,
  };
}

function rowToDelivery(row: DeliveryRow): WebhookDelivery {
  const event =
    typeof row.event_json === "string"
      ? (JSON.parse(row.event_json) as WebhookEvent)
      : row.event_json;
  return {
    id: row.id,
    eventId: row.event_id,
    endpointId: row.endpoint_id,
    url: row.url,
    status: row.status,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    nextAttemptAt: Number(row.next_attempt_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    ...(row.delivered_at !== null
      ? { deliveredAt: Number(row.delivered_at) }
      : {}),
    ...(row.response_status !== null
      ? { responseStatus: Number(row.response_status) }
      : {}),
    ...(row.last_error !== null ? { lastError: row.last_error } : {}),
    event,
  };
}

/**
 * PostgreSQL implementation of `WebhookEndpointStore`.
 *
 * Endpoint signing secrets are stored verbatim matching `FileWebhookEndpointStore`;
 * encryption at rest belongs to the database layer (transparent disk/column encryption).
 */
export class PostgresWebhookEndpointStore implements WebhookEndpointStore {
  private readonly client: PostgresQueryClient;

  constructor(client: PostgresQueryClient) {
    this.client = client;
  }

  async get(id: string): Promise<WebhookEndpoint | undefined> {
    const res = await this.client.query<EndpointRow>(
      `SELECT id, url, secret, events, enabled FROM webhook_endpoints WHERE id = $1`,
      [id],
    );
    return res.rows[0] ? rowToEndpoint(res.rows[0]) : undefined;
  }

  async list(): Promise<WebhookEndpoint[]> {
    const res = await this.client.query<EndpointRow>(
      `SELECT id, url, secret, events, enabled FROM webhook_endpoints ORDER BY id ASC`,
    );
    return res.rows.map(rowToEndpoint);
  }

  async create(endpoint: WebhookEndpoint): Promise<boolean> {
    const res = await this.client.query<{ id: string }>(
      `INSERT INTO webhook_endpoints (id, url, secret, events, enabled)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO NOTHING
       RETURNING id`,
      [
        endpoint.id,
        endpoint.url,
        endpoint.secret,
        endpoint.events ? JSON.stringify(endpoint.events) : null,
        endpoint.enabled ?? true,
      ],
    );
    return res.rows.length > 0;
  }

  async put(endpoint: WebhookEndpoint): Promise<void> {
    await this.client.query(
      `INSERT INTO webhook_endpoints (id, url, secret, events, enabled)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET
         url = EXCLUDED.url,
         secret = EXCLUDED.secret,
         events = EXCLUDED.events,
         enabled = EXCLUDED.enabled`,
      [
        endpoint.id,
        endpoint.url,
        endpoint.secret,
        endpoint.events ? JSON.stringify(endpoint.events) : null,
        endpoint.enabled ?? true,
      ],
    );
  }

  async delete(id: string): Promise<void> {
    await this.client.query(`DELETE FROM webhook_endpoints WHERE id = $1`, [
      id,
    ]);
  }
}

/**
 * PostgreSQL implementation of `WebhookDeliveryStore` with atomic
 * `FOR UPDATE SKIP LOCKED` lease claiming (`claimDue`) for multi-host dispatchers.
 */
export class PostgresWebhookDeliveryStore implements WebhookDeliveryStore {
  private readonly client: PostgresQueryClient;

  constructor(client: PostgresQueryClient) {
    this.client = client;
  }

  async get(id: string): Promise<WebhookDelivery | undefined> {
    const res = await this.client.query<DeliveryRow>(
      `SELECT * FROM webhook_deliveries WHERE id = $1`,
      [id],
    );
    return res.rows[0] ? rowToDelivery(res.rows[0]) : undefined;
  }

  async list(): Promise<WebhookDelivery[]> {
    const res = await this.client.query<DeliveryRow>(
      `SELECT * FROM webhook_deliveries ORDER BY created_at ASC, id ASC`,
    );
    return res.rows.map(rowToDelivery);
  }

  async listDue(now: number, limit?: number): Promise<WebhookDelivery[]> {
    const params: unknown[] = [now];
    let sql = `SELECT * FROM webhook_deliveries
      WHERE (status = 'pending' AND next_attempt_at <= $1)
         OR (status = 'delivering' AND lease_expires_at IS NOT NULL AND lease_expires_at <= $1)
      ORDER BY next_attempt_at ASC, id ASC`;
    if (limit !== undefined) {
      params.push(limit);
      sql += ` LIMIT $2`;
    }
    const res = await this.client.query<DeliveryRow>(sql, params);
    return res.rows.map(rowToDelivery);
  }

  async listFailed(limit?: number): Promise<WebhookDelivery[]> {
    const params: unknown[] = [];
    let sql = `SELECT * FROM webhook_deliveries
      WHERE status = 'failed'
      ORDER BY updated_at DESC, id ASC`;
    if (limit !== undefined) {
      params.push(limit);
      sql += ` LIMIT $1`;
    }
    const res = await this.client.query<DeliveryRow>(sql, params);
    return res.rows.map(rowToDelivery);
  }

  async create(delivery: WebhookDelivery): Promise<boolean> {
    const res = await this.client.query<{ id: string }>(
      `INSERT INTO webhook_deliveries (
         id, event_id, endpoint_id, url, status, attempts, max_attempts,
         next_attempt_at, created_at, updated_at, delivered_at,
         response_status, last_error, event_json, lease_owner, lease_expires_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NULL,NULL)
       ON CONFLICT (id) DO NOTHING
       RETURNING id`,
      [
        delivery.id,
        delivery.eventId,
        delivery.endpointId,
        delivery.url,
        delivery.status,
        delivery.attempts,
        delivery.maxAttempts,
        delivery.nextAttemptAt,
        delivery.createdAt,
        delivery.updatedAt,
        delivery.deliveredAt ?? null,
        delivery.responseStatus ?? null,
        delivery.lastError ?? null,
        JSON.stringify(delivery.event),
      ],
    );
    return res.rows.length > 0;
  }

  async put(delivery: WebhookDelivery): Promise<void> {
    await this.client.query(
      `INSERT INTO webhook_deliveries (
         id, event_id, endpoint_id, url, status, attempts, max_attempts,
         next_attempt_at, created_at, updated_at, delivered_at,
         response_status, last_error, event_json, lease_owner, lease_expires_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NULL,NULL)
       ON CONFLICT (id) DO UPDATE SET
         status = EXCLUDED.status,
         attempts = EXCLUDED.attempts,
         max_attempts = EXCLUDED.max_attempts,
         next_attempt_at = EXCLUDED.next_attempt_at,
         updated_at = EXCLUDED.updated_at,
         delivered_at = EXCLUDED.delivered_at,
         response_status = EXCLUDED.response_status,
         last_error = EXCLUDED.last_error,
         event_json = EXCLUDED.event_json,
         lease_owner = CASE WHEN EXCLUDED.status = 'delivering' THEN webhook_deliveries.lease_owner ELSE NULL END,
         lease_expires_at = CASE WHEN EXCLUDED.status = 'delivering' THEN webhook_deliveries.lease_expires_at ELSE NULL END`,
      [
        delivery.id,
        delivery.eventId,
        delivery.endpointId,
        delivery.url,
        delivery.status,
        delivery.attempts,
        delivery.maxAttempts,
        delivery.nextAttemptAt,
        delivery.createdAt,
        delivery.updatedAt,
        delivery.deliveredAt ?? null,
        delivery.responseStatus ?? null,
        delivery.lastError ?? null,
        JSON.stringify(delivery.event),
      ],
    );
  }

  async delete(id: string): Promise<void> {
    await this.client.query(`DELETE FROM webhook_deliveries WHERE id = $1`, [
      id,
    ]);
  }

  /**
   * Atomically claims up to `limit` due deliveries (including rows whose
   * previous dispatcher lease expired) using `FOR UPDATE SKIP LOCKED`.
   */
  async claimDue(
    now: number,
    limit: number,
    owner: string,
    leaseMs: number,
  ): Promise<WebhookDelivery[]> {
    if (limit <= 0 || leaseMs <= 0) return [];
    const leaseExpiresAt = now + leaseMs;
    const res = await this.client.query<DeliveryRow>(
      `WITH claimed AS (
         SELECT id FROM webhook_deliveries
         WHERE (status = 'pending' AND next_attempt_at <= $1)
            OR (status = 'delivering' AND lease_expires_at IS NOT NULL AND lease_expires_at <= $1)
         ORDER BY next_attempt_at ASC, id ASC
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       )
       UPDATE webhook_deliveries d
       SET status = 'delivering',
           lease_owner = $3,
           lease_expires_at = $4,
           updated_at = $1
       FROM claimed
       WHERE d.id = claimed.id
       RETURNING d.*`,
      [now, limit, owner, leaseExpiresAt],
    );
    return res.rows.map(rowToDelivery);
  }
}
