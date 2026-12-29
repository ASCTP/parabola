import type { ScaffoldOptions } from "../types.js";
import {
  backendPackage,
  checkConfigScript,
  dockerfileSource,
  envExampleSource,
  gitignoreSource,
  parabolaConfigSource,
  readmeSource,
  tsconfig,
  type TemplateFiles,
} from "./common.js";

export function fileStoreSource(): string {
  return `import { join } from "node:path";
import {
  FileTransferStore,
  type TransferStore,
} from "@asctp/parabola/execution";
import {
  FileIndexerCursorStore,
  type IndexerCursorStore,
} from "@asctp/parabola/indexer";
import type { AppConfig } from "./config.js";

export async function createStore(config: AppConfig): Promise<{
  store: TransferStore;
  cursorStore: IndexerCursorStore;
  close(): Promise<void>;
}> {
  return {
    store: new FileTransferStore(join(config.dataDir, "transfers")),
    cursorStore: new FileIndexerCursorStore(join(config.dataDir, "cursors")),
    close: async () => {},
  };
}
`;
}

export function postgresStoreSource(): string {
  return `import { Pool, type QueryResultRow } from "pg";
import type { Hex } from "viem";
import type {
  TransferClaim,
  TransferRecord,
  TransferStore,
} from "@asctp/parabola/execution";
import type {
  IndexerCursor,
  IndexerCursorStore,
} from "@asctp/parabola/indexer";
import type { AppConfig } from "./config.js";

interface TransferRow extends QueryResultRow {
  idempotency_key: string;
  record: TransferRecord | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
}

interface CursorRow extends QueryResultRow {
  stream: string;
  block_number: string;
  block_hash: string;
  updated_at: string;
}

const SCHEMA = \`
CREATE TABLE IF NOT EXISTS parabola_transfers (
  idempotency_key text PRIMARY KEY,
  record jsonb,
  lease_owner text,
  lease_expires_at bigint NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS parabola_indexer_cursors (
  stream text PRIMARY KEY,
  block_number text NOT NULL,
  block_hash text NOT NULL,
  updated_at bigint NOT NULL
);
\`;

class PostgresTransferStore implements TransferStore {
  constructor(private readonly pool: Pool) {}

  async get(idempotencyKey: string): Promise<TransferRecord | undefined> {
    const result = await this.pool.query<TransferRow>(
      "SELECT idempotency_key, record, lease_owner, lease_expires_at FROM parabola_transfers WHERE idempotency_key = $1",
      [idempotencyKey],
    );
    return result.rows[0]?.record ?? undefined;
  }

  async list(): Promise<TransferRecord[]> {
    const result = await this.pool.query<TransferRow>(
      "SELECT idempotency_key, record, lease_owner, lease_expires_at FROM parabola_transfers WHERE record IS NOT NULL ORDER BY (record->>'createdAt')::bigint, idempotency_key",
    );
    return result.rows
      .map((row) => row.record)
      .filter((record): record is TransferRecord => record !== null);
  }

  async create(record: TransferRecord): Promise<boolean> {
    const result = await this.pool.query(
      "INSERT INTO parabola_transfers (idempotency_key, record, lease_owner, lease_expires_at) VALUES ($1, $2::jsonb, NULL, 0) ON CONFLICT (idempotency_key) DO NOTHING RETURNING idempotency_key",
      [record.idempotencyKey, JSON.stringify(record)],
    );
    return result.rowCount === 1;
  }

  async put(record: TransferRecord): Promise<void> {
    await this.pool.query(
      "INSERT INTO parabola_transfers (idempotency_key, record, lease_owner, lease_expires_at) VALUES ($1, $2::jsonb, NULL, 0) ON CONFLICT (idempotency_key) DO UPDATE SET record = EXCLUDED.record",
      [record.idempotencyKey, JSON.stringify(record)],
    );
  }

  async delete(idempotencyKey: string): Promise<void> {
    await this.pool.query(
      "DELETE FROM parabola_transfers WHERE idempotency_key = $1",
      [idempotencyKey],
    );
  }

  async claim(
    idempotencyKey: string,
    owner: string,
    leaseMs: number,
  ): Promise<TransferClaim> {
    const now = Date.now();
    const expiresAt = now + leaseMs;
    const result = await this.pool.query<TransferRow>(
      \`INSERT INTO parabola_transfers (idempotency_key, record, lease_owner, lease_expires_at)
       VALUES ($1, NULL, $2, $3)
       ON CONFLICT (idempotency_key) DO UPDATE
       SET lease_owner = EXCLUDED.lease_owner,
           lease_expires_at = EXCLUDED.lease_expires_at
       WHERE parabola_transfers.lease_owner IS NULL
          OR parabola_transfers.lease_expires_at <= $4
          OR parabola_transfers.lease_owner = $2
       RETURNING idempotency_key, record, lease_owner, lease_expires_at\`,
      [idempotencyKey, owner, expiresAt, now],
    );
    const row = result.rows[0];
    if (row) {
      return row.record
        ? { status: "claimed", record: row.record }
        : { status: "claimed" };
    }
    const record = await this.get(idempotencyKey);
    return record ? { status: "busy", record } : { status: "busy" };
  }

  async renew(
    idempotencyKey: string,
    owner: string,
    leaseMs: number,
  ): Promise<boolean> {
    const now = Date.now();
    const result = await this.pool.query(
      "UPDATE parabola_transfers SET lease_expires_at = $3 WHERE idempotency_key = $1 AND lease_owner = $2 AND lease_expires_at > $4 RETURNING idempotency_key",
      [idempotencyKey, owner, now + leaseMs, now],
    );
    return result.rowCount === 1;
  }

  async release(idempotencyKey: string, owner: string): Promise<void> {
    await this.pool.query(
      "UPDATE parabola_transfers SET lease_owner = NULL, lease_expires_at = 0 WHERE idempotency_key = $1 AND lease_owner = $2",
      [idempotencyKey, owner],
    );
  }
}

class PostgresIndexerCursorStore implements IndexerCursorStore {
  constructor(private readonly pool: Pool) {}

  async get(stream: string): Promise<IndexerCursor | undefined> {
    const result = await this.pool.query<CursorRow>(
      "SELECT stream, block_number, block_hash, updated_at FROM parabola_indexer_cursors WHERE stream = $1",
      [stream],
    );
    const row = result.rows[0];
    if (!row) {
      return undefined;
    }
    return {
      stream: row.stream,
      blockNumber: BigInt(row.block_number),
      blockHash: row.block_hash as Hex,
      updatedAt: Number(row.updated_at),
    };
  }

  async put(cursor: IndexerCursor): Promise<void> {
    await this.pool.query(
      "INSERT INTO parabola_indexer_cursors (stream, block_number, block_hash, updated_at) VALUES ($1, $2, $3, $4) ON CONFLICT (stream) DO UPDATE SET block_number = EXCLUDED.block_number, block_hash = EXCLUDED.block_hash, updated_at = EXCLUDED.updated_at",
      [
        cursor.stream,
        cursor.blockNumber.toString(),
        cursor.blockHash,
        cursor.updatedAt,
      ],
    );
  }

  async delete(stream: string): Promise<void> {
    await this.pool.query(
      "DELETE FROM parabola_indexer_cursors WHERE stream = $1",
      [stream],
    );
  }
}

export async function createStore(config: AppConfig): Promise<{
  store: TransferStore;
  cursorStore: IndexerCursorStore;
  close(): Promise<void>;
}> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is required when store is postgres");
  }
  const pool = new Pool({ connectionString });
  await pool.query(SCHEMA);
  return {
    store: new PostgresTransferStore(pool),
    cursorStore: new PostgresIndexerCursorStore(pool),
    close: () => pool.end(),
  };
}
`;
}

