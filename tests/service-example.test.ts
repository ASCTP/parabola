import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Keypair } from "../src/index.js";
import {
  FileTransferStore,
  type TransferRecord,
} from "../src/execution/index.js";
import { FileIndexerCursorStore } from "../src/indexer/index.js";
import {
  FileWebhookDeliveryStore,
  FileWebhookEndpointStore,
  WebhookReplayGuard,
  verifyWebhookSignature,
} from "../src/webhooks/index.js";
import {
  EnvSecretProvider,
  JwtAuthError,
  JwtVerifier,
  PgWireClient,
  PostgresIndexerCursorStore,
  PostgresTransferStore,
  PrometheusMetrics,
  createEphemeralJwtKey,
  createService,
  createSimulatedNetwork,
  ensurePostgresSchema,
  parseJwtKeys,
  parsePostgresUrl,
  signJwt,
  type Service,
} from "../examples/service/src/index.js";

function listen(server: Server): Promise<AddressInfo> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve(server.address() as AddressInfo);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function record(overrides: Partial<TransferRecord> = {}): TransferRecord {
  return {
    idempotencyKey: "order-1",
    phase: "planned",
    from: "arc",
    to: "stellar",
    network: "testnet",
    amount: "10.00",
    recipient: "GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe("example service application layer", () => {
  it("renders counters, gauges, and histograms in Prometheus text format", () => {
    const metrics = new PrometheusMetrics();
    metrics.counter("parabola_api_requests_total", 2, {
      method: "GET",
      route: "/health",
      status: "200",
    });
    metrics.gauge("custom_gauge", 3, { note: 'a"b' });
    metrics.histogram("parabola_api_request_duration_ms", 12, {
      method: "GET",
      route: "/health",
      status: "200",
    });

    const text = metrics.render();

    expect(text).toContain("# TYPE parabola_api_requests_total counter");
    expect(text).toContain(
      'parabola_api_requests_total{method="GET",route="/health",status="200"} 2',
    );
    expect(text).toContain('custom_gauge{note="a\\"b"} 3');
    expect(text).toContain(
      'parabola_api_request_duration_ms_bucket{le="25",method="GET",route="/health",status="200"} 1',
    );
    expect(text).toContain(
      'parabola_api_request_duration_ms_bucket{le="+Inf",method="GET",route="/health",status="200"} 1',
    );
    expect(text).toContain(
      'parabola_api_request_duration_ms_count{method="GET",route="/health",status="200"} 1',
    );
    expect(text.endsWith("\n")).toBe(true);
  });

  it("verifies JWT key sets, claims, and scopes", () => {
    const key = createEphemeralJwtKey("key-1");
    const nowMs = 1_700_000_000_000;
    const verifier = new JwtVerifier({
      keys: [key.publicJwk],
      issuer: "parabola",
      audience: "service",
      now: () => nowMs,
    });
    const payload = {
      sub: "alice",
      scope: "transfers:write webhooks:manage",
      scp: ["transfers:read"],
      iss: "parabola",
      aud: "service",
      exp: 1_700_000_300,
    };
    const token = signJwt(payload, {
      privateKey: key.privateKey,
      kid: "key-1",
    });

    const caller = verifier.verify(token);
    expect(caller.subject).toBe("alice");
    expect(caller.scopes).toEqual([
      "transfers:read",
      "transfers:write",
      "webhooks:manage",
    ]);

    const [encodedHeader, encodedPayload, encodedSignature] = token.split(".");
    const signatureBytes = Buffer.from(encodedSignature as string, "base64url");
    signatureBytes[0] = (signatureBytes[0] as number) ^ 0xff;
    const tampered = [
      encodedHeader,
      encodedPayload,
      signatureBytes.toString("base64url"),
    ].join(".");
    expect(() => verifier.verify(tampered)).toThrow(JwtAuthError);
    const expired = signJwt(
      { ...payload, exp: 1_699_999_000 },
      { privateKey: key.privateKey, kid: "key-1" },
    );
    expect(() => verifier.verify(expired)).toThrow(/expired/);
    const wrongIssuer = signJwt(
      { ...payload, iss: "other" },
      { privateKey: key.privateKey, kid: "key-1" },
    );
    expect(() => verifier.verify(wrongIssuer)).toThrow(/issuer/);
    const missingSub = signJwt(
      { ...payload, sub: "" },
      { privateKey: key.privateKey, kid: "key-1" },
    );
    expect(() => verifier.verify(missingSub)).toThrow(/sub/);
    const unknownKid = signJwt(payload, {
      privateKey: key.privateKey,
      kid: "key-2",
    });
    expect(() => verifier.verify(unknownKid)).toThrow(/signing key/);

    expect(
      parseJwtKeys(JSON.stringify({ keys: [key.publicJwk] })),
    ).toHaveLength(1);
    expect(() => parseJwtKeys("not json")).toThrow();
    expect(() => parseJwtKeys("[]")).toThrow();
    expect(
      parsePostgresUrl("postgres://user:pass@localhost:5433/parabola"),
    ).toEqual({
      host: "localhost",
      port: 5433,
      user: "user",
      password: "pass",
      database: "parabola",
    });
    expect(() => parsePostgresUrl("mysql://localhost/parabola")).toThrow();
  });

  it("runs a transfer, crashes, resumes, delivers webhooks, and exposes metrics", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parabola-service-"));
    const received: Array<{
      signature: string | undefined;
      body: string;
      event: { id: string; type: string };
    }> = [];
    const receiver = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const header = request.headers["x-parabola-signature"];
        const body = Buffer.concat(chunks).toString("utf8");
        received.push({
          signature: Array.isArray(header) ? header[0] : header,
          body,
          event: JSON.parse(body) as { id: string; type: string },
        });
        response.writeHead(204);
        response.end();
      });
    });
    const services: Service[] = [];

    try {
      const receiverAddress = await listen(receiver);
      const webhookUrl = `http://127.0.0.1:${receiverAddress.port}/events`;
      const network = "testnet" as const;
      const simulated = createSimulatedNetwork();
      const key = createEphemeralJwtKey();
      const now = Math.floor(Date.now() / 1_000);
      const sign = (scope: string): string =>
        signJwt(
          {
            sub: "operator-1",
            scope,
            iss: "parabola-test",
            aud: "parabola-service",
            iat: now,
            exp: now + 3_600,
          },
          { privateKey: key.privateKey, kid: key.kid },
        );
      const token = sign("transfers:read transfers:write webhooks:manage");
      const readOnlyToken = sign("transfers:read");
      const secrets = new EnvSecretProvider({
        ARC_PRIVATE_KEY: `0x${randomBytes(32).toString("hex")}`,
        STELLAR_SECRET_KEY: Keypair.random().secret(),
      });
      const jwtOptions = {
        keys: [key.publicJwk],
        issuer: "parabola-test",
        audience: "parabola-service",
      };

      function buildService(metrics: PrometheusMetrics): Service {
        const store = new FileTransferStore(join(dir, "transfers"));
        const service = createService({
          store,
          cursorStore: new FileIndexerCursorStore(join(dir, "cursors")),
          endpointStore: new FileWebhookEndpointStore(join(dir, "endpoints")),
          deliveryStore: new FileWebhookDeliveryStore(join(dir, "deliveries")),
          secrets,
          network,
          metrics,
          runtime: simulated.createRuntime(store),
          jwt: jwtOptions,
          worker: {
            intervalMs: 60_000,
            arc: { startBlock: 1n, confirmations: 0 },
            stellar: { startLedger: 1 },
          },
          webhook: { maxAttempts: 2, baseDelayMs: 1 },
        });
        services.push(service);
        return service;
      }

      const postTransfer = (
        baseUrl: string,
        idempotencyKey: string,
        body: Record<string, unknown>,
        bearer?: string,
      ): Promise<Response> =>
        fetch(`${baseUrl}/transfers`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": idempotencyKey,
            ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
          },
          body: JSON.stringify(body),
        });

      const transferBody = {
        from: "stellar",
        to: "arc",
        amount: "10.00",
        recipient: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
        speed: "standard",
      };

      const firstService = buildService(new PrometheusMetrics());
      await firstService.endpoints.create({
        id: "orders",
        url: webhookUrl,
        secret: "webhook-secret",
        events: ["transfer.minted", "transfer.recoverable"],
      });
      const firstAddress = await firstService.start({ startWorker: false });
      const cycle = await firstService.worker.runOnce();
      expect(cycle.tasks.map((task) => task.task)).toEqual([
        "arc-burns",
        "arc-mints",
        "stellar-burns",
        "stellar-mints",
      ]);
      expect(cycle.tasks.every((task) => task.ok)).toBe(true);
      const cursors = new FileIndexerCursorStore(join(dir, "cursors"));
      expect((await cursors.get("arc:testnet:burns"))?.blockNumber).toBe(100n);
      expect((await cursors.get("stellar:testnet:mints"))?.blockNumber).toBe(
        1_000n,
      );

      const unauthorized = await postTransfer(
        firstAddress.url,
        "order-crash-1",
        transferBody,
      );
      expect(unauthorized.status).toBe(401);
      const forbidden = await postTransfer(
        firstAddress.url,
        "order-crash-1",
        transferBody,
        readOnlyToken,
      );
      expect(forbidden.status).toBe(403);

      simulated.failNextAttestation();
      const failed = await postTransfer(
        firstAddress.url,
        "order-crash-1",
        transferBody,
        token,
      );
      expect(failed.status).toBe(502);
      const failedBody = (await failed.json()) as { error: string };
      expect(failedBody.error).toContain("attestation outage");
      const failedRecord = await firstService.store.get("order-crash-1");
      expect(failedRecord).toMatchObject({
        phase: "recoverable",
        burnTxHash: expect.any(String),
      });
      expect(
        simulated.transactions.filter((tx) => tx.kind === "burn"),
      ).toHaveLength(1);
      expect(received.map((entry) => entry.event.type)).toContain(
        "transfer.recoverable",
      );

      // Simulate a crash: stop the process's service and rebuild every file store.
      await firstService.stop();
      const secondMetrics = new PrometheusMetrics();
      const secondService = buildService(secondMetrics);
      const secondAddress = await secondService.start({
        startWorker: false,
      });
      await secondService.worker.runOnce();

      const resumed = await postTransfer(
        secondAddress.url,
        "order-crash-1",
        transferBody,
        token,
      );
      expect(resumed.status).toBe(200);
      const resumedBody = (await resumed.json()) as {
        transfer: TransferRecord;
        result: { status: string; burnTxHash: string; mintTxHash: string };
      };
      expect(resumedBody.result.status).toBe("success");
      expect(resumedBody.result.burnTxHash).toBe(failedRecord?.burnTxHash);
      expect(resumedBody.result.mintTxHash).not.toBe("");
      expect(
        simulated.transactions.filter((tx) => tx.kind === "burn"),
      ).toHaveLength(1);
      expect(
        simulated.transactions.filter((tx) => tx.kind === "mint"),
      ).toHaveLength(1);

      const replay = await postTransfer(
        secondAddress.url,
        "order-crash-1",
        transferBody,
        token,
      );
      expect(replay.status).toBe(200);
      const replayBody = (await replay.json()) as typeof resumedBody;
      expect(replayBody.result.mintTxHash).toBe(resumedBody.result.mintTxHash);
      expect(
        simulated.transactions.filter((tx) => tx.kind === "burn"),
      ).toHaveLength(1);
      expect(
        simulated.transactions.filter((tx) => tx.kind === "mint"),
      ).toHaveLength(1);

      const mintedEvents = received.filter(
        (entry) => entry.event.type === "transfer.minted",
      );
      expect(mintedEvents).toHaveLength(1);
      const replayGuard = new WebhookReplayGuard();
      for (const delivery of received) {
        expect(
          verifyWebhookSignature({
            secret: "webhook-secret",
            header: delivery.signature,
            body: delivery.body,
          }),
        ).toBe(true);
        expect(replayGuard.accept(delivery.event.id)).toBe(true);
      }

      const listed = await fetch(`${secondAddress.url}/transfers`, {
        headers: { authorization: `Bearer ${readOnlyToken}` },
      });
      expect(listed.status).toBe(200);
      const listedBody = (await listed.json()) as {
        transfers: TransferRecord[];
      };
      expect(listedBody.transfers).toHaveLength(1);
      expect(listedBody.transfers[0]?.phase).toBe("minted");

      const createdEndpoint = await fetch(
        `${secondAddress.url}/webhooks/endpoints`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            id: "extra",
            url: "https://example.com/events",
            secret: "extra-secret",
            events: ["transfer.minted"],
          }),
        },
      );
      expect(createdEndpoint.status).toBe(201);
      const removedEndpoint = await fetch(
        `${secondAddress.url}/webhooks/endpoints/extra`,
        {
          method: "DELETE",
          headers: { authorization: `Bearer ${token}` },
        },
      );
      expect(removedEndpoint.status).toBe(204);

      const metricsResponse = await fetch(`${secondAddress.url}/metrics`);
      expect(metricsResponse.status).toBe(200);
      expect(metricsResponse.headers.get("content-type")).toContain(
        "text/plain",
      );
      const metricsText = await metricsResponse.text();
      expect(metricsText).toContain(
        'parabola_api_requests_total{method="POST",route="/transfers",status="200"} 2',
      );
      expect(metricsText).toContain(
        'parabola_indexer_cycle_total{status="ok"} 1',
      );
      expect(metricsText).toContain(
        'parabola_webhook_delivery_total{outcome="delivered"} 1',
      );
      expect(metricsText).toContain(
        'parabola_service_transfers_total{outcome="minted"} 2',
      );
      expect(metricsText).toContain("parabola_api_request_duration_ms_bucket");
    } finally {
      await Promise.all(services.map((service) => service.stop()));
      await close(receiver);
      await rm(dir, { recursive: true, force: true });
    }
  });
});

