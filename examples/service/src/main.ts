import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Keypair, type Network } from "@asctp/parabola";
import {
  FileTransferStore,
  MemoryTransferStore,
  type TransferStore,
} from "@asctp/parabola/execution";
import {
  FileIndexerCursorStore,
  MemoryIndexerCursorStore,
  type IndexerCursorStore,
} from "@asctp/parabola/indexer";
import { JsonLogger } from "@asctp/parabola/observability";
import {
  createSettlementRuntime,
  type SettlementRuntime,
} from "@asctp/parabola/runtime";
import {
  FileWebhookDeliveryStore,
  FileWebhookEndpointStore,
  MemoryWebhookDeliveryStore,
  MemoryWebhookEndpointStore,
  WebhookReplayGuard,
  verifyWebhookSignature,
  type WebhookDeliveryStore,
  type WebhookEndpointStore,
} from "@asctp/parabola/webhooks";
import {
  EnvSecretProvider,
  PgWireClient,
  PostgresIndexerCursorStore,
  PostgresTransferStore,
  PrometheusMetrics,
  createEphemeralJwtKey,
  createService,
  createSimulatedNetwork,
  ensurePostgresSchema,
  parseJwtKeys,
  signJwt,
  type JwtVerifierOptions,
  type SecretProvider,
} from "./index.js";

type Env = Readonly<Record<string, string | undefined>>;

function networkFromEnv(env: Env): Network {
  return env.PARABOLA_NETWORK === "mainnet" ? "mainnet" : "testnet";
}

