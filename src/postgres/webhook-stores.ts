import type {
  WebhookDelivery,
  WebhookDeliveryStore,
  WebhookEndpoint,
  WebhookEndpointStore,
} from "../webhooks/contracts.js";
import {
  type PostgresStoreOptions,
  type ResolvedPostgresTables,
  resolvePostgresTables,
  type SqlClient,
} from "./contracts.js";

function serialize(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    typeof item === "bigint" ? item.toString() : item,
  );
}

function deserialize<T>(raw: unknown): T {
  if (typeof raw === "string") {
    return JSON.parse(raw) as T;
  }
  return structuredClone(raw) as T;
}

function assertLimit(limit: number | undefined): void {
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 0)) {
    throw new RangeError("limit must be a non-negative integer");
  }
}

/**
 * `WebhookEndpointStore` in the same database as `PostgresTransferStore`.
 *
 * Endpoints, secrets included, are stored as the values you pass in, the same
 * as the file store. Encrypting them at rest is the database's job (disk or
 * tablespace encryption, or a managed service's storage encryption).
 */
export class PostgresWebhookEndpointStore implements WebhookEndpointStore {
  private readonly client: SqlClient;
  private readonly tables: ResolvedPostgresTables;

  constructor(client: SqlClient, options: PostgresStoreOptions = {}) {
    this.client = client;
    this.tables = resolvePostgresTables(options);
  }

  async get(id: string): Promise<WebhookEndpoint | undefined> {
    const res = await this.client.query<{ record: unknown }>(
      `SELECT record FROM ${this.tables.webhookEndpoints} WHERE id = $1`,
      [id],
    );
    const row = res.rows[0];
    return row ? deserialize<WebhookEndpoint>(row.record) : undefined;
  }

  async list(): Promise<WebhookEndpoint[]> {
    const res = await this.client.query<{ record: unknown }>(
      `SELECT record FROM ${this.tables.webhookEndpoints} ORDER BY id ASC`,
    );
    return res.rows.map((row) => deserialize<WebhookEndpoint>(row.record));
  }

