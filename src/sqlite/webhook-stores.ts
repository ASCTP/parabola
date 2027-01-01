import type {
  WebhookDelivery,
  WebhookDeliveryStore,
  WebhookEndpoint,
  WebhookEndpointStore,
} from "../webhooks/contracts.js";
import {
  assertLimit,
  type SqliteDatabase,
  type SqliteValue,
  serializeJson,
  sqliteChanges,
} from "./contracts.js";

type RecordRow = { record: string };

/**
 * `WebhookEndpointStore` on the same SQLite file as `SqliteTransferStore`.
 * Endpoints, secrets included, are stored as given, the same as the file
 * store; protect the database file as you would the secrets.
 */
export class SqliteWebhookEndpointStore implements WebhookEndpointStore {
  private readonly db: SqliteDatabase;

  constructor(db: SqliteDatabase) {
    this.db = db;
  }

  async get(id: string): Promise<WebhookEndpoint | undefined> {
    const row = this.db
      .prepare("SELECT record FROM parabola_webhook_endpoints WHERE id = ?")
      .get(id) as RecordRow | undefined;
    return row ? (JSON.parse(row.record) as WebhookEndpoint) : undefined;
  }

  async list(): Promise<WebhookEndpoint[]> {
    const rows = this.db
      .prepare("SELECT record FROM parabola_webhook_endpoints ORDER BY id ASC")
      .all() as RecordRow[];
    return rows.map((row) => JSON.parse(row.record) as WebhookEndpoint);
  }

  async create(endpoint: WebhookEndpoint): Promise<boolean> {
    const result = this.db
      .prepare(
        `INSERT INTO parabola_webhook_endpoints (id, record) VALUES (?, ?)
        ON CONFLICT (id) DO NOTHING`,
      )
      .run(endpoint.id, serializeJson(endpoint));
    return sqliteChanges(result) > 0;
  }

  async put(endpoint: WebhookEndpoint): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO parabola_webhook_endpoints (id, record) VALUES (?, ?)
        ON CONFLICT (id) DO UPDATE SET record = excluded.record`,
      )
      .run(endpoint.id, serializeJson(endpoint));
  }

  async delete(id: string): Promise<void> {
    this.db
      .prepare("DELETE FROM parabola_webhook_endpoints WHERE id = ?")
      .run(id);
  }
}

const DUE_ORDER = "next_attempt_at ASC, created_at ASC, id ASC";

/** `WebhookDeliveryStore` on the same SQLite file as `SqliteTransferStore`. */
export class SqliteWebhookDeliveryStore implements WebhookDeliveryStore {
  private readonly db: SqliteDatabase;

  constructor(db: SqliteDatabase) {
    this.db = db;
  }

  async get(id: string): Promise<WebhookDelivery | undefined> {
    const row = this.db
      .prepare("SELECT record FROM parabola_webhook_deliveries WHERE id = ?")
      .get(id) as RecordRow | undefined;
    return row ? (JSON.parse(row.record) as WebhookDelivery) : undefined;
  }

  async list(): Promise<WebhookDelivery[]> {
    return this.records(
      `SELECT record FROM parabola_webhook_deliveries ORDER BY ${DUE_ORDER}`,
    );
  }

  async listDue(now: number, limit?: number): Promise<WebhookDelivery[]> {
    assertLimit(limit);
    return this.records(
      `SELECT record FROM parabola_webhook_deliveries
      WHERE status = 'pending' AND next_attempt_at <= ?
      ORDER BY ${DUE_ORDER}
      LIMIT ?`,
      now,
      limit ?? -1,
    );
  }

  async listFailed(limit?: number): Promise<WebhookDelivery[]> {
    assertLimit(limit);
    return this.records(
      `SELECT record FROM parabola_webhook_deliveries
      WHERE status = 'failed'
      ORDER BY updated_at ASC, id ASC
      LIMIT ?`,
      limit ?? -1,
    );
  }

  async create(delivery: WebhookDelivery): Promise<boolean> {
    const result = this.db
      .prepare(
        `INSERT INTO parabola_webhook_deliveries (
          id, status, next_attempt_at, created_at, updated_at, record
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (id) DO NOTHING`,
      )
      .run(...this.params(delivery));
    return sqliteChanges(result) > 0;
  }

  async put(delivery: WebhookDelivery): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO parabola_webhook_deliveries (
          id, status, next_attempt_at, created_at, updated_at, record
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET
          status = excluded.status,
          next_attempt_at = excluded.next_attempt_at,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at,
          record = excluded.record`,
      )
      .run(...this.params(delivery));
  }

  async delete(id: string): Promise<void> {
    this.db
      .prepare("DELETE FROM parabola_webhook_deliveries WHERE id = ?")
      .run(id);
  }

  private records(sql: string, ...params: SqliteValue[]): WebhookDelivery[] {
    const rows = this.db.prepare(sql).all(...params) as RecordRow[];
    return rows.map((row) => JSON.parse(row.record) as WebhookDelivery);
  }

  private params(delivery: WebhookDelivery) {
    return [
      delivery.id,
      delivery.status,
      delivery.nextAttemptAt,
      delivery.createdAt,
      delivery.updatedAt,
      serializeJson(delivery),
    ] as const;
  }
}
