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

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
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