  async create(endpoint: WebhookEndpoint): Promise<boolean> {
    const res = await this.client.query(
      `INSERT INTO ${this.tables.webhookEndpoints} (id, record)
      VALUES ($1, $2::jsonb)
      ON CONFLICT (id) DO NOTHING`,
      [endpoint.id, serialize(endpoint)],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async put(endpoint: WebhookEndpoint): Promise<void> {
    await this.client.query(
      `INSERT INTO ${this.tables.webhookEndpoints} (id, record)
      VALUES ($1, $2::jsonb)
      ON CONFLICT (id) DO UPDATE SET record = EXCLUDED.record`,
      [endpoint.id, serialize(endpoint)],
    );
  }

  async delete(id: string): Promise<void> {
    await this.client.query(
      `DELETE FROM ${this.tables.webhookEndpoints} WHERE id = $1`,
      [id],
    );
  }
}

const DELIVERY_ORDER = "next_attempt_at ASC, created_at ASC, id ASC";

/**
 * `WebhookDeliveryStore` in the same database as `PostgresTransferStore`,
 * with `claimDue` so several dispatchers can share one queue.
 *
 * A delivery claimed by a dispatcher is `delivering` with a lease. If the
 * dispatcher dies, the delivery becomes due again once the lease expires, in
 * `listDue` and `claimDue` alike.
 */
export class PostgresWebhookDeliveryStore implements WebhookDeliveryStore {
  private readonly client: SqlClient;
  private readonly tables: ResolvedPostgresTables;

  constructor(client: SqlClient, options: PostgresStoreOptions = {}) {
    this.client = client;
    this.tables = resolvePostgresTables(options);
  }

  async get(id: string): Promise<WebhookDelivery | undefined> {
    const res = await this.client.query<{ record: unknown }>(
      `SELECT record FROM ${this.tables.webhookDeliveries} WHERE id = $1`,
      [id],
    );
    const row = res.rows[0];
    return row ? deserialize<WebhookDelivery>(row.record) : undefined;
  }

  async list(): Promise<WebhookDelivery[]> {
    const res = await this.client.query<{ record: unknown }>(
      `SELECT record FROM ${this.tables.webhookDeliveries} ORDER BY ${DELIVERY_ORDER}`,
    );
    return this.records(res.rows);
  }

  /** Pending deliveries that are due, and claimed ones whose lease has expired. */
  async listDue(now: number, limit?: number): Promise<WebhookDelivery[]> {
    assertLimit(limit);
    const res = await this.client.query<{ record: unknown }>(
      `SELECT record FROM ${this.tables.webhookDeliveries}
      WHERE (status = 'pending' AND next_attempt_at <= $1)
         OR (status = 'delivering' AND lease_expires_at <= $1)
      ORDER BY ${DELIVERY_ORDER}
      LIMIT $2`,
      [now, limit ?? null],
    );
    return this.records(res.rows);
  }

  async listFailed(limit?: number): Promise<WebhookDelivery[]> {
    assertLimit(limit);
    const res = await this.client.query<{ record: unknown }>(
      `SELECT record FROM ${this.tables.webhookDeliveries}
      WHERE status = 'failed'
      ORDER BY updated_at ASC, id ASC
      LIMIT $1`,
      [limit ?? null],
    );
    return this.records(res.rows);
  }

  async create(delivery: WebhookDelivery): Promise<boolean> {
    const res = await this.client.query(
      `INSERT INTO ${this.tables.webhookDeliveries} (
        id, status, next_attempt_at, created_at, updated_at, record
      ) VALUES ($1, $2, $3, $4, $5, $6::jsonb)
      ON CONFLICT (id) DO NOTHING`,
      this.params(delivery),
    );
    return (res.rowCount ?? 0) > 0;
  }

  /**
   * Replaces a delivery. Writing any status other than `delivering` ends the
   * lease, which is how a dispatcher hands a claimed delivery back.
   */
  async put(delivery: WebhookDelivery): Promise<void> {
    const table = this.tables.webhookDeliveries;
    await this.client.query(
      `INSERT INTO ${table} (
        id, status, next_attempt_at, created_at, updated_at, record
      ) VALUES ($1, $2, $3, $4, $5, $6::jsonb)
      ON CONFLICT (id) DO UPDATE SET
        status = EXCLUDED.status,
        next_attempt_at = EXCLUDED.next_attempt_at,
        created_at = EXCLUDED.created_at,
        updated_at = EXCLUDED.updated_at,
        record = EXCLUDED.record,
        lease_owner = CASE WHEN EXCLUDED.status = 'delivering' THEN ${table}.lease_owner END,
        lease_expires_at = CASE WHEN EXCLUDED.status = 'delivering' THEN ${table}.lease_expires_at END`,
      this.params(delivery),
    );
  }

  async delete(id: string): Promise<void> {
    await this.client.query(
      `DELETE FROM ${this.tables.webhookDeliveries} WHERE id = $1`,
      [id],
    );
  }

  /**
   * Atomically marks up to `limit` due deliveries `delivering`, leased to
   * `owner` until `now + leaseMs`, and returns them in due order. Rows that
   * another dispatcher is claiming at the same moment are skipped
   * (`FOR UPDATE SKIP LOCKED`), so no delivery is handed to two dispatchers.
   */
  async claimDue(
    now: number,
    limit: number,
    owner: string,
    leaseMs: number,
  ): Promise<WebhookDelivery[]> {
    assertLimit(limit);
    if (typeof owner !== "string" || owner.trim() === "") {
      throw new RangeError("owner must not be empty");
    }
    if (!Number.isInteger(leaseMs) || leaseMs <= 0) {
      throw new RangeError("leaseMs must be a positive integer");
    }
    if (limit === 0) {
      return [];
    }
    const table = this.tables.webhookDeliveries;
    const res = await this.client.query<{ record: unknown }>(
      `UPDATE ${table}
      SET status = 'delivering',
        lease_owner = $3,
        lease_expires_at = $4,
        record = jsonb_set(record, '{status}', '"delivering"')
      WHERE id IN (
        SELECT id FROM ${table}
        WHERE (status = 'pending' AND next_attempt_at <= $1)
           OR (status = 'delivering' AND lease_expires_at <= $1)
        ORDER BY ${DELIVERY_ORDER}
        LIMIT $2
        FOR UPDATE SKIP LOCKED
      )
      RETURNING record`,
      [now, limit, owner, now + leaseMs],
    );
    // RETURNING has no order of its own.
    return this.records(res.rows).sort(
      (a, b) =>
        a.nextAttemptAt - b.nextAttemptAt ||
        a.createdAt - b.createdAt ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  }

  private records(rows: readonly { record: unknown }[]): WebhookDelivery[] {
    return rows.map((row) => deserialize<WebhookDelivery>(row.record));
  }

  private params(delivery: WebhookDelivery): unknown[] {
    return [
      delivery.id,
      delivery.status,
      delivery.nextAttemptAt,
      delivery.createdAt,
      delivery.updatedAt,
      serialize(delivery),
    ];
  }
}
