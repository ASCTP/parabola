import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import {
  link,
  mkdir,
  readFile,
  readdir,
  rename,
  rmdir,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { TransferPhase } from "../kernel/state.js";
import type {
  TransferChangeListener,
  TransferChangeUnsubscribe,
  TransferClaim,
  TransferDurationQuery,
  TransferLease,
  TransferListQuery,
  TransferRecord,
  TransferStore,
} from "./contracts.js";
import {
  queryTransferRecords,
  type TransferPage,
  type TransferPageOptions,
  type TransferQuery,
} from "./query.js";
import { extractRecentDurations, matchesTransferQuery } from "./record.js";
import {
  type SchemaMigrationRegistry,
  transferSchemaRegistry,
} from "./schema-version.js";

const LEASE_LOCK_STALE_MS = 5_000;
const LEASE_LOCK_RETRY_MS = 10;
// Must exceed the stale window so waiters outlive a lock left by a dead process.
const LEASE_LOCK_TIMEOUT_MS = 15_000;
const BUSY_RETRIES = 50;
const DEFAULT_POLL_INTERVAL_MS = 500;

export interface FileTransferStoreOptions {
  /** Interval in milliseconds between modification-time polls while subscribers are attached. Default: 500. */
  pollIntervalMs?: number;
  /** Schema registry used to upgrade records on read. Default: the transfer schema registry. */
  registry?: SchemaMigrationRegistry<TransferRecord>;
}

interface ObservedFile {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino: number;
  phase: TransferPhase;
}

function isNodeError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

function isNotFound(err: unknown): boolean {
  return isNodeError(err) && err.code === "ENOENT";
}

function isAlreadyPresent(err: unknown): boolean {
  return isNodeError(err) && err.code === "EEXIST";
}

// Windows rejects file operations while another process has the path open.
function isSharingViolation(err: unknown): boolean {
  return (
    process.platform === "win32" &&
    isNodeError(err) &&
    (err.code === "EPERM" || err.code === "EACCES" || err.code === "EBUSY")
  );
}

async function retryBusy<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (err) {
      if (attempt >= BUSY_RETRIES || !isSharingViolation(err)) {
        throw err;
      }
      await delay(LEASE_LOCK_RETRY_MS);
    }
  }
}

export class FileTransferStore implements TransferStore {
  private readonly directory: string;
  private readonly pollIntervalMs: number;
  private readonly registry: SchemaMigrationRegistry<TransferRecord>;
  private readonly listeners = new Set<TransferChangeListener>();
  private readonly observed = new Map<string, ObservedFile>();
  private pollTimer: ReturnType<typeof setTimeout> | undefined;
  private watchActive = false;
  private polling = false;
  private swept = false;

  constructor(directory: string, options: FileTransferStoreOptions = {}) {
    this.directory = directory;
    this.registry =
      options.registry ??
      (transferSchemaRegistry as SchemaMigrationRegistry<TransferRecord>);
    const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    if (!Number.isInteger(pollIntervalMs) || pollIntervalMs <= 0) {
      throw new RangeError("pollIntervalMs must be a positive integer");
    }
    this.pollIntervalMs = pollIntervalMs;
  }

