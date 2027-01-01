import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApiServer, createStoreServer } from "../src/api.js";
import { main } from "../src/cli.js";
import { assertAuditLogConforms } from "../src/conformance/audit-log.js";
import {
  AUDIT_GENESIS_HASH,
  defaultCliActor,
  redactAuditDetails,
  verifyAuditChain,
} from "../src/execution/audit.js";
import { FileAuditLog } from "../src/execution/audit-file.js";
import { MemoryAuditLog } from "../src/execution/audit-memory.js";
import { RemoteAuditLog } from "../src/execution/audit-remote.js";
import type { TransferRecord } from "../src/execution/contracts.js";
import { FileTransferStore } from "../src/execution/file-store.js";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import { reconcileTransfer } from "../src/execution/reconciler.js";
import { MemoryIndexerCursorStore } from "../src/indexer/cursor.js";
import { createSettlementRuntime } from "../src/runtime.js";
import { WebhookDispatcher } from "../src/webhooks/dispatcher.js";
import { WebhookEndpointManager } from "../src/webhooks/endpoint-manager.js";
import { MemoryWebhookEndpointStore } from "../src/webhooks/endpoint-memory-store.js";
import { MemoryWebhookDeliveryStore } from "../src/webhooks/memory-store.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "parabola-audit-"));
  tempDirs.push(dir);
  return dir;
}

function sampleTransfer(idempotencyKey = "tx-audit-1"): TransferRecord {
  const now = Date.now();
  return {
    idempotencyKey,
    phase: "burning",
    from: "arc",
    to: "stellar",
    network: "testnet",
    amount: "10.00",
    recipient: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    createdAt: now,
    updatedAt: now,
  };
}

