import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import type {
  TransferRecord,
  TransferRecordChange,
  TransferStore,
} from "../../src/execution/contracts.js";
import { MemoryTransferStore } from "../../src/execution/memory-store.js";
import { RemoteTransferStore } from "../../src/execution/remote-store.js";
import type { IndexerCursor } from "../../src/indexer/cursor.js";
import { MemoryIndexerCursorStore } from "../../src/indexer/cursor.js";
import { RemoteIndexerCursorStore } from "../../src/indexer/remote-cursor-store.js";
import { MemoryMetrics } from "../../src/observability.js";
import {
  RemoteStoreClient,
  STORE_REQUEST_ID_HEADER,
  StoreUnavailableError,
} from "../../src/store-http.js";
import {
  createStoreServer,
  type StoreServer,
  type StoreServerOptions,
} from "../../src/store-server.js";
import { transferHooks } from "../stores/hooks.js";
import {
  runIndexerCursorStoreSuite,
  runTransferStoreSuite,
} from "../../src/conformance/stores.js";

const servers: StoreServer[] = [];
const rawServers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(
    rawServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          if (!server.listening) {
            resolve();
            return;
          }
          server.close(() => resolve());
        }),
    ),
  );
});

function record(
  idempotencyKey: string,
  overrides: Partial<TransferRecord> = {},
): TransferRecord {
  return {
    schemaVersion: 3,
    idempotencyKey,
    phase: "planned",
    from: "arc",
    to: "stellar",
    network: "testnet",
    amount: "1000000",
    recipient: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function cursor(
  stream: string,
  overrides: Partial<IndexerCursor> = {},
): IndexerCursor {
  return {
    schemaVersion: 1,
    stream,
    blockNumber: 42n,
    blockHash: `0x${"11".repeat(32)}`,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

async function start(
  overrides: Partial<StoreServerOptions> = {},
): Promise<{ url: string; metrics: MemoryMetrics }> {
  const metrics = new MemoryMetrics();
  const server = createStoreServer({
    transferStore: new MemoryTransferStore(),
    cursorStore: new MemoryIndexerCursorStore(),
    port: 0,
    ...overrides,
    metrics,
  });
  servers.push(server);
  const address = await server.listen();
  return { url: address.url, metrics };
}

describe("remote transfer store", () => {
  it("rejects invalid client urls", () => {
    expect(() => new RemoteTransferStore({ url: "ftp://example.com" })).toThrow(
      RangeError,
    );
    expect(
      () =>
        new RemoteTransferStore({
          url: "http://example.com?tenant=a",
        }),
    ).toThrow(RangeError);
    expect(
      () =>
        new RemoteTransferStore({
          url: "http://user:secret@example.com",
        }),
    ).toThrow(RangeError);
  });

  it("coordinates records and leases across clients", async () => {
    const { url } = await start();
    const first = new RemoteTransferStore({ url });
    const second = new RemoteTransferStore({ url });
    const transfer = record("order-1");

    await expect(first.create(transfer)).resolves.toBe(true);
    await expect(first.create(transfer)).resolves.toBe(false);
    await expect(second.get("order-1")).resolves.toEqual(transfer);
    await expect(second.list()).resolves.toEqual([transfer]);

    await expect(
      first.claim("order-1", "owner-a", 1_000),
    ).resolves.toMatchObject({
      status: "claimed",
      record: transfer,
    });
    await expect(second.claim("order-1", "owner-b", 1_000)).resolves.toEqual({
      status: "busy",
      record: transfer,
    });
    await expect(first.renew("order-1", "owner-a", 1_000)).resolves.toBe(true);
    await expect(second.renew("order-1", "owner-b", 1_000)).resolves.toBe(
      false,
    );

    await second.release("order-1", "owner-b");
    await expect(second.claim("order-1", "owner-b", 1_000)).resolves.toEqual({
      status: "busy",
      record: transfer,
    });

    await first.release("order-1", "owner-a");
    await expect(
      second.claim("order-1", "owner-b", 1_000),
    ).resolves.toMatchObject({
      status: "claimed",
      record: transfer,
    });
  });

  it("updates and deletes records", async () => {
    const { url } = await start();
    const store = new RemoteTransferStore({ url });
    await store.create(record("order-1"));

    await store.put(record("order-1", { phase: "burning" }));
    await expect(store.get("order-1")).resolves.toMatchObject({
      phase: "burning",
    });

    await store.delete("order-1");
    await expect(store.get("order-1")).resolves.toBeUndefined();
    await expect(store.delete("order-1")).resolves.toBeUndefined();
  });

  it("returns undefined for an unknown record", async () => {
    const { url } = await start();
    const store = new RemoteTransferStore({ url });

    await expect(store.get("missing")).resolves.toBeUndefined();
  });

  it("encodes unsafe keys in request paths", async () => {
    const { url } = await start();
    const store = new RemoteTransferStore({ url });
    const transfer = record("../order:1?batch=a/b");

    await store.create(transfer);

    await expect(store.get(transfer.idempotencyKey)).resolves.toEqual(transfer);
    await store.delete(transfer.idempotencyKey);
    await expect(store.get(transfer.idempotencyKey)).resolves.toBeUndefined();
  });

  it("requires a bearer token when configured", async () => {
    const { url } = await start({
      token: "test-store-bearer-token-at-least-32-chars",
    });
    const anonymous = new RemoteTransferStore({ url });
    const authenticated = new RemoteTransferStore({
      url,
      token: "test-store-bearer-token-at-least-32-chars",
    });

    await expect(anonymous.get("order-1")).rejects.toMatchObject({
      status: 401,
    });
    await expect(authenticated.get("order-1")).resolves.toBeUndefined();
  });

  it("rejects invalid claim and record bodies", async () => {
    const { url } = await start();
    const store = new RemoteTransferStore({ url });

    await expect(store.claim("order-1", "owner-a", 0)).rejects.toMatchObject({
      status: 400,
    });

    const response = await fetch(`${url}/transfers/order-1`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(record("other")),
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: "idempotencyKey must match the request path",
    });
  });

  it("rejects malformed JSON and the wrong content type", async () => {
    const { url } = await start();

    const malformed = await fetch(`${url}/transfers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    expect(malformed.status).toBe(400);

    const wrongType = await fetch(`${url}/transfers`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{}",
    });
    expect(wrongType.status).toBe(415);
  });

  it("filters records across the store server", async () => {
    const { url } = await start();
    const store = new RemoteTransferStore({ url });
    await store.create(
      record("order-1", {
        metadata: { order_id: "order-123", customer: "acme" },
        tags: ["payroll", "eu-west"],
      }),
    );
    await store.create(
      record("order-2", {
        metadata: { order_id: "order-456" },
        tags: ["payroll"],
      }),
    );
    await store.create(record("order-3"));

    await expect(
      store.list({ metadata: { customer: "acme" } }),
    ).resolves.toMatchObject([{ idempotencyKey: "order-1" }]);
    await expect(
      store.list({ tags: ["payroll", "eu-west"] }),
    ).resolves.toMatchObject([{ idempotencyKey: "order-1" }]);
    await expect(store.list({ search: "ORDER-456" })).resolves.toMatchObject([
      { idempotencyKey: "order-2" },
    ]);
    await expect(store.list({ search: "eu-west" })).resolves.toMatchObject([
      { idempotencyKey: "order-1" },
    ]);
    await expect(store.list()).resolves.toHaveLength(3);
  });

  it("records request metrics", async () => {
    const { url, metrics } = await start();
    const store = new RemoteTransferStore({ url });

    await store.list();

    expect(metrics.snapshot()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "parabola_store_requests_total",
          labels: {
            method: "GET",
            route: "/transfers",
            status: "200",
          },
        }),
        expect.objectContaining({
          name: "parabola_store_request_duration_ms",
        }),
      ]),
    );
  });
});

describe("remote indexer cursor store", () => {
  it("round trips a bigint cursor across clients", async () => {
    const { url } = await start();
    const first = new RemoteIndexerCursorStore({ url });
    const second = new RemoteIndexerCursorStore({ url });
    const value = cursor("arc:burns");

    await expect(first.get("arc:burns")).resolves.toBeUndefined();
    await first.put(value);

    await expect(second.get("arc:burns")).resolves.toEqual(value);

    await second.delete("arc:burns");
    await expect(first.get("arc:burns")).resolves.toBeUndefined();
    await expect(second.delete("arc:burns")).resolves.toBeUndefined();
  });

  it("rejects a stream that does not match the path", async () => {
    const { url } = await start();
    const response = await fetch(`${url}/cursors/arc:burns`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(cursor("stellar:burns"), (_key, value) =>
        typeof value === "bigint" ? value.toString() : value,
      ),
    });

    expect(response.status).toBe(400);
  });

  it("rejects when the server has no cursor store", async () => {
    const { url } = await start({ cursorStore: undefined });
    const store = new RemoteIndexerCursorStore({ url });

    await expect(store.get("arc:burns")).rejects.toMatchObject({
      status: 501,
    });
  });
});

describe("store server routes", () => {
  it("serves health without authentication", async () => {
    const { url } = await start({
      token: "test-store-bearer-token-at-least-32-chars",
    });
    const response = await fetch(`${url}/health`);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: "ok" });
  });

  it("returns 404 for an unknown route", async () => {
    const { url } = await start();
    const response = await fetch(`${url}/missing`);

    expect(response.status).toBe(404);
  });

  it("returns 405 for an unsupported method", async () => {
    const { url } = await start();
    const response = await fetch(`${url}/transfers`, {
      method: "PATCH",
    });

    expect(response.status).toBe(405);
  });

  it("returns 405 for POST /events and rejects invalid eventKeepaliveMs", async () => {
    const { url } = await start();
    const response = await fetch(`${url}/events`, { method: "POST" });
    expect(response.status).toBe(405);
    expect(() =>
      createStoreServer({
        transferStore: new MemoryTransferStore(),
        eventKeepaliveMs: 0,
      }),
    ).toThrow(RangeError);
    expect(() => new RemoteTransferStore({ url, reconnectDelayMs: 0 })).toThrow(
      RangeError,
    );
  });

  it("streams transfer changes from the store server to remote subscribers", async () => {
    let streamConnected = false;
    const { url } = await start({
      token: "test-store-bearer-token-at-least-32-chars",
      eventKeepaliveMs: 40,
      onRequest: (event) => {
        if (event.route === "/events" && event.status === 200) {
          streamConnected = true;
        }
      },
    });
    const subscriber = new RemoteTransferStore({
      url,
      token: "test-store-bearer-token-at-least-32-chars",
      reconnectDelayMs: 20,
    });
    const writer = new RemoteTransferStore({
      url,
      token: "test-store-bearer-token-at-least-32-chars",
    });
    const changes: TransferRecordChange[] = [];

    const unsubscribe = subscriber.subscribe((change) => {
      changes.push(change);
    });
    const throwingUnsub = subscriber.subscribe(() => {
      throw new Error("listener error");
    });

    try {
      const connectDeadline = Date.now() + 2_000;
      while (!streamConnected && Date.now() < connectDeadline) {
        await delay(15);
      }
      expect(streamConnected).toBe(true);
      await writer.create(record("order-stream", { phase: "planned" }));
      await writer.put(record("order-stream", { phase: "burning" }));
      await writer.put(record("order-stream", { phase: "minted" }));

      const deadline = Date.now() + 2_000;
      while (changes.length < 3 && Date.now() < deadline) {
        await delay(20);
      }

      expect(changes.map((entry) => entry.record.phase)).toEqual([
        "planned",
        "burning",
        "minted",
      ]);
      expect(changes.map((entry) => entry.previousPhase)).toEqual([
        undefined,
        "planned",
        "burning",
      ]);
    } finally {
      throwingUnsub();
      unsubscribe();
      unsubscribe();
    }
  });

  it("notifies remote subscribers when the wrapped store has no subscribe hook", async () => {
    const backing = new MemoryTransferStore();
    const storeWithoutSubscribe: TransferStore = {
      get: (key) => backing.get(key),
      list: () => backing.list(),
      create: (rec) => backing.create(rec),
      put: (rec) => backing.put(rec),
      delete: (key) => backing.delete(key),
      claim: (key, owner, leaseMs) => backing.claim(key, owner, leaseMs),
      renew: (key, owner, leaseMs) => backing.renew(key, owner, leaseMs),
      release: (key, owner) => backing.release(key, owner),
    };
    let streamConnected = false;
    const { url } = await start({
      transferStore: storeWithoutSubscribe,
      onRequest: (event) => {
        if (event.route === "/events" && event.status === 200) {
          streamConnected = true;
        }
      },
    });
    const subscriber = new RemoteTransferStore({ url, reconnectDelayMs: 20 });
    const writer = new RemoteTransferStore({ url });
    const changes: TransferRecordChange[] = [];
    const unsubscribe = subscriber.subscribe((change) => {
      changes.push(change);
    });

    try {
      const connectDeadline = Date.now() + 2_000;
      while (!streamConnected && Date.now() < connectDeadline) {
        await delay(15);
      }
      expect(streamConnected).toBe(true);
      await writer.create(record("fallback-1", { phase: "planned" }));
      await writer.put(record("fallback-1", { phase: "burned" }));

      const deadline = Date.now() + 2_000;
      while (changes.length < 2 && Date.now() < deadline) {
        await delay(20);
      }

      expect(changes).toMatchObject([
        {
          previousPhase: undefined,
          record: { idempotencyKey: "fallback-1", phase: "planned" },
        },
        {
          previousPhase: "planned",
          record: { idempotencyKey: "fallback-1", phase: "burned" },
        },
      ]);
    } finally {
      unsubscribe();
    }
  });

  it("reconnects its remote event stream after a transient failure", async () => {
    let attempts = 0;
    const encoder = new TextEncoder();
    const fakeFetch: typeof fetch = async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response("unavailable", { status: 503 });
      }
      const change: TransferRecordChange = {
        previousPhase: "planned",
        record: record("reconnected-1", { phase: "burning" }),
      };
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `: connected\n\ndata: ${JSON.stringify(change)}\n\n`,
            ),
          );
          controller.close();
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const store = new RemoteTransferStore({
      url: "http://127.0.0.1:9999",
      fetch: fakeFetch,
      reconnectDelayMs: 15,
    });
    const changes: TransferRecordChange[] = [];
    const unsubscribe = store.subscribe((change) => {
      changes.push(change);
    });

    try {
      const deadline = Date.now() + 2_000;
      while (changes.length < 1 && Date.now() < deadline) {
        await delay(15);
      }
      expect(attempts).toBeGreaterThanOrEqual(2);
      expect(changes[0]).toMatchObject({
        previousPhase: "planned",
        record: { idempotencyKey: "reconnected-1", phase: "burning" },
      });
    } finally {
      unsubscribe();
    }
  });
});

async function startFaultServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  rawServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (typeof address !== "object" || address === null) {
    throw new Error("Fault server did not expose a TCP address");
  }
  return { url: `http://${address.address}:${address.port}`, server };
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describe("remote store client resilience", () => {
  it("validates resilience options", () => {
    expect(
      () =>
        new RemoteStoreClient({ url: "http://127.0.0.1:8788", timeoutMs: 0 }),
    ).toThrow(RangeError);
    expect(
      () =>
        new RemoteStoreClient({
          url: "http://127.0.0.1:8788",
          retry: { maxAttempts: 0 },
        }),
    ).toThrow(RangeError);
    expect(
      () =>
        new RemoteStoreClient({
          url: "http://127.0.0.1:8788",
          retry: { baseDelayMs: 200, maxDelayMs: 100 },
        }),
    ).toThrow(RangeError);
    expect(
      () =>
        new RemoteStoreClient({
          url: "http://127.0.0.1:8788",
          retry: { jitter: 1.5 },
        }),
    ).toThrow(RangeError);
    expect(
      () =>
        new RemoteStoreClient({
          url: "http://127.0.0.1:8788",
          circuitBreaker: { failureThreshold: 0 },
        }),
    ).toThrow(RangeError);
    expect(
      () =>
        new RemoteStoreClient({
          url: "http://127.0.0.1:8788",
          maxInFlight: 0,
        }),
    ).toThrow(RangeError);
    expect(() =>
      createStoreServer({
        transferStore: new MemoryTransferStore(),
        requestIdTtlMs: 0,
      }),
    ).toThrow(RangeError);
    expect(() =>
      createStoreServer({
        transferStore: new MemoryTransferStore(),
        maxCachedRequestIds: 0,
      }),
    ).toThrow(RangeError);
  });

  it("retries timed-out idempotent reads with jittered backoff", async () => {
    let attempts = 0;
    const delays: number[] = [];
    const { url } = await startFaultServer((_req, res) => {
      attempts += 1;
      if (attempts === 1) {
        // Hang longer than timeoutMs so client aborts and retries
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ transfers: [] }));
          }
        }, 500);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ transfers: [record("order-1")] }));
    });

    const metrics = new MemoryMetrics();
    const store = new RemoteTransferStore({
      url,
      timeoutMs: 60,
      retry: { maxAttempts: 3, baseDelayMs: 20, maxDelayMs: 100, jitter: 0.5 },
      random: () => 0.5,
      sleep: async (ms) => {
        delays.push(ms);
      },
      metrics,
    });

    const list = await store.list();
    expect(list).toHaveLength(1);
    expect(attempts).toBe(2);
    expect(delays).toEqual([15]);
    expect(metrics.snapshot()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "parabola_store_client_retries_total",
          labels: { method: "GET" },
        }),
      ]),
    );
  });

  it("deduplicates retried claim and renew after lost responses without creating a second lease", async () => {
    const memory = new MemoryTransferStore();
    await memory.create(record("order-1"));

    let claimCalls = 0;
    let renewCalls = 0;
    const countingStore: typeof memory = Object.create(memory);
    countingStore.claim = async (key, owner, leaseMs) => {
      claimCalls += 1;
      return memory.claim(key, owner, leaseMs);
    };
    countingStore.renew = async (key, owner, leaseMs) => {
      renewCalls += 1;
      return memory.renew(key, owner, leaseMs);
    };

    const backing = await start({ transferStore: countingStore });
    const seenRequestIds: string[] = [];
    let dropNextClaim = true;
    let dropNextRenew = true;

    const proxy = await startFaultServer(async (req, res) => {
      const reqId = req.headers[STORE_REQUEST_ID_HEADER];
      if (typeof reqId === "string") {
        seenRequestIds.push(reqId);
      }
      const body = await readBody(req);
      const upstream = await fetch(`${backing.url}${req.url ?? "/"}`, {
        method: req.method,
        headers: {
          "content-type": req.headers["content-type"] ?? "application/json",
          ...(typeof reqId === "string"
            ? { [STORE_REQUEST_ID_HEADER]: reqId }
            : {}),
        },
        body: body.length > 0 ? body : undefined,
      });
      const text = await upstream.text();

      if (req.url?.endsWith("/claim") && dropNextClaim) {
        dropNextClaim = false;
        res.destroy();
        return;
      }
      if (req.url?.endsWith("/renew") && dropNextRenew) {
        dropNextRenew = false;
        res.destroy();
        return;
      }
      res.writeHead(upstream.status, { "content-type": "application/json" });
      res.end(text);
    });

    const store = new RemoteTransferStore({
      url: proxy.url,
      retry: { maxAttempts: 3, baseDelayMs: 5, maxDelayMs: 20, jitter: 0 },
    });

    const claim = await store.claim("order-1", "owner-a", 10_000);
    expect(claim.status).toBe("claimed");
    expect(claimCalls).toBe(1);
    expect(seenRequestIds[0]).toBeDefined();
    expect(seenRequestIds[0]).toBe(seenRequestIds[1]);

    const renewed = await store.renew("order-1", "owner-a", 10_000);
    expect(renewed).toBe(true);
    expect(renewCalls).toBe(1);
    expect(seenRequestIds[2]).toBeDefined();
    expect(seenRequestIds[2]).toBe(seenRequestIds[3]);
  });

  it("recovers across a server restart", async () => {
    let down = true;
    const { url } = await startFaultServer((_req, res) => {
      if (down) {
        down = false;
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "restarting" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ transfers: [] }));
    });

    const store = new RemoteTransferStore({
      url,
      retry: { maxAttempts: 3, baseDelayMs: 5, maxDelayMs: 20, jitter: 0 },
    });

    await expect(store.list()).resolves.toEqual([]);
  });

  it("transitions circuit breaker through closed, open, half_open and closed and exposes metrics", async () => {
    let fail = true;
    let serverHits = 0;
    const { url } = await startFaultServer((_req, res) => {
      serverHits += 1;
      if (fail) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unavailable" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ transfers: [] }));
    });

    let currentTime = 1_000;
    const metrics = new MemoryMetrics();
    const client = new RemoteStoreClient({
      url,
      retry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0, jitter: 0 },
      circuitBreaker: {
        failureThreshold: 2,
        resetTimeoutMs: 500,
        halfOpenSuccessThreshold: 1,
      },
      now: () => currentTime,
      metrics,
    });

    expect(client.circuitBreakerState).toBe("closed");

    // 2 consecutive failures open the breaker
    await expect(client.request("GET", "/transfers")).resolves.toMatchObject({
      status: 503,
    });
    expect(client.circuitBreakerState).toBe("closed");

    await expect(client.request("GET", "/transfers")).resolves.toMatchObject({
      status: 503,
    });
    expect(client.circuitBreakerState).toBe("open");

    // While open, requests fail fast with StoreUnavailableError without hitting the server
    const hitsBeforeOpen = serverHits;
    await expect(client.request("GET", "/transfers")).rejects.toBeInstanceOf(
      StoreUnavailableError,
    );
    expect(serverHits).toBe(hitsBeforeOpen);

    // Advance past resetTimeoutMs -> half_open; probe fails -> back to open
    currentTime += 500;
    expect(client.circuitBreakerState).toBe("half_open");
    await expect(client.request("GET", "/transfers")).resolves.toMatchObject({
      status: 503,
    });
    expect(client.circuitBreakerState).toBe("open");

    // Advance past resetTimeoutMs again -> half_open; probe succeeds -> closed
    fail = false;
    currentTime += 500;
    await expect(client.request("GET", "/transfers")).resolves.toMatchObject({
      status: 200,
    });
    expect(client.circuitBreakerState).toBe("closed");

    const samples = metrics.snapshot();
    expect(samples).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "parabola_store_client_circuit_breaker_state",
          value: 0,
        }),
        expect.objectContaining({
          name: "parabola_store_client_circuit_breaker_state",
          value: 2,
        }),
        expect.objectContaining({
          name: "parabola_store_client_circuit_breaker_state",
          value: 1,
        }),
        expect.objectContaining({
          name: "parabola_store_client_circuit_breaker_transitions_total",
          labels: { from: "closed", to: "open" },
        }),
        expect.objectContaining({
          name: "parabola_store_client_circuit_breaker_transitions_total",
          labels: { from: "open", to: "half_open" },
        }),
        expect.objectContaining({
          name: "parabola_store_client_circuit_breaker_transitions_total",
          labels: { from: "half_open", to: "open" },
        }),
        expect.objectContaining({
          name: "parabola_store_client_circuit_breaker_transitions_total",
          labels: { from: "half_open", to: "closed" },
        }),
      ]),
    );
  });

  it("enforces maxInFlight concurrency and sends keep-alive header", async () => {
    let active = 0;
    let peak = 0;
    const connections: Array<string | undefined> = [];

    const { url } = await startFaultServer((req, res) => {
      active += 1;
      peak = Math.max(peak, active);
      connections.push(req.headers.connection);
      setTimeout(() => {
        active -= 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ transfers: [] }));
      }, 25);
    });

    const client = new RemoteStoreClient({
      url,
      maxInFlight: 2,
      keepAlive: true,
    });

    await Promise.all(
      Array.from({ length: 6 }, () => client.request("GET", "/transfers")),
    );

    expect(peak).toBeLessThanOrEqual(2);
    expect(connections.every((header) => header === "keep-alive")).toBe(true);
  });

  it("remains compatible with requests that omit x-request-id", async () => {
    const { url } = await start();
    const transfer = record("order-no-id");

    const first = await fetch(`${url}/transfers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(transfer),
    });
    expect(first.status).toBe(200);
    await expect(first.json()).resolves.toEqual({ created: true });

    const second = await fetch(`${url}/transfers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(transfer),
    });
    expect(second.status).toBe(200);
    await expect(second.json()).resolves.toEqual({ created: false });
  });
});

runTransferStoreSuite(
  "RemoteTransferStore",
  async () => new RemoteTransferStore({ url: (await start()).url }),
  transferHooks,
);

runIndexerCursorStoreSuite(
  "RemoteIndexerCursorStore",
  async () => new RemoteIndexerCursorStore({ url: (await start()).url }),
  { describe, it, expect },
);
