import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertAuditLogConforms } from "../src/conformance/audit-log.js";
import {
  AUDIT_GENESIS_HASH,
  defaultCliActor,
  redactAuditDetails,
  verifyAuditChain,
} from "../src/execution/audit.js";
import { FileAuditLog } from "../src/execution/audit-file.js";
import { MemoryAuditLog } from "../src/execution/audit-memory.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "parabola-audit-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("AuditLog store conformance", () => {
  it("MemoryAuditLog conforms", async () => {
    await assertAuditLogConforms(() => new MemoryAuditLog());
  });

  it("FileAuditLog conforms", async () => {
    const dir = await makeTempDir();
    await assertAuditLogConforms(() => new FileAuditLog(dir));
  });
});

describe("AuditLog tamper detection and secret redaction", () => {
  it("detects a modified entry in FileAuditLog", async () => {
    const dir = await makeTempDir();
    const log = new FileAuditLog(dir);
    await log.append({
      action: "transfer.reconcile",
      actor: "op:1",
      target: "tx-1",
    });
    await log.append({
      action: "cursor.sync",
      actor: "op:2",
      target: "arc:testnet:burns",
    });

    const logPath = join(dir, "audit.ndjson");
    const lines = (await readFile(logPath, "utf8")).trim().split("\n");
    const tampered = JSON.parse(lines[0] as string) as Record<string, unknown>;
    tampered.actor = "op:attacker";
    lines[0] = JSON.stringify(tampered);
    await writeFile(logPath, `${lines.join("\n")}\n`, "utf8");

    const result = await log.verify();
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.index).toBe(0);
      expect(result.sequence).toBe(1);
    }
  });

  it("detects a removed entry in FileAuditLog", async () => {
    const dir = await makeTempDir();
    const log = new FileAuditLog(dir);
    await log.append({ action: "transfer.reconcile", actor: "op:1" });
    await log.append({ action: "cursor.sync", actor: "op:2" });
    await log.append({ action: "webhook.redeliver", actor: "op:3" });

    const logPath = join(dir, "audit.ndjson");
    const lines = (await readFile(logPath, "utf8")).trim().split("\n");
    // Remove the middle entry
    await writeFile(logPath, `${lines[0]}\n${lines[2]}\n`, "utf8");

    const result = await log.verify();
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.index).toBe(1);
      expect(result.sequence).toBe(3);
    }
  });

  it("detects a corrupted JSON line in FileAuditLog", async () => {
    const dir = await makeTempDir();
    const log = new FileAuditLog(dir);
    await log.append({ action: "transfer.reconcile", actor: "op:1" });
    await writeFile(join(dir, "audit.ndjson"), "{not-valid-json\n", "utf8");

    const result = await log.verify();
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.index).toBe(0);
      expect(result.reason).toContain("Corrupted JSON");
    }
  });

  it("redacts secrets in details and never persists them", () => {
    const redacted = redactAuditDetails({
      token: "tok-123",
      apiKey: "key-456",
      privateKey: "0xdeadbeef",
      password: "pw",
      bearer: "Bearer abc.def.ghi",
      stellarSecret: "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      rpcUrl: "https://user:pass@rpc.example.com/v1",
      safeField: "visible",
      count: 42n,
    });
    expect(redacted).toEqual({
      token: "[REDACTED]",
      apiKey: "[REDACTED]",
      privateKey: "[REDACTED]",
      password: "[REDACTED]",
      bearer: "[REDACTED]",
      stellarSecret: "[REDACTED]",
      rpcUrl: "https://[REDACTED]@rpc.example.com/v1",
      safeField: "visible",
      count: "42",
    });
  });

  it("verifyAuditChain returns genesis hash on empty chain", () => {
    expect(verifyAuditChain([])).toEqual({
      valid: true,
      count: 0,
      lastHash: AUDIT_GENESIS_HASH,
    });
  });

  it("defaultCliActor returns cli:<user>", () => {
    expect(defaultCliActor()).toMatch(/^cli:.+/);
  });
});
