import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import type { TransferStore } from "../../src/execution/contracts.js";
import { FileTransferStore } from "../../src/execution/file-store.js";
import { RemoteTransferStore } from "../../src/execution/remote-store.js";

export interface WorkerConfig {
  kind: "file" | "server";
  target: string;
  owner: string;
  keys: string[];
  log: string;
  leaseMs: number;
  durationMs: number;
  /** Claim the first key and never release it. */
  hang?: boolean;
}

const config = JSON.parse(process.argv[2] as string) as WorkerConfig;
const { owner, leaseMs } = config;
const store: TransferStore =
  config.kind === "file"
    ? new FileTransferStore(config.target)
    : new RemoteTransferStore({ url: config.target });

// Synchronous appends survive the process being killed.
function log(event: string, key: string, at: number): void {
  appendFileSync(config.log, `${JSON.stringify({ event, key, owner, at })}\n`);
}

const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");

async function verify(key: string): Promise<void> {
  const record = await store.get(key);
  if (record?.error && record.metadata?.sum !== digest(record.error)) {
    throw new Error(`Corrupt record for ${key}`);
  }
}

async function write(key: string): Promise<void> {
  const record = await store.get(key);
  if (!record) throw new Error(`Missing record for ${key}`);
  const error = `${owner};`.repeat(200 + Math.floor(Math.random() * 800));
  await store.put({ ...record, error, metadata: { sum: digest(error) } });
  await verify(key);
}

const deadline = Date.now() + config.durationMs;
while (Date.now() < deadline) {
  const index = config.hang
    ? 0
    : Math.floor(Math.random() * config.keys.length);
  const key = config.keys[index] as string;
  await store.create({
    idempotencyKey: key,
    phase: "planned",
    from: "arc",
    to: "stellar",
    network: "testnet",
    amount: "1",
    recipient: "recipient",
    createdAt: 1,
    updatedAt: 1,
  });
  await verify(
    config.keys[Math.floor(Math.random() * config.keys.length)] ?? key,
  );

  let requested = Date.now();
  const claim = await store.claim(key, owner, leaseMs);
  if (claim.status !== "claimed") {
    await delay(5);
    continue;
  }
  log("claimed", key, Date.now());
  log("expires", key, requested + leaseMs);
  if (config.hang) await delay(60_000);

  await write(key);
  requested = Date.now();
  if (await store.renew(key, owner, leaseMs)) {
    log("expires", key, requested + leaseMs);
    await delay(Math.random() * 10);
  }
  log("released", key, Date.now());
  await store.release(key, owner);
}
