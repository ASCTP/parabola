import { describe, expect, it } from "vitest";
import type {
  WebhookDelivery,
  WebhookEndpoint,
} from "../src/webhooks/contracts.js";
import {
  POSTGRES_WEBHOOK_SCHEMA_SQL,
  PostgresWebhookDeliveryStore,
  PostgresWebhookEndpointStore,
  type PostgresQueryClient,
  type PostgresQueryResult,
} from "../src/webhooks/postgres-store.js";

interface StoredDeliveryRow {
  id: string;
  event_id: string;
  endpoint_id: string;
  url: string;
  status: WebhookDelivery["status"];
  attempts: number;
  max_attempts: number;
  next_attempt_at: number;
  created_at: number;
  updated_at: number;
  delivered_at: number | null;
  response_status: number | null;
  last_error: string | null;
  event_json: string;
  lease_owner: string | null;
  lease_expires_at: number | null;
}

interface StoredEndpointRow {
  id: string;
  url: string;
  secret: string;
  events: string | null;
  enabled: boolean;
}

class FakePostgresWebhookClient implements PostgresQueryClient {
  readonly endpoints = new Map<string, StoredEndpointRow>();
  readonly deliveries = new Map<string, StoredDeliveryRow>();

  async query<R = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<PostgresQueryResult<R>> {
    const q = sql.trim();

    if (q.includes("webhook_endpoints")) {
      if (q.startsWith("INSERT") && q.includes("DO NOTHING")) {
        const [id, url, secret, events, enabled] = params as [
          string,
          string,
          string,
          string | null,
          boolean,
        ];
        if (this.endpoints.has(id)) return { rows: [] };
        this.endpoints.set(id, { id, url, secret, events, enabled });
        return { rows: [{ id } as R] };
      }
      if (q.startsWith("INSERT") && q.includes("DO UPDATE")) {
        const [id, url, secret, events, enabled] = params as [
          string,
          string,
          string,
          string | null,
          boolean,
        ];
        this.endpoints.set(id, { id, url, secret, events, enabled });
        return { rows: [] };
      }
      if (q.startsWith("SELECT") && q.includes("WHERE id =")) {
        const row = this.endpoints.get(String(params[0]));
        return { rows: row ? ([{ ...row }] as R[]) : [] };
      }
      if (q.startsWith("SELECT")) {
        const rows = [...this.endpoints.values()].sort((a, b) =>
          a.id.localeCompare(b.id),
        );
        return { rows: rows as R[] };
      }
      if (q.startsWith("DELETE")) {
        this.endpoints.delete(String(params[0]));
        return { rows: [] };
      }
    }

    if (q.includes("webhook_deliveries")) {
      if (q.startsWith("WITH claimed AS")) {
        const [now, limit, owner, leaseExpiresAt] = params as [
          number,
          number,
          string,
          number,
        ];
        const due = [...this.deliveries.values()]
          .filter(
            (d) =>
              (d.status === "pending" && d.next_attempt_at <= now) ||
              (d.status === "delivering" &&
                d.lease_expires_at !== null &&
                d.lease_expires_at <= now),
          )
          .sort(
            (a, b) =>
              a.next_attempt_at - b.next_attempt_at || a.id.localeCompare(b.id),
          )
          .slice(0, limit);
        for (const row of due) {
          row.status = "delivering";
          row.lease_owner = owner;
          row.lease_expires_at = leaseExpiresAt;
          row.updated_at = now;
        }
        return { rows: due.map((r) => ({ ...r })) as R[] };
      }
      if (q.startsWith("INSERT") && q.includes("DO NOTHING")) {
        const id = String(params[0]);
        if (this.deliveries.has(id)) return { rows: [] };
        this.deliveries.set(id, this.paramsToRow(params));
        return { rows: [{ id } as R] };
      }
      if (q.startsWith("INSERT") && q.includes("DO UPDATE")) {
        const id = String(params[0]);
        const row = this.paramsToRow(params);
        this.deliveries.set(id, row);
        return { rows: [] };
      }
      if (q.startsWith("SELECT") && q.includes("WHERE id =")) {
        const row = this.deliveries.get(String(params[0]));
        return { rows: row ? ([{ ...row }] as R[]) : [] };
      }
      if (q.startsWith("SELECT") && q.includes("status = 'failed'")) {
        const limit = params[0] as number | undefined;
        let rows = [...this.deliveries.values()]
          .filter((d) => d.status === "failed")
          .sort(
            (a, b) => b.updated_at - a.updated_at || a.id.localeCompare(b.id),
          );
        if (limit !== undefined) rows = rows.slice(0, limit);
        return { rows: rows as R[] };
      }
      if (q.startsWith("SELECT") && q.includes("next_attempt_at <=")) {
        const now = Number(params[0]);
        const limit = params[1] as number | undefined;
        let rows = [...this.deliveries.values()]
          .filter(
            (d) =>
              (d.status === "pending" && d.next_attempt_at <= now) ||
              (d.status === "delivering" &&
                d.lease_expires_at !== null &&
                d.lease_expires_at <= now),
          )
          .sort(
            (a, b) =>
              a.next_attempt_at - b.next_attempt_at || a.id.localeCompare(b.id),
          );
        if (limit !== undefined) rows = rows.slice(0, limit);
        return { rows: rows as R[] };
      }
      if (q.startsWith("SELECT")) {
        return { rows: [...this.deliveries.values()] as R[] };
      }
      if (q.startsWith("DELETE")) {
        this.deliveries.delete(String(params[0]));
        return { rows: [] };
      }
    }

    throw new Error(`Unhandled SQL: ${sql}`);
  }