function createBufferIo() {
  let out = "";
  let err = "";
  return {
    io: {
      stdout: { write: (chunk: string) => (out += chunk) },
      stderr: { write: (chunk: string) => (err += chunk) },
    },
    stdout: () => out,
    stderr: () => err,
  };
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

  it("RemoteAuditLog conforms", async () => {
    const storeServer = createStoreServer({
      transferStore: new MemoryTransferStore(),
      auditLog: new MemoryAuditLog(),
      port: 0,
      token: "store-secret-audit-log-test-token-0123456789",
    });
    const address = await storeServer.listen();
    try {
      await assertAuditLogConforms(
        () =>
          new RemoteAuditLog({
            url: address.url,
            token: "store-secret-audit-log-test-token-0123456789",
          }),
      );
    } finally {
      await storeServer.close();
    }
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

describe("AuditLog integration with library mutations", () => {
  it("records transfer.reconcile from reconcileTransfer", async () => {
    const store = new MemoryTransferStore();
    await store.create(sampleTransfer("tx-lib-1"));
    const auditLog = new MemoryAuditLog();

    await reconcileTransfer(store, {
      idempotencyKey: "tx-lib-1",
      evidence: { burnTxHash: "0xabc123" },
      auditLog,
      actor: "operator:lib",
    });

    const listed = await auditLog.list();
    expect(listed.total).toBe(1);
    expect(listed.entries[0]?.action).toBe("transfer.reconcile");
    expect(listed.entries[0]?.actor).toBe("operator:lib");
    expect(listed.entries[0]?.target).toBe("tx-lib-1");
  });

  it("records webhook.redeliver and webhook.endpoint.* without secrets", async () => {
    const auditLog = new MemoryAuditLog();
    const endpointStore = new MemoryWebhookEndpointStore();
    const manager = new WebhookEndpointManager(endpointStore, {
      auditLog,
      actor: "operator:hooks",
    });

    const endpoint = {
      id: "ep-1",
      url: "https://hooks.example.com/parabola",
      secret: "whsec_super_secret_value_123456",
    };
    await manager.create(endpoint);
    await manager.update({ ...endpoint, enabled: false });

    const deliveryStore = new MemoryWebhookDeliveryStore();
    const dispatcher = new WebhookDispatcher({
      endpoints: [endpoint],
      store: deliveryStore,
      auditLog,
      actor: "operator:hooks",
      http: async () => new Response("bad", { status: 400 }),
    });
    const [delivery] = await dispatcher.enqueue({
      id: "evt-1",
      type: "transfer.minted",
      createdAt: Date.now(),
      data: { idempotencyKey: "tx-1" },
    });
    await dispatcher.dispatchDue();
    if (!delivery) {
      throw new Error("Expected enqueued delivery");
    }
    await dispatcher.redeliver(delivery.id);

    await manager.remove("ep-1");

    const listed = await auditLog.list();
    const actions = listed.entries.map((e) => e.action);
    expect(actions).toEqual([
      "webhook.endpoint.create",
      "webhook.endpoint.update",
      "webhook.redeliver",
      "webhook.endpoint.remove",
    ]);
    expect(JSON.stringify(listed.entries)).not.toContain(endpoint.secret);
    expect((await auditLog.verify()).valid).toBe(true);
  });
});

describe("AuditLog HTTP API routes and CLI commands", () => {
  it("records mutating API routes and exposes read-only /audit and /audit/verify", async () => {
    const store = new MemoryTransferStore();
    await store.create(sampleTransfer("tx-api-1"));
    const cursorStore = new MemoryIndexerCursorStore();
    const auditLog = new MemoryAuditLog();

    const api = createApiServer({
      store,
      cursorStore,
      auditLog,
      port: 0,
      token: "api-secret-token-audit-route-test-0123456789",
      resolveActor: (req) =>
        typeof req.headers["x-operator"] === "string"
          ? req.headers["x-operator"]
          : undefined,
    });
    const address = await api.listen();
    try {
      const headers = {
        authorization: "Bearer api-secret-token-audit-route-test-0123456789",
        "content-type": "application/json",
        "x-operator": "alice@example.com",
      };
      const reconcileRes = await fetch(
        `${address.url}/transfers/tx-api-1/reconcile`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ burnTxHash: "0xdeadbeef" }),
        },
      );
      expect(reconcileRes.status).toBe(200);

      // POST /audit must be rejected (read-only API)
      const postAudit = await fetch(`${address.url}/audit`, {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "fake", actor: "fake" }),
      });
      expect(postAudit.status).toBe(405);

      const listRes = await fetch(
        `${address.url}/audit?actor=alice%40example.com`,
        { headers },
      );
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as {
        total: number;
        entries: Array<{ action: string; actor: string; target: string }>;
      };
      expect(listBody.total).toBe(1);
      expect(listBody.entries[0]?.action).toBe("transfer.reconcile");
      expect(listBody.entries[0]?.actor).toBe("alice@example.com");
      expect(listBody.entries[0]?.target).toBe("tx-api-1");
      expect(JSON.stringify(listBody)).not.toContain(
        "api-secret-token-audit-route-test-0123456789",
      );

      const verifyRes = await fetch(`${address.url}/audit/verify`, { headers });
      expect(verifyRes.status).toBe(200);
      const verifyBody = (await verifyRes.json()) as {
        valid: boolean;
        count: number;
      };
      expect(verifyBody.valid).toBe(true);
      expect(verifyBody.count).toBe(1);
    } finally {
      await api.close();
    }
  });

  it("supports parabola reconcile, audit list, and audit verify in CLI", async () => {
    const dir = await makeTempDir();
    const storeDir = join(dir, "transfers");
    const auditDir = join(dir, "audit");
    const store = new FileTransferStore(storeDir);
    await store.create(sampleTransfer("tx-cli-1"));

    const reconcileIo = createBufferIo();
    const reconcileCode = await main(
      [
        "reconcile",
        "--store-dir",
        storeDir,
        "--audit-dir",
        auditDir,
        "--key",
        "tx-cli-1",
        "--burn-tx",
        "0xburn123",
      ],
      reconcileIo.io,
    );
    expect(reconcileCode).toBe(0);

    const listIo = createBufferIo();
    const listCode = await main(
      ["audit", "list", "--audit-dir", auditDir, "--json"],
      listIo.io,
    );
    expect(listCode).toBe(0);
    const parsed = JSON.parse(listIo.stdout()) as {
      total: number;
      entries: Array<{ action: string; actor: string; target: string }>;
    };
    expect(parsed.total).toBe(1);
    expect(parsed.entries[0]?.action).toBe("transfer.reconcile");
    expect(parsed.entries[0]?.actor).toMatch(/^cli:.+/);
    expect(parsed.entries[0]?.target).toBe("tx-cli-1");

    const verifyIo = createBufferIo();
    const verifyCode = await main(
      ["audit", "verify", "--audit-dir", auditDir],
      verifyIo.io,
    );
    expect(verifyCode).toBe(0);
    expect(verifyIo.stdout()).toContain("Audit log valid (1 entries");

    // Tamper with the file and verify CLI exits 1
    const logPath = join(auditDir, "audit.ndjson");
    const raw = await readFile(logPath, "utf8");
    await writeFile(logPath, raw.replace("tx-cli-1", "tx-tampered"), "utf8");

    const badVerifyIo = createBufferIo();
    const badCode = await main(
      ["audit", "verify", "--audit-dir", auditDir],
      badVerifyIo.io,
    );
    expect(badCode).toBe(1);
    expect(badVerifyIo.stderr()).toContain("Audit log invalid");
  });

  it("runtime wires auditLog into reconcile", async () => {
    const store = new MemoryTransferStore();
    await store.create(sampleTransfer("tx-rt-1"));
    const auditLog = new MemoryAuditLog();
    const runtime = createSettlementRuntime(store, {
      auditLog,
      actor: "runtime:op",
    });

    await runtime.reconcile({
      idempotencyKey: "tx-rt-1",
      evidence: { burnTxHash: "0x111" },
    });

    const listed = await auditLog.list();
    expect(listed.total).toBe(1);
    expect(listed.entries[0]?.actor).toBe("runtime:op");
  });
});
