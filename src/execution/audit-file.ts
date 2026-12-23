import { appendFile, mkdir, readFile, rmdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  AUDIT_GENESIS_HASH,
  type AuditEntry,
  type AuditEntryInput,
  type AuditFilter,
  type AuditListResult,
  type AuditLog,
  type AuditPage,
  type AuditVerificationResult,
  buildAuditEntry,
  filterAndPageAuditEntries,
  verifyAuditChain,
} from "./audit.js";

const LOCK_STALE_MS = 5_000;
const LOCK_RETRY_MS = 10;
const LOCK_ATTEMPTS = 200;

function isNodeError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

function isNotFound(err: unknown): boolean {
  return isNodeError(err) && err.code === "ENOENT";
}

function isAlreadyPresent(err: unknown): boolean {
  return isNodeError(err) && err.code === "EEXIST";
}

export class FileAuditLog implements AuditLog {
  private readonly directory: string;

  constructor(directory: string) {
    this.directory = directory;
  }

  private logPath(): string {
    return join(this.directory, "audit.ndjson");
  }

  private lockPath(): string {
    return join(this.directory, ".audit.lock");
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    await mkdir(this.directory, { recursive: true });
    const lockPath = this.lockPath();

    for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
      try {
        await mkdir(lockPath);
      } catch (err) {
        if (!isAlreadyPresent(err)) {
          throw err;
        }
        let stale = false;
        try {
          const info = await stat(lockPath);
          stale = Date.now() - info.mtimeMs > LOCK_STALE_MS;
        } catch (statErr) {
          if (isNotFound(statErr)) {
            continue;
          }
          throw statErr;
        }
        if (stale) {
          try {
            await rmdir(lockPath);
          } catch (removeErr) {
            if (!isNotFound(removeErr)) {
              throw removeErr;
            }
          }
          continue;
        }
        await delay(LOCK_RETRY_MS);
        continue;
      }

      try {
        return await fn();
      } finally {
        await rmdir(lockPath).catch(() => undefined);
      }
    }

    throw new Error("Timed out acquiring the audit log lock");
  }

  private async readRawLines(): Promise<string[]> {
    try {
      const content = await readFile(this.logPath(), "utf8");
      return content
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    } catch (err) {
      if (isNotFound(err)) {
        return [];
      }
      throw err;
    }
  }

  private async readEntries(): Promise<AuditEntry[]> {
    const lines = await this.readRawLines();
    return lines.map((line) => JSON.parse(line) as AuditEntry);
  }

  async append(entry: AuditEntryInput): Promise<AuditEntry> {
    return await this.withLock(async () => {
      const lines = await this.readRawLines();
      let sequence = 1;
      let previousHash = AUDIT_GENESIS_HASH;
      if (lines.length > 0) {
        const last = JSON.parse(
          lines[lines.length - 1] as string,
        ) as AuditEntry;
        sequence = last.sequence + 1;
        previousHash = last.hash;
      }
      const built = buildAuditEntry(entry, sequence, previousHash);
      await appendFile(this.logPath(), `${JSON.stringify(built)}\n`, "utf8");
      return structuredClone(built);
    });
  }

  async list(filter?: AuditFilter, page?: AuditPage): Promise<AuditListResult> {
    const entries = await this.readEntries();
    return filterAndPageAuditEntries(entries, filter, page);
  }

  async verify(): Promise<AuditVerificationResult> {
    const lines = await this.readRawLines();
    const entries: AuditEntry[] = [];
    for (let index = 0; index < lines.length; index += 1) {
      try {
        entries.push(JSON.parse(lines[index] as string) as AuditEntry);
      } catch {
        return {
          valid: false,
          count: lines.length,
          index,
          sequence: index + 1,
          reason: "Corrupted JSON entry",
        };
      }
    }
    return verifyAuditChain(entries);
  }
}