  private paramsToRow(params: readonly unknown[]): StoredDeliveryRow {
    return {
      id: String(params[0]),
      event_id: String(params[1]),
      endpoint_id: String(params[2]),
      url: String(params[3]),
      status: params[4] as WebhookDelivery["status"],
      attempts: Number(params[5]),
      max_attempts: Number(params[6]),
      next_attempt_at: Number(params[7]),
      created_at: Number(params[8]),
      updated_at: Number(params[9]),
      delivered_at: params[10] === null ? null : Number(params[10]),
      response_status: params[11] === null ? null : Number(params[11]),
      last_error: params[12] === null ? null : String(params[12]),
      event_json: String(params[13]),
      lease_owner: null,
      lease_expires_at: null,
    };
  }
}

function sampleDelivery(id: string, nextAttemptAt = 1000): WebhookDelivery {
  return {
    id,
    eventId: `evt_${id}`,
    endpointId: "ep_1",
    url: "https://hooks.example.com/parabola",
    status: "pending",
    attempts: 0,
    maxAttempts: 5,
    nextAttemptAt,
    createdAt: 1000,
    updatedAt: 1000,
    event: {
      id: `evt_${id}`,
      type: "transfer.minted",
      createdAt: 1000,
      data: { id },
    },
  };
}

describe("Postgres webhook stores", () => {
  it("defines DDL for both webhook tables and due-delivery indexes", () => {
    expect(POSTGRES_WEBHOOK_SCHEMA_SQL).toContain("webhook_endpoints");
    expect(POSTGRES_WEBHOOK_SCHEMA_SQL).toContain("webhook_deliveries");
    expect(POSTGRES_WEBHOOK_SCHEMA_SQL).toContain(
      "idx_webhook_deliveries_status_next_attempt",
    );
  });

  it("supports endpoint CRUD and rejects duplicate create with false", async () => {
    const store = new PostgresWebhookEndpointStore(
      new FakePostgresWebhookClient(),
    );
    const ep: WebhookEndpoint = {
      id: "ep_1",
      url: "https://hooks.example.com",
      secret: "whsec_test",
      events: ["transfer.minted"],
      enabled: true,
    };

    expect(await store.create(ep)).toBe(true);
    expect(await store.create(ep)).toBe(false);
    expect(await store.get("ep_1")).toEqual(ep);
    expect(await store.list()).toHaveLength(1);

    await store.delete("ep_1");
    expect(await store.get("ep_1")).toBeUndefined();
  });

  it("prevents two dispatchers from claiming the same delivery and recovers expired leases", async () => {
    const store = new PostgresWebhookDeliveryStore(
      new FakePostgresWebhookClient(),
    );
    expect(await store.create(sampleDelivery("del_1", 1000))).toBe(true);
    expect(await store.create(sampleDelivery("del_1", 1000))).toBe(false);

    // Dispatcher A claims del_1 at t=1000 with a 5000ms lease
    const [claimedA, claimedB] = await Promise.all([
      store.claimDue(1000, 10, "dispatcher-a", 5000),
      store.claimDue(1000, 10, "dispatcher-b", 5000),
    ]);
    expect(claimedA.length + claimedB.length).toBe(1);

    // Before lease expiry (t=5999), nobody else can claim it
    expect(await store.claimDue(5999, 10, "dispatcher-c", 5000)).toHaveLength(
      0,
    );

    // After crashed dispatcher's lease expires (t=6000), dispatcher-c reclaims it
    const recovered = await store.claimDue(6000, 10, "dispatcher-c", 5000);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.id).toBe("del_1");
    expect(recovered[0]?.status).toBe("delivering");
  });
});