const postgresUrl = process.env.PARABOLA_TEST_DATABASE_URL;
const postgresIt = postgresUrl ? it : it.skip;

describe("example service PostgreSQL stores", () => {
  postgresIt(
    "round-trips transfers, leases, and cursors when PARABOLA_TEST_DATABASE_URL is set",
    async () => {
      const client = PgWireClient.fromUrl(postgresUrl as string);
      try {
        await ensurePostgresSchema(client);
        const store = new PostgresTransferStore(client);
        const cursors = new PostgresIndexerCursorStore(client);
        const idempotencyKey = `test-${Date.now()}`;
        const item = record({ idempotencyKey });

        expect(await store.create(item)).toBe(true);
        expect(await store.create(item)).toBe(false);
        expect(await store.get(idempotencyKey)).toEqual(item);

        const claimed = await store.claim(idempotencyKey, "owner-1", 10_000);
        expect(claimed.status).toBe("claimed");
        if (claimed.status === "claimed") {
          expect(claimed.record).toEqual(item);
        }
        const busy = await store.claim(idempotencyKey, "owner-2", 10_000);
        expect(busy.status).toBe("busy");
        expect(await store.renew(idempotencyKey, "owner-1", 10_000)).toBe(true);
        expect(await store.renew(idempotencyKey, "owner-2", 10_000)).toBe(
          false,
        );
        await store.release(idempotencyKey, "owner-1");
        expect(
          (await store.claim(idempotencyKey, "owner-2", 10_000)).status,
        ).toBe("claimed");
        await store.delete(idempotencyKey);
        expect(await store.get(idempotencyKey)).toBeUndefined();

        const cursor = {
          stream: `stream-${idempotencyKey}`,
          blockNumber: 42n,
          blockHash: `0x${"ab".repeat(32)}` as const,
          updatedAt: 123,
        };
        await cursors.put(cursor);
        expect(await cursors.get(cursor.stream)).toEqual(cursor);
        await cursors.delete(cursor.stream);
        expect(await cursors.get(cursor.stream)).toBeUndefined();
      } finally {
        await client.close();
      }
    },
  );
});
