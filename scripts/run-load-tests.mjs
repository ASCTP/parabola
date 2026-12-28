#!/usr/bin/env node
// Starts local API and Store servers seeded with transfer records and executes
// all load test scenarios via k6 (when available) or the built-in Node runner.
//
// Usage:
//   node scripts/run-load-tests.mjs [--builtin] [--out <results.json>] [--seed <500>]

import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");

export const LOAD_THRESHOLDS = {
  "api-reads": { maxP95Ms: 250, maxP99Ms: 500, maxErrorRate: 0.01 },
  "api-mutations": { maxP95Ms: 300, maxP99Ms: 600, maxErrorRate: 0.01 },
  "api-clients": { maxP95Ms: 300, maxP99Ms: 600, maxErrorRate: 0.01 },
  "store-leases": { maxP95Ms: 250, maxP99Ms: 500, maxErrorRate: 0.01 },
};

export function evaluateLoadThresholds(results, thresholds = LOAD_THRESHOLDS) {
  const failures = [];
  for (const entry of results) {
    const limit = thresholds[entry.scenario];
    if (!limit) continue;
    if (entry.errorRate > limit.maxErrorRate) {
      failures.push(
        `${entry.scenario} (concurrency=${entry.concurrency}): errorRate ${(entry.errorRate * 100).toFixed(2)}% > ${(limit.maxErrorRate * 100).toFixed(2)}%`,
      );
    }
    if (entry.p95Ms > limit.maxP95Ms) {
      failures.push(
        `${entry.scenario} (concurrency=${entry.concurrency}): p95 ${entry.p95Ms.toFixed(2)}ms > ${limit.maxP95Ms}ms`,
      );
    }
    if (entry.p99Ms > limit.maxP99Ms) {
      failures.push(
        `${entry.scenario} (concurrency=${entry.concurrency}): p99 ${entry.p99Ms.toFixed(2)}ms > ${limit.maxP99Ms}ms`,
      );
    }
  }
  return { ok: failures.length === 0, failures };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.floor((p / 100) * sorted.length),
  );
  return sorted[idx];
}

function hasK6() {
  const res = spawnSync("k6", ["version"], {
    stdio: "ignore",
    shell: process.platform === "win32",
  });
  return res.status === 0;
}

async function seedStore(store, count) {
  const now = Date.now();
  for (let i = 0; i < count; i += 1) {
    await store.create({
      idempotencyKey: `load-tx-${i}`,
      from: "arc",
      to: "stellar",
      network: "testnet",
      amount: "10.00",
      recipient: "GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI",
      speed: "fast",
      phase: "created",
      createdAt: now,
      updatedAt: now,
    });
  }
}

async function runBuiltinScenario(name, concurrency, requestsPerWorker, fn) {
  const latencies = [];
  let errors = 0;
  const started = performance.now();

  await Promise.all(
    Array.from({ length: concurrency }, async (_, workerId) => {
      for (let iter = 0; iter < requestsPerWorker; iter += 1) {
        const t0 = performance.now();
        try {
          const ok = await fn(workerId, iter);
          if (!ok) errors += 1;
        } catch {
          errors += 1;
        }
        latencies.push(performance.now() - t0);
      }
    }),
  );

  const elapsedSec = (performance.now() - started) / 1_000;
  latencies.sort((a, b) => a - b);
  const totalRequests = latencies.length;

  return {
    scenario: name,
    concurrency,
    totalRequests,
    errors,
    errorRate: Number(
      (totalRequests > 0 ? errors / totalRequests : 0).toFixed(4),
    ),
    throughputRps: Number(
      (elapsedSec > 0 ? totalRequests / elapsedSec : 0).toFixed(1),
    ),
    p50Ms: Number(percentile(latencies, 50).toFixed(2)),
    p95Ms: Number(percentile(latencies, 95).toFixed(2)),
    p99Ms: Number(percentile(latencies, 99).toFixed(2)),
  };
}

function runK6Scenarios({ apiUrl, apiToken, storeUrl, storeToken, seedCount }) {
  const scenarios = [
    "api-reads.js",
    "api-mutations.js",
    "api-clients.js",
    "store-leases.js",
  ];
  for (const file of scenarios) {
    const scriptPath = join(ROOT, "load-tests", "k6", file);
    console.log(`\nRunning k6 scenario: ${file}`);
    const res = spawnSync("k6", ["run", scriptPath], {
      cwd: ROOT,
      stdio: "inherit",
      shell: process.platform === "win32",
      env: {
        ...process.env,
        API_URL: apiUrl,
        API_TOKEN: apiToken,
        STORE_URL: storeUrl,
        STORE_TOKEN: storeToken,
        SEED_COUNT: String(seedCount),
      },
    });
    if (res.status !== 0) {
      process.exit(res.status ?? 1);
    }
  }
}

