import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiServer, type ApiServerOptions } from "../src/api.js";
import { transferLogFields } from "../src/correlation.js";
import type { TransferRecord } from "../src/execution/contracts.js";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import { RemoteTransferStore } from "../src/execution/remote-store.js";
import {
  watchArcBurns,
  type ArcLogSubscriptionTransport,
} from "../src/indexer/arc-watch.js";
import { MemoryIndexerCursorStore } from "../src/indexer/cursor.js";
import {
  emitLog,
  PARABOLA_LOG_EVENTS,
  type SettlementLogEvent,
} from "../src/logging.js";
import {
  JsonLogger,
  MemoryLogger,
  registerSecret,
  type SettlementLogRecord,
} from "../src/observability.js";
import { createStoreServer } from "../src/store-server.js";
import {
  MemoryWebhookDeliveryStore,
  MemoryWebhookEndpointStore,
  transferWebhookEvent,
  WebhookDispatcher,
  WebhookEndpointManager,
} from "../src/webhooks/index.js";
import {
  createIndexerWorker,
  type IndexerWorkerOptions,
} from "../src/worker.js";

const servers: { close(): Promise<void> }[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

function transfer(overrides: Partial<TransferRecord> = {}): TransferRecord {
  return {
    idempotencyKey: "order-1",
    phase: "burned",
    from: "arc",
    to: "stellar",
    network: "testnet",
    amount: "10",
    recipient: "GRECIPIENT",
    burnTxHash: `0x${"a".repeat(64)}`,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

/** Records every line a component writes through JsonLogger. */
function capture() {
  const lines: string[] = [];
  const logger = new JsonLogger((line) => lines.push(line));
  const records = () =>
    lines.map((line) => JSON.parse(line) as SettlementLogRecord);
  return { lines, logger, records };
}

function emptySync() {
  return {
    summary: {
      reconciled: [],
      unmatched: [],
      ambiguous: [],
      skipped: [],
      busy: [],
    },
    rewound: false,
  };
}

function workerRuntime(syncArcBurns: () => Promise<unknown>) {
  return {
    syncArcBurns,
    syncArcMints: async () => emptySync(),
    syncStellarBurns: async () => emptySync(),
    syncStellarMints: async () => emptySync(),
  } as unknown as IndexerWorkerOptions["runtime"];
}

function arcWorker(
  syncArcBurns: () => Promise<unknown>,
  logger: IndexerWorkerOptions["logger"],
) {
  return createIndexerWorker({
    runtime: workerRuntime(syncArcBurns),
    cursorStore: new MemoryIndexerCursorStore(),
    arc: { network: "testnet", startBlock: 1n, confirmations: 0, mints: false },
    logger,
  });
}

/** Secrets the process holds. They have no recognizable shape, so only registration catches them. */
const CANARY = {
  apiToken: "canaryApi0Kq8ZrW2mXv7Lp4Tn9Bs6Hd1",
  secondApiToken: "canaryApi1Yt5RfC3nJw8Qe2Mk7Ug4Pz",
  storeToken: "canaryStore9Vb3XsN6hGj1Lc8Wd5Fa0",
  remoteToken: "canaryRemote2Hm7DkP4tRy9Zx6Bq3Ev",
  webhookSecret: "canaryHook4Jn8SwT1gKu6Xc2Rf9Lb7",
  rotatedSecret: "canaryRotated7Zq3GvM5pYh8Nd1Kt6",
};
/** A wrong token a caller sends. The process never registers it, so no log may carry it at all. */
const PRESENTED = "canaryPresented5Lw9CjF2sXe7Ha4Ro";

/** An error text that quotes every secret the way a driver or upstream might. */
const LEAK = `upstream said ${Object.values(CANARY).join(" and ")} at https://user:pw-canary@rpc.example/?token=query-canary`;

function expectNoCanary(lines: readonly string[]) {
  const output = lines.join("\n");
  const secrets = [...Object.values(CANARY), PRESENTED];
  for (const secret of [...secrets, "pw-canary", "query-canary"]) {
    expect(output).not.toContain(secret);
  }
}

describe("canary secrets", () => {
  it("never reach the output of any component", async () => {
    const { lines, logger, records } = capture();
    // Registered by constructing the clients and servers that hold them, never by hand.
    new RemoteTransferStore({
      url: "http://127.0.0.1:1",
      token: CANARY.remoteToken,
    });
    const deliveries = new MemoryWebhookDeliveryStore();
    const endpoints = new MemoryWebhookEndpointStore();
    const manager = new WebhookEndpointManager(endpoints);
    await manager.create({
      id: "endpoint-1",
      url: "https://hooks.example/transfers",
      secret: CANARY.webhookSecret,
    });
    await manager.rotate("endpoint-1", {
      overlapMs: 60_000,
      secret: CANARY.rotatedSecret,
    });

    const failing = new MemoryTransferStore();
    failing.get = async () => {
      throw new Error(LEAK);
    };
    const auth = { baseDelayMs: 0, maxFailedAttempts: 2 };
    const api = createApiServer({
      store: failing,
      cursorStore: new MemoryIndexerCursorStore(),
      port: 0,
      token: CANARY.apiToken,
      tokens: [CANARY.secondApiToken],
      auth,
      logger,
    });
    const store = createStoreServer({
      transferStore: failing,
      port: 0,
      token: CANARY.storeToken,
      auth,
      logger,
    });
    servers.push(api, store);

    for (const [server, token] of [
      [api, CANARY.apiToken],
      [store, CANARY.storeToken],
    ] as const) {
      const { url } = await server.listen();
      const get = (path: string, bearer: string) =>
        fetch(`${url}${path}`, {
          headers: { authorization: `Bearer ${bearer}` },
        });
      expect((await get("/transfers/order-1", token)).status).toBe(500);
      // A caller that puts its token in the path must not log it as a transfer key.
      expect((await get(`/transfers/${token}`, token)).status).toBe(500);
      await get("/transfers/order-1", PRESENTED);
      await get("/transfers/order-1", PRESENTED);
      expect((await get("/transfers/order-1", token)).status).toBe(429);
    }

    await arcWorker(async () => {
      throw new Error(LEAK);
    }, logger).runOnce();

    const watcher = watchArcBurns(new MemoryTransferStore(), {
      network: "testnet",
      startBlock: 1n,
      stream: `arc:${CANARY.storeToken}`,
      cursorStore: new MemoryIndexerCursorStore(),
      transport: idleTransport(),
      logger,
    });
    await watcher.ready;
    await watcher.stop();

    let now = 1_700_000_000_000;
    const dispatcher = new WebhookDispatcher({
      endpointStore: endpoints,
      store: deliveries,
      maxAttempts: 2,
      now: () => now,
      logger,
      http: async (_url, request) => {
        throw new Error(
          `${LEAK} ${request.headers["x-parabola-signature"]} x-parabola-signature: sig-canary`,
        );
      },
    });
    const [delivery] = await dispatcher.enqueue(
      transferWebhookEvent(transfer(), { id: "evt-1" }),
    );
    await dispatcher.dispatchDue();
    now += 120_000;
    await dispatcher.dispatchDue();
    await dispatcher.redeliver(delivery?.id as string);

    expectNoCanary(lines);
    expect(lines.join("\n")).not.toMatch(/sig-canary|v1=[0-9a-f]{16}/);

    // Every component logged, and the only event missing is the one that needs a success.
    const seen = new Set(records().map((record) => record.component));
    expect([...seen].sort()).toEqual([
      "api",
      "indexer",
      "store-server",
      "webhook-dispatcher",
      "worker",
    ]);
    const events = new Set(records().map((record) => record.event));
    expect(
      Object.keys(PARABOLA_LOG_EVENTS).filter((name) => !events.has(name)),
    ).toEqual(["indexer.transfer.reconciled", "webhook.delivery.delivered"]);
  });

  it("are masked in a custom logger that does no redaction of its own", async () => {
    const received: SettlementLogRecord[] = [];
    await arcWorker(
      async () => {
        throw new Error(`denied for ${CANARY.apiToken}`);
      },
      { log: (record: SettlementLogRecord) => void received.push(record) },
    ).runOnce();

    expect(received).toHaveLength(1);
    expectNoCanary([JSON.stringify(received)]);
    // Loggers written before the schema still find their fields.
    expect(received[0]?.timestamp).toBe(received[0]?.time);
    expect(received[0]?.fields).toEqual(received[0]?.context);
  });

  it("are masked under sensitive keys, inside nested values, and as object keys", () => {
    const { lines, logger } = capture();
    registerSecret("registered-canary");
    logger.log({
      level: "info",
      component: "app",
      event: "custom.event",
      message: "using registered-canary now",
      transferKey: "registered-canary",
      context: {
        secret: "k1-canary",
        apiToken: "k2-canary",
        Authorization: "k3-canary",
        privateKey: "k4-canary",
        signature: "k5-canary",
        nested: [{ deep: { text: "x registered-canary y" } }],
        headers: { "registered-canary": 1 },
        cause: new Error("failed with registered-canary"),
      },
    });
    expect(lines[0]).not.toContain("canary");
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      message: "using [REDACTED] now",
      transferKey: "[REDACTED]",
      context: { nested: [{ deep: { text: "x [REDACTED] y" } }] },
    });
  });

  it("masks a longer secret whole and a short one only as a full value", () => {
    const { records, logger } = capture();
    registerSecret(["overlap-12", "overlap-12-extended", "demo", ""]);
    logger.log({
      level: "info",
      component: "app",
      event: "custom.event",
      message: "overlap-12-extended",
      context: { exact: "demo", prose: "demolition", list: "a overlap-12 b" },
    });
    expect(records()[0]).toMatchObject({
      message: "[REDACTED]",
      context: {
        exact: "[REDACTED]",
        prose: "demolition",
        list: "a [REDACTED] b",
      },
    });
  });

  it("are shared between separately loaded copies of the module", async () => {
    // The CommonJS build bundles this module into every entry point.
    vi.resetModules();
    const copy = await import("../src/observability.js");
    expect(copy.JsonLogger).not.toBe(JsonLogger);
    registerSecret("cross-copy-canary");

    const lines: string[] = [];
    new copy.JsonLogger((line) => lines.push(line)).log({
      level: "info",
      component: "app",
      event: "custom.event",
      message: "cross-copy-canary",
    });
    expect(lines[0]).not.toContain("cross-copy-canary");
  });
});

/** The event names a source file emits. A computed name cannot be checked, so it counts as unknown. */
function unknownEvents(source: string): string[] {
  return [...source.matchAll(/\bevent:\s*(["'`])(.*?)\1/g)]
    .map((match) => match[2] as string)
    .filter((name) => !Object.hasOwn(PARABOLA_LOG_EVENTS, name));
}

describe("event catalog", () => {
  const root = join(import.meta.dirname, "..");
  const sources = readdirSync(join(root, "src"), {
    recursive: true,
    encoding: "utf8",
  })
    .filter((name) => name.endsWith(".ts"))
    .map((name) => ({
      name: name.replaceAll("\\", "/"),
      text: readFileSync(join(root, "src", name), "utf8"),
    }));
  const emitters = sources.filter(
    ({ name, text }) =>
      name !== "logging.ts" && /\b(?:emitLog|logRequest)\(/.test(text),
  );

  it("knows every event an emitter uses", () => {
    expect(emitters.length).toBeGreaterThan(5);
    for (const { name, text } of emitters) {
      expect({ name, unknown: unknownEvents(text) }).toEqual({
        name,
        unknown: [],
      });
    }
  });

  it("flags an emitter that uses an unknown or computed event name", () => {
    expect(unknownEvents('emitLog(logger, { event: "api.oops" })')).toEqual([
      "api.oops",
    ]);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: source text under test
    expect(unknownEvents("emitLog(l, { event: `webhook.${x}` })")).toEqual([
      // biome-ignore lint/suspicious/noTemplateCurlyInString: source text under test
      "webhook.${x}",
    ]);
    emitLog(undefined, {
      level: "info",
      component: "api",
      // @ts-expect-error an unknown event name does not compile either
      event: "api.oops",
      message: "",
    });
  });

  it("has no emitter that bypasses it", () => {
    const direct = sources.filter(
      ({ name, text }) =>
        name !== "logging.ts" && /logger\??\.log\(/.test(text),
    );
    expect(direct.map(({ name }) => name)).toEqual([]);
  });

  it("lists only events that are emitted, and the README documents each one", () => {
    const readme = readFileSync(join(root, "README.md"), "utf8");
    const code = emitters.map(({ text }) => text).join("\n");
    for (const event of Object.keys(PARABOLA_LOG_EVENTS)) {
      expect(code).toContain(`event: "${event}"`);
      expect(readme).toContain(`| \`${event}\` |`);
    }
  });
});

describe("transfer correlation", () => {
  const derived = createHash("sha256")
    .update("order-1")
    .digest("hex")
    .slice(0, 32);
  const traceContext = {
    traceId: "0af7651916cd43dd8448eb211c80319c",
    spanId: "b7ad6b7169203331",
  };

  it("derives the same id for a key everywhere and prefers the transfer's own trace", () => {
    expect(transferLogFields({ idempotencyKey: "order-1" })).toEqual({
      transferKey: "order-1",
      traceId: derived,
    });
    expect(transferLogFields(transfer({ traceContext })).traceId).toBe(
      traceContext.traceId,
    );
    expect(transferLogFields({ idempotencyKey: "order-2" }).traceId).not.toBe(
      derived,
    );
  });

  it.each([
    ["derived", undefined, derived],
    ["traced", traceContext, traceContext.traceId],
  ])(
    "puts one %s id on the logs of every component",
    async (_name, trace, traceId) => {
      const { logger, records } = capture();
      const record = transfer(trace ? { traceContext: trace } : {});
      const store = new MemoryTransferStore();
      await store.create(record);
      const summary = { ...emptySync().summary, reconciled: [{ record }] };

      const failReconcile = async () => {
        throw new RangeError("bad evidence");
      };
      const api = createApiServer({
        store,
        cursorStore: new MemoryIndexerCursorStore(),
        port: 0,
        logger,
        runtime: {
          reconcile: failReconcile,
          indexArcBurns: async () => summary,
        } as unknown as ApiServerOptions["runtime"],
      });
      const storeServer = createStoreServer({
        transferStore: store,
        port: 0,
        logger,
      });
      servers.push(api, storeServer);
      const apiUrl = (await api.listen()).url;
      const storeUrl = (await storeServer.listen()).url;
      const post = (url: string, body: unknown) =>
        fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });

      await fetch(`${apiUrl}/transfers/order-1`);
      const burnTxHash = record.burnTxHash;
      expect(
        (await post(`${apiUrl}/transfers/order-1/reconcile`, { burnTxHash }))
          .status,
      ).toBe(400);
      await post(`${apiUrl}/index/arc/burns`, {
        network: "testnet",
        fromBlock: "1",
        toBlock: "2",
      });

      const remote = new RemoteTransferStore({ url: storeUrl });
      await remote.get("order-1");
      await remote.claim("order-1", "worker-1", 1_000);
      await remote.put(record);
      await remote.delete("order-1");

      await arcWorker(
        async () => ({ ...emptySync(), summary }),
        logger,
      ).runOnce();

      const dispatcher = new WebhookDispatcher({
        endpoints: [
          { id: "e1", url: "https://hooks.example/t", secret: "hook-secret-1" },
        ],
        store: new MemoryWebhookDeliveryStore(),
        logger,
        http: async () => ({
          status: 200,
          ok: true,
          headers: { get: () => null },
        }),
      });
      await dispatcher.enqueue(transferWebhookEvent(record));
      await dispatcher.dispatchDue();

      const about = records().map((entry) => ({
        from: `${entry.component} ${entry.event} ${entry.context?.route ?? ""}`,
        transferKey: entry.transferKey,
        traceId: entry.traceId,
      }));
      expect(about.map((entry) => entry.from.trim())).toEqual([
        "api api.request.completed /transfers/:idempotencyKey",
        "api api.request.completed /transfers/:idempotencyKey/reconcile",
        "api indexer.transfer.reconciled",
        "store-server store.request.completed /transfers/:idempotencyKey",
        "store-server store.request.completed /transfers/:idempotencyKey/claim",
        "store-server store.request.completed /transfers/:idempotencyKey",
        "store-server store.request.completed /transfers/:idempotencyKey",
        "worker indexer.transfer.reconciled",
        "webhook-dispatcher webhook.delivery.enqueued",
        "webhook-dispatcher webhook.delivery.delivered",
      ]);
      for (const entry of about) {
        expect(entry).toMatchObject({ transferKey: "order-1", traceId });
      }
    },
  );

  it("still deletes a record the log cannot read", async () => {
    const { logger, records } = capture();
    const store = new MemoryTransferStore();
    await store.create(transfer());
    const get = store.get.bind(store);
    store.get = async () => {
      throw new Error("corrupt record");
    };
    const server = createStoreServer({ transferStore: store, port: 0, logger });
    servers.push(server);
    const { url } = await server.listen();
    const remote = new RemoteTransferStore({ url });
    await remote.delete("order-1");

    expect(await get("order-1")).toBeUndefined();
    expect(records()[0]).toMatchObject({
      level: "info",
      transferKey: "order-1",
      traceId: derived,
    });
  });

  it("logs a failure without a transfer under the caller's trace, and leaves probes out", async () => {
    const { logger, records } = capture();
    const store = new MemoryTransferStore();
    store.list = async () => {
      throw new Error("disk full");
    };
    const api = createApiServer({
      store,
      cursorStore: new MemoryIndexerCursorStore(),
      port: 0,
      logger,
    });
    servers.push(api);
    const { url } = await api.listen();
    await fetch(`${url}/livez`);
    await fetch(`${url}/nope`);
    await fetch(`${url}/transfers`, { headers: { "x-trace-id": "req-7" } });

    expect(records()).toEqual([
      {
        time: expect.any(Number),
        level: "error",
        component: "api",
        event: "api.request.completed",
        message: "GET /transfers failed with 500",
        traceId: "req-7",
        context: {
          method: "GET",
          route: "/transfers",
          status: 500,
          durationMs: expect.any(Number),
          error: "disk full",
        },
      },
    ]);
  });
});

describe("emitLog", () => {
  const entry = {
    level: "info",
    component: "worker",
    event: "indexer.task.failed" satisfies SettlementLogEvent,
    message: "m",
  } as const;

  it("keeps a throwing logger away from the operation", () => {
    const logger = {
      log() {
        throw new Error("sink closed");
      },
    };
    expect(() => emitLog(logger, entry)).not.toThrow();
    expect(() => emitLog(undefined, entry)).not.toThrow();
  });

  it("stamps the time and keeps a given one", () => {
    const logger = new MemoryLogger();
    emitLog(logger, { ...entry, time: 5 });
    emitLog(logger, entry);
    const [given, stamped] = logger.snapshot();
    expect(given?.time).toBe(5);
    expect(Date.now() - (stamped?.time as number)).toBeLessThan(5_000);
  });
});

/** A transport that connects, reports block 1, and never delivers a log. */
function idleTransport(): ArcLogSubscriptionTransport {
  return {
    subscribe: async () => ({ unsubscribe: () => undefined }),
    getLogs: async () => [],
    getBlockNumber: async () => 1n,
    getBlock: async () => ({ number: 1n, hash: `0x${"1".repeat(64)}` }),
  };
}
