import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApiServer } from "../src/api.js";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import { MemoryIndexerCursorStore } from "../src/indexer/cursor.js";
import {
  clearRegisteredLogSecrets,
  isKnownLogEvent,
  JsonLogger,
  MemoryLogger,
  PARABOLA_LOG_EVENTS,
  REDACTED_VALUE,
  registerLogSecret,
  type SettlementLogger,
  transferTraceId,
} from "../src/observability.js";
import { createStoreServer } from "../src/store-server.js";
import { WebhookDispatcher } from "../src/webhooks/dispatcher.js";
import { MemoryWebhookDeliveryStore } from "../src/webhooks/memory-store.js";
import { createIndexerWorker } from "../src/worker.js";

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...collectSourceFiles(full));
    } else if (full.endsWith(".ts")) {
      results.push(full);
    }
  }
  return results;
}

describe("canary secret redaction across components", () => {
  afterEach(() => {
    clearRegisteredLogSecrets();
  });

  it("never leaks canary secrets through API, store server, worker, or webhook dispatcher", async () => {
    const apiCanary = "CANARY_API_TOKEN_987654321_ABCDEFGH";
    const storeCanary = "CANARY_STORE_TOKEN_123456789_ABCDEFG";
    const webhookCanary = "CANARY_WEBHOOK_SECRET_ABCDEF";
    const workerCanary = "CANARY_WORKER_SECRET_XYZ789";
    registerLogSecret(workerCanary);

    const lines: string[] = [];
    const logger = new JsonLogger((line) => lines.push(line));

    // 1. API server
    const transferStore = new MemoryTransferStore();
    const cursorStore = new MemoryIndexerCursorStore();
    const apiServer = createApiServer({
      store: transferStore,
      cursorStore,
      host: "127.0.0.1",
      port: 0,
      token: apiCanary,
      logger,
    });
    const apiAddr = await apiServer.listen();
    try {
      await fetch(`${apiAddr.url}/transfers/order-canary`, {
        headers: { authorization: `Bearer ${apiCanary}` },
      });
    } finally {
      await apiServer.close();
    }

    // 2. Store server
    const storeServer = createStoreServer({
      transferStore,
      cursorStore,
      host: "127.0.0.1",
      port: 0,
      token: storeCanary,
      logger,
    });
    const storeAddr = await storeServer.listen();
    try {
      await fetch(`${storeAddr.url}/transfers/order-canary`, {
        headers: { authorization: `Bearer ${storeCanary}` },
      });
    } finally {
      await storeServer.close();
    }

    // 3. Indexer worker (emits an error containing a registered secret)
    const worker = createIndexerWorker({
      cursorStore,
      arc: {
        network: "testnet",
        startBlock: 1n,
        confirmations: 1,
        mints: false,
      },
      logger,
      runtime: {
        syncArcBurns: async () => {
          throw new Error(`RPC auth failed with ${workerCanary}`);
        },
        syncArcMints: async () => {
          throw new Error("unused");
        },
        syncStellarBurns: async () => {
          throw new Error("unused");
        },
        syncStellarMints: async () => {
          throw new Error("unused");
        },
      },
    });
    await worker.runOnce();

    // 4. Webhook dispatcher (endpoint secret appears in error response)
    const deliveryStore = new MemoryWebhookDeliveryStore();
    const dispatcher = new WebhookDispatcher({
      endpoints: [
        {
          id: "ep-canary",
          url: "https://example.com/hook",
          secret: webhookCanary,
        },
      ],
      store: deliveryStore,
      logger,
      maxAttempts: 1,
      now: () => 1_700_000_000_000,
      http: async () => {
        throw new Error(`upstream rejected secret ${webhookCanary}`);
      },
    });
    await dispatcher.enqueue({
      id: "evt-canary",
      type: "transfer.minted",
      createdAt: 1_700_000_000_000,
      data: { idempotencyKey: "order-canary" },
    });
    await dispatcher.dispatchDue(1_700_000_000_000);

    expect(lines.length).toBeGreaterThanOrEqual(5);
    const combinedOutput = lines.join("\n");
    expect(combinedOutput).not.toContain(apiCanary);
    expect(combinedOutput).not.toContain(storeCanary);
    expect(combinedOutput).not.toContain(webhookCanary);
    expect(combinedOutput).not.toContain(workerCanary);
    expect(combinedOutput).toContain(REDACTED_VALUE);
  });

  it("propagates the same correlation traceId for a transfer across API, store server, and dispatcher", async () => {
    const transferKey = "order-corr-42";
    const expectedTraceId = transferTraceId(transferKey);
    const logger = new MemoryLogger();
    const transferStore = new MemoryTransferStore();
    const cursorStore = new MemoryIndexerCursorStore();

    const apiServer = createApiServer({
      store: transferStore,
      cursorStore,
      host: "127.0.0.1",
      port: 0,
      logger,
    });
    const apiAddr = await apiServer.listen();
    try {
      await fetch(`${apiAddr.url}/transfers/${transferKey}`);
    } finally {
      await apiServer.close();
    }

    const storeServer = createStoreServer({
      transferStore,
      cursorStore,
      host: "127.0.0.1",
      port: 0,
      logger,
    });
    const storeAddr = await storeServer.listen();
    try {
      await fetch(`${storeAddr.url}/transfers/${transferKey}`);
    } finally {
      await storeServer.close();
    }

    const dispatcher = new WebhookDispatcher({
      endpoints: [
        {
          id: "ep-corr",
          url: "https://example.com/hook",
          secret: "whsec_corr_secret",
        },
      ],
      store: new MemoryWebhookDeliveryStore(),
      logger,
      http: async () => ({
        status: 200,
        ok: true,
        headers: new Headers(),
        text: async () => "ok",
      }),
    });
    await dispatcher.enqueue({
      id: "evt-corr",
      type: "transfer.minted",
      createdAt: 1_700_000_000_000,
      data: { idempotencyKey: transferKey },
    });
    await dispatcher.dispatchDue(1_700_000_000_000);

    const records = logger.snapshot();
    const transferRecords = records.filter(
      (r) => r.transferKey === transferKey,
    );
    expect(transferRecords.map((r) => r.component)).toEqual(
      expect.arrayContaining(["api", "store-server", "dispatcher"]),
    );
    for (const record of transferRecords) {
      expect(record.traceId).toBe(expectedTraceId);
    }
  });
});