async function main() {
  const { createApiServer, createStoreServer } = await import("../dist/api.js");
  const { MemoryTransferStore } = await import("../dist/execution/index.js");
  const { MemoryIndexerCursorStore } = await import("../dist/indexer/index.js");
  const argv = process.argv.slice(2);
  const forceBuiltin = argv.includes("--builtin");
  const outIdx = argv.indexOf("--out");
  const outPath = outIdx !== -1 ? argv[outIdx + 1] : undefined;
  const seedIdx = argv.indexOf("--seed");
  const seedCount = seedIdx !== -1 ? Number(argv[seedIdx + 1]) : 500;

  const transferStore = new MemoryTransferStore();
  const cursorStore = new MemoryIndexerCursorStore();
  await seedStore(transferStore, seedCount);

  const apiToken = "load-api-token";
  const storeToken = "load-store-token";

  const apiServer = createApiServer({
    store: transferStore,
    cursorStore,
    port: 0,
    token: apiToken,
  });
  const storeServer = createStoreServer({
    transferStore,
    cursorStore,
    port: 0,
    token: storeToken,
  });

  const [apiAddr, storeAddr] = await Promise.all([
    apiServer.listen(),
    storeServer.listen(),
  ]);

  try {
    if (!forceBuiltin && hasK6()) {
      runK6Scenarios({
        apiUrl: apiAddr.url,
        apiToken,
        storeUrl: storeAddr.url,
        storeToken,
        seedCount,
      });
      return;
    }

    const apiHeaders = { authorization: `Bearer ${apiToken}` };
    const apiJsonHeaders = {
      ...apiHeaders,
      "content-type": "application/json",
    };
    const storeJsonHeaders = {
      authorization: `Bearer ${storeToken}`,
      "content-type": "application/json",
    };

    const results = [];

    for (const concurrency of [5, 20, 40]) {
      results.push(
        await runBuiltinScenario("api-reads", concurrency, 15, async (w, i) => {
          const idx = (w * 31 + i) % seedCount;
          const res = await fetch(`${apiAddr.url}/transfers/load-tx-${idx}`, {
            headers: apiHeaders,
          });
          await res.text();
          return res.status === 200;
        }),
      );
    }

    for (const concurrency of [2, 5]) {
      results.push(
        await runBuiltinScenario(
          "api-mutations",
          concurrency,
          10,
          async (w, i) => {
            const idx = (w * 17 + i) % seedCount;
            const burnTxHash = `0x${idx.toString(16).padStart(64, "0")}`;
            const res = await fetch(
              `${apiAddr.url}/transfers/load-tx-${idx}/reconcile`,
              {
                method: "POST",
                headers: apiJsonHeaders,
                body: JSON.stringify({ burnTxHash }),
              },
            );
            await res.text();
            return res.status === 200;
          },
        ),
      );
    }

    for (const concurrency of [10, 30]) {
      results.push(
        await runBuiltinScenario(
          "api-clients",
          concurrency,
          10,
          async (w, i) => {
            const idx = (w + i) % seedCount;
            const res = await fetch(`${apiAddr.url}/transfers/load-tx-${idx}`, {
              headers: apiHeaders,
            });
            await res.text();
            return res.status === 200;
          },
        ),
      );
    }

    for (const concurrency of [5, 15, 30]) {
      results.push(
        await runBuiltinScenario(
          "store-leases",
          concurrency,
          10,
          async (w, i) => {
            const key = `load-tx-${(w * 13 + i) % seedCount}`;
            const owner = `worker-${w}-${i}`;
            const claimRes = await fetch(
              `${storeAddr.url}/transfers/${key}/claim`,
              {
                method: "POST",
                headers: storeJsonHeaders,
                body: JSON.stringify({ owner, leaseMs: 10_000 }),
              },
            );
            if (claimRes.status !== 200) return false;
            const claim = await claimRes.json();
            if (claim.acquired) {
              const renewRes = await fetch(
                `${storeAddr.url}/transfers/${key}/renew`,
                {
                  method: "POST",
                  headers: storeJsonHeaders,
                  body: JSON.stringify({ owner, leaseMs: 10_000 }),
                },
              );
              await renewRes.text();
              if (renewRes.status !== 200) return false;

              const releaseRes = await fetch(
                `${storeAddr.url}/transfers/${key}/release`,
                {
                  method: "POST",
                  headers: storeJsonHeaders,
                  body: JSON.stringify({ owner }),
                },
              );
              await releaseRes.text();
              if (releaseRes.status !== 204) return false;
            }
            return true;
          },
        ),
      );
    }

    const report = {
      timestamp: new Date().toISOString(),
      runner: "builtin-node",
      hardware: {
        platform: process.platform,
        arch: process.arch,
        node: process.versions.node,
        cpus: os.cpus().length,
        cpuModel: os.cpus()[0]?.model ?? "unknown",
        totalMemGb: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
      },
      seedCount,
      results,
    };

    console.log(
      "| Scenario | Concurrency | Requests | Throughput (req/s) | p50 (ms) | p95 (ms) | p99 (ms) | Error Rate |",
    );
    console.log("| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const r of results) {
      console.log(
        `| \`${r.scenario}\` | ${r.concurrency} | ${r.totalRequests} | ${r.throughputRps.toFixed(1)} | ${r.p50Ms.toFixed(2)} | ${r.p95Ms.toFixed(2)} | ${r.p99Ms.toFixed(2)} | ${(r.errorRate * 100).toFixed(2)}% |`,
      );
    }

    if (outPath) {
      writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
      console.log(`\nWrote load test report to ${outPath}`);
    }

    const evaluation = evaluateLoadThresholds(results);
    if (!evaluation.ok) {
      console.error("\nLoad test threshold violation(s):");
      for (const failure of evaluation.failures) {
        console.error(`  - ${failure}`);
      }
      process.exit(1);
    }
  } finally {
    await Promise.all([apiServer.close(), storeServer.close()]);
  }
}

const isMain =
  process.argv[1] &&
  fileURLToPath(import.meta.url).toLowerCase() ===
    process.argv[1].toLowerCase();

if (isMain) {
  await main();
}