  subscribe(listener: TransferChangeListener): TransferChangeUnsubscribe {
    if (!this.watchActive) {
      this.seedObserved();
      this.watchActive = true;
      this.schedulePoll();
    }
    this.listeners.add(listener);
    let active = true;
    return () => {
      if (!active) {
        return;
      }
      active = false;
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.stopWatching();
      }
    };
  }

  private fileNameFor(idempotencyKey: string): string {
    return `${encodeURIComponent(idempotencyKey)}.json`;
  }

  private pathFor(idempotencyKey: string): string {
    return join(this.directory, this.fileNameFor(idempotencyKey));
  }

  private seedObserved(): void {
    this.observed.clear();
    let names: string[];
    try {
      names = readdirSync(this.directory);
    } catch (err) {
      if (isNotFound(err)) {
        return;
      }
      return;
    }

    for (const name of names) {
      if (!name.endsWith(".json")) {
        continue;
      }
      const filePath = join(this.directory, name);
      try {
        const info = statSync(filePath);
        const record = this.registry.upgrade(
          JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>,
        ).record;
        this.observed.set(name, {
          mtimeMs: info.mtimeMs,
          ctimeMs: info.ctimeMs,
          size: info.size,
          ino: info.ino,
          phase: record.phase,
        });
      } catch {
        // Ignore files that disappear or are malformed during initial scan.
      }
    }
  }

  private schedulePoll(): void {
    if (!this.watchActive || this.pollTimer !== undefined) {
      return;
    }
    this.pollTimer = setTimeout(() => {
      this.pollTimer = undefined;
      void this.pollOnce();
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  private stopWatching(): void {
    this.watchActive = false;
    if (this.pollTimer !== undefined) {
      clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }
    this.observed.clear();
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
        listener({ record: structuredClone(record), previousPhase });
      } catch {
        // Isolate subscriber failures from store writers and pollers.
      }
    }
  }

  private recordObservation(
    fileName: string,
    info: { mtimeMs: number; ctimeMs: number; size: number; ino: number },
    record: TransferRecord,
  ): void {
    const prev = this.observed.get(fileName);
    if (
      prev !== undefined &&
      prev.mtimeMs === info.mtimeMs &&
      prev.ctimeMs === info.ctimeMs &&
      prev.size === info.size &&
      prev.ino === info.ino &&
      prev.phase === record.phase
    ) {
      return;
    }
    this.observed.set(fileName, {
      mtimeMs: info.mtimeMs,
      ctimeMs: info.ctimeMs,
      size: info.size,
      ino: info.ino,
      phase: record.phase,
    });
    this.emit(record, prev?.phase);
  }

  private async notifyLocalWrite(record: TransferRecord): Promise<void> {
    if (!this.watchActive) {
      return;
    }
    const fileName = this.fileNameFor(record.idempotencyKey);
    try {
      const info = await stat(this.pathFor(record.idempotencyKey));
      if (!this.watchActive) {
        return;
      }
      this.recordObservation(fileName, info, record);
    } catch {
      // File may have been deleted concurrently.
    }
  }

  private async pollOnce(): Promise<void> {
    if (!this.watchActive || this.polling) {
      return;
    }
    this.polling = true;
    try {
      let names: string[];
      try {
        names = await readdir(this.directory);
      } catch (err) {
        if (isNotFound(err)) {
          this.observed.clear();
        }
        return;
      }

      const jsonNames = names.filter((name) => name.endsWith(".json"));
      const present = new Set(jsonNames);
      for (const existing of this.observed.keys()) {
        if (!present.has(existing)) {
          this.observed.delete(existing);
        }
      }

      for (const name of jsonNames) {
        if (!this.watchActive) {
          break;
        }
        const filePath = join(this.directory, name);
        let info: Awaited<ReturnType<typeof stat>>;
        try {
          info = await stat(filePath);
        } catch {
          continue;
        }
        const prev = this.observed.get(name);
        if (
          prev !== undefined &&
          prev.mtimeMs === info.mtimeMs &&
          prev.ctimeMs === info.ctimeMs &&
          prev.size === info.size &&
          prev.ino === info.ino
        ) {
          continue;
        }
        let record: TransferRecord;
        try {
          record = this.registry.upgrade(
            JSON.parse(await readFile(filePath, "utf8")) as Record<
              string,
              unknown
            >,
          ).record;
        } catch {
          continue;
        }
        if (!this.watchActive) {
          break;
        }
        this.recordObservation(name, info, record);
      }
    } finally {
      this.polling = false;
      if (this.watchActive) {
        this.schedulePoll();
      }
    }
  }

  private leasePathFor(idempotencyKey: string): string {
    return join(this.directory, `${encodeURIComponent(idempotencyKey)}.lease`);
  }

  private lockPath(): string {
    return join(this.directory, ".lease.lock");
  }

  private async writeJson(path: string, value: unknown): Promise<void> {
    const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporaryPath, JSON.stringify(value, null, 2), "utf8");
      await retryBusy(() => rename(temporaryPath, path));
    } catch (err) {
      await unlink(temporaryPath).catch(() => undefined);
      throw err;
    }
  }

  private async unlinkIfPresent(path: string): Promise<void> {
    try {
      await retryBusy(() => unlink(path));
    } catch (err) {
      if (!isNotFound(err)) {
        throw err;
      }
    }
  }

  private async readLease(
    idempotencyKey: string,
  ): Promise<TransferLease | undefined> {
    try {
      const raw = await retryBusy(() =>
        readFile(this.leasePathFor(idempotencyKey), "utf8"),
      );
      return JSON.parse(raw) as TransferLease;
    } catch (err) {
      if (isNotFound(err)) {
        return undefined;
      }
      throw err;
    }
  }

  private async isStale(path: string): Promise<boolean> {
    try {
      const info = await stat(path);
      return Date.now() - info.mtimeMs > LEASE_LOCK_STALE_MS;
    } catch (err) {
      if (isNotFound(err) || isSharingViolation(err)) {
        return false;
      }
      throw err;
    }
  }

  private async removeDirectory(path: string): Promise<void> {
    try {
      await retryBusy(() => rmdir(path));
    } catch (err) {
      if (!isNotFound(err)) {
        throw err;
      }
    }
  }

  /**
   * Removes a lock left by a dead process. A second directory lets only one
   * waiter do this, so a slow waiter cannot remove a newly acquired lock.
   */
  private async breakStaleLock(lockPath: string): Promise<void> {
    const guardPath = `${lockPath}.break`;
    try {
      await mkdir(guardPath);
    } catch (err) {
      if (!isAlreadyPresent(err) && !isSharingViolation(err)) {
        throw err;
      }
      if (await this.isStale(guardPath)) {
        await this.removeDirectory(guardPath);
      }
      return;
    }
    try {
      if (await this.isStale(lockPath)) {
        await this.removeDirectory(lockPath);
      }
    } finally {
      await this.removeDirectory(guardPath);
    }
  }

  /** Removes temporary files left by processes that died during a write. */
  private async sweepTemporaryFiles(): Promise<void> {
    for (const name of await readdir(this.directory)) {
      const path = join(this.directory, name);
      if (name.endsWith(".tmp") && (await this.isStale(path))) {
        await this.unlinkIfPresent(path);
      }
    }
  }

  private async withLeaseLock<T>(fn: () => Promise<T>): Promise<T> {
    await mkdir(this.directory, { recursive: true });
    const lockPath = this.lockPath();
    const deadline = Date.now() + LEASE_LOCK_TIMEOUT_MS;

    while (Date.now() < deadline) {
      try {
        await mkdir(lockPath);
      } catch (err) {
        if (!isAlreadyPresent(err) && !isSharingViolation(err)) {
          throw err;
        }
        if (await this.isStale(lockPath)) {
          await this.breakStaleLock(lockPath);
        }
        await delay(LEASE_LOCK_RETRY_MS);
        continue;
      }

      try {
        if (!this.swept) {
          await this.sweepTemporaryFiles();
          this.swept = true;
        }
        return await fn();
      } finally {
        await this.removeDirectory(lockPath).catch(() => undefined);
      }
    }

    throw new Error("Timed out acquiring the transfer lease lock");
  }

  async get(idempotencyKey: string): Promise<TransferRecord | undefined> {
    const path = this.pathFor(idempotencyKey);
    try {
      const raw = await retryBusy(() => readFile(path, "utf8"));
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const upgraded = this.registry.upgrade(parsed);
      if (upgraded.migrated) {
        await this.writeJson(path, upgraded.record);
      }
      return upgraded.record;
    } catch (err) {
      if (isNotFound(err)) {
        return undefined;
      }
      throw err;
    }
  }

  async list(query: TransferListQuery = {}): Promise<TransferRecord[]> {
    let names: string[];
    try {
      names = await readdir(this.directory);
    } catch (err) {
      if (isNotFound(err)) {
        return [];
      }
      throw err;
    }

    const records = await Promise.all(
      names
        .filter((name) => name.endsWith(".json"))
        .map(async (name) => {
          const idempotencyKey = decodeURIComponent(name.slice(0, -5));
          return this.get(idempotencyKey);
        }),
    );

    return records
      .filter((record): record is TransferRecord => record !== undefined)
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
    const records = await this.list();
    return queryTransferRecords(records, filter, page);
  }

  async listRecentDurations(query: TransferDurationQuery): Promise<number[]> {
    return extractRecentDurations(await this.list(), query);
  }

  async create(record: TransferRecord): Promise<boolean> {
    const stamped = this.registry.stamp(record);
    await mkdir(this.directory, { recursive: true });
    const path = this.pathFor(stamped.idempotencyKey);
    // Link a complete temporary file into place so no reader sees a partial record.
    const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporaryPath, JSON.stringify(stamped, null, 2), "utf8");
      await link(temporaryPath, path);
    } catch (err) {
      if (isAlreadyPresent(err)) {
        return false;
      }
      throw err;
    } finally {
      await unlink(temporaryPath).catch(() => undefined);
    }
    await this.notifyLocalWrite(stamped);
    return true;
  }

  async put(record: TransferRecord): Promise<void> {
    const stamped = this.registry.stamp(record);
    await mkdir(this.directory, { recursive: true });
    await this.writeJson(this.pathFor(stamped.idempotencyKey), stamped);
    await this.notifyLocalWrite(stamped);
  }

  async delete(idempotencyKey: string): Promise<void> {
    await this.withLeaseLock(async () => {
      await this.unlinkIfPresent(this.pathFor(idempotencyKey));
      await this.unlinkIfPresent(this.leasePathFor(idempotencyKey));
    });
    if (this.watchActive) {
      this.observed.delete(this.fileNameFor(idempotencyKey));
    }
  }

  async claim(
    idempotencyKey: string,
    owner: string,
    leaseMs: number,
  ): Promise<TransferClaim> {
    return this.withLeaseLock(async () => {
      const now = Date.now();
      const lease = await this.readLease(idempotencyKey);
      const record = await this.get(idempotencyKey);
      if (lease && lease.expiresAt > now && lease.owner !== owner) {
        return { status: "busy", record };
      }
      await this.writeJson(this.leasePathFor(idempotencyKey), {
        owner,
        expiresAt: now + leaseMs,
      });
      return record ? { status: "claimed", record } : { status: "claimed" };
    });
  }

  async renew(
    idempotencyKey: string,
    owner: string,
    leaseMs: number,
  ): Promise<boolean> {
    return this.withLeaseLock(async () => {
      const now = Date.now();
      const lease = await this.readLease(idempotencyKey);
      if (!lease || lease.owner !== owner || lease.expiresAt <= now) {
        return false;
      }
      await this.writeJson(this.leasePathFor(idempotencyKey), {
        owner,
        expiresAt: now + leaseMs,
      });
      return true;
    });
  }

  async release(idempotencyKey: string, owner: string): Promise<void> {
    await this.withLeaseLock(async () => {
      const lease = await this.readLease(idempotencyKey);
      if (lease?.owner === owner) {
        await this.unlinkIfPresent(this.leasePathFor(idempotencyKey));
      }
    });
  }
}
