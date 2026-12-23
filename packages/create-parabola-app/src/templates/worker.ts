import type { ScaffoldOptions } from "../types.js";
import { fileStoreSource, postgresStoreSource } from "./backend.js";
import {
  checkConfigScript,
  dockerfileSource,
  envExampleSource,
  gitignoreSource,
  parabolaConfigSource,
  readmeSource,
  tsconfig,
  workerPackage,
  type TemplateFiles,
} from "./common.js";

const workerConfigSource = `import { config as base } from "../parabola.config.js";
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
  worker: {
    ...base.worker,
    intervalMs: Number(
      process.env.PARABOLA_WORKER_INTERVAL_MS || base.worker.intervalMs,
    ),
  },
};

export type AppConfig = typeof config;
`;

const workerSource = `import {
  createIndexerWorker,
  type IndexerWorker,
  type SettlementRuntime,
  type WorkerCycleResult,
} from "@asctp/parabola/runtime";
import type { IndexerCursorStore } from "@asctp/parabola/indexer";
import { config } from "./config.js";

export type WorkerRuntime = Pick<
  SettlementRuntime,
  "syncArcBurns" | "syncArcMints" | "syncStellarBurns" | "syncStellarMints"
>;

export interface CreateWorkerOptions {
  intervalMs?: number;
  onCycle?: (cycle: WorkerCycleResult) => void;
}

export function createWorker(
  runtime: WorkerRuntime,
  cursorStore: IndexerCursorStore,
  options: CreateWorkerOptions = {},
): IndexerWorker {
  return createIndexerWorker({
    runtime,
    cursorStore,
    arc: {
      network: config.network,
      startBlock: BigInt(process.env.ARC_START_BLOCK ?? "0"),
      confirmations: Number(process.env.ARC_CONFIRMATIONS ?? "12"),
      rpcUrl: process.env.ARC_RPC_URL,
    },
    stellar: {
      network: config.network,
      startLedger: Number(process.env.STELLAR_START_LEDGER ?? "0"),
      rpcUrl: process.env.STELLAR_RPC_URL,
    },
    intervalMs: options.intervalMs ?? 15_000,
    onCycle: options.onCycle,
  });
}
`;

const indexSource = `import { createSettlementRuntime } from "@asctp/parabola/runtime";
import { config } from "./config.js";
import { createStore } from "./store.js";
import { createWorker } from "./worker.js";

async function main(): Promise<void> {
  const { store, cursorStore, close } = await createStore(config);
  const worker = createWorker(createSettlementRuntime(store), cursorStore, {
    onCycle: (cycle) => console.log(JSON.stringify(cycle)),
  });
  const shutdown = () => worker.stop();
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  try {
    await worker.start();
  } finally {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
    await close();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
`;

const runOnceSource = `import { createSettlementRuntime } from "@asctp/parabola/runtime";
import { config } from "../src/config.js";
import { createStore } from "../src/store.js";
import { createWorker } from "../src/worker.js";

const { store, cursorStore, close } = await createStore(config);
try {
  const worker = createWorker(createSettlementRuntime(store), cursorStore);
  const cycle = await worker.runOnce();
  console.log(JSON.stringify(cycle, null, 2));
  if (!cycle.tasks.every((task) => task.ok)) {
    process.exitCode = 1;
  }
} finally {
  await close();
}
`;

const testSource = `import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { MemoryIndexerCursorStore } from "@asctp/parabola/indexer";
import { config } from "../dist/parabola.config.js";
import { createWorker } from "../dist/src/worker.js";

test("generated config matches selected options", () => {
  assert.equal(config.template, "worker");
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

test("worker runs every indexer task against a simulated runtime", async () => {
  const calls = [];
  const result = {};
  const runtime = {
    syncArcBurns: async () => {
      calls.push("arc-burns");
      return result;
    },
    syncArcMints: async () => {
      calls.push("arc-mints");
      return result;
    },
    syncStellarBurns: async () => {
      calls.push("stellar-burns");
      return result;
    },
    syncStellarMints: async () => {
      calls.push("stellar-mints");
      return result;
    },
  };
  const worker = createWorker(runtime, new MemoryIndexerCursorStore(), {
    intervalMs: 1000,
  });
  const cycle = await worker.runOnce();
  assert.deepEqual(calls, [
    "arc-burns",
    "arc-mints",
    "stellar-burns",
    "stellar-mints",
  ]);
  assert.equal(cycle.tasks.every((task) => task.ok), true);
});

test("worker template contains no API surface", async () => {
  const pkg = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  );
  assert.equal("next" in pkg.dependencies, false);
  assert.equal("start" in pkg.scripts, true);
  assert.match(pkg.scripts.start, /dist\\/src\\/index\\.js/);
});
`;

export function renderWorkerTemplate(options: ScaffoldOptions): TemplateFiles {
  const storeSource =
    options.store === "postgres" ? postgresStoreSource() : fileStoreSource();
  const test = testSource
    .replace("STORE_PLACEHOLDER", options.store)
    .replace("NETWORK_PLACEHOLDER", options.network);
  return {
    "package.json": workerPackage(options),
    "tsconfig.json": tsconfig(),
    "parabola.config.ts": parabolaConfigSource(options, "worker"),
    ".env.example": envExampleSource(options, "worker"),
    ".gitignore": gitignoreSource(),
    Dockerfile: dockerfileSource("worker", options),
    "README.md": readmeSource("worker", options),
    "scripts/check-config.mjs": checkConfigScript("worker"),
    "scripts/run-once.ts": runOnceSource,
    "src/config.ts": workerConfigSource,
    "src/store.ts": storeSource,
    "src/worker.ts": workerSource,
    "src/index.ts": indexSource,
    "tests/app.test.mjs": test,
  };
}
