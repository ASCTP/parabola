import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createApiServer,
  createIndexerFreshnessCheck,
  createIrisReadinessCheck,
  createRpcReadinessCheck,
  createStoreServer,
  type ApiServer,
  type ReadinessCheck,
  type ReadinessReport,
  type StoreServer,
} from "../src/api.js";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import { MemoryIndexerCursorStore } from "../src/indexer/cursor.js";
import { MemoryMetrics } from "../src/observability.js";

const servers: Array<ApiServer | StoreServer> = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) {
      await server.close();
    }
  }
});

describe("liveness and readiness probes (#123)", () => {
  it("serves /health, /livez, and /readyz without authentication when token is configured", async () => {
    const metrics = new MemoryMetrics();
    const api = createApiServer({
      store: new MemoryTransferStore(),
      cursorStore: new MemoryIndexerCursorStore(),
      token: "probe-test-bearer-token-at-least-32-chars",
      port: 0,
      metrics,
    });
    servers.push(api);
    const { url } = await api.listen();

    // Protected route still requires auth
    const unauthTransfers = await fetch(`${url}/transfers`);
    expect(unauthTransfers.status).toBe(401);

    // Health, livez, readyz are unauthenticated
    const health = await fetch(`${url}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok" });

    const livez = await fetch(`${url}/livez`);
    expect(livez.status).toBe(200);
    expect(await livez.json()).toEqual({ status: "ok" });

    const readyz = await fetch(`${url}/readyz`);
    expect(readyz.status).toBe(200);
    const body = (await readyz.json()) as ReadinessReport;
    expect(body.status).toBe("ok");
    expect(body.checks).toHaveLength(1);
    expect(body.checks[0]?.name).toBe("store");
    expect(body.checks[0]?.ok).toBe(true);

    // Emits per-check gauges
    const gauges = metrics
      .snapshot()
      .filter((s) => s.name === "parabola_probe_check_ok");
    expect(gauges).toHaveLength(1);
    expect(gauges[0]?.value).toBe(1);
    expect(gauges[0]?.labels).toEqual({ check: "store", required: "true" });
  });

  it("returns 503 when a required check fails or times out, and strips sensitive error text", async () => {
    const failingCheck: ReadinessCheck = {
      name: "secret-rpc",
      required: true,
      check() {
        return {
          ok: false,
          reason: "Bearer topsecret123 failed at https://user:pass@rpc.example",
        };
      },
    };
    const slowCheck: ReadinessCheck = {
      name: "slow-dep",
      required: true,
      timeoutMs: 30,
      check(signal) {
        return new Promise((resolvePromise) => {
          const timer = setTimeout(() => resolvePromise({ ok: true }), 500);
          signal.addEventListener("abort", () => clearTimeout(timer), {
            once: true,
          });
        });
      },
    };
    const optionalCheck: ReadinessCheck = {
      name: "optional-dep",
      required: false,
      check() {
        return { ok: false, reason: "degraded" };
      },
    };

    const api = createApiServer({
      store: new MemoryTransferStore(),
      cursorStore: new MemoryIndexerCursorStore(),
      port: 0,
      readinessCacheTtlMs: 0,
      readinessChecks: [failingCheck, slowCheck, optionalCheck],
    });
    servers.push(api);
    const { url } = await api.listen();

    const res = await fetch(`${url}/readyz`);
    expect(res.status).toBe(503);
    const rawText = await res.text();
    expect(rawText).not.toContain("topsecret123");
    expect(rawText).not.toContain("user:pass");

    const report = JSON.parse(rawText) as ReadinessReport;
    expect(report.status).toBe("not_ready");
    const byName = new Map(report.checks.map((c) => [c.name, c]));
    expect(byName.get("store")?.ok).toBe(true);
    expect(byName.get("secret-rpc")?.ok).toBe(false);
    expect(byName.get("secret-rpc")?.reason).toBe("unhealthy");
    expect(byName.get("slow-dep")?.ok).toBe(false);
    expect(byName.get("slow-dep")?.reason).toBe("timed out");
    expect(byName.get("optional-dep")?.ok).toBe(false);
    expect(byName.get("optional-dep")?.required).toBe(false);
  });

  it("keeps /readyz 200 when only an optional check fails", async () => {
    const api = createApiServer({
      store: new MemoryTransferStore(),
      cursorStore: new MemoryIndexerCursorStore(),
      port: 0,
      readinessChecks: [
        {
          name: "advisory",
          required: false,
          check: () => ({ ok: false, reason: "lagging" }),
        },
      ],
    });
    servers.push(api);
    const { url } = await api.listen();

    const res = await fetch(`${url}/readyz`);
    expect(res.status).toBe(200);
    const report = (await res.json()) as ReadinessReport;
    expect(report.status).toBe("ok");
  });

  it("caches readiness probe results within cacheTtlMs to prevent load amplification", async () => {
    const checkSpy = vi.fn(async () => ({ ok: true }));
    const api = createApiServer({
      store: new MemoryTransferStore(),
      cursorStore: new MemoryIndexerCursorStore(),
      port: 0,
      readinessCacheTtlMs: 5_000,
      readinessChecks: [{ name: "cached-dep", check: checkSpy }],
    });
    servers.push(api);
    const { url } = await api.listen();

    const [r1, r2, r3] = await Promise.all([
      fetch(`${url}/readyz`),
      fetch(`${url}/readyz`),
      fetch(`${url}/readyz`),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(200);
    expect(checkSpy).toHaveBeenCalledTimes(1);
  });

  it("exposes unauthenticated /livez and /readyz on StoreServer as well", async () => {
    const store = new MemoryTransferStore();
    const server = createStoreServer({
      transferStore: store,
      token: "probe-test-bearer-token-at-least-32-chars",
      port: 0,
    });
    servers.push(server);
    const { url } = await server.listen();

    expect((await fetch(`${url}/transfers`)).status).toBe(401);
    expect((await fetch(`${url}/livez`)).status).toBe(200);
    const ready = await fetch(`${url}/readyz`);
    expect(ready.status).toBe(200);
    const report = (await ready.json()) as ReadinessReport;
    expect(report.status).toBe("ok");
    expect(report.checks[0]?.name).toBe("store");
  });

  it("supports built-in RPC, Iris, and indexer freshness checks", async () => {
    const cursorStore = new MemoryIndexerCursorStore();
    const now = 1_700_000_000_000;
    await cursorStore.put({
      stream: "arc-burns",
      blockNumber: 100n,
      blockHash: `0x${"11".repeat(32)}`,
      updatedAt: now - 5_000,
    });
    await cursorStore.put({
      stream: "stale-stream",
      blockNumber: 10n,
      blockHash: `0x${"22".repeat(32)}`,
      updatedAt: now - 120_000,
    });

    const rpcCheck = createRpcReadinessCheck("rpc:arc", "https://rpc.example", {
      fetchImpl: (async () =>
        new Response("{}", { status: 200 })) as typeof fetch,
    });
    const irisCheck = createIrisReadinessCheck("https://iris.example", {
      fetchImpl: (async () =>
        new Response("down", { status: 503 })) as typeof fetch,
    });
    const freshCheck = createIndexerFreshnessCheck(
      cursorStore,
      "arc-burns",
      30_000,
      { now: () => now },
    );
    const staleCheck = createIndexerFreshnessCheck(
      cursorStore,
      "stale-stream",
      30_000,
      { now: () => now },
    );
    const missingCheck = createIndexerFreshnessCheck(
      cursorStore,
      "missing-stream",
      30_000,
      { now: () => now },
    );

    const signal = new AbortController().signal;
    expect(await rpcCheck.check(signal)).toEqual({ ok: true });
    expect(await irisCheck.check(signal)).toEqual({
      ok: false,
      reason: "HTTP 503",
    });
    expect(await freshCheck.check(signal)).toEqual({ ok: true });
    expect(await staleCheck.check(signal)).toEqual({
      ok: false,
      reason: "cursor stale",
    });
    expect(await missingCheck.check(signal)).toEqual({
      ok: false,
      reason: "cursor missing",
    });
  });

  it("documents /health, /livez, and /readyz in docs/openapi.json", async () => {
    const raw = await readFile(
      resolve(process.cwd(), "docs/openapi.json"),
      "utf8",
    );
    const doc = JSON.parse(raw) as { paths: Record<string, unknown> };
    expect(doc.paths["/health"]).toBeDefined();
    expect(doc.paths["/livez"]).toBeDefined();
    expect(doc.paths["/readyz"]).toBeDefined();
  });
});