function numberFromEnv(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a non-negative number`);
  }
  return value;
}

function jwtOptionsFromEnv(env: Env): JwtVerifierOptions {
  const issuer = env.PARABOLA_JWT_ISSUER || undefined;
  const audience = env.PARABOLA_JWT_AUDIENCE || undefined;
  if (env.PARABOLA_JWT_KEYS) {
    return {
      keys: parseJwtKeys(env.PARABOLA_JWT_KEYS),
      issuer,
      audience,
    };
  }
  throw new Error("PARABOLA_JWT_KEYS is required when DATABASE_URL is set");
}

async function runServe(env: Env = process.env): Promise<void> {
  const network = networkFromEnv(env);
  const dataDir = env.PARABOLA_DATA_DIR ?? ".parabola-service";
  const metrics = new PrometheusMetrics();
  const endpointStore: WebhookEndpointStore = new FileWebhookEndpointStore(
    join(dataDir, "webhook-endpoints"),
  );
  const deliveryStore: WebhookDeliveryStore = new FileWebhookDeliveryStore(
    join(dataDir, "webhook-deliveries"),
  );

  let sql: PgWireClient | undefined;
  let store: TransferStore;
  let cursorStore: IndexerCursorStore;
  let runtime: SettlementRuntime;
  let secrets: SecretProvider;
  let jwtOptions: JwtVerifierOptions;
  let demoToken: string | undefined;
  let mode: "postgres" | "simulated";

  if (env.DATABASE_URL) {
    mode = "postgres";
    sql = PgWireClient.fromUrl(env.DATABASE_URL);
    await ensurePostgresSchema(sql);
    store = new PostgresTransferStore(sql);
    cursorStore = new PostgresIndexerCursorStore(sql);
    runtime = createSettlementRuntime(store);
    jwtOptions = jwtOptionsFromEnv(env);
    secrets = new EnvSecretProvider(env);
  } else {
    mode = "simulated";
    const simulated = createSimulatedNetwork();
    store = new FileTransferStore(join(dataDir, "simulated", "transfers"));
    cursorStore = new FileIndexerCursorStore(
      join(dataDir, "simulated", "cursors"),
    );
    runtime = simulated.createRuntime(store);
    if (env.PARABOLA_JWT_KEYS) {
      jwtOptions = jwtOptionsFromEnv(env);
    } else {
      const key = createEphemeralJwtKey();
      jwtOptions = {
        keys: [key.publicJwk],
        issuer: env.PARABOLA_JWT_ISSUER || "parabola-example-service",
        audience: env.PARABOLA_JWT_AUDIENCE || "parabola-service",
      };
      const now = Math.floor(Date.now() / 1_000);
      demoToken = signJwt(
        {
          sub: "local-operator",
          scope: "transfers:read transfers:write webhooks:manage",
          iss: jwtOptions.issuer,
          aud: jwtOptions.audience,
          iat: now,
          exp: now + 86_400,
        },
        { privateKey: key.privateKey, kid: key.kid },
      );
    }
    secrets = new EnvSecretProvider({
      ...env,
      ARC_PRIVATE_KEY:
        env.ARC_PRIVATE_KEY ?? `0x${randomBytes(32).toString("hex")}`,
      STELLAR_SECRET_KEY: env.STELLAR_SECRET_KEY ?? Keypair.random().secret(),
    });
  }

  const service = createService({
    store,
    cursorStore,
    endpointStore,
    deliveryStore,
    secrets,
    network,
    metrics,
    runtime,
    jwt: jwtOptions,
    host: env.PARABOLA_HOST ?? "0.0.0.0",
    port: numberFromEnv(env, "PARABOLA_PORT", numberFromEnv(env, "PORT", 8787)),
    logger: new JsonLogger(),
    worker: {
      intervalMs: numberFromEnv(env, "PARABOLA_INDEXER_INTERVAL_MS", 15_000),
      arc: {
        startBlock: BigInt(numberFromEnv(env, "PARABOLA_ARC_START_BLOCK", 1)),
        confirmations: numberFromEnv(env, "PARABOLA_ARC_CONFIRMATIONS", 0),
        rpcUrl: env.ARC_RPC_URL || undefined,
      },
      stellar: {
        startLedger: numberFromEnv(env, "PARABOLA_STELLAR_START_LEDGER", 1),
        rpcUrl: env.STELLAR_RPC_URL || undefined,
      },
    },
  });

  if (env.PARABOLA_WEBHOOK_URL && env.PARABOLA_WEBHOOK_SECRET) {
    const existing = await service.endpoints.get("default");
    if (!existing) {
      await service.endpoints.create({
        id: "default",
        url: env.PARABOLA_WEBHOOK_URL,
        secret: env.PARABOLA_WEBHOOK_SECRET,
        events: [
          "transfer.minted",
          "transfer.pending",
          "transfer.recoverable",
          "transfer.failed",
        ],
      });
    }
  }

  const address = await service.start();
  process.stdout.write(
    `${JSON.stringify({
      event: "service.started",
      mode,
      network,
      url: address.url,
      demoToken,
    })}\n`,
  );

  let stopping = false;
  const shutdown = () => {
    if (stopping) {
      return;
    }
    stopping = true;
    void (async () => {
      await service.stop();
      await sql?.close();
      process.exit(0);
    })();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  await new Promise<void>(() => {});
}

async function runDemo(): Promise<void> {
  const received: Array<{ header: string | undefined; body: string }> = [];
  const receiver = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const header = request.headers["x-parabola-signature"];
      received.push({
        header: Array.isArray(header) ? header[0] : header,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      response.writeHead(204);
      response.end();
    });
  });
  await new Promise<void>((resolve) =>
    receiver.listen(0, "127.0.0.1", resolve),
  );
  const receiverAddress = receiver.address();
  if (typeof receiverAddress !== "object" || receiverAddress === null) {
    throw new Error("Webhook receiver did not expose a TCP address");
  }
  const receiverUrl = `http://127.0.0.1:${receiverAddress.port}/events`;

  const metrics = new PrometheusMetrics();
  const simulated = createSimulatedNetwork();
  const store = new MemoryTransferStore();
  const key = createEphemeralJwtKey();
  const now = Math.floor(Date.now() / 1_000);
  const token = signJwt(
    {
      sub: "demo-operator",
      scope: "transfers:read transfers:write webhooks:manage",
      iss: "parabola-example",
      aud: "parabola-service",
      iat: now,
      exp: now + 3_600,
    },
    { privateKey: key.privateKey, kid: key.kid },
  );
  const secrets = new EnvSecretProvider({
    ARC_PRIVATE_KEY: `0x${randomBytes(32).toString("hex")}`,
    STELLAR_SECRET_KEY: Keypair.random().secret(),
  });
  const service = createService({
    store,
    cursorStore: new MemoryIndexerCursorStore(),
    endpointStore: new MemoryWebhookEndpointStore(),
    deliveryStore: new MemoryWebhookDeliveryStore(),
    secrets,
    network: "testnet",
    metrics,
    port: 0,
    runtime: simulated.createRuntime(store),
    jwt: {
      keys: [key.publicJwk],
      issuer: "parabola-example",
      audience: "parabola-service",
    },
    worker: {
      intervalMs: 60_000,
      arc: { startBlock: 1n, confirmations: 0 },
      stellar: { startLedger: 1 },
    },
    webhook: { maxAttempts: 2, baseDelayMs: 1 },
  });
  await service.endpoints.create({
    id: "demo",
    url: receiverUrl,
    secret: "demo-webhook-secret",
    events: ["transfer.minted"],
  });

  const address = await service.start({ startWorker: false });
  try {
    const cycle = await service.worker.runOnce();
    const response = await fetch(`${address.url}/transfers`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "idempotency-key": "demo-transfer-1",
      },
      body: JSON.stringify({
        from: "arc",
        to: "stellar",
        amount: "10.00",
        recipient: "GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI",
        speed: "standard",
      }),
    });
    const result: unknown = await response.json();
    if (!response.ok) {
      throw new Error(
        `Demo transfer failed with status ${response.status}: ${JSON.stringify(result)}`,
      );
    }
    if (received.length === 0) {
      throw new Error("Demo webhook was not delivered");
    }
    const replay = new WebhookReplayGuard();
    for (const delivery of received) {
      if (
        !verifyWebhookSignature({
          secret: "demo-webhook-secret",
          header: delivery.header,
          body: delivery.body,
        })
      ) {
        throw new Error("Demo webhook signature did not verify");
      }
      const event = JSON.parse(delivery.body) as { id: string };
      if (!replay.accept(event.id)) {
        throw new Error("Demo webhook replay guard rejected a duplicate event");
      }
    }
    const metricsResponse = await fetch(`${address.url}/metrics`);
    const metricsText = await metricsResponse.text();
    for (const required of [
      "parabola_api_requests_total",
      "parabola_indexer_cycle_total",
      "parabola_webhook_delivery_total",
      "parabola_service_transfers_total",
    ]) {
      if (!metricsText.includes(required)) {
        throw new Error(`Demo metrics are missing ${required}`);
      }
    }
    process.stdout.write(
      `${JSON.stringify(
        {
          event: "demo.completed",
          url: address.url,
          status: response.status,
          workerTasks: cycle.tasks.map((task) => task.task),
          webhookStatus: "verified",
          webhookEvents: received.length,
          metrics: metricsResponse.status,
          result,
        },
        null,
        2,
      )}\n`,
    );
  } finally {
    await service.stop();
    await new Promise<void>((resolve) => receiver.close(() => resolve()));
  }
}

async function main(argv: string[]): Promise<void> {
  const command = argv[0] ?? "serve";
  if (command === "serve") {
    await runServe();
    return;
  }
  if (command === "demo") {
    await runDemo();
    return;
  }
  throw new Error(`Unknown command: ${command}. Use "serve" or "demo".`);
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(
      `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}

export { runDemo, runServe };
