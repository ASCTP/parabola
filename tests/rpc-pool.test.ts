import { rpc } from "@stellar/stellar-sdk";
import { createPublicClient } from "viem";
import { describe, expect, it, vi } from "vitest";
import { main as runCli } from "../src/cli.js";
import { MemoryMetrics } from "../src/observability.js";
import {
  RpcPoolExhaustedError,
  RpcQuorumError,
  arcTransportFor,
  createRpcPool,
  parseRpcUrls,
  stellarReaderFor,
} from "../src/rpc-pool.js";
import { arcTestnetChain } from "../src/chains/arc.js";

describe("createRpcPool health scoring, failover, recovery, and quorum", () => {
  it("parses single URLs, comma-separated lists, and arrays", () => {
    expect(parseRpcUrls("https://a.example")).toEqual(["https://a.example"]);
    expect(
      parseRpcUrls(
        " https://a.example , https://b.example , https://a.example ",
      ),
    ).toEqual(["https://a.example", "https://b.example"]);
    expect(parseRpcUrls(["https://a.example", "https://b.example"])).toEqual([
      "https://a.example",
      "https://b.example",
    ]);
    expect(parseRpcUrls(undefined, "https://fallback.example")).toEqual([
      "https://fallback.example",
    ]);
  });

  it("fails over to healthy endpoints and records metrics", async () => {
    const metrics = new MemoryMetrics();
    const pool = createRpcPool(
      ["https://rpc-1.example", "https://rpc-2.example"],
      { chain: "arc", metrics },
    );

    const tried: string[] = [];
    const result = await pool.execute(async (url) => {
      tried.push(url);
      if (url === "https://rpc-1.example") {
        throw new Error("connection refused");
      }
      return "0xblock123";
    });

    expect(result).toBe("0xblock123");
    expect(tried).toEqual(["https://rpc-1.example", "https://rpc-2.example"]);

    const samples = metrics.snapshot();
    expect(
      samples.filter((s) => s.name === "parabola_rpc_pool_requests_total"),
    ).toHaveLength(2);
    expect(
      samples.some((s) => s.name === "parabola_rpc_pool_healthy_endpoints"),
    ).toBe(true);
  });

  it("orders endpoints by success rate and latency", async () => {
    let nowMs = 10_000;
    const pool = createRpcPool(
      ["https://slow.example", "https://fast.example"],
      { now: () => nowMs },
    );

    // Warm up slow endpoint (200ms) and fast endpoint (10ms)
    await pool.execute(async (url) => {
      if (url === "https://slow.example") {
        nowMs += 200;
        return "ok";
      }
      throw new Error("unused");
    });

    // Force slow to fail once so fast gets tried and succeeds quickly (10ms)
    await pool.execute(async (url) => {
      if (url === "https://slow.example") {
        throw new Error("blip");
      }
      nowMs += 10;
      return "ok";
    });

    // Next request should prefer https://fast.example first (higher success rate + lower latency)
    const order: string[] = [];
    await pool.execute(async (url) => {
      order.push(url);
      nowMs += 5;
      return "ok";
    });
    expect(order).toEqual(["https://fast.example"]);
  });

  it("applies cooldown to unhealthy endpoints and recovers via probe or cooldown expiry", async () => {
    let nowMs = 50_000;
    let probeShouldSucceed = false;

    const pool = createRpcPool(
      ["https://rpc-a.example", "https://rpc-b.example"],
      {
        failureThreshold: 1,
        cooldownMs: 30_000,
        now: () => nowMs,
        probe: async () => {
          if (!probeShouldSucceed) {
            throw new Error("still down");
          }
        },
      },
    );

    // Failure on rpc-a puts it into cooldown and fails over to rpc-b
    await pool.execute(async (url) => {
      if (url === "https://rpc-a.example") {
        throw new Error("down");
      }
      return "ok";
    });

    const healthDuringCooldown = pool.health();
    expect(
      healthDuringCooldown.find((h) => h.url === "https://rpc-a.example")
        ?.healthy,
    ).toBe(false);

    // Failing probe keeps rpc-a unhealthy
    await pool.probeUnhealthy();
    expect(
      pool.health().find((h) => h.url === "https://rpc-a.example")?.healthy,
    ).toBe(false);

    // Successful probe recovers rpc-a immediately
    probeShouldSucceed = true;
    await pool.probeUnhealthy();
    expect(
      pool.health().find((h) => h.url === "https://rpc-a.example")?.healthy,
    ).toBe(true);

    // Put rpc-a into cooldown again (using quorum: 2 so both endpoints are tried)
    await expect(
      pool.execute(
        async (url) => {
          if (url === "https://rpc-a.example") {
            throw new Error("down again");
          }
          return "ok";
        },
        { quorum: 2 },
      ),
    ).rejects.toThrow(RpcQuorumError);
    expect(
      pool.health().find((h) => h.url === "https://rpc-a.example")?.healthy,
    ).toBe(false);

    nowMs += 30_000;
    expect(
      pool.health().find((h) => h.url === "https://rpc-a.example")?.healthy,
    ).toBe(true);
    pool.close();
  });

  it("enforces quorum agreement and throws RpcQuorumError on disagreement", async () => {
    const pool = createRpcPool(
      [
        "https://rpc-1.example",
        "https://rpc-2.example",
        "https://rpc-3.example",
      ],
      { quorum: 2 },
    );

    // rpc-1 and rpc-3 agree; rpc-2 returns stale receipt
    const agreed = await pool.execute(async (url) => {
      if (url === "https://rpc-2.example") {
        return { status: "pending", block: 10n };
      }
      return { status: "final", block: 11n };
    });
    expect(agreed).toEqual({ status: "final", block: 11n });

    // All three disagree -> RpcQuorumError
    await expect(pool.execute(async (url) => ({ from: url }))).rejects.toThrow(
      RpcQuorumError,
    );
  });

  it("throws RpcPoolExhaustedError when all endpoints fail", async () => {
    const pool = createRpcPool([
      "https://rpc-1.example",
      "https://rpc-2.example",
    ]);

    await expect(
      pool.execute(async (url) => {
        throw new Error(`down:${url}`);
      }),
    ).rejects.toThrow(RpcPoolExhaustedError);
  });

  it("provides a viem transport with failover and selective quorum methods", async () => {
    const fakeFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://rpc-1.example") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ jsonrpc: "2.0", id: 1, result: "0x10" }),
        } as unknown as Response;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ jsonrpc: "2.0", id: 2, result: "0x10" }),
      } as unknown as Response;
    });

    const pool = createRpcPool(
      ["https://rpc-1.example", "https://rpc-2.example"],
      { fetch: fakeFetch },
    );

    const client = createPublicClient({
      chain: arcTestnetChain,
      transport: pool.viemTransport({
        quorum: 2,
        quorumMethods: ["eth_blockNumber"],
      }),
    });

    const blockNumber = await client.getBlockNumber();
    expect(blockNumber).toBe(16n);
    expect(fakeFetch).toHaveBeenCalledTimes(2);
  });

  it("routes all Stellar reader methods through the pool with failover and background probing", async () => {
    const makeFakeServer = (url: string) => ({
      getLatestLedger: vi.fn(async () => {
        if (url === "https://s1.example") throw new Error("s1 down");
        return { sequence: 100, id: "hash100" };
      }),
      getLedgers: vi.fn(async () => ({ ledgers: [] })),
      getEvents: vi.fn(async () => ({ events: [] })),
      getTransaction: vi.fn(async () => ({ status: "SUCCESS" })),
      getAccount: vi.fn(async () => ({ accountId: () => "G1" })),
      prepareTransaction: vi.fn(async (tx: unknown) => tx),
      sendTransaction: vi.fn(async () => ({ status: "PENDING", hash: "h1" })),
      simulateTransaction: vi.fn(async () => ({ result: {} })),
    });

    const probe = vi.fn(async () => {});
    const pool = createRpcPool(["https://s1.example", "https://s2.example"], {
      chain: "stellar",
      probe,
      probeIntervalMs: 10_000,
      createStellarServer: (url) => makeFakeServer(url) as never,
    });

    const reader = pool.stellarReader();
    expect(await reader.getLatestLedger()).toMatchObject({ sequence: 100 });
    expect(await reader.getLedgers({ startLedger: 1 })).toEqual({
      ledgers: [],
    });
    expect(await reader.getEvents({ startLedger: 1, filters: [] })).toEqual({
      events: [],
    });
    expect(await reader.getTransaction("h1")).toMatchObject({
      status: "SUCCESS",
    });
    expect(await reader.getAccount("G1")).toBeDefined();
    expect(await reader.prepareTransaction({} as never)).toEqual({});
    expect(await reader.sendTransaction({} as never)).toMatchObject({
      hash: "h1",
    });
    expect(await reader.simulateTransaction({} as never)).toEqual({
      result: {},
    });
    pool.close();
  });

  it("keeps single URL transport/reader behavior unchanged and pools multi-URL inputs", () => {
    const singleStellar = stellarReaderFor(
      "https://soroban.example",
      "https://default.example",
    );
    expect(singleStellar).toBeInstanceOf(rpc.Server);

    const pooledStellar = stellarReaderFor(
      "https://soroban-1.example,https://soroban-2.example",
      "https://default.example",
    );
    expect(pooledStellar).not.toBeInstanceOf(rpc.Server);
    expect(typeof pooledStellar.getLatestLedger).toBe("function");

    const singleArc = arcTransportFor(
      "https://arc.example",
      "https://default.example",
    );
    expect(typeof singleArc).toBe("function");

    const pooledArc = arcTransportFor(
      ["https://arc-1.example", "https://arc-2.example"],
      "https://default.example",
    );
    expect(typeof pooledArc).toBe("function");
  });

  it("validates empty URL lists in createRpcPool and CLI flags", async () => {
    expect(() => createRpcPool("")).toThrow(RangeError);
    expect(() => createRpcPool("https://a.example", { quorum: 0 })).toThrow(
      RangeError,
    );

    let stderr = "";
    const io = {
      stdout: { write() {} },
      stderr: {
        write(chunk: string) {
          stderr += chunk;
        },
      },
    };
    const code = await runCli(
      ["sync", "--arc-start-block", "1", "--arc-rpc-url", " , "],
      io,
    );
    expect(code).toBe(1);
    expect(stderr).toContain("--arc-rpc-url must contain at least one URL");
  });
});