export const configSource = `import { config as base } from "../parabola.config.js";
import type { NetworkName } from "../parabola.config.js";

function envNetwork(value: string | undefined, fallback: NetworkName): NetworkName {
  if (value === undefined || value === "") {
    return fallback;
  }
  if (value === "testnet" || value === "mainnet") {
    return value;
  }
  throw new Error(\`Invalid PARABOLA_NETWORK: \${value}\`);
}

export const config = {
  ...base,
  network: envNetwork(process.env.PARABOLA_NETWORK, base.network),
  dataDir: process.env.PARABOLA_DATA_DIR || base.dataDir,
  api: {
    ...base.api,
    host: process.env.PARABOLA_API_HOST || base.api.host,
    port: Number(process.env.PARABOLA_API_PORT || base.api.port),
  },
};

export type AppConfig = typeof config;
`;

const runtimeSource = `import {
  createSettlementRuntime,
  type SettlementRuntime,
} from "@asctp/parabola/runtime";
import { config, type AppConfig } from "./config.js";
import { createStore } from "./store.js";

export interface BackendContext {
  config: AppConfig;
  store: Awaited<ReturnType<typeof createStore>>;
  runtime: SettlementRuntime;
}

export async function createBackendContext(): Promise<BackendContext> {
  const store = await createStore(config);
  return {
    config,
    store,
    runtime: createSettlementRuntime(store.store),
  };
}
`;

