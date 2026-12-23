#!/usr/bin/env node
// Confirms every public endpoint the SDK depends on still answers and still looks right:
// Arc RPC returns the chain id the constants claim, the Arc explorer loads, Stellar's
// Soroban RPC and Horizon are healthy, and Circle's Iris fee endpoint returns the
// expected shape. Public reads only, no funded account needed. It exists to catch an
// ecosystem endpoint moving or changing before a user does. Requires `pnpm build`
// first, since it reads the endpoint constants from dist/.
//
// Usage: node scripts/check-endpoints.mjs [testnet|mainnet|both]

import {
  ARC_TESTNET,
  ARC_MAINNET,
  STELLAR_TESTNET,
  STELLAR_MAINNET,
  assertIrisErrorResponse,
  assertIrisFeesResponse,
} from "../dist/index.js";

// CCTP domain ids for the corridor, per Circle's CCTP documentation.
const ARC_DOMAIN = 26;
const STELLAR_DOMAIN = 27;
const SOLANA_DOMAIN = 5;

const SOLANA_RPC = {
  testnet: "https://api.devnet.solana.com",
  mainnet: "https://api.mainnet-beta.solana.com",
};

const IRIS = {
  testnet: "https://iris-api-sandbox.circle.com/v2/",
  mainnet: "https://iris-api.circle.com/v2/",
};
const ARC = { testnet: ARC_TESTNET, mainnet: ARC_MAINNET };
const STELLAR = { testnet: STELLAR_TESTNET, mainnet: STELLAR_MAINNET };

const ATTEMPTS = 3;
const TIMEOUT_MS = 20_000;

async function withRetry(fn) {
  let last;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      last = error;
      if (attempt < ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
      }
    }
  }
  throw last;
}

async function request(url, init) {
  const response = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response;
}

async function jsonRpc(url, method, params) {
  const response = await request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      ...(params ? { params } : {}),
    }),
  });
  const body = await response.json();
  if (body.error) throw new Error(body.error.message ?? "JSON-RPC error");
  return body.result;
}

function checksFor(network) {
  const arc = ARC[network];
  const stellar = STELLAR[network];
  return [
    [
      `${network} Arc RPC reports chain id ${arc.chainId}`,
      async () => {
        const chainId = Number.parseInt(
          await jsonRpc(arc.rpcUrl, "eth_chainId", []),
          16,
        );
        if (chainId !== arc.chainId) throw new Error(`got chain id ${chainId}`);
      },
    ],
    [
      `${network} Arc RPC returns a block number`,
      async () => {
        const block = await jsonRpc(arc.rpcUrl, "eth_blockNumber", []);
        if (!/^0x[0-9a-f]+$/i.test(block)) throw new Error(`got ${block}`);
      },
    ],
    [`${network} Arc explorer loads`, () => request(arc.explorerUrl)],
    [
      `${network} Soroban RPC is healthy`,
      async () => {
        const health = await jsonRpc(stellar.sorobanRpcUrl, "getHealth");
        if (health?.status !== "healthy")
          throw new Error(`status ${health?.status}`);
      },
    ],
    [`${network} Horizon loads`, () => request(stellar.horizonUrl)],
    [
      `${network} Iris fee endpoint (Arc -> Stellar) matches schema and returns both finality tiers`,
      async () => {
        const url = `${IRIS[network]}burn/USDC/fees/${ARC_DOMAIN}/${STELLAR_DOMAIN}`;
        const tiers = assertIrisFeesResponse(await (await request(url)).json());
        const thresholds = tiers.map((tier) => tier.finalityThreshold);
        for (const expected of [1000, 2000]) {
          if (!thresholds.includes(expected)) {
            throw new Error(`missing finality threshold ${expected}`);
          }
        }
      },
    ],
    [
      `${network} Solana RPC getHealth`,
      async () => {
        const health = await jsonRpc(SOLANA_RPC[network], "getHealth");
        if (health !== "ok") throw new Error(`got ${String(health)}`);
      },
    ],
    [
      `${network} Iris fee endpoint for Solana -> Arc`,
      async () => {
        const res = await request(
          `${IRIS[network]}burn/USDC/fees/${SOLANA_DOMAIN}/${ARC_DOMAIN}`,
        );
        const body = await res.json();
        if (!Array.isArray(body) || body.length === 0) {
          throw new Error("empty fee schedule");
        }
      },
    ],
    [
      `${network} Iris fee endpoint (Stellar -> Arc) matches schema and returns both finality tiers`,
      async () => {
        const url = `${IRIS[network]}burn/USDC/fees/${STELLAR_DOMAIN}/${ARC_DOMAIN}`;
        const tiers = assertIrisFeesResponse(await (await request(url)).json());
        const thresholds = tiers.map((tier) => tier.finalityThreshold);
        for (const expected of [1000, 2000]) {
          if (!thresholds.includes(expected)) {
            throw new Error(`missing finality threshold ${expected}`);
          }
        }
      },
    ],
    [
      `${network} Iris messages endpoint 404 response matches error schema`,
      async () => {
        const url = `${IRIS[network]}messages/${ARC_DOMAIN}?transactionHash=0x0000000000000000000000000000000000000000000000000000000000000000`;
        const response = await fetch(url, {
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (response.status !== 404) {
          throw new Error(`expected HTTP 404, got HTTP ${response.status}`);
        }
        assertIrisErrorResponse(await response.json());
      },
    ],
  ];
}

const requested = process.argv[2] ?? "both";
const networks = requested === "both" ? ["testnet", "mainnet"] : [requested];
if (networks.some((network) => !(network in ARC))) {
  console.error(
    "Usage: node scripts/check-endpoints.mjs [testnet|mainnet|both]",
  );
  process.exit(2);
}

let failures = 0;
for (const network of networks) {
  for (const [name, check] of checksFor(network)) {
    try {
      await withRetry(check);
      console.log(`ok    ${name}`);
    } catch (error) {
      failures += 1;
      console.error(`FAIL  ${name}: ${error.message}`);
    }
  }
}

if (failures > 0) {
  console.error(`\n${failures} endpoint check(s) failed.`);
  process.exit(1);
}
console.log("\nAll endpoint checks passed.");
