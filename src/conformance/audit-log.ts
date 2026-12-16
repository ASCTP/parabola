import {
  AUDIT_GENESIS_HASH,
  type AuditLog,
  computeAuditEntryHash,
} from "../execution/audit.js";
import { ConformanceError } from "./chain-adapter.js";

function assert(condition: unknown, message: string): void {
  if (!condition) {
    throw new ConformanceError("audit-log", message);
  }
}

export async function assertAuditLogConforms(
  createLog: () => AuditLog | Promise<AuditLog>,
): Promise<void> {
  const log = await createLog();

  // 1. Empty state
  const emptyList = await log.list();
  assert(
    emptyList.entries.length === 0,
    "Empty audit log must return 0 entries",
  );
  assert(emptyList.total === 0, "Empty audit log total must be 0");
  assert(emptyList.hasMore === false, "Empty audit log hasMore must be false");

  const emptyVerify = await log.verify();
  assert(emptyVerify.valid === true, "Empty audit log must verify as valid");
  if (emptyVerify.valid) {
    assert(emptyVerify.count === 0, "Empty audit log verify count must be 0");
    assert(
      emptyVerify.lastHash === AUDIT_GENESIS_HASH,
      "Empty audit log lastHash must be AUDIT_GENESIS_HASH",
    );
  }

  // 2. Append chained entries with secret redaction
  const first = await log.append({
    action: "transfer.reconcile",
    actor: "operator:alice",
    target: "tx-1",
    timestamp: 1_700_000_001_000,
    details: {
      changed: true,
      apiKey: "super-secret-api-key",
      nested: { token: "Bearer secret-token", safe: "value" },
    },
  });
  assert(first.sequence === 1, "First entry sequence must be 1");
  assert(
    first.previousHash === AUDIT_GENESIS_HASH,
    "First entry previousHash must be AUDIT_GENESIS_HASH",
  );
  assert(
    first.hash === computeAuditEntryHash(first),
    "First entry hash must match computeAuditEntryHash",
  );
  assert(
    first.details?.apiKey === "[REDACTED]",
    "Secret keys in details must be redacted",
  );
  assert(
    (first.details?.nested as Record<string, unknown>)?.token === "[REDACTED]",
    "Nested secret keys in details must be redacted",
  );
  assert(
    (first.details?.nested as Record<string, unknown>)?.safe === "value",
    "Non-secret details must be preserved",
  );

  const second = await log.append({
    action: "cursor.sync",
    actor: "operator:bob",
    target: "arc:testnet:burns",
    timestamp: 1_700_000_002_000,
    outcome: "ok",
    details: { matched: 2 },
  });
  assert(second.sequence === 2, "Second entry sequence must be 2");
  assert(
    second.previousHash === first.hash,
    "Second entry previousHash must equal first entry hash",
  );
  assert(
    second.hash === computeAuditEntryHash(second),
    "Second entry hash must match computeAuditEntryHash",
  );

  const third = await log.append({
    action: "webhook.redeliver",
    actor: "operator:alice",
    target: "del-1",
    timestamp: 1_700_000_003_000,
    outcome: "error",
  });
  assert(third.sequence === 3, "Third entry sequence must be 3");
  assert(
    third.previousHash === second.hash,
    "Third entry previousHash must equal second entry hash",
  );

  // 3. Filtering
  const byActor = await log.list({ actor: "operator:alice" });
  assert(byActor.total === 2, "Filter by actor must return 2 entries");
  assert(
    byActor.entries.length === 2,
    "Filter by actor entries length must be 2",
  );

  const byAction = await log.list({ action: "cursor.sync" });
  assert(byAction.total === 1, "Filter by action must return 1 entry");
  assert(
    byAction.entries[0]?.target === "arc:testnet:burns",
    "Filter by action returned wrong entry",
  );

  const byOutcome = await log.list({ outcome: "error" });
  assert(byOutcome.total === 1, "Filter by outcome must return 1 entry");
  assert(
    byOutcome.entries[0]?.sequence === 3,
    "Filter by outcome returned wrong entry",
  );

  const byTime = await log.list({
    since: 1_700_000_002_000,
    until: 1_700_000_002_500,
  });
  assert(byTime.total === 1, "Filter by since/until must return 1 entry");
  assert(
    byTime.entries[0]?.sequence === 2,
    "Filter by time returned wrong entry",
  );

  // 4. Pagination
  const page1 = await log.list(undefined, { limit: 2, offset: 0 });
  assert(page1.total === 3, "Page 1 total must be 3");
  assert(page1.entries.length === 2, "Page 1 must return 2 entries");
  assert(page1.hasMore === true, "Page 1 hasMore must be true");

  const page2 = await log.list(undefined, { limit: 2, offset: 2 });
  assert(page2.total === 3, "Page 2 total must be 3");
  assert(page2.entries.length === 1, "Page 2 must return 1 entry");
  assert(page2.hasMore === false, "Page 2 hasMore must be false");

  // 5. Verification
  const verified = await log.verify();
  assert(verified.valid === true, "Untampered audit log must verify as valid");
  if (verified.valid) {
    assert(verified.count === 3, "Verify count must be 3");
    assert(
      verified.lastHash === third.hash,
      "Verify lastHash must equal last entry hash",
    );
  }
}