describe("log event catalog enforcement", () => {
  function assertCatalogLogger(inner: SettlementLogger): SettlementLogger {
    return {
      log(record) {
        if (!isKnownLogEvent(record.event)) {
          throw new Error(`Unknown log event emitted: ${record.event}`);
        }
        inner.log(record);
      },
    };
  }

  it("fails when an emitter uses an unknown event name", () => {
    const logger = assertCatalogLogger(new MemoryLogger());
    expect(() =>
      logger.log({
        level: "info",
        component: "api",
        event: "api.undocumented.event",
        message: "Should fail catalog check",
      }),
    ).toThrow(/Unknown log event emitted: api\.undocumented\.event/);
  });

  it("ensures every literal log event emitted in src/ is registered in PARABOLA_LOG_EVENTS", () => {
    const files = collectSourceFiles(join(process.cwd(), "src"));
    const eventPattern = /logger\?\.log\(\{[\s\S]*?event:\s*"([^"]+)"/g;
    const foundEvents: string[] = [];

    for (const file of files) {
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(eventPattern)) {
        const eventName = match[1];
        if (eventName) {
          foundEvents.push(eventName);
          expect(
            Object.hasOwn(PARABOLA_LOG_EVENTS, eventName),
            `Undocumented event "${eventName}" in ${file}`,
          ).toBe(true);
        }
      }
    }

    expect(foundEvents.length).toBeGreaterThan(0);
  });
});
