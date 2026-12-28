import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CliIo } from "../src/cli.js";
import { main } from "../src/cli.js";
import {
  ARC_MAINNET,
  ARC_TESTNET,
  STELLAR_MAINNET,
  STELLAR_TESTNET,
} from "../src/constants.js";
import {
  type DoctorReport,
  formatDoctorReport,
  runDoctor,
} from "../src/doctor.js";
import type { Network } from "../src/types.js";

const VALID_ARC_KEY =
  "0x1111111111111111111111111111111111111111111111111111111111111111";
const VALID_STELLAR_KEYPAIR = Keypair.random();
const VALID_STELLAR_SECRET = VALID_STELLAR_KEYPAIR.secret();

let tempDir: string;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createHealthyFetch(
  network: Network = "mainnet",
  overrides: {
    arcChainId?: number;
    arcNativeWei?: bigint;
    arcUsdcRaw?: bigint;
    stellarPassphrase?: string;
    stellarXlm?: string;
    stellarUsdc?: string | null;
    irisStatus?: number;
    irisBody?: unknown;
    storeHealth?: { status: string; schemaVersion?: number };
    storeTransfersStatus?: number;
  } = {},
): typeof globalThis.fetch {
  const arc = network === "mainnet" ? ARC_MAINNET : ARC_TESTNET;
  const stellar = network === "mainnet" ? STELLAR_MAINNET : STELLAR_TESTNET;
  const chainId = overrides.arcChainId ?? arc.chainId;
  const nativeWei = overrides.arcNativeWei ?? 5_000_000_000_000_000_000n; // 5 USDC
  const usdcRaw = overrides.arcUsdcRaw ?? 5_000_000n; // 5 USDC
  const passphrase = overrides.stellarPassphrase ?? stellar.networkPassphrase;
  const xlm = overrides.stellarXlm ?? "10.0000000";
  const usdc =
    overrides.stellarUsdc === undefined ? "10.0000000" : overrides.stellarUsdc;

  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    if (url.includes("/health")) {
      return jsonResponse(
        overrides.storeHealth ?? { status: "ok", schemaVersion: 1 },
      );
    }
    if (url.includes("/transfers")) {
      const status = overrides.storeTransfersStatus ?? 200;
      return jsonResponse(
        status === 200 ? { transfers: [] } : { error: "err" },
        status,
      );
    }
    if (url.includes("/burn/USDC/fees/")) {
      return jsonResponse(
        overrides.irisBody ?? [{ finalityThreshold: 1000, minimumFee: 1 }],
        overrides.irisStatus ?? 200,
      );
    }
    if (url.includes("/accounts/")) {
      const balances: Array<{
        asset_type: string;
        asset_code?: string;
        balance: string;
      }> = [{ asset_type: "native", balance: xlm }];
      if (usdc !== null) {
        balances.push({
          asset_type: "credit_alphanum4",
          asset_code: "USDC",
          balance: usdc,
        });
      }
      return jsonResponse({ balances });
    }

    const body = init?.body
      ? (JSON.parse(String(init.body)) as { method?: string })
      : {};
    if (body.method === "eth_chainId") {
      return jsonResponse({
        jsonrpc: "2.0",
        id: 1,
        result: `0x${chainId.toString(16)}`,
      });
    }
    if (body.method === "eth_getBalance") {
      return jsonResponse({
        jsonrpc: "2.0",
        id: 1,
        result: `0x${nativeWei.toString(16)}`,
      });
    }
    if (body.method === "eth_call") {
      return jsonResponse({
        jsonrpc: "2.0",
        id: 1,
        result: `0x${usdcRaw.toString(16).padStart(64, "0")}`,
      });
    }
    if (body.method === "getNetwork") {
      return jsonResponse({ jsonrpc: "2.0", id: 1, result: { passphrase } });
    }

    return jsonResponse({ error: `Unhandled URL ${url}` }, 404);
  }) as typeof globalThis.fetch;
}

function captureIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      stdout: {
        write(chunk: string) {
          stdout.push(String(chunk));
          return true;
        },
      },
      stderr: {
        write(chunk: string) {
          stderr.push(String(chunk));
          return true;
        },
      },
    },
    stdout,
    stderr,
  };
}

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "parabola-doctor-"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(tempDir, { recursive: true, force: true });
});