const apiSource = `import { createApiServer, type ApiServer } from "@asctp/parabola/api";
import type { SettlementRuntime } from "@asctp/parabola/runtime";
import { config } from "./config.js";
import type { createStore } from "./store.js";

export interface BackendApi {
  server: ApiServer;
  token: string;
}

export function createBackendApi(
  store: Awaited<ReturnType<typeof createStore>>,
  runtime: SettlementRuntime,
  options: { host?: string; port?: number; token?: string } = {},
): BackendApi {
  const token = options.token ?? process.env.PARABOLA_API_TOKEN;
  if (!token) {
    throw new Error("PARABOLA_API_TOKEN is required to start the API");
  }
  return {
    token,
    server: createApiServer({
      store: store.store,
      cursorStore: store.cursorStore,
      runtime,
      host: options.host ?? config.api.host,
      port: options.port ?? config.api.port,
      token,
    }),
  };
}
`;

const webhooksSource = `import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { verifyWebhookSignature } from "@asctp/parabola/webhooks";

const DEFAULT_BODY_LIMIT_BYTES = 1_000_000;

export interface WebhookReceiverOptions {
  secret: string;
  host?: string;
  port?: number;
  path?: string;
  bodyLimitBytes?: number;
  onEvent?: (event: unknown) => void | Promise<void>;
}

export interface WebhookReceiver {
  server: Server;
  listen(): Promise<{ host: string; port: number; url: string }>;
  close(): Promise<void>;
}

function readBody(
  request: IncomingMessage,
  limitBytes: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    request.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > limitBytes) {
        reject(new Error("Webhook body too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

export function createWebhookReceiver(
  options: WebhookReceiverOptions,
): WebhookReceiver {
  if (!options.secret) {
    throw new Error("Webhook secret is required");
  }
  const path = options.path ?? "/webhooks/parabola";
  const host = options.host ?? "127.0.0.1";
  const limit = options.bodyLimitBytes ?? DEFAULT_BODY_LIMIT_BYTES;

  const server = createServer((request, response) => {
    void (async () => {
      try {
        if (request.method !== "POST" || request.url !== path) {
          sendJson(response, 404, { error: "Not found" });
          return;
        }
        const body = await readBody(request, limit);
        const header = request.headers["x-parabola-signature"];
        const signatureHeader = Array.isArray(header) ? header[0] : header;
        if (
          !verifyWebhookSignature({
            secret: options.secret,
            header: signatureHeader,
            body,
          })
        ) {
          sendJson(response, 401, { error: "Invalid signature" });
          return;
        }
        const event: unknown = JSON.parse(body);
        await options.onEvent?.(event);
        sendJson(response, 202, { received: true });
      } catch (error) {
        sendJson(response, 400, {
          error: error instanceof Error ? error.message : "Invalid request",
        });
      }
    })();
  });

  return {
    server,
    listen() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(options.port ?? 8788, host, () => {
          const address = server.address();
          if (address && typeof address === "object") {
            resolve({
              host,
              port: address.port,
              url: \`http://\${host}:\${address.port}\${path}\`,
            });
            return;
          }
          reject(new Error("Unable to determine webhook receiver address"));
        });
      });
    },
    close() {
      return new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}
`;

