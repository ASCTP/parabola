import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { build } from "tsup";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FileTransferStore } from "../../src/execution/file-store.js";
import { MemoryTransferStore } from "../../src/execution/memory-store.js";
import { RemoteTransferStore } from "../../src/execution/remote-store.js";
import { createStoreServer } from "../../src/store-server.js";
import type { WorkerConfig } from "./worker.js";

const KEYS = ["a", "b", "c", "d"];
const WORKERS = 6;
const LEASE_MS = 3_000;
const root = fileURLToPath(new URL("../../", import.meta.url));

let buildDir: string;
const children: ChildProcess[] = [];

beforeAll(async () => {
  const cache = join(root, "node_modules/.cache");
  await mkdir(cache, { recursive: true });
  buildDir = await mkdtemp(join(cache, "race-"));
  await build({
    config: false,
    entry: { worker: join(root, "tests/race/worker.ts") },
    outDir: buildDir,
    format: ["esm"],
    outExtension: () => ({ js: ".mjs" }),
    silent: true,
  });
}, 60_000);

afterAll(async () => {
  for (const child of children) child.kill("SIGKILL");
  await rm(buildDir, { recursive: true, force: true });
});

function start(config: WorkerConfig) {
  const child = spawn(
    process.execPath,
    [join(buildDir, "worker.mjs"), JSON.stringify(config)],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  children.push(child);
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr += chunk;
  });
  const exit = new Promise<{ code: number | null; stderr: string }>((done) => {
    child.on("close", (code) => done({ code, stderr }));
  });
  return { child, exit };
}

interface Event {
  event: "claimed" | "expires" | "released";
  key: string;
  owner: string;
  at: number;
}

interface Hold {
  key: string;
  owner: string;
  from: number;
  to: number;
}

async function readEvents(path: string): Promise<Event[]> {
  const text = await readFile(path, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Event);
}

/** The span in which a worker could be certain it held the lease. */
function holds(events: Event[], killedAt: number | undefined): Hold[] {
  const result: Hold[] = [];
  let open: Hold | undefined;
  const close = (end: number) => {
    if (open) result.push({ ...open, to: Math.min(open.to, end) });
    open = undefined;
  };
  for (const { event, key, owner, at } of events) {
    if (event === "claimed") open = { key, owner, from: at, to: at };
    else if (event === "expires" && open) open.to = at;
    else if (event === "released") close(at);
  }
  close(killedAt ?? Number.POSITIVE_INFINITY);
  return result;
}

function assertExclusive(all: Hold[]): void {
  for (const key of KEYS) {
    const timeline = all
      .filter((hold) => hold.key === key)
      .sort((a, b) => a.from - b.from);
    let latest: Hold | undefined;
    for (const hold of timeline) {
      if (latest && hold.from < latest.to) {
        expect.fail(
          `Overlapping leases on "${key}":\n${JSON.stringify([latest, hold])}\n` +
            `Timeline:\n${timeline.map((h) => JSON.stringify(h)).join("\n")}`,
        );
      }
      if (!latest || hold.to > latest.to) latest = hold;
    }
  }
}

async function scenario(kind: "file" | "server", directory: string) {
  const storeDir = join(directory, "store");
  const server =
    kind === "server"
      ? createStoreServer({
          transferStore: new MemoryTransferStore(),
          port: 0,
        })
      : undefined;
  const target = server ? (await server.listen()).url : storeDir;

  try {
    const config = (name: string, durationMs: number): WorkerConfig => ({
      kind,
      target,
      owner: name,
      keys: KEYS,
      log: join(directory, `${name}.log`),
      leaseMs: LEASE_MS,
      durationMs,
    });
    const names = Array.from({ length: WORKERS }, (_, i) => `w${i}`);
    const killedAt = new Map<string, number>();

    // Guarantees that at least one worker dies while holding a lease.
    const holder = start({ ...config("holder", 60_000), hang: true });
    names.push("holder");
    while (!(await readEvents(join(directory, "holder.log"))).length) {
      if (holder.child.exitCode !== null) {
        throw new Error((await holder.exit).stderr);
      }
      await delay(10);
    }

    const workers = Array.from({ length: WORKERS }, (_, i) => ({
      name: `w${i}`,
      ...start(config(`w${i}`, 6_000)),
    }));
    const kill = (name: string, child: ChildProcess) => {
      if (child.exitCode === null) {
        killedAt.set(name, Date.now());
        child.kill("SIGKILL");
      }
    };
    await delay(500 + Math.random() * 1_000);
    kill("holder", holder.child);
    for (const worker of workers.slice(0, 2)) {
      await delay(Math.random() * 1_000);
      kill(worker.name, worker.child);
    }
    await holder.exit;
    for (const worker of workers) {
      const { code, stderr } = await worker.exit;
      if (!killedAt.has(worker.name)) expect(code, stderr).toBe(0);
    }

    const all: Hold[] = [];
    for (const name of names) {
      const events = await readEvents(join(directory, `${name}.log`));
      all.push(...holds(events, killedAt.get(name)));
    }
    expect(all.length).toBeGreaterThan(WORKERS);
    assertExclusive(all);

    // Every abandoned lease expires and can be claimed again.
    await delay(LEASE_MS + 2_500);
    const store = server
      ? new RemoteTransferStore({ url: target })
      : new FileTransferStore(storeDir);
    for (const key of KEYS) {
      const claim = await store.claim(key, "reclaimer", LEASE_MS);
      expect(claim.status, key).toBe("claimed");
      await store.release(key, "reclaimer");
    }
    expect((await store.list()).length).toBeGreaterThan(0);

    if (!server) {
      const leftovers = (await readdir(storeDir)).filter(
        (name) => !name.endsWith(".json"),
      );
      expect(leftovers).toEqual([]);
    }
  } finally {
    await server?.close();
  }
}

describe("multi-process races", () => {
  it.each(["file", "server"] as const)(
    "keeps leases exclusive and records intact (%s store)",
    async (kind) => {
      const directory = await mkdtemp(join(buildDir, `${kind}-`));
      await scenario(kind, directory);
    },
    60_000,
  );
});
