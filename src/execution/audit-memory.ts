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

export class MemoryAuditLog implements AuditLog {
  private readonly entries: AuditEntry[] = [];

  async append(entry: AuditEntryInput): Promise<AuditEntry> {
    const previous = this.entries[this.entries.length - 1];
    const sequence = previous ? previous.sequence + 1 : 1;
    const previousHash = previous ? previous.hash : AUDIT_GENESIS_HASH;
    const built = buildAuditEntry(entry, sequence, previousHash);
    this.entries.push(built);
    return structuredClone(built);
  }

  async list(filter?: AuditFilter, page?: AuditPage): Promise<AuditListResult> {
    return filterAndPageAuditEntries(this.entries, filter, page);
  }

  async verify(): Promise<AuditVerificationResult> {
    return verifyAuditChain(this.entries);
  }
}