describe("parabola doctor", () => {
  it("passes all checks on mainnet and testnet with mocked endpoints", async () => {
    for (const network of ["mainnet", "testnet"] as const) {
      const report = await runDoctor({
        network,
        storeDir: join(tempDir, `store-${network}`),
        env: {
          ARC_PRIVATE_KEY: VALID_ARC_KEY,
          STELLAR_SECRET_KEY: VALID_STELLAR_SECRET,
        },
        fetch: createHealthyFetch(network),
        checkPortFree: async () => true,
      });

      expect(report.ok).toBe(true);
      expect(report.status).toBe("pass");
      expect(report.exitCode).toBe(0);
      expect(report.network).toBe(network);
      expect(report.checks.map((c) => c.id)).toEqual([
        "config",
        "store",
        "rpc.arc",
        "rpc.stellar",
        "iris",
        "port.api",
        "port.store",
        "signer.arc",
        "signer.stellar",
      ]);
      expect(report.checks.every((c) => c.status === "pass")).toBe(true);
    }
  });

  it("loads configuration from a JSON file and fails on invalid config", async () => {
    const validPath = join(tempDir, "valid.json");
    await writeFile(
      validPath,
      JSON.stringify({
        network: "testnet",
        storeDir: join(tempDir, "from-config"),
        apiPort: 9101,
        storePort: 9102,
        timeoutMs: 2000,
        minArcUsdc: "2",
        minStellarXlm: "3",
        minStellarUsdc: "2",
      }),
      "utf8",
    );

    const okReport = await runDoctor({
      configPath: validPath,
      env: {},
      fetch: createHealthyFetch("testnet"),
      checkPortFree: async () => true,
    });
    expect(okReport.exitCode).toBe(0);
    expect(okReport.network).toBe("testnet");

    const badJsonPath = join(tempDir, "bad.json");
    await writeFile(badJsonPath, "{not-json", "utf8");
    const badJson = await runDoctor({ configPath: badJsonPath, env: {} });
    expect(badJson.exitCode).toBe(1);
    expect(badJson.checks).toHaveLength(1);
    expect(badJson.checks[0]?.id).toBe("config");
    expect(badJson.checks[0]?.status).toBe("fail");
    expect(badJson.checks[0]?.hint).toContain(badJsonPath);

    const unknownKeyPath = join(tempDir, "unknown.json");
    await writeFile(unknownKeyPath, JSON.stringify({ bogus: 1 }), "utf8");
    const unknownKey = await runDoctor({ configPath: unknownKeyPath, env: {} });
    expect(unknownKey.exitCode).toBe(1);
    expect(unknownKey.checks[0]?.summary).toContain(
      'Unknown config key "bogus"',
    );

    const missing = await runDoctor({
      configPath: join(tempDir, "missing.json"),
      env: {},
    });
    expect(missing.exitCode).toBe(1);
    expect(missing.checks[0]?.summary).toContain("Could not read config file");
  });

  it("checks local store writability and schema version", async () => {
    // Store dir is a file -> not writable as directory
    const filePath = join(tempDir, "not-a-dir");
    await writeFile(filePath, "hello", "utf8");
    const notWritable = await runDoctor({
      storeDir: filePath,
      env: {},
      fetch: createHealthyFetch(),
      checkPortFree: async () => true,
    });
    expect(notWritable.checks.find((c) => c.id === "store")?.status).toBe(
      "fail",
    );
    expect(notWritable.checks.find((c) => c.id === "store")?.hint).toContain(
      "--store-dir",
    );

    // Unsupported schema version
    const unsupportedDir = join(tempDir, "unsupported-schema");
    await runDoctor({
      storeDir: unsupportedDir,
      env: {},
      fetch: createHealthyFetch(),
      checkPortFree: async () => true,
    });
    await writeFile(
      join(unsupportedDir, "schema.json"),
      JSON.stringify({ version: 99 }),
      "utf8",
    );
    const badSchema = await runDoctor({
      storeDir: unsupportedDir,
      env: {},
      fetch: createHealthyFetch(),
      checkPortFree: async () => true,
    });
    expect(badSchema.checks.find((c) => c.id === "store")?.status).toBe("fail");
    expect(badSchema.checks.find((c) => c.id === "store")?.summary).toContain(
      "Unsupported store schema version: 99",
    );
  });

  it("checks remote store reachability, schema version, and auth", async () => {
    const ok = await runDoctor({
      storeUrl: "http://127.0.0.1:8788",
      storeToken: "secret-token",
      env: {},
      fetch: createHealthyFetch(),
      checkPortFree: async () => true,
    });
    expect(ok.exitCode).toBe(0);
    expect(ok.checks.find((c) => c.id === "store")?.summary).toContain(
      "Remote store reachable",
    );
    expect(ok.checks.find((c) => c.id === "port.store")?.summary).toContain(
      "skipped",
    );

    const unauthorized = await runDoctor({
      storeUrl: "http://127.0.0.1:8788",
      env: {},
      fetch: createHealthyFetch("mainnet", { storeTransfersStatus: 401 }),
      checkPortFree: async () => true,
    });
    expect(unauthorized.checks.find((c) => c.id === "store")?.status).toBe(
      "fail",
    );
    expect(unauthorized.checks.find((c) => c.id === "store")?.hint).toContain(
      "PARABOLA_STORE_TOKEN",
    );

    const badSchema = await runDoctor({
      storeUrl: "http://127.0.0.1:8788",
      env: {},
      fetch: createHealthyFetch("mainnet", {
        storeHealth: { status: "ok", schemaVersion: 2 },
      }),
      checkPortFree: async () => true,
    });
    expect(badSchema.checks.find((c) => c.id === "store")?.status).toBe("fail");
    expect(badSchema.checks.find((c) => c.id === "store")?.summary).toContain(
      "Unsupported remote store schema version",
    );
  });

  it("reports RPC chainId / passphrase mismatches, Iris errors, and busy ports", async () => {
    const report = await runDoctor({
      network: "mainnet",
      storeDir: join(tempDir, "store"),
      env: {},
      fetch: createHealthyFetch("mainnet", {
        arcChainId: ARC_TESTNET.chainId,
        stellarPassphrase: STELLAR_TESTNET.networkPassphrase,
        irisStatus: 503,
      }),
      checkPortFree: async (_host, port) => port !== 8787 && port !== 8788,
    });

    expect(report.exitCode).toBe(1);
    expect(report.checks.find((c) => c.id === "rpc.arc")?.status).toBe("fail");
    expect(report.checks.find((c) => c.id === "rpc.arc")?.summary).toContain(
      String(ARC_TESTNET.chainId),
    );
    expect(report.checks.find((c) => c.id === "rpc.stellar")?.status).toBe(
      "fail",
    );
    expect(
      report.checks.find((c) => c.id === "rpc.stellar")?.summary,
    ).toContain("passphrase mismatch");
    expect(report.checks.find((c) => c.id === "iris")?.status).toBe("fail");
    expect(report.checks.find((c) => c.id === "port.api")?.status).toBe("fail");
    expect(report.checks.find((c) => c.id === "port.store")?.status).toBe(
      "fail",
    );
  });

  it("detects a real occupied TCP port using defaultCheckPortFree", async () => {
    const server = createServer();
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    const busyPort = typeof address === "object" && address ? address.port : 0;

    try {
      const report = await runDoctor({
        storeDir: join(tempDir, "real-port"),
        apiHost: "127.0.0.1",
        apiPort: busyPort,
        storeUrl: "http://127.0.0.1:8788",
        env: {},
        fetch: createHealthyFetch(),
      });
      expect(report.checks.find((c) => c.id === "port.api")?.status).toBe(
        "fail",
      );
      expect(report.checks.find((c) => c.id === "port.api")?.summary).toContain(
        "already in use",
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("validates Arc and Stellar signers: invalid keys, missing account/trustline, low balance", async () => {
    const badKeys = await runDoctor({
      storeDir: join(tempDir, "bad-keys"),
      env: {
        ARC_PRIVATE_KEY: "not-a-hex-key",
        STELLAR_SECRET_KEY: "not-a-stellar-secret",
      },
      fetch: createHealthyFetch(),
      checkPortFree: async () => true,
    });
    expect(badKeys.checks.find((c) => c.id === "signer.arc")?.status).toBe(
      "fail",
    );
    expect(badKeys.checks.find((c) => c.id === "signer.stellar")?.status).toBe(
      "fail",
    );

    const lowBalances = await runDoctor({
      storeDir: join(tempDir, "low-bal"),
      env: {
        ARC_PRIVATE_KEY: VALID_ARC_KEY,
        STELLAR_SECRET_KEY: VALID_STELLAR_SECRET,
      },
      minArcUsdc: "10",
      minStellarXlm: "5",
      minStellarUsdc: "10",
      fetch: createHealthyFetch("mainnet", {
        arcNativeWei: 1_000_000_000_000_000_000n,
        arcUsdcRaw: 1_000_000n,
        stellarXlm: "1.0000000",
        stellarUsdc: "1.0000000",
      }),
      checkPortFree: async () => true,
    });
    expect(lowBalances.checks.find((c) => c.id === "signer.arc")?.status).toBe(
      "fail",
    );
    expect(
      lowBalances.checks.find((c) => c.id === "signer.stellar")?.status,
    ).toBe("fail");

    const noTrustline = await runDoctor({
      storeDir: join(tempDir, "no-trust"),
      env: { STELLAR_SECRET_KEY: VALID_STELLAR_SECRET },
      fetch: createHealthyFetch("mainnet", { stellarUsdc: null }),
      checkPortFree: async () => true,
    });
    expect(
      noTrustline.checks.find((c) => c.id === "signer.stellar")?.summary,
    ).toContain("no USDC trustline");

    const missingAccountFetch: typeof globalThis.fetch = (async (
      input,
      init,
    ) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("/accounts/")) {
        return jsonResponse({ status: 404 }, 404);
      }
      return createHealthyFetch()(input, init);
    }) as typeof globalThis.fetch;

    const missingAccount = await runDoctor({
      storeDir: join(tempDir, "no-acct"),
      env: { STELLAR_SECRET_KEY: VALID_STELLAR_SECRET },
      fetch: missingAccountFetch,
      checkPortFree: async () => true,
    });
    expect(
      missingAccount.checks.find((c) => c.id === "signer.stellar")?.summary,
    ).toContain("does not exist");
  });

  it("times out slow endpoints", async () => {
    const slowFetch = ((_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      })) as typeof globalThis.fetch;

    const report = await runDoctor({
      storeDir: join(tempDir, "timeout"),
      timeoutMs: 30,
      env: {},
      fetch: slowFetch,
      checkPortFree: async () => true,
    });
    expect(report.exitCode).toBe(1);
    expect(report.checks.find((c) => c.id === "rpc.arc")?.summary).toContain(
      "Timed out",
    );
    expect(
      report.checks.find((c) => c.id === "rpc.stellar")?.summary,
    ).toContain("Timed out");
    expect(report.checks.find((c) => c.id === "iris")?.summary).toContain(
      "Timed out",
    );
  });

  it("never leaks secrets in human or JSON output (canary test)", async () => {
    const arcCanary =
      "0xabcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
    const stellarCanary = Keypair.random().secret();
    const storeTokenCanary = "CANARY_STORE_TOKEN_987654321";
    const apiTokenCanary = "CANARY_API_TOKEN_123456789";

    // Even if a hostile/broken endpoint echoes secrets in error messages, output must scrub them.
    const echoingFetch = (async () => {
      throw new Error(
        `boom ${arcCanary} ${stellarCanary} ${storeTokenCanary} ${apiTokenCanary}`,
      );
    }) as unknown as typeof globalThis.fetch;

    const failReport = await runDoctor({
      storeUrl: "http://127.0.0.1:8788",
      storeToken: storeTokenCanary,
      env: {
        ARC_PRIVATE_KEY: arcCanary,
        STELLAR_SECRET_KEY: stellarCanary,
        PARABOLA_STORE_TOKEN: storeTokenCanary,
        PARABOLA_API_TOKEN: apiTokenCanary,
      },
      fetch: echoingFetch,
      checkPortFree: async () => true,
    });

    const passReport = await runDoctor({
      storeUrl: "http://127.0.0.1:8788",
      storeToken: storeTokenCanary,
      env: {
        ARC_PRIVATE_KEY: arcCanary,
        STELLAR_SECRET_KEY: stellarCanary,
        PARABOLA_STORE_TOKEN: storeTokenCanary,
        PARABOLA_API_TOKEN: apiTokenCanary,
      },
      fetch: createHealthyFetch(),
      checkPortFree: async () => true,
    });

    for (const report of [failReport, passReport]) {
      const text = formatDoctorReport(report);
      const serialized = JSON.stringify(report);
      for (const canary of [
        arcCanary,
        stellarCanary,
        storeTokenCanary,
        apiTokenCanary,
      ]) {
        expect(text).not.toContain(canary);
        expect(serialized).not.toContain(canary);
      }
    }
  });

  it("runs via the CLI in both human and --json modes", async () => {
    vi.stubGlobal("fetch", createHealthyFetch("testnet"));

    const human = captureIo();
    const code = await main(
      [
        "doctor",
        "--network",
        "testnet",
        "--store-dir",
        join(tempDir, "cli-store"),
        "--api-port",
        "49152",
        "--store-port",
        "49153",
      ],
      human.io,
    );
    expect(code).toBe(0);
    expect(human.stdout.join("")).toContain("pass");
    expect(human.stdout.join("")).toContain("rpc.arc");

    const asJson = captureIo();
    const jsonCode = await main(
      [
        "doctor",
        "--network",
        "testnet",
        "--store-dir",
        join(tempDir, "cli-store-json"),
        "--api-port",
        "49154",
        "--store-port",
        "49155",
        "--json",
      ],
      asJson.io,
    );
    expect(jsonCode).toBe(0);
    const parsed = JSON.parse(asJson.stdout.join("")) as DoctorReport;
    expect(parsed.ok).toBe(true);
    expect(parsed.exitCode).toBe(0);
    expect(parsed.network).toBe("testnet");
  });
});
