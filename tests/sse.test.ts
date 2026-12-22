import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import {
  createApiOpenApiDocument,
  createApiServer,
  createStoreServer,
  type ApiAddress,
  type ApiServer,
  type ApiServerOptions,
  type StoreServer,
} from "../src/api.js";
import type { TransferRecord } from "../src/execution/contracts.js";
import { FileTransferStore } from "../src/execution/file-store.js";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import { RemoteTransferStore } from "../src/execution/remote-store.js";
import { MemoryIndexerCursorStore } from "../src/indexer/cursor.js";
import { MemoryMetrics } from "../src/observability.js";
import type { TransferWebhookEvent } from "../src/webhooks/contracts.js";

const STELLAR_RECIPIENT =
  "GCY3PLGZQZWVKQELW7GCHQVLVZGRMGI5R4HODX6QZM7ETJSPHBFVJPY2";
const ARC_RECIPIENT = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const TOKEN = "sse-secret-token-0123456789abcdefghijkl";

interface ParsedSseEvent {
  id?: string;
  event?: string;
  data: TransferWebhookEvent;
}

interface SseClientHandle {
  readonly status: number;
  readonly headers: Headers;
  readonly events: ParsedSseEvent[];
  readonly comments: string[];
  readonly closed: Promise<void>;
  close(): Promise<void>;
  waitForEvents(count: number, timeoutMs?: number): Promise<ParsedSseEvent[]>;
  waitForComment(substring: string, timeoutMs?: number): Promise<void>;
}

const servers: Array<ApiServer | StoreServer> = [];
const activeClients: SseClientHandle[] = [];
const tempDirs: string[] = [];

function record(overrides: Partial<TransferRecord> = {}): TransferRecord {
  return {
    idempotencyKey: "order-1",
    phase: "planned",
    from: "arc",
    to: "stellar",
    network: "mainnet",
    amount: "10",
    recipient: STELLAR_RECIPIENT,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

async function startApi(overrides: Partial<ApiServerOptions> = {}): Promise<{
  api: ApiServer;
  address: ApiAddress;
  store: MemoryTransferStore;
  metrics: MemoryMetrics;
}> {
  const store =
    (overrides.store as MemoryTransferStore | undefined) ??
    new MemoryTransferStore();
  const metrics =
    (overrides.metrics as MemoryMetrics | undefined) ?? new MemoryMetrics();
  const api = createApiServer({
    store,
    cursorStore: new MemoryIndexerCursorStore(),
    host: "127.0.0.1",
    port: 0,
    token: TOKEN,
    metrics,
    ...overrides,
  });
  servers.push(api);
  return { api, address: await api.listen(), store, metrics };
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 2_000,
  stepMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Condition not met within ${timeoutMs}ms`);
    }
    await delay(stepMs);
  }
}

async function openSse(
  url: string,
  headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` },
): Promise<SseClientHandle> {
  const controller = new AbortController();
  const response = await fetch(url, {
    headers,
    signal: controller.signal,
  });

  const events: ParsedSseEvent[] = [];
  const comments: string[] = [];
  let closedResolve!: () => void;
  const closed = new Promise<void>((resolve) => {
    closedResolve = resolve;
  });

  if (response.status === 200 && response.body) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    void (async () => {
      let buffer = "";
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) {
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split(/\r?\n\r?\n/);
          buffer = frames.pop() ?? "";
          for (const frame of frames) {
            if (frame.trim() === "") {
              continue;
            }
            let id: string | undefined;
            let eventName: string | undefined;
            const dataLines: string[] = [];
            for (const line of frame.split(/\r?\n/)) {
              if (line.startsWith(":")) {
                comments.push(line.slice(1).trim());
              } else if (line.startsWith("id:")) {
                id = line.slice(3).trim();
              } else if (line.startsWith("event:")) {
                eventName = line.slice(6).trim();
              } else if (line.startsWith("data:")) {
                const raw = line.slice(5);
                dataLines.push(raw.startsWith(" ") ? raw.slice(1) : raw);
              }
            }
            if (dataLines.length > 0) {
              events.push({
                id,
                event: eventName,
                data: JSON.parse(dataLines.join("\n")) as TransferWebhookEvent,
              });
            }
          }
        }
      } catch {
        // Expected on client abort.
      } finally {
        await reader.cancel().catch(() => undefined);
        closedResolve();
      }
    })();
  } else {
    await response.body?.cancel().catch(() => undefined);
    closedResolve();
  }

  const handle: SseClientHandle = {
    status: response.status,
    headers: response.headers,
    events,
    comments,
    closed,
    async close() {
      controller.abort();
      await closed;
    },
    async waitForEvents(count: number, timeoutMs = 2_000) {
      await waitUntil(() => events.length >= count, timeoutMs);
      return events.slice(0, count);
    },
    async waitForComment(substring: string, timeoutMs = 2_000) {
      await waitUntil(
        () => comments.some((entry) => entry.includes(substring)),
        timeoutMs,
      );
    },
  };
  activeClients.push(handle);
  return handle;
}

