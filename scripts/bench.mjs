#!/usr/bin/env node
// Performance benchmark suite for Parabola's hot paths.
// Requires `pnpm build` first so benchmarks execute against dist/.
//
// Usage:
//   node scripts/bench.mjs [--out <results.json>] [--iterations <n>]

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { createApiServer } from "../dist/api.js";
import {
  FileTransferStore,
  MemoryTransferStore,
} from "../dist/execution/index.js";
import { decodeCctpMessage, decodeStellarForwardHook } from "../dist/index.js";
import {
  FileIndexerCursorStore,
  MemoryIndexerCursorStore,
} from "../dist/indexer/index.js";
import {
  FileWebhookDeliveryStore,
  MemoryWebhookDeliveryStore,
  signWebhookPayload,
  verifyWebhookSignature,
} from "../dist/webhooks/index.js";

const SAMPLE_CCTP_MESSAGE =
  "0x000000010000001a0000001b57b2f1abb6cd742baaaeae7667bf6b2200336cccfa63812fd025c0ed21151c44" +
  "0000000000000000000000008fe6b999dc680ccfdd5bf7eb0974218be2542daa" +
  "da6f9ee0786c812344d82817ef19b648b4af120f8bd10bf658e6b99eacff24b8" +
  "0000000000000000000000000000000000000000000000000000000000000000" +
  "000007d0000007d0" +
  "00000001" +
  "0000000000000000000000003600000000000000000000000000000000000000" +
  "3de86ac50b47eaf2840fe23e48179551660fd1072fba6f445d4a6bd7af4ab93e" +
  "00000000000000000000000000000000000000000000000000000000000f4240" +
  "00000000000000000000000019400f3b62f91c0f08eb8708e6d0228f7b53f0e6" +
  "0000000000000000000000000000000000000000000000000000000000000000" +
  "0000000000000000000000000000000000000000000000000000000000000000" +
  "0000000000000000000000000000000000000000000000000000000000000000" +
  "0000000000000000000000000000000000000000000000000000000000000038" +
  "47435933504c475a515a57564b51454c573747434851564c565a47524d4749355234484f445836515a4d3745544a5350484246564a505932";

const SAMPLE_HOOK_HEX =
  "0x47435933504c475a515a57564b51454c573747434851564c565a47524d4749355234484f445836515a4d3745544a5350484246564a505932";

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.floor((p / 100) * sorted.length),
  );
  return sorted[idx];
}

async function measure(name, iterations, fn) {
  const warmup = Math.min(10, Math.max(2, Math.floor(iterations / 10)));
  for (let i = 0; i < warmup; i += 1) {
    await fn(i);
  }

  const samples = new Array(iterations);
  const startAll = performance.now();
  for (let i = 0; i < iterations; i += 1) {
    const start = performance.now();
    await fn(i);
    samples[i] = performance.now() - start;
  }
  const totalMs = performance.now() - startAll;
  samples.sort((a, b) => a - b);

  const meanMs = totalMs / iterations;
  return {
    name,
    iterations,
    meanMs: Number(meanMs.toFixed(6)),
    p50Ms: Number(percentile(samples, 50).toFixed(6)),
    p95Ms: Number(percentile(samples, 95).toFixed(6)),
    opsPerSec: Number((meanMs > 0 ? 1_000 / meanMs : 0).toFixed(1)),
  };
}

function makeTransferRecord(i) {
  return {
    idempotencyKey: `bench-tx-${i}`,
    from: "arc",
    to: "stellar",
    network: "testnet",
    amount: "100.00",
    recipient: "GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI",
    speed: "fast",
    phase: "burned",
    burnTxHash: `0x${"ab".repeat(32)}`,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000 + i,
  };
}

function makeWebhookDelivery(i) {
  return {
    id: `del_${i}`,
    eventId: `evt_${i}`,
    endpointId: "ep_bench",
    url: "https://example.com/webhooks",
    status: "pending",
    attempts: 0,
    maxAttempts: 5,
    nextAttemptAt: 1_700_000_000_000,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    event: {
      id: `evt_${i}`,
      type: "transfer.minted",
      createdAt: 1_700_000_000_000,
      data: makeTransferRecord(i),
    },
  };
}

function parseArgs(argv) {
  const outIdx = argv.indexOf("--out");
  const iterIdx = argv.indexOf("--iterations");
  return {
    out: outIdx !== -1 ? argv[outIdx + 1] : undefined,
    scale: iterIdx !== -1 ? Number(argv[iterIdx + 1]) : 1,
  };
}