const workerRuntimeSource = `import {
  createIndexerWorker,
  createSettlementRuntime,
  type IndexerWorker,
  type SettlementRuntime,
  type WorkerCycleResult,
} from "@asctp/parabola/runtime";
import type { IndexerCursorStore } from "@asctp/parabola/indexer";

export type WorkerRuntime = Pick<
  SettlementRuntime,
  "syncArcBurns" | "syncArcMints" | "syncStellarBurns" | "syncStellarMints"
>;

export interface BackendWorkerOptions {
  intervalMs?: number;
  onCycle?: (cycle: WorkerCycleResult) => void;
}

export function createBackendWorker(
  runtime: WorkerRuntime,
  cursorStore: IndexerCursorStore,
  network: "testnet" | "mainnet",
  options: BackendWorkerOptions = {},
): IndexerWorker {
  return createIndexerWorker({
    runtime,
    cursorStore,
    arc: {
      network,
      startBlock: BigInt(process.env.ARC_START_BLOCK ?? "0"),
      confirmations: Number(process.env.ARC_CONFIRMATIONS ?? "12"),
      rpcUrl: process.env.ARC_RPC_URL,
    },
    stellar: {
      network,
      startLedger: Number(process.env.STELLAR_START_LEDGER ?? "0"),
      rpcUrl: process.env.STELLAR_RPC_URL,
    },
    intervalMs: options.intervalMs ?? 15_000,
    onCycle: options.onCycle,
  });
}

async function main(): Promise<void> {
  const { createBackendContext } = await import("./runtime.js");
  const context = await createBackendContext();
  const worker = createBackendWorker(
    context.runtime,
    context.store.cursorStore,
    context.config.network,
    { onCycle: (cycle) => console.log(JSON.stringify(cycle)) },
  );
  const shutdown = () => worker.stop();
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  try {
    await worker.start();
  } finally {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
    await context.store.close();
  }
}

if (import.meta.url === \`file://\${process.argv[1]}\`) {
  void main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
`;

const indexSource = `import { createBackendApi } from "./api.js";
import { createBackendContext } from "./runtime.js";
import { config } from "./config.js";
import { createWebhookReceiver } from "./webhooks.js";

async function main(): Promise<void> {
  const context = await createBackendContext();
  const api = createBackendApi(context.store, context.runtime);
  const webhookSecret = process.env.PARABOLA_WEBHOOK_SECRET;
  if (!webhookSecret) {
    throw new Error("PARABOLA_WEBHOOK_SECRET is required to start the webhook receiver");
  }
  const receiver = createWebhookReceiver({
    secret: webhookSecret,
    port: config.api.port + 1,
    onEvent: (event) => {
      console.log("webhook received", JSON.stringify(event));
    },
  });

  const apiAddress = await api.server.listen();
  const webhookAddress = await receiver.listen();
  console.log(\`API listening on \${apiAddress.url}\`);
  console.log(\`Webhook receiver listening on \${webhookAddress.url}\`);

  const shutdown = () => {
    void Promise.all([api.server.close(), receiver.close()])
      .then(() => context.store.close())
      .finally(() => {
        process.exitCode = 0;
      });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
`;

const transferScriptSource = `import { createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  Keypair,
  arcMainnetChain,
  arcTestnetChain,
  transfer,
  type ArcSigner,
  type StellarSigner,
} from "@asctp/parabola";
import { config } from "../src/config.js";

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(\`--\${name}\`);
  if (index === -1) {
    return fallback;
  }
  return process.argv[index + 1] ?? fallback;
}

const from = arg("from", "arc");
const to = arg("to", "stellar");
const amount = arg("amount", "1");
const recipient = arg("recipient", "");

if (process.argv.includes("--dry-run")) {
  console.log(
    JSON.stringify(
      { dryRun: true, network: config.network, from, to, amount, recipient },
      null,
      2,
    ),
  );
  process.exit(0);
}

if (from !== "arc" && from !== "stellar") {
  throw new Error("--from must be arc or stellar");
}
if (to !== "arc" && to !== "stellar") {
  throw new Error("--to must be arc or stellar");
}
if (from === to) {
  throw new Error("--from and --to must be different chains");
}
if (!recipient) {
  throw new Error("--recipient is required");
}

const arcPrivateKey = process.env.ARC_PRIVATE_KEY;
const stellarSecret = process.env.STELLAR_SECRET_KEY;
if (!arcPrivateKey || !stellarSecret) {
  throw new Error(
    "Set ARC_PRIVATE_KEY and STELLAR_SECRET_KEY in .env before sending a transfer",
  );
}

const arcAccount = privateKeyToAccount(arcPrivateKey as \`0x\${string}\`);
const arcSigner: ArcSigner = {
  walletClient: createWalletClient({
    account: arcAccount,
    chain: config.network === "mainnet" ? arcMainnetChain : arcTestnetChain,
    transport: http(),
  }),
};

const stellarKeypair = Keypair.fromSecret(stellarSecret);
const stellarSigner: StellarSigner = {
  publicKey: stellarKeypair.publicKey(),
  keypair: stellarKeypair,
};

const result =
  from === "arc"
    ? await transfer({
        from: "arc",
        to: "stellar",
        amount,
        recipient,
        speed: "standard",
        signer: arcSigner,
        network: config.network,
        options: { destinationSigner: stellarSigner },
      })
    : await transfer({
        from: "stellar",
        to: "arc",
        amount,
        recipient,
        speed: "standard",
        signer: stellarSigner,
        network: config.network,
        options: { destinationSigner: arcSigner },
      });

console.log(JSON.stringify(result, null, 2));
`;

