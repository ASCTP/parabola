import type {
  TransferClaim,
  TransferRecord,
  TransferStore,
} from "../execution/contracts.js";
import {
  type PostgresStoreOptions,
  type ResolvedPostgresTables,
  resolvePostgresTables,
  type SqlClient,
} from "./contracts.js";

function serializeRecord(record: TransferRecord): string {
  return JSON.stringify(record, (_key, value) =>
    typeof value === "bigint" ? value.toString() : value,
  );
}

function deserializeRecord(raw: unknown): TransferRecord {
  if (typeof raw === "string") {
    return JSON.parse(raw) as TransferRecord;
  }
  return structuredClone(raw) as TransferRecord;
}

function assertPositiveLeaseMs(leaseMs: number): void {
  if (!Number.isInteger(leaseMs) || leaseMs <= 0) {
    throw new RangeError("leaseMs must be a positive integer");
  }
}

function assertOwner(owner: string): void {
  if (typeof owner !== "string" || owner.trim() === "") {
    throw new RangeError("owner must not be empty");
  }
}

export class PostgresTransferStore implements TransferStore {
  private readonly client: SqlClient;
  private readonly tables: ResolvedPostgresTables;

  constructor(client: SqlClient, options: PostgresStoreOptions = {}) {
    this.client = client;
    this.tables = resolvePostgresTables(options);
  }

  async get(idempotencyKey: string): Promise<TransferRecord | undefined> {
    const res = await this.client.query<{ record: unknown }>(
      `SELECT record FROM ${this.tables.transfers} WHERE idempotency_key = $1`,
      [idempotencyKey],
    );
    const row = res.rows[0];
    return row ? deserializeRecord(row.record) : undefined;
  }

  async list(): Promise<TransferRecord[]> {
    const res = await this.client.query<{ record: unknown }>(
      `SELECT record FROM ${this.tables.transfers} ORDER BY created_at ASC, idempotency_key ASC`,
    );
    return res.rows.map((row) => deserializeRecord(row.record));
  }

  async create(record: TransferRecord): Promise<boolean> {
    const res = await this.client.query(
      `INSERT INTO ${this.tables.transfers} (
        idempotency_key, phase, from_chain, to_chain, network, created_at, updated_at, record
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
      ON CONFLICT (idempotency_key) DO NOTHING`,
      [
        record.idempotencyKey,
        record.phase,
        record.from,
        record.to,
        record.network,
        record.createdAt,
        record.updatedAt,
        serializeRecord(record),
      ],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async put(record: TransferRecord): Promise<void> {
    await this.client.query(
      `INSERT INTO ${this.tables.transfers} (
        idempotency_key, phase, from_chain, to_chain, network, created_at, updated_at, record
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
      ON CONFLICT (idempotency_key) DO UPDATE SET
        phase = EXCLUDED.phase,
        from_chain = EXCLUDED.from_chain,
        to_chain = EXCLUDED.to_chain,
        network = EXCLUDED.network,
        created_at = EXCLUDED.created_at,
        updated_at = EXCLUDED.updated_at,
        record = EXCLUDED.record`,
      [
        record.idempotencyKey,
        record.phase,
        record.from,
        record.to,
        record.network,
        record.createdAt,
        record.updatedAt,
        serializeRecord(record),
      ],
    );
  }

  async delete(idempotencyKey: string): Promise<void> {
    await this.client.query(
      `DELETE FROM ${this.tables.transfers} WHERE idempotency_key = $1`,
      [idempotencyKey],
    );
    await this.client.query(
      `DELETE FROM ${this.tables.leases} WHERE idempotency_key = $1`,
      [idempotencyKey],
    );
  }

  async claim(
    idempotencyKey: string,
    owner: string,
    leaseMs: number,
  ): Promise<TransferClaim> {
    assertOwner(owner);
    assertPositiveLeaseMs(leaseMs);

    const claimRes = await this.client.query<{ owner: string }>(
      `INSERT INTO ${this.tables.leases} (idempotency_key, owner, expires_at)
      VALUES ($1, $2, NOW() + ($3 * INTERVAL '1 millisecond'))
      ON CONFLICT (idempotency_key) DO UPDATE
      SET owner = EXCLUDED.owner, expires_at = EXCLUDED.expires_at
      WHERE ${this.tables.leases}.owner = EXCLUDED.owner
         OR ${this.tables.leases}.expires_at <= NOW()
      RETURNING owner`,
      [idempotencyKey, owner, leaseMs],
    );

    const record = await this.get(idempotencyKey);
    const claimed = claimRes.rows.length > 0 || (claimRes.rowCount ?? 0) > 0;
    if (!claimed) {
      return record ? { status: "busy", record } : { status: "busy" };
    }
    return record ? { status: "claimed", record } : { status: "claimed" };
  }

  async renew(
    idempotencyKey: string,
    owner: string,
    leaseMs: number,
  ): Promise<boolean> {
    assertOwner(owner);
    assertPositiveLeaseMs(leaseMs);

    const res = await this.client.query(
      `UPDATE ${this.tables.leases}
      SET expires_at = NOW() + ($3 * INTERVAL '1 millisecond')
      WHERE idempotency_key = $1 AND owner = $2 AND expires_at > NOW()`,
      [idempotencyKey, owner, leaseMs],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async release(idempotencyKey: string, owner: string): Promise<void> {
    assertOwner(owner);

    await this.client.query(
      `DELETE FROM ${this.tables.leases} WHERE idempotency_key = $1 AND owner = $2`,
      [idempotencyKey, owner],
    );
  }
}
