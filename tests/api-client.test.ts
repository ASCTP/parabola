import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { describe, expect, it, vi } from "vitest";
import {
  ApiClientError,
  createApiClient,
  createApiServer,
  type ApiRuntime,
} from "../src/api.js";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import { MemoryIndexerCursorStore } from "../src/indexer/cursor.js";

function emptySummary() {
  return {
    reconciled: [],
    unmatched: [],
    ambiguous: [],
    skipped: [],
    busy: [],
  };
}

describe("createApiClient against a real createApiServer", () => {
  it("calls every operations API route with typed requests, bigint conversion, and bearer auth", async () => {
    const store = new MemoryTransferStore();
    const cursorStore = new MemoryIndexerCursorStore();

    await store.put({
      idempotencyKey: "order-1",
      phase: "burned",
      from: "arc",
      to: "stellar",
      network: "testnet",
      amount: "50.00",
      recipient: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
      burnTxHash: "0xburn1",
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_001_000,
    });

    const runtime: ApiRuntime = {
      reconcile: vi.fn(async ({ idempotencyKey, evidence }) => {
        const record = await store.get(idempotencyKey);
        if (!record) throw new Error("missing");
        const updated = {
          ...record,
          phase: "minted" as const,
          mintTxHash: evidence.mintTxHash,
          updatedAt: 1_700_000_002_000,
        };
        await store.put(updated);
        return { record: updated, changed: true };
      }),
      indexArcBurns: vi.fn(async () => emptySummary()),
      indexArcMints: vi.fn(async () => emptySummary()),
      indexStellarBurns: vi.fn(async () => emptySummary()),
      indexStellarMints: vi.fn(async () => emptySummary()),
      syncArcBurns: vi.fn(async (opts) => ({
        summary: emptySummary(),
        fromBlock: opts.startBlock,
        toBlock: opts.startBlock + 10n,
        rewound: false,
        cursor: {
          stream: "arc-burns",
          blockNumber: opts.startBlock + 10n,
          blockHash:
            "0x1111111111111111111111111111111111111111111111111111111111111111" as const,
          updatedAt: 1_700_000_003_000,
        },
      })),
      syncArcMints: vi.fn(async (opts) => ({
        summary: emptySummary(),
        fromBlock: opts.startBlock,
        toBlock: opts.startBlock + 5n,
        rewound: false,
      })),
      syncStellarBurns: vi.fn(async (opts) => ({
        summary: emptySummary(),
        fromLedger: opts.startLedger,
        toLedger: opts.startLedger + 5,
      })),
      syncStellarMints: vi.fn(async (opts) => ({
        summary: emptySummary(),
        fromLedger: opts.startLedger,
        toLedger: opts.startLedger + 3,
      })),
    };

    const api = createApiServer({
      store,
      cursorStore,
      runtime,
      port: 0,
      token: "api-client-test-token-0123456789abcdef",
    });
    const address = await api.listen();

    try {
      const client = createApiClient({
        baseUrl: address.url,
        token: async () => "api-client-test-token-0123456789abcdef",
      });

      expect(await client.health()).toEqual({ status: "ok" });

      const transfers = await client.listTransfers();
      expect(transfers).toHaveLength(1);
      expect(transfers[0]?.idempotencyKey).toBe("order-1");

      const single = await client.getTransfer("order-1");
      expect(single.burnTxHash).toBe("0xburn1");

      const reconciled = await client.reconcileTransfer("order-1", {
        burnTxHash: "0xburn1",
        mintTxHash: "0xmint1",
      });
      expect(reconciled.changed).toBe(true);
      expect(reconciled.record.phase).toBe("minted");

      expect(
        await client.indexArcBurns({
          network: "testnet",
          fromBlock: 100n,
          toBlock: 120n,
        }),
      ).toEqual(emptySummary());
      expect(
        await client.indexArcMints({
          network: "testnet",
          fromBlock: 100n,
          toBlock: 120n,
        }),
      ).toEqual(emptySummary());
      expect(
        await client.indexStellarBurns({
          network: "testnet",
          startLedger: 10,
          endLedger: 20,
        }),
      ).toEqual(emptySummary());
      expect(
        await client.indexStellarMints({
          network: "testnet",
          startLedger: 10,
          endLedger: 20,
        }),
      ).toEqual(emptySummary());

      const arcBurnSync = await client.syncArcBurns({
        network: "testnet",
        startBlock: 500n,
        confirmations: 12,
        reorgWindow: 6n,
      });
      expect(arcBurnSync.fromBlock).toBe(500n);
      expect(arcBurnSync.toBlock).toBe(510n);
      expect(arcBurnSync.cursor?.blockNumber).toBe(510n);

      const arcMintSync = await client.syncArcMints({
        network: "testnet",
        startBlock: 600n,
        confirmations: 12,
      });
      expect(arcMintSync.toBlock).toBe(605n);

      const stellarBurnSync = await client.syncStellarBurns({
        network: "testnet",
        startLedger: 1000,
      });
      expect(stellarBurnSync.toLedger).toBe(1005);

      const stellarMintSync = await client.syncStellarMints({
        network: "testnet",
        startLedger: 2000,
      });
      expect(stellarMintSync.toLedger).toBe(2003);

      // Typed 404 error
      await expect(client.getTransfer("does-not-exist")).rejects.toMatchObject({
        name: "ApiClientError",
        status: 404,
        code: "not_found",
      });

      // Typed 401 error
      const unauthClient = createApiClient({ baseUrl: address.url });
      await expect(unauthClient.listTransfers()).rejects.toMatchObject({
        name: "ApiClientError",
        status: 401,
        code: "unauthorized",
      });
    } finally {
      await api.close();
    }
  });

  it("handles 429 Retry-After retries, requestId, pagination iterator, event streams, and timeouts", async () => {
    let rateLimitedCalls = 0;
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (
        url.pathname === "/transfers" &&
        url.searchParams.get("cursor") === null
      ) {
        rateLimitedCalls += 1;
        if (rateLimitedCalls === 1) {
          res.writeHead(429, {
            "content-type": "application/json",
            "retry-after": "2",
            "x-request-id": "req-429",
          });
          res.end(JSON.stringify({ error: "Too many requests" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            transfers: [
              {
                idempotencyKey: "p1",
                phase: "minted",
                from: "arc",
                to: "stellar",
                network: "testnet",
                amount: "1",
                recipient: "G1",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: 1_700_000_000_000,
              },
            ],
            nextCursor: "page-2",
          }),
        );
        return;
      }

      if (
        url.pathname === "/transfers" &&
        url.searchParams.get("cursor") === "page-2"
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            transfers: [
              {
                idempotencyKey: "p2",
                phase: "minted",
                from: "arc",
                to: "stellar",
                network: "testnet",
                amount: "2",
                recipient: "G2",
                createdAt: 1_700_000_000_000,
                updatedAt: 1_700_000_000_000,
              },
            ],
          }),
        );
        return;
      }

      if (url.pathname === "/events") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": keepalive\n\n");
        res.write('id: 1\nevent: transfer.minted\ndata: {"key":"p1"}\n\n');
        res.write('data: {"key":"p2"}\n\n');
        res.end();
        return;
      }

      if (url.pathname === "/health") {
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "ok" }));
        }, 200);
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected TCP address");
    }
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const sleeps: number[] = [];
      const client = createApiClient({
        baseUrl,
        retryOn429: true,
        maxRetries: 2,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });

      const items = [];
      for await (const record of client.iterateTransfers({ limit: 1 })) {
        items.push(record);
      }
      expect(items.map((r) => r.idempotencyKey)).toEqual(["p1", "p2"]);
      expect(sleeps).toEqual([2_000]);

      const events = [];
      for await (const evt of client.streamEvents<{ key: string }>({
        lastEventId: "0",
      })) {
        events.push(evt);
      }
      expect(events).toEqual([
        { id: "1", event: "transfer.minted", data: { key: "p1" } },
        { event: "message", data: { key: "p2" } },
      ]);

      // Timeout produces typed ApiClientError with code "timeout"
      await expect(client.health({ timeoutMs: 20 })).rejects.toMatchObject({
        name: "ApiClientError",
        code: "timeout",
        status: 0,
      });

      // Without retryOn429, 429 throws ApiClientError carrying requestId and retryAfterSeconds
      rateLimitedCalls = 0;
      const noRetryClient = createApiClient({ baseUrl });
      try {
        await noRetryClient.listTransfers();
        expect.unreachable("expected 429 error");
      } catch (err) {
        expect(err).toBeInstanceOf(ApiClientError);
        const apiErr = err as ApiClientError;
        expect(apiErr.status).toBe(429);
        expect(apiErr.code).toBe("rate_limited");
        expect(apiErr.requestId).toBe("req-429");
        expect(apiErr.retryAfterSeconds).toBe(2);
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("contains no Node-only imports so it works in browsers", async () => {
    const source = await readFile("src/api-client.ts", "utf8");
    expect(source).not.toMatch(/from\s+["']node:/);
    expect(() => createApiClient({ baseUrl: "" })).toThrow(RangeError);
  });
});