afterEach(async () => {
  await Promise.all(activeClients.splice(0).map((client) => client.close()));
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("GET /events SSE stream", () => {
  it("delivers transfer webhook event payloads on phase transitions and ignores same-phase writes", async () => {
    const { address, store } = await startApi();
    const stream = await openSse(`${address.url}/events`);

    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toBe(
      "text/event-stream; charset=utf-8",
    );
    expect(stream.headers.get("cache-control")).toBe("no-cache, no-transform");
    await stream.waitForComment("connected");

    await store.create(record({ idempotencyKey: "t-1", phase: "planned" }));
    await store.put(
      record({ idempotencyKey: "t-1", phase: "planned", amount: "10" }),
    );
    await store.put(
      record({ idempotencyKey: "t-1", phase: "burning", burnTxHash: "0xb1" }),
    );
    await store.put(
      record({
        idempotencyKey: "t-1",
        phase: "minted",
        burnTxHash: "0xb1",
        mintTxHash: "0xm1",
        result: {
          status: "success",
          transferMode: "fast",
          burnTxHash: "0xb1",
          attestationHash: "0xa1",
          mintTxHash: "0xm1",
          fee: "0.01",
          durationMs: 500,
        },
      }),
    );
    await store.create(record({ idempotencyKey: "t-2", phase: "pending" }));
    await store.create(record({ idempotencyKey: "t-3", phase: "recoverable" }));
    await store.create(record({ idempotencyKey: "t-4", phase: "failed" }));

    const received = await stream.waitForEvents(6);

    expect(received.map((entry) => entry.event)).toEqual([
      "transfer.updated",
      "transfer.updated",
      "transfer.minted",
      "transfer.pending",
      "transfer.recoverable",
      "transfer.failed",
    ]);
    expect(received.map((entry) => entry.id)).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
    ]);
    expect(received[2]?.data).toMatchObject({
      id: "3",
      type: "transfer.minted",
      data: {
        idempotencyKey: "t-1",
        phase: "minted",
        mintTxHash: "0xm1",
        result: { status: "success", mintTxHash: "0xm1" },
      },
    });
    expect(typeof received[2]?.data.createdAt).toBe("number");
  });

  it("requires authentication and rejects unsupported methods", async () => {
    const { address } = await startApi();

    const unauth = await fetch(`${address.url}/events`);
    expect(unauth.status).toBe(401);

    const wrongMethod = await fetch(`${address.url}/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(wrongMethod.status).toBe(405);
  });

  it("filters events by idempotencyKey, phase, and route", async () => {
    const { address, store } = await startApi();

    const byKey = await openSse(
      `${address.url}/events?idempotencyKey=alpha&idempotencyKey=gamma`,
    );
    const byPhase = await openSse(`${address.url}/events?phase=minted,failed`);
    const byRoute = await openSse(
      `${address.url}/events?route=${encodeURIComponent("stellar->arc")}`,
    );
    const combined = await openSse(
      `${address.url}/events?phase=minted&route=${encodeURIComponent("arc->stellar")}&idempotencyKey=alpha`,
    );

    await Promise.all([
      byKey.waitForComment("connected"),
      byPhase.waitForComment("connected"),
      byRoute.waitForComment("connected"),
      combined.waitForComment("connected"),
    ]);

    await store.create(
      record({
        idempotencyKey: "alpha",
        phase: "planned",
        from: "arc",
        to: "stellar",
      }),
    );
    await store.put(
      record({
        idempotencyKey: "alpha",
        phase: "minted",
        from: "arc",
        to: "stellar",
      }),
    );
    await store.create(
      record({
        idempotencyKey: "beta",
        phase: "failed",
        from: "stellar",
        to: "arc",
        recipient: ARC_RECIPIENT,
      }),
    );
    await store.create(
      record({
        idempotencyKey: "gamma",
        phase: "burning",
        from: "stellar",
        to: "arc",
        recipient: ARC_RECIPIENT,
      }),
    );

    expect(
      (await byKey.waitForEvents(3)).map((entry) => [
        entry.data.data.idempotencyKey,
        entry.data.data.phase,
      ]),
    ).toEqual([
      ["alpha", "planned"],
      ["alpha", "minted"],
      ["gamma", "burning"],
    ]);

    expect(
      (await byPhase.waitForEvents(2)).map((entry) => [
        entry.data.data.idempotencyKey,
        entry.data.data.phase,
      ]),
    ).toEqual([
      ["alpha", "minted"],
      ["beta", "failed"],
    ]);

    expect(
      (await byRoute.waitForEvents(2)).map((entry) => [
        entry.data.data.idempotencyKey,
        `${entry.data.data.from}->${entry.data.data.to}`,
      ]),
    ).toEqual([
      ["beta", "stellar->arc"],
      ["gamma", "stellar->arc"],
    ]);

    expect(
      (await combined.waitForEvents(1)).map((entry) => [
        entry.data.data.idempotencyKey,
        entry.data.data.phase,
      ]),
    ).toEqual([["alpha", "minted"]]);
  });

  it("rejects invalid filter query parameters with 400", async () => {
    const { address } = await startApi();
    const authHeaders = { authorization: `Bearer ${TOKEN}` };

    const badPhase = await fetch(`${address.url}/events?phase=unknown`, {
      headers: authHeaders,
    });
    expect(badPhase.status).toBe(400);

    const badRoute = await fetch(`${address.url}/events?route=eth->arc`, {
      headers: authHeaders,
    });
    expect(badRoute.status).toBe(400);

    const emptyKey = await fetch(`${address.url}/events?idempotencyKey=`, {
      headers: authHeaders,
    });
    expect(emptyKey.status).toBe(400);
  });

  it("resumes missed events via Last-Event-ID using a bounded replay buffer", async () => {
    const { address, store } = await startApi({
      events: { replayBufferSize: 3 },
    });

    await store.create(record({ idempotencyKey: "k-1", phase: "planned" }));
    await store.put(record({ idempotencyKey: "k-1", phase: "burning" }));
    await store.put(record({ idempotencyKey: "k-1", phase: "burned" }));

    // Resume from id 1 -> receives 2 and 3.
    const resumed = await openSse(`${address.url}/events`, {
      authorization: `Bearer ${TOKEN}`,
      "last-event-id": "1",
    });
    const replayed = await resumed.waitForEvents(2);
    expect(replayed.map((entry) => [entry.id, entry.data.data.phase])).toEqual([
      ["2", "burning"],
      ["3", "burned"],
    ]);
    await resumed.close();

    // Push two more events so buffer (size 3) holds only ids 3, 4, 5.
    await store.put(record({ idempotencyKey: "k-1", phase: "attesting" }));
    await store.put(record({ idempotencyKey: "k-1", phase: "minted" }));

    // Resume from evicted id 1 -> receives only retained 3, 4, 5.
    const evicted = await openSse(`${address.url}/events`, {
      authorization: `Bearer ${TOKEN}`,
      "last-event-id": "1",
    });
    const bounded = await evicted.waitForEvents(3);
    expect(bounded.map((entry) => entry.id)).toEqual(["3", "4", "5"]);
    await evicted.close();

    // Filtered resumption only replays matching events.
    const filteredResume = await openSse(`${address.url}/events?phase=minted`, {
      authorization: `Bearer ${TOKEN}`,
      "last-event-id": "2",
    });
    const filteredEvents = await filteredResume.waitForEvents(1);
    expect(filteredEvents.map((entry) => entry.id)).toEqual(["5"]);
    await filteredResume.close();

    // Future or non-numeric Last-Event-ID replays nothing and still receives live events.
    const future = await openSse(`${address.url}/events`, {
      authorization: `Bearer ${TOKEN}`,
      "last-event-id": "999",
    });
    const invalid = await openSse(`${address.url}/events`, {
      authorization: `Bearer ${TOKEN}`,
      "last-event-id": "not-a-seq",
    });
    await Promise.all([
      future.waitForComment("connected"),
      invalid.waitForComment("connected"),
    ]);
    await store.create(record({ idempotencyKey: "k-2", phase: "planned" }));
    expect((await future.waitForEvents(1))[0]?.id).toBe("6");
    expect((await invalid.waitForEvents(1))[0]?.id).toBe("6");
  });

  it("supports disabling the replay buffer with replayBufferSize: 0", async () => {
    const { address, store } = await startApi({
      events: { replayBufferSize: 0 },
    });

    await store.create(record({ idempotencyKey: "k-1", phase: "planned" }));
    const resumed = await openSse(`${address.url}/events`, {
      authorization: `Bearer ${TOKEN}`,
      "last-event-id": "1",
    });
    await resumed.waitForComment("connected");
    await store.put(record({ idempotencyKey: "k-1", phase: "burning" }));
    expect((await resumed.waitForEvents(1))[0]?.data.data.phase).toBe(
      "burning",
    );
  });

  it("sends keepalive comments and closes idle connections after idleTimeoutMs", async () => {
    const { address, metrics } = await startApi({
      events: {
        keepaliveMs: 30,
        idleTimeoutMs: 120,
      },
    });

    const stream = await openSse(`${address.url}/events`);
    await stream.waitForComment("keepalive");
    await stream.closed;

    const samples = metrics.snapshot();
    expect(samples).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "parabola_api_sse_connections_total",
          labels: { outcome: "opened" },
        }),
        expect.objectContaining({
          name: "parabola_api_sse_connections_total",
          labels: { outcome: "closed_idle" },
        }),
        expect.objectContaining({
          name: "parabola_api_sse_connections_active",
          kind: "gauge",
          value: 0,
        }),
      ]),
    );
  });

  it("keeps an active stream open when transfer events reset the idle timer", async () => {
    const { address, store } = await startApi({
      events: {
        keepaliveMs: 60,
        idleTimeoutMs: 220,
      },
    });

    const stream = await openSse(`${address.url}/events`);
    await stream.waitForComment("connected");

    await store.create(
      record({ idempotencyKey: "active-1", phase: "planned" }),
    );
    await stream.waitForEvents(1);
    await delay(120);
    await store.put(record({ idempotencyKey: "active-1", phase: "burning" }));
    await stream.waitForEvents(2);
    await delay(120);
    await store.put(record({ idempotencyKey: "active-1", phase: "minted" }));

    const received = await stream.waitForEvents(3);
    expect(received.map((entry) => entry.data.data.phase)).toEqual([
      "planned",
      "burning",
      "minted",
    ]);
  });

  it("enforces per-token connection limits, frees slots on disconnect, and emits metrics", async () => {
    const { address, store, metrics } = await startApi({
      token: undefined,
      tokens: [
        "sse-token-a-0123456789abcdefghijk",
        "sse-token-b-0123456789abcdefghijk",
      ],
      events: { maxConnectionsPerToken: 2 },
    });

    const a1 = await openSse(`${address.url}/events`, {
      authorization: "Bearer sse-token-a-0123456789abcdefghijk",
    });
    const a2 = await openSse(`${address.url}/events`, {
      authorization: "Bearer sse-token-a-0123456789abcdefghijk",
    });
    await Promise.all([
      a1.waitForComment("connected"),
      a2.waitForComment("connected"),
    ]);

    const rejected = await fetch(`${address.url}/events`, {
      headers: { authorization: "Bearer sse-token-a-0123456789abcdefghijk" },
    });
    expect(rejected.status).toBe(429);
    await expect(rejected.json()).resolves.toEqual({
      error: "Too many concurrent event streams",
    });

    // A separate token has its own connection quota.
    const b1 = await openSse(`${address.url}/events`, {
      authorization: "Bearer sse-token-b-0123456789abcdefghijk",
    });
    await b1.waitForComment("connected");

    await store.create(record({ idempotencyKey: "m-1", phase: "planned" }));
    await a1.waitForEvents(1);

    // Disconnecting a1 frees a slot for sse-token-a-0123456789abcdefghijk.
    await a1.close();
    await waitUntil(() => {
      const activeGauges = metrics
        .snapshot()
        .filter((s) => s.name === "parabola_api_sse_connections_active");
      return activeGauges[activeGauges.length - 1]?.value === 2;
    });

    const a3 = await openSse(`${address.url}/events`, {
      authorization: "Bearer sse-token-a-0123456789abcdefghijk",
    });
    expect(a3.status).toBe(200);
    await a3.waitForComment("connected");

    await Promise.all([a2.close(), a3.close(), b1.close()]);
    await waitUntil(() => {
      const activeGauges = metrics
        .snapshot()
        .filter((s) => s.name === "parabola_api_sse_connections_active");
      return activeGauges[activeGauges.length - 1]?.value === 0;
    });

    const snapshot = metrics.snapshot();
    expect(snapshot).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "parabola_api_sse_connections_total",
          labels: { outcome: "rejected" },
        }),
        expect.objectContaining({
          name: "parabola_api_sse_connections_total",
          labels: { outcome: "closed_client" },
        }),
        expect.objectContaining({
          name: "parabola_api_sse_events_sent_total",
          labels: { event_type: "transfer.updated" },
        }),
      ]),
    );
  });

  it("enforces connection limits in unauthenticated mode and validates event options", async () => {
    expect(() =>
      createApiServer({
        store: new MemoryTransferStore(),
        cursorStore: new MemoryIndexerCursorStore(),
        events: { replayBufferSize: -1 },
      }),
    ).toThrow(RangeError);
    expect(() =>
      createApiServer({
        store: new MemoryTransferStore(),
        cursorStore: new MemoryIndexerCursorStore(),
        events: { keepaliveMs: 0 },
      }),
    ).toThrow(RangeError);
    expect(() =>
      createApiServer({
        store: new MemoryTransferStore(),
        cursorStore: new MemoryIndexerCursorStore(),
        events: { idleTimeoutMs: 0 },
      }),
    ).toThrow(RangeError);
    expect(() =>
      createApiServer({
        store: new MemoryTransferStore(),
        cursorStore: new MemoryIndexerCursorStore(),
        events: { maxConnectionsPerToken: 0 },
      }),
    ).toThrow(RangeError);

    const { address } = await startApi({
      token: undefined,
      events: { maxConnectionsPerToken: 1 },
    });
    const first = await openSse(`${address.url}/events`, {});
    await first.waitForComment("connected");

    const second = await fetch(`${address.url}/events`);
    expect(second.status).toBe(429);
  });

  it("closes active streams cleanly when the API server shuts down", async () => {
    const { api, address, metrics } = await startApi();
    const stream = await openSse(`${address.url}/events`);
    await stream.waitForComment("connected");

    await api.close();
    await stream.closed;

    expect(metrics.snapshot()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "parabola_api_sse_connections_total",
          labels: { outcome: "closed_server" },
        }),
        expect.objectContaining({
          name: "parabola_api_sse_connections_active",
          value: 0,
        }),
      ]),
    );
  });

  it("streams live phase transitions over FileTransferStore and RemoteTransferStore", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parabola-sse-file-"));
    tempDirs.push(dir);

    const fileStore = new FileTransferStore(dir, { pollIntervalMs: 20 });
    const externalWriter = new FileTransferStore(dir);
    const fileApi = await startApi({ store: fileStore });

    const fileStream = await openSse(`${fileApi.address.url}/events`);
    await fileStream.waitForComment("connected");

    await externalWriter.create(
      record({ idempotencyKey: "file-order", phase: "planned" }),
    );
    await fileStream.waitForEvents(1);
    await externalWriter.put(
      record({ idempotencyKey: "file-order", phase: "minted" }),
    );

    const fileEvents = await fileStream.waitForEvents(2);
    expect(fileEvents.map((entry) => entry.event)).toEqual([
      "transfer.updated",
      "transfer.minted",
    ]);
    await fileStream.close();

    // RemoteTransferStore via createStoreServer
    let storeStreamConnected = false;
    const storeServer = createStoreServer({
      transferStore: new MemoryTransferStore(),
      port: 0,
      token: "store-secret-0123456789abcdefghijklmn",
      onRequest: (event) => {
        if (event.route === "/events" && event.status === 200) {
          storeStreamConnected = true;
        }
      },
    });
    servers.push(storeServer);
    const storeAddress = await storeServer.listen();

    const remoteStore = new RemoteTransferStore({
      url: storeAddress.url,
      token: "store-secret-0123456789abcdefghijklmn",
      reconnectDelayMs: 20,
    });
    const remoteWriter = new RemoteTransferStore({
      url: storeAddress.url,
      token: "store-secret-0123456789abcdefghijklmn",
    });
    const remoteApi = await startApi({ store: remoteStore });

    const remoteStream = await openSse(`${remoteApi.address.url}/events`);
    await remoteStream.waitForComment("connected");
    await waitUntil(() => storeStreamConnected);

    await remoteWriter.create(
      record({ idempotencyKey: "remote-order", phase: "planned" }),
    );
    await remoteWriter.put(
      record({ idempotencyKey: "remote-order", phase: "failed" }),
    );

    const remoteEvents = await remoteStream.waitForEvents(2);
    expect(remoteEvents.map((entry) => entry.event)).toEqual([
      "transfer.updated",
      "transfer.failed",
    ]);
  });

  it("exposes GET /events in the OpenAPI document served at GET /openapi.json", async () => {
    const { address } = await startApi();

    const unauth = await fetch(`${address.url}/openapi.json`);
    expect(unauth.status).toBe(401);

    const wrongMethod = await fetch(`${address.url}/openapi.json`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(wrongMethod.status).toBe(405);

    const response = await fetch(`${address.url}/openapi.json`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(response.status).toBe(200);
    const spec = (await response.json()) as ReturnType<
      typeof createApiOpenApiDocument
    >;

    expect(spec.openapi).toBe("3.1.0");
    expect(spec.paths["/events"]).toBeDefined();
    const eventsGet = spec.paths["/events"]?.get as {
      operationId: string;
      parameters: Array<{ name: string; in: string }>;
      responses: Record<string, { content?: Record<string, unknown> }>;
    };
    expect(eventsGet.operationId).toBe("streamTransferEvents");
    expect(
      eventsGet.parameters.map((param) => `${param.in}:${param.name}`),
    ).toEqual([
      "query:idempotencyKey",
      "query:phase",
      "query:route",
      "header:Last-Event-ID",
    ]);
    expect(eventsGet.responses["200"]?.content?.["text/event-stream"]).toEqual({
      schema: { $ref: "#/components/schemas/TransferWebhookEvent" },
    });
    expect(eventsGet.responses["429"]).toBeDefined();
    expect(spec.components.schemas.TransferWebhookEvent).toBeDefined();

    const withServer = createApiOpenApiDocument({
      serverUrl: "https://ops.example.com",
    });
    expect(withServer.servers).toEqual([{ url: "https://ops.example.com" }]);
  });

  it("keeps memory bounded across many concurrent idle streams and waves", async () => {
    const { address, store, metrics } = await startApi({
      events: {
        keepaliveMs: 25,
        idleTimeoutMs: 30_000,
        replayBufferSize: 32,
        maxConnectionsPerToken: 200,
      },
    });

    const waveSize = 40;
    const waves = 4;
    const heapSamples: number[] = [];

    for (let wave = 0; wave < waves; wave += 1) {
      const clients = await Promise.all(
        Array.from({ length: waveSize }, () =>
          openSse(`${address.url}/events`),
        ),
      );
      await Promise.all(
        clients.map((client) => client.waitForComment("keepalive")),
      );

      for (let i = 0; i < 40; i += 1) {
        const key = `load-${wave}-${i}`;
        await store.create(record({ idempotencyKey: key, phase: "planned" }));
        await store.put(record({ idempotencyKey: key, phase: "minted" }));
      }

      await Promise.all(clients.map((client) => client.close()));
      await waitUntil(() => {
        const activeGauges = metrics
          .snapshot()
          .filter((s) => s.name === "parabola_api_sse_connections_active");
        return activeGauges[activeGauges.length - 1]?.value === 0;
      });
      heapSamples.push(process.memoryUsage().heapUsed);
    }

    // Verify replay buffer remained strictly bounded at 32 even after 320 phase changes.
    const probe = await openSse(`${address.url}/events`, {
      authorization: `Bearer ${TOKEN}`,
      "last-event-id": "1",
    });
    const replayed = await probe.waitForEvents(32);
    await delay(30);
    expect(probe.events).toHaveLength(32);
    expect(replayed[0]?.id).toBe(String(waves * 40 * 2 - 32 + 1));
    await probe.close();

    // Heap growth between the first warmed wave and the final wave remains bounded.
    const warmedHeap = heapSamples[0] as number;
    const finalHeap = heapSamples[heapSamples.length - 1] as number;
    expect(finalHeap - warmedHeap).toBeLessThan(64 * 1024 * 1024);
  });
});
