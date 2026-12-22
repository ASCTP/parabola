#!/usr/bin/env node
// Records sanitized Circle Iris v2 API fixtures from live testnet and mainnet
// endpoints, validating every captured payload against Parabola's Iris schemas
// before writing to tests/fixtures/iris/.
//
// Usage:
//   node scripts/record-iris-fixtures.mjs [--network testnet|mainnet|both]
//     [--testnet-burn-tx <hash>] [--mainnet-burn-tx <hash>]
//     [--pending-burn-tx <hash>] [--domain <26|27>]
//
// Requires `pnpm build` first so schema validators can be imported from dist/.

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertIrisErrorResponse,
  assertIrisFeesResponse,
  assertIrisMessagesResponse,
} from "../dist/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = join(__dirname, "..", "tests", "fixtures", "iris");

const IRIS_URLS = {
  testnet: "https://iris-api-sandbox.circle.com/v2/",
  mainnet: "https://iris-api.circle.com/v2/",
};

const ZERO_TX_HASH =
  "0x0000000000000000000000000000000000000000000000000000000000000000";

function parseArgs(argv) {
  const args = {
    network: "both",
    domain: 26,
    testnetBurnTx: process.env.IRIS_TESTNET_BURN_TX,
    mainnetBurnTx: process.env.IRIS_MAINNET_BURN_TX,
    pendingBurnTx: process.env.IRIS_PENDING_BURN_TX,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = argv[i + 1];
    if (flag === "--network" && next) {
      args.network = next;
      i += 1;
    } else if (flag === "--domain" && next) {
      args.domain = Number(next);
      i += 1;
    } else if (flag === "--testnet-burn-tx" && next) {
      args.testnetBurnTx = next;
      i += 1;
    } else if (flag === "--mainnet-burn-tx" && next) {
      args.mainnetBurnTx = next;
      i += 1;
    } else if (flag === "--pending-burn-tx" && next) {
      args.pendingBurnTx = next;
      i += 1;
    }
  }
  return args;
}

async function fetchJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  const body = await res.json();
  return {
    status: res.status,
    contentType: res.headers.get("content-type") ?? "application/json",
    body,
  };
}

function sanitizeFixture(meta, response) {
  return {
    endpoint: meta.endpoint,
    network: meta.network,
    status: response.status,
    contentType:
      response.contentType.split(";")[0]?.trim() ?? "application/json",
    recordedAt: new Date().toISOString().slice(0, 10),
    body: response.body,
  };
}

async function writeFixture(filename, fixture) {
  await mkdir(FIXTURES_DIR, { recursive: true });
  const target = join(FIXTURES_DIR, filename);
  await writeFile(target, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
  console.log(`recorded ${filename} (HTTP ${fixture.status})`);
}

const args = parseArgs(process.argv.slice(2));
const networks =
  args.network === "both" ? ["testnet", "mainnet"] : [args.network];

for (const network of networks) {
  const base = IRIS_URLS[network];
  if (!base) {
    console.error(`Unknown network: ${network}`);
    process.exit(2);
  }

  for (const [label, src, dest] of [
    ["arc-to-stellar", 26, 27],
    ["stellar-to-arc", 27, 26],
  ]) {
    const endpoint = `burn/USDC/fees/${src}/${dest}`;
    const response = await fetchJson(`${base}${endpoint}`);
    assertIrisFeesResponse(response.body);
    await writeFixture(
      `${network}-fees-${label}.json`,
      sanitizeFixture({ endpoint, network }, response),
    );
  }

  const notFoundEndpoint = `messages/26?transactionHash=${ZERO_TX_HASH}`;
  const notFoundRes = await fetchJson(`${base}${notFoundEndpoint}`);
  assertIrisErrorResponse(notFoundRes.body);
  await writeFixture(
    `${network}-messages-not-found.json`,
    sanitizeFixture(
      { endpoint: "messages/26?transactionHash=<unknown>", network },
      notFoundRes,
    ),
  );

  const burnTx =
    network === "testnet" ? args.testnetBurnTx : args.mainnetBurnTx;
  if (burnTx) {
    const endpoint = `messages/${args.domain}?transactionHash=${burnTx}`;
    const res = await fetchJson(`${base}${endpoint}`);
    assertIrisMessagesResponse(res.body);
    await writeFixture(
      `${network}-messages-complete.json`,
      sanitizeFixture(
        { endpoint: `messages/${args.domain}?transactionHash=<tx>`, network },
        res,
      ),
    );
  }
}

if (args.pendingBurnTx) {
  const endpoint = `messages/${args.domain}?transactionHash=${args.pendingBurnTx}`;
  const res = await fetchJson(`${IRIS_URLS.testnet}${endpoint}`);
  assertIrisMessagesResponse(res.body);
  await writeFixture(
    "testnet-messages-pending.json",
    sanitizeFixture(
      {
        endpoint: `messages/${args.domain}?transactionHash=<tx>`,
        network: "testnet",
      },
      res,
    ),
  );
}