const testSource = `import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { signWebhookPayload } from "@asctp/parabola/webhooks";
import { config } from "../dist/parabola.config.js";
import { createWebhookReceiver } from "../dist/src/webhooks.js";

test("template, store and network match configuration", () => {
  assert.equal(config.template, "backend");
  assert.equal(config.store, "STORE_PLACEHOLDER");
  assert.equal(config.network, "NETWORK_PLACEHOLDER");
});

test(".env.example has no secret values", async () => {
  const raw = await readFile(new URL("../.env.example", import.meta.url), "utf8");
  for (const line of raw.split(/\\r?\\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const equals = trimmed.indexOf("=");
    assert.notEqual(equals, -1);
    const name = trimmed.slice(0, equals);
    const value = trimmed.slice(equals + 1).trim();
    if (/(PRIVATE_KEY|SECRET|TOKEN|PASSWORD|DATABASE_URL)/.test(name)) {
      assert.equal(value, "", \`secret env value in \${name}\`);
    }
    assert.doesNotMatch(trimmed, /0x[0-9a-fA-F]{64}|S[A-Z2-7]{55}/);
  }
});

test("webhook receiver verifies signed deliveries", async () => {
  const secret = "test-webhook-secret";
  let received = 0;
  const receiver = createWebhookReceiver({
    secret,
    host: "127.0.0.1",
    port: 0,
    onEvent: () => {
      received += 1;
    },
  });
  const address = await receiver.listen();
  try {
    const body = JSON.stringify({
      id: "evt_1",
      type: "transfer.updated",
      createdAt: Date.now(),
      data: {},
    });
    const timestamp = Math.floor(Date.now() / 1000);
    const accepted = await fetch(address.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-parabola-signature": signWebhookPayload(secret, timestamp, body),
      },
      body,
    });
    assert.equal(accepted.status, 202);
    assert.equal(received, 1);

    const rejected = await fetch(address.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-parabola-signature": "t=1,v1=00",
      },
      body,
    });
    assert.equal(rejected.status, 401);
  } finally {
    await receiver.close();
  }
});
`;

export function renderBackendTemplate(options: ScaffoldOptions): TemplateFiles {
  const storeSource =
    options.store === "postgres" ? postgresStoreSource() : fileStoreSource();
  const test = testSource
    .replace("STORE_PLACEHOLDER", options.store)
    .replace("NETWORK_PLACEHOLDER", options.network);
  return {
    "package.json": backendPackage(options),
    "tsconfig.json": tsconfig(),
    "parabola.config.ts": parabolaConfigSource(options, "backend"),
    ".env.example": envExampleSource(options, "backend"),
    ".gitignore": gitignoreSource(),
    Dockerfile: dockerfileSource("backend", options),
    "README.md": readmeSource("backend", options),
    "scripts/check-config.mjs": checkConfigScript("backend"),
    "scripts/transfer.ts": transferScriptSource,
    "src/config.ts": configSource,
    "src/store.ts": storeSource,
    "src/runtime.ts": runtimeSource,
    "src/api.ts": apiSource,
    "src/webhooks.ts": webhooksSource,
    "src/worker.ts": workerRuntimeSource,
    "src/index.ts": indexSource,
    "tests/app.test.mjs": test,
  };
}