export async function runBenchmarks({ scale = 1 } = {}) {
  const tmpDir = mkdtempSync(join(tmpdir(), "parabola-bench-"));
  const results = [];

  try {
    const fastN = Math.max(50, Math.round(500 * scale));
    const ioN = Math.max(10, Math.round(40 * scale));

    // 1. Store operations
    const memTransfer = new MemoryTransferStore();
    results.push(
      await measure("store.memory-transfer.put-get", fastN, async (i) => {
        const rec = makeTransferRecord(i % 50);
        await memTransfer.put(rec);
        await memTransfer.get(rec.idempotencyKey);
      }),
    );

    const fileTransfer = new FileTransferStore(join(tmpDir, "transfers"));
    results.push(
      await measure("store.file-transfer.put-get", ioN, async (i) => {
        const rec = makeTransferRecord(i % 10);
        await fileTransfer.put(rec);
        await fileTransfer.get(rec.idempotencyKey);
      }),
    );

    const memWebhook = new MemoryWebhookDeliveryStore();
    results.push(
      await measure("store.memory-webhook.put-get", fastN, async (i) => {
        const del = makeWebhookDelivery(i % 50);
        await memWebhook.put(del);
        await memWebhook.get(del.id);
      }),
    );

    const fileWebhook = new FileWebhookDeliveryStore(join(tmpDir, "webhooks"));
    results.push(
      await measure("store.file-webhook.put-get", ioN, async (i) => {
        const del = makeWebhookDelivery(i % 10);
        await fileWebhook.put(del);
        await fileWebhook.get(del.id);
      }),
    );

    const memCursor = new MemoryIndexerCursorStore();
    const blockHash = `0x${"cd".repeat(32)}`;
    results.push(
      await measure("store.memory-cursor.put-get", fastN, async (i) => {
        await memCursor.put({
          stream: "arc:burns:testnet",
          blockNumber: BigInt(100_000 + i),
          blockHash,
          updatedAt: 1_700_000_000_000 + i,
        });
        await memCursor.get("arc:burns:testnet");
      }),
    );

    const fileCursor = new FileIndexerCursorStore(join(tmpDir, "cursors"));
    results.push(
      await measure("store.file-cursor.put-get", ioN, async (i) => {
        await fileCursor.put({
          stream: "arc:burns:testnet",
          blockNumber: BigInt(100_000 + i),
          blockHash,
          updatedAt: 1_700_000_000_000 + i,
        });
        await fileCursor.get("arc:burns:testnet");
      }),
    );

    // 2. Message and hook decoding
    results.push(
      await measure("decode.cctp-message", fastN, () => {
        decodeCctpMessage(SAMPLE_CCTP_MESSAGE);
      }),
    );

    results.push(
      await measure("decode.stellar-forward-hook", fastN, () => {
        decodeStellarForwardHook(SAMPLE_HOOK_HEX);
      }),
    );

    // 3. Webhook signature generation and verification
    const secret = "whsec_benchmark_secret";
    const ts = 1_700_000_000;
    const body = JSON.stringify(makeWebhookDelivery(1).event);
    const sig = signWebhookPayload(secret, ts, body);

    results.push(
      await measure("webhook.sign-payload", fastN, () => {
        signWebhookPayload(secret, ts, body);
      }),
    );

    results.push(
      await measure("webhook.verify-signature", fastN, () => {
        verifyWebhookSignature({ secret, header: sig, body, now: ts });
      }),
    );

    // 4. JSON serialization of TransferRecord
    const sampleRecord = makeTransferRecord(1);
    results.push(
      await measure("json.transfer-record-roundtrip", fastN, () => {
        JSON.parse(JSON.stringify(sampleRecord));
      }),
    );

    // 5. API request path with MemoryTransferStore
    const apiStore = new MemoryTransferStore();
    for (let i = 0; i < 20; i += 1) {
      await apiStore.create(makeTransferRecord(i));
    }
    const apiServer = createApiServer({
      store: apiStore,
      cursorStore: new MemoryIndexerCursorStore(),
      port: 0,
    });
    const addr = await apiServer.listen();
    try {
      results.push(
        await measure("api.memory-store.get-transfers", ioN, async () => {
          const res = await fetch(`${addr.url}/transfers`);
          if (res.status !== 200) {
            throw new Error(`unexpected status ${res.status}`);
          }
          await res.json();
        }),
      );
    } finally {
      await apiServer.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  return {
    timestamp: new Date().toISOString(),
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    benchmarks: results,
  };
}

const isMain =
  process.argv[1] &&
  fileURLToPath(import.meta.url).toLowerCase() ===
    process.argv[1].toLowerCase();

if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const report = await runBenchmarks({ scale: args.scale });

  console.log("| Benchmark | Mean (ms) | p50 (ms) | p95 (ms) | Ops/sec |");
  console.log("| :--- | ---: | ---: | ---: | ---: |");
  for (const b of report.benchmarks) {
    console.log(
      `| \`${b.name}\` | ${b.meanMs.toFixed(4)} | ${b.p50Ms.toFixed(4)} | ${b.p95Ms.toFixed(4)} | ${b.opsPerSec.toFixed(1)} |`,
    );
  }

  if (args.out) {
    writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(`\nWrote benchmark report to ${args.out}`);
  }
}
