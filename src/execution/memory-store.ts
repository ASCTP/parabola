import type { TransferPhase } from "../kernel/state.js";
import type {
  TransferChangeListener,
  TransferChangeUnsubscribe,
  TransferClaim,
  TransferDurationQuery,
  TransferLease,
  TransferListQuery,
  TransferPutOptions,
  TransferRecord,
  TransferStore,
} from "./contracts.js";
import { StaleLeaseError } from "./errors.js";
import {
  queryTransferRecords,
  type TransferPage,
  type TransferPageOptions,
  type TransferQuery,
} from "./query.js";
import {
  extractRecentDurations,
  matchesTransferQuery,
  migrateTransferRecord,
} from "./record.js";

function clone(record: TransferRecord): TransferRecord {
  return structuredClone(migrateTransferRecord(record));
}

export class MemoryTransferStore implements TransferStore {
  private readonly records = new Map<string, TransferRecord>();
  private readonly leases = new Map<string, TransferLease>();
  private readonly fencingTokens = new Map<string, number>();
  private readonly listeners = new Set<TransferChangeListener>();

  subscribe(listener: TransferChangeListener): TransferChangeUnsubscribe {
    this.listeners.add(listener);
    let active = true;
    return () => {
      if (!active) {
        return;
      }
      active = false;
      this.listeners.delete(listener);
    };
  }

  private emit(
    record: TransferRecord,
    previousPhase: TransferPhase | undefined,
  ): void {
    if (this.listeners.size === 0) {
      return;
    }
    for (const listener of [...this.listeners]) {
      try {
        listener({ record: clone(record), previousPhase });
      } catch {
        // Isolate subscriber failures from store writers.
      }
    }
  }

  private read(idempotencyKey: string): TransferRecord | undefined {
    const record = this.records.get(idempotencyKey);
    return record ? clone(record) : undefined;
  }

  async get(idempotencyKey: string): Promise<TransferRecord | undefined> {
    return this.read(idempotencyKey);
  }

  async list(query: TransferListQuery = {}): Promise<TransferRecord[]> {
    return [...this.records.values()]
      .map(clone)
      .filter((record) => matchesTransferQuery(record, query))
      .sort(
        (a, b) =>
          a.createdAt - b.createdAt ||
          a.idempotencyKey.localeCompare(b.idempotencyKey),
      );
  }

  async query(
    filter: TransferQuery = {},
    page: TransferPageOptions = {},
  ): Promise<TransferPage> {
    return queryTransferRecords([...this.records.values()], filter, page);
  }

  async listRecentDurations(query: TransferDurationQuery): Promise<number[]> {
    return extractRecentDurations([...this.records.values()], query);
  }

  async create(record: TransferRecord): Promise<boolean> {
    if (this.records.has(record.idempotencyKey)) {
      return false;
    }
    const stored = clone(record);
    this.records.set(record.idempotencyKey, stored);
    this.emit(stored, undefined);
    return true;
  }

  async put(
    record: TransferRecord,
    options?: TransferPutOptions,
  ): Promise<void> {
    const currentToken = this.fencingTokens.get(record.idempotencyKey) ?? 0;
    if (
      options?.fencingToken !== undefined &&
      options.fencingToken < currentToken
    ) {
      throw new StaleLeaseError(
        record.idempotencyKey,
        options.fencingToken,
        currentToken,
      );
    }
    const previousPhase = this.records.get(record.idempotencyKey)?.phase;
    const stored = clone(record);
    this.records.set(record.idempotencyKey, stored);
    this.emit(stored, previousPhase);
  }

  async delete(idempotencyKey: string): Promise<void> {
    this.records.delete(idempotencyKey);
    this.leases.delete(idempotencyKey);
  }

  async claim(
    idempotencyKey: string,
    owner: string,
    leaseMs: number,
  ): Promise<TransferClaim> {
    const record = await this.get(idempotencyKey);
    // No await between reading and setting the lease, or two concurrent claims both win.
    const now = Date.now();
    const lease = this.leases.get(idempotencyKey);
    if (lease && lease.expiresAt > now && lease.owner !== owner) {
      return { status: "busy", record };
    }
    const nextToken = (this.fencingTokens.get(idempotencyKey) ?? 0) + 1;
    this.fencingTokens.set(idempotencyKey, nextToken);
    this.leases.set(idempotencyKey, {
      owner,
      expiresAt: now + leaseMs,
      fencingToken: nextToken,
    });
    return record
      ? { status: "claimed", fencingToken: nextToken, record }
      : { status: "claimed", fencingToken: nextToken };
  }

  async renew(
    idempotencyKey: string,
    owner: string,
    leaseMs: number,
  ): Promise<boolean> {
    const now = Date.now();
    const lease = this.leases.get(idempotencyKey);
    if (!lease || lease.owner !== owner || lease.expiresAt <= now) {
      return false;
    }
    this.leases.set(idempotencyKey, {
      owner,
      expiresAt: now + leaseMs,
    });
    return true;
  }

  async release(idempotencyKey: string, owner: string): Promise<void> {
    const lease = this.leases.get(idempotencyKey);
    if (lease?.owner === owner) {
      this.leases.delete(idempotencyKey);
    }
  }
}
