import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createApiServer,
  type ApiAddress,
  type ApiRequestEvent,
  type ApiRuntime,
  type ApiServer,
  type ApiServerOptions,
} from "../src/api.js";
import {
  createPrometheusMetrics,
  MemoryMetrics,
  PROMETHEUS_CONTENT_TYPE,
} from "../src/observability.js";
import { createStoreServer } from "../src/store-server.js";
import type { TransferRecord } from "../src/execution/contracts.js";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import { MemoryIndexerCursorStore } from "../src/indexer/cursor.js";

const RECIPIENT = "GCY3PLGZQZWVKQELW7GCHQVLVZGRMGI5R4HODX6QZM7ETJSPHBFVJPY2";
const TOKEN = "test-api-bearer-token-with-at-least-32-chars";

const EMPTY_SUMMARY = {
  reconciled: [],
  unmatched: [],
  ambiguous: [],
  skipped: [],
  busy: [],
};

function record(overrides: Partial<TransferRecord> = {}): TransferRecord {
  return {
    idempotencyKey: "order-1",
    phase: "planned",
    from: "arc",
    to: "stellar",
    network: "mainnet",
    amount: "10",
    recipient: RECIPIENT,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function runtime(overrides: Partial<ApiRuntime> = {}): ApiRuntime {
  return {
    reconcile: vi.fn().mockResolvedValue({
      record: record({ phase: "burned" }),
      changed: true,
    }),
    simulateTransfer: vi.fn().mockResolvedValue({
      ok: true,
      from: "arc",
      to: "stellar",
      network: "mainnet",
      amount: "10",
      recipient: RECIPIENT,
      transferMode: "standard",
      fee: "0",
      minFinalityThreshold: 2000,
      approvalNeeded: false,
      singleCallCompletion: false,
      checks: [
        {
          name: "route",
          status: "pass",
          reason: "Route arc -> stellar is supported on mainnet",
        },
      ],
    }),
    indexArcBurns: vi.fn().mockResolvedValue(EMPTY_SUMMARY),
    indexArcMints: vi.fn().mockResolvedValue(EMPTY_SUMMARY),
    indexStellarBurns: vi.fn().mockResolvedValue(EMPTY_SUMMARY),
    indexStellarMints: vi.fn().mockResolvedValue(EMPTY_SUMMARY),
    syncArcBurns: vi.fn().mockResolvedValue({
      summary: EMPTY_SUMMARY,
      fromBlock: 1n,
      toBlock: 2n,
      rewound: false,
    }),
    syncArcMints: vi.fn().mockResolvedValue({
      summary: EMPTY_SUMMARY,
      fromBlock: 1n,
      toBlock: 2n,
      rewound: false,
    }),
    syncStellarBurns: vi.fn().mockResolvedValue({
      summary: EMPTY_SUMMARY,
      fromLedger: 1,
      toLedger: 2,
    }),
    syncStellarMints: vi.fn().mockResolvedValue({
      summary: EMPTY_SUMMARY,
      fromLedger: 1,
      toLedger: 2,
    }),
    ...overrides,
  } as ApiRuntime;
}

const servers: ApiServer[] = [];

async function start(overrides: Partial<ApiServerOptions> = {}): Promise<{
  api: ApiServer;
  address: ApiAddress;
  store: MemoryTransferStore;
  cursorStore: MemoryIndexerCursorStore;
}> {
  const store =
    (overrides.store as MemoryTransferStore | undefined) ??
    new MemoryTransferStore();
  const cursorStore =
    (overrides.cursorStore as MemoryIndexerCursorStore | undefined) ??
    new MemoryIndexerCursorStore();
  const api = createApiServer({
    store,
    cursorStore,
    host: "127.0.0.1",
    port: 0,
    token: TOKEN,
    runtime: runtime(),
    ...overrides,
  });
  servers.push(api);
  return { api, address: await api.listen(), store, cursorStore };
}

function headers(): Record<string, string> {
  return {
    authorization: `Bearer ${TOKEN}`,
    "content-type": "application/json",
  };
}

async function getJson(
  url: string,
  init?: RequestInit,
): Promise<{
  status: number;
  body: unknown;
}> {
  const response = await fetch(url, init);
  return { status: response.status, body: await response.json() };
}

afterEach(async () => {
  await Promise.all(servers.map((server) => server.close()));
  servers.length = 0;
});

describe("HTTP operations API", () => {
  it("answers health without authentication", async () => {
    const { address } = await start();

    const response = await getJson(`${address.url}/health`);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: "ok" });
  });

  it("records request metrics and events", async () => {
    const metrics = new MemoryMetrics();
    const events: ApiRequestEvent[] = [];
    const { address } = await start({
      metrics,
      onRequest: (event) => events.push(event),
    });

    await getJson(`${address.url}/health`);

    expect(metrics.snapshot()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "parabola_api_requests_total",
          kind: "counter",
          value: 1,
          labels: { method: "GET", route: "/health", status: "200" },
        }),
        expect.objectContaining({
          name: "parabola_api_request_duration_ms",
          kind: "histogram",
          labels: { method: "GET", route: "/health", status: "200" },
        }),
      ]),
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      method: "GET",
      route: "/health",
      status: 200,
    });
  });

  it("rejects unauthenticated operations", async () => {
    const { address } = await start();

    const response = await getJson(`${address.url}/transfers`);

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: "Unauthorized" });
  });

  it("lists stored transfers", async () => {
    const store = new MemoryTransferStore();
    await store.create(record());
    const { address } = await start({ store });

    const response = await getJson(`${address.url}/transfers`, {
      headers: headers(),
    });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      transfers: [{ idempotencyKey: "order-1" }],
    });
  });

  it("filters listed transfers by metadata, tags, and search", async () => {
    const store = new MemoryTransferStore();
    await store.create(
      record({
        idempotencyKey: "order-1",
        metadata: { order_id: "order-123", customer: "acme" },
        tags: ["payroll", "eu-west"],
      }),
    );
    await store.create(
      record({
        idempotencyKey: "order-2",
        metadata: { order_id: "order-456" },
        tags: ["payroll"],
      }),
    );
    const { address } = await start({ store });

    const filtered = await getJson(
      `${address.url}/transfers?metadata.customer=acme&tag=payroll&q=123`,
      { headers: headers() },
    );
    expect(filtered.status).toBe(200);
    expect(filtered.body).toMatchObject({
      transfers: [{ idempotencyKey: "order-1" }],
    });

    const byTag = await getJson(`${address.url}/transfers?tag=payroll`, {
      headers: headers(),
    });
    expect(byTag.body).toMatchObject({
      transfers: [{ idempotencyKey: "order-1" }, { idempotencyKey: "order-2" }],
    });

    const invalid = await getJson(
      `${address.url}/transfers?metadata.bad%20key=value`,
      { headers: headers() },
    );
    expect(invalid.status).toBe(400);
  });

  it("returns 404 for an unknown transfer", async () => {
    const { address } = await start();

    const response = await getJson(`${address.url}/transfers/missing`, {
      headers: headers(),
    });

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({
      error: expect.stringContaining("was not found"),
    });
  });

  it("reconciles evidence through the runtime", async () => {
    const source = runtime();
    const store = new MemoryTransferStore();
    await store.create(record());
    const { address } = await start({ store, runtime: source });

    const response = await getJson(
      `${address.url}/transfers/order-1/reconcile`,
      {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({ burnTxHash: "burn-1" }),
      },
    );

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ changed: true });
    expect(source.reconcile).toHaveBeenCalledWith({
      idempotencyKey: "order-1",
      evidence: { burnTxHash: "burn-1" },
    });
  });

  it("maps missing reconcile evidence to 400", async () => {
    const store = new MemoryTransferStore();
    await store.create(record());
    const { address } = await start({ store, runtime: undefined });

    const response = await getJson(
      `${address.url}/transfers/order-1/reconcile`,
      {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({}),
      },
    );

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      error: expect.stringContaining(
        "a burn or mint transaction hash is required",
      ),
    });
  });

  it("rejects malformed JSON", async () => {
    const { address } = await start();

    const response = await getJson(
      `${address.url}/transfers/order-1/reconcile`,
      {
        method: "POST",
        headers: headers(),
        body: "{",
      },
    );

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: "Request body is not valid JSON",
    });
  });

  it("requires a JSON content type", async () => {
    const { address } = await start();

    const response = await getJson(
      `${address.url}/transfers/order-1/reconcile`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}` },
        body: "{}",
      },
    );

    expect(response.status).toBe(415);
  });

  it("rejects an oversized body", async () => {
    const { address } = await start({ maxBodyBytes: 5 });

    const response = await getJson(
      `${address.url}/transfers/order-1/reconcile`,
      {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({ burnTxHash: "burn-1" }),
      },
    );

    expect(response.status).toBe(413);
  });

  it("indexes an Arc block range", async () => {
    const source = runtime();
    const { address } = await start({ runtime: source });

    const response = await getJson(`${address.url}/index/arc/burns`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({
        network: "mainnet",
        fromBlock: "10",
        toBlock: 20,
      }),
    });

    expect(response.status).toBe(200);
    expect(source.indexArcBurns).toHaveBeenCalledWith({
      network: "mainnet",
      fromBlock: 10n,
      toBlock: 20n,
      rpcUrl: undefined,
    });
  });

  it("indexes a Stellar ledger range", async () => {
    const source = runtime();
    const { address } = await start({ runtime: source });

    const response = await getJson(`${address.url}/index/stellar/mints`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({
        network: "testnet",
        startLedger: 1,
        endLedger: 2,
      }),
    });

    expect(response.status).toBe(200);
    expect(source.indexStellarMints).toHaveBeenCalledWith({
      network: "testnet",
      startLedger: 1,
      endLedger: 2,
      rpcUrl: undefined,
    });
  });

  it("advances an Arc cursor", async () => {
    const source = runtime();
    const { address, cursorStore } = await start({ runtime: source });

    const response = await getJson(`${address.url}/sync/arc/burns`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({
        network: "mainnet",
        startBlock: "10",
        confirmations: 2,
        reorgWindow: "1",
      }),
    });

    expect(response.status).toBe(200);
    expect(source.syncArcBurns).toHaveBeenCalledWith({
      network: "mainnet",
      startBlock: 10n,
      confirmations: 2,
      reorgWindow: 1n,
      rpcUrl: undefined,
      stream: undefined,
      cursorStore,
    });
  });

  it("advances a Stellar cursor", async () => {
    const source = runtime();
    const { address, cursorStore } = await start({ runtime: source });

    const response = await getJson(`${address.url}/sync/stellar/burns`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({
        network: "mainnet",
        startLedger: 5,
        stream: "custom",
      }),
    });

    expect(response.status).toBe(200);
    expect(source.syncStellarBurns).toHaveBeenCalledWith({
      network: "mainnet",
      startLedger: 5,
      rpcUrl: undefined,
      stream: "custom",
      cursorStore,
    });
  });

  it("rejects an invalid network", async () => {
    const { address } = await start();

    const response = await getJson(`${address.url}/index/arc/burns`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({
        network: "devnet",
        fromBlock: 1,
        toBlock: 2,
      }),
    });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: "network must be mainnet or testnet",
    });
  });

  it("rejects an invalid block number", async () => {
    const { address } = await start();

    const response = await getJson(`${address.url}/index/arc/burns`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({
        network: "mainnet",
        fromBlock: -1,
        toBlock: 2,
      }),
    });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: "fromBlock must be a non-negative integer",
    });
  });

  it("returns 404 for an unknown route", async () => {
    const { address } = await start();

    const response = await getJson(`${address.url}/nope`, {
      headers: headers(),
    });

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: "Not found" });
  });

  it("returns 405 for a wrong method", async () => {
    const { address } = await start();

    const response = await getJson(`${address.url}/transfers`, {
      method: "POST",
      headers: headers(),
      body: "{}",
    });

    expect(response.status).toBe(405);
    expect(response.body).toEqual({ error: "Method not allowed" });
  });

  describe("GET /transfers indexed query parameters", () => {
    it("filters, sorts, and paginates transfers over HTTP", async () => {
      const { address, store } = await start();
      await store.put(
        record({
          idempotencyKey: "q-1",
          phase: "planned",
          network: "testnet",
          createdAt: 1_000,
        }),
      );
      await store.put(
        record({
          idempotencyKey: "q-2",
          phase: "minted",
          network: "mainnet",
          burnTxHash: `0x${"a".repeat(64)}`,
          createdAt: 2_000,
        }),
      );
      await store.put(
        record({
          idempotencyKey: "q-3",
          phase: "minted",
          network: "mainnet",
          createdAt: 3_000,
        }),
      );

      const page1 = await getJson(
        `${address.url}/transfers?phase=minted&network=mainnet&order=desc&limit=1`,
        { headers: headers() },
      );
      expect(page1.status).toBe(200);
      const body1 = page1.body as {
        transfers: TransferRecord[];
        nextCursor?: string;
      };
      expect(body1.transfers.map((t) => t.idempotencyKey)).toEqual(["q-3"]);
      expect(body1.nextCursor).toBeTypeOf("string");

      const page2 = await getJson(
        `${address.url}/transfers?phase=minted&network=mainnet&order=desc&limit=1&cursor=${encodeURIComponent(body1.nextCursor as string)}`,
        { headers: headers() },
      );
      expect(page2.status).toBe(200);
      const body2 = page2.body as {
        transfers: TransferRecord[];
        nextCursor?: string;
      };
      expect(body2.transfers.map((t) => t.idempotencyKey)).toEqual(["q-2"]);
      expect(body2.nextCursor).toBeUndefined();
    });

    it("rejects invalid query filters and over-max limit with 400", async () => {
      const { address } = await start();

      expect(
        (
          await getJson(`${address.url}/transfers?limit=201`, {
            headers: headers(),
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await getJson(
            `${address.url}/transfers?createdAfter=5000&createdBefore=1000`,
            { headers: headers() },
          )
        ).status,
      ).toBe(400);
      expect(
        (
          await getJson(`${address.url}/transfers?phase=bogus`, {
            headers: headers(),
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await getJson(`${address.url}/transfers?unknownParam=1`, {
            headers: headers(),
          })
        ).status,
      ).toBe(400);
    });
  });

  it("reports indexer lag and degraded status on GET /health when streams are configured", async () => {
    const cursorStore = new MemoryIndexerCursorStore();
    await cursorStore.put({
      stream: "arc:mainnet:burns",
      blockNumber: 100n,
      blockHash: `0x${"a".repeat(64)}`,
      updatedAt: Date.now(),
    });

    const { address } = await start({
      cursorStore,
      indexerThresholds: { maxArcBlockLag: 10n },
      indexerStreams: [
        {
          chain: "arc",
          kind: "burns",
          network: "mainnet",
          getHead: async () => 150n,
        },
      ],
    });

    const response = await getJson(`${address.url}/health`);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      status: "degraded",
      reasons: ["arc:mainnet:burns lag 50 exceeds threshold 10"],
      indexer: {
        status: "degraded",
        streams: [
          {
            stream: "arc:mainnet:burns",
            head: "150",
            cursor: "100",
            lag: "50",
            status: "degraded",
          },
        ],
      },
    });
  });

  it("simulates a transfer through the read-only GET /simulate route", async () => {
    const source = runtime();
    const metrics = new MemoryMetrics();
    const { address } = await start({ runtime: source, metrics });

    const query = new URLSearchParams({
      from: "arc",
      to: "stellar",
      amount: "10",
      recipient: RECIPIENT,
      speed: "fast",
      network: "testnet",
      sourceAddress: "0x1111111111111111111111111111111111111111",
      maxFee: "0.05",
      maxWait: "30",
    });

    const response = await getJson(`${address.url}/simulate?${query}`, {
      headers: headers(),
    });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      ok: true,
      from: "arc",
      to: "stellar",
    });
    expect(source.simulateTransfer).toHaveBeenCalledWith({
      from: "arc",
      to: "stellar",
      amount: "10",
      recipient: RECIPIENT,
      speed: "fast",
      network: "testnet",
      sourceAddress: "0x1111111111111111111111111111111111111111",
      options: {
        maxFee: "0.05",
        maxWait: 30,
      },
    });
    expect(metrics.snapshot()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "parabola_api_requests_total",
          labels: { method: "GET", route: "/simulate", status: "200" },
        }),
      ]),
    );
  });

  it("enforces GET-only and auth on /simulate", async () => {
    const { address } = await start();

    const unauth = await getJson(
      `${address.url}/simulate?from=arc&to=stellar&amount=10&recipient=${RECIPIENT}`,
    );
    expect(unauth.status).toBe(401);

    const wrongMethod = await getJson(`${address.url}/simulate`, {
      method: "POST",
      headers: headers(),
      body: "{}",
    });
    expect(wrongMethod.status).toBe(405);
  });

  it("validates query parameters on /simulate", async () => {
    const { address } = await start();

    const missing = await getJson(`${address.url}/simulate?from=arc`, {
      headers: headers(),
    });
    expect(missing.status).toBe(400);
    expect(missing.body).toEqual({ error: "to is required" });

    const badSpeed = await getJson(
      `${address.url}/simulate?from=arc&to=stellar&amount=10&recipient=${RECIPIENT}&speed=turbo`,
      { headers: headers() },
    );
    expect(badSpeed.status).toBe(400);
    expect(badSpeed.body).toEqual({ error: "speed must be standard or fast" });

    const badNetwork = await getJson(
      `${address.url}/simulate?from=arc&to=stellar&amount=10&recipient=${RECIPIENT}&network=devnet`,
      { headers: headers() },
    );
    expect(badNetwork.status).toBe(400);
    expect(badNetwork.body).toEqual({
      error: "network must be mainnet or testnet",
    });

    const badMaxWait = await getJson(
      `${address.url}/simulate?from=arc&to=stellar&amount=10&recipient=${RECIPIENT}&maxWait=-5`,
      { headers: headers() },
    );
    expect(badMaxWait.status).toBe(400);
    expect(badMaxWait.body).toEqual({
      error: "maxWait must be a non-negative integer",
    });
  });

  describe("GET /metrics Prometheus exposition", () => {
    it("leaves default behavior unchanged (404) when metrics are not configured", async () => {
      const { address } = await start();

      const response = await getJson(`${address.url}/metrics`, {
        headers: headers(),
      });

      expect(response.status).toBe(404);
    });

    it("serves Prometheus text format on API server and requires token by default", async () => {
      const metrics = createPrometheusMetrics();
      const { address } = await start({ metrics });

      await fetch(`${address.url}/health`);

      const unauth = await fetch(`${address.url}/metrics`);
      expect(unauth.status).toBe(401);

      const authed = await fetch(`${address.url}/metrics`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(authed.status).toBe(200);
      expect(authed.headers.get("content-type")).toBe(PROMETHEUS_CONTENT_TYPE);
      const body = await authed.text();
      expect(body).toContain("# TYPE parabola_api_requests_total counter");
      expect(body).toContain('route="/health"');
      expect(body).toContain(
        "# TYPE parabola_api_request_duration_ms histogram",
      );

      const postRes = await fetch(`${address.url}/metrics`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(postRes.status).toBe(405);
    });

    it("allows unauthenticated /metrics scraping when metricsPublic is true", async () => {
      const metrics = createPrometheusMetrics();
      const { address } = await start({ metrics, metricsPublic: true });

      await fetch(`${address.url}/health`);

      const scraped = await fetch(`${address.url}/metrics`);
      expect(scraped.status).toBe(200);
      expect(scraped.headers.get("content-type")).toBe(PROMETHEUS_CONTENT_TYPE);
      expect(await scraped.text()).toContain("parabola_api_requests_total");

      // Protected endpoints still require token
      const transfers = await fetch(`${address.url}/transfers`);
      expect(transfers.status).toBe(401);
    });

    it("serves GET /metrics on store server with token and metricsPublic semantics", async () => {
      const metrics = createPrometheusMetrics();
      const storeServer = createStoreServer({
        transferStore: new MemoryTransferStore(),
        port: 0,
        token: TOKEN,
        metrics,
        metricsPublic: true,
      });
      const addr = await storeServer.listen();
      try {
        await fetch(`${addr.url}/health`);

        const scraped = await fetch(`${addr.url}/metrics`);
        expect(scraped.status).toBe(200);
        expect(scraped.headers.get("content-type")).toBe(
          PROMETHEUS_CONTENT_TYPE,
        );
        const text = await scraped.text();
        expect(text).toContain("# TYPE parabola_store_requests_total counter");
        expect(text).toContain('route="/health"');

        // Without metricsPublic, token is enforced
        const privateServer = createStoreServer({
          transferStore: new MemoryTransferStore(),
          port: 0,
          token: TOKEN,
          metrics: new MemoryMetrics(),
        });
        const privAddr = await privateServer.listen();
        try {
          await fetch(`${privAddr.url}/health`);
          expect((await fetch(`${privAddr.url}/metrics`)).status).toBe(401);
          const okRes = await fetch(`${privAddr.url}/metrics`, {
            headers: { authorization: `Bearer ${TOKEN}` },
          });
          expect(okRes.status).toBe(200);
          expect(await okRes.text()).toContain("parabola_store_requests_total");
        } finally {
          await privateServer.close();
        }
      } finally {
        await storeServer.close();
      }
    });
  });
});

describe("GET /transfers/export", () => {
  it("streams the range as CSV with the export schema's columns", async () => {
    const { address, store } = await start();
    await store.create(
      record({ idempotencyKey: "early", createdAt: 1_000, updatedAt: 1_500 }),
    );
    await store.create(
      record({ idempotencyKey: "in", createdAt: 2_000, updatedAt: 2_500 }),
    );
    await store.create(
      record({ idempotencyKey: "late", createdAt: 3_000, updatedAt: 3_500 }),
    );

    const response = await fetch(
      `${address.url}/transfers/export?format=csv&from=1500&to=2500`,
      { headers: headers() },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^text\/csv/);
    const lines = (await response.text()).trim().split("\n");
    expect(lines[0]?.startsWith("schemaVersion,idempotencyKey,route,")).toBe(
      true,
    );
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain(",in,");
  });

  it("streams NDJSON by default", async () => {
    const { address, store } = await start();
    await store.create(
      record({ idempotencyKey: "one", createdAt: 1_000, updatedAt: 1_000 }),
    );

    const response = await fetch(`${address.url}/transfers/export`, {
      headers: headers(),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(
      /^application\/x-ndjson/,
    );
    const row = JSON.parse((await response.text()).trim()) as {
      idempotencyKey: string;
      schemaVersion: string;
    };
    expect(row).toMatchObject({ idempotencyKey: "one", schemaVersion: "1.0" });
  });

  it("answers 400 for a bad format or an empty range, before streaming", async () => {
    const { address } = await start();
    const badFormat = await getJson(
      `${address.url}/transfers/export?format=xml`,
      { headers: headers() },
    );
    const badRange = await getJson(
      `${address.url}/transfers/export?from=3000&to=1000`,
      { headers: headers() },
    );

    expect(badFormat.status).toBe(400);
    expect(badRange.status).toBe(400);
  });

  it("requires the bearer token", async () => {
    const { address } = await start();
    const response = await fetch(`${address.url}/transfers/export`);
    expect(response.status).toBe(401);
  });

  it("is its own route, not the transfer whose key is export", async () => {
    const { address, store } = await start();
    await store.create(
      record({ idempotencyKey: "export", createdAt: 1_000, updatedAt: 1_000 }),
    );

    const exported = await fetch(`${address.url}/transfers/export`, {
      headers: headers(),
    });
    expect(exported.headers.get("content-type")).toMatch(
      /^application\/x-ndjson/,
    );
    expect(JSON.parse((await exported.text()).trim())).toMatchObject({
      idempotencyKey: "export",
      schemaVersion: "1.0",
    });

    const post = await fetch(`${address.url}/transfers/export`, {
      method: "POST",
      headers: headers(),
    });
    expect(post.status).toBe(405);
  });
});
