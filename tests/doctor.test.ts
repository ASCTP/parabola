import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Keypair,
  nativeToScVal,
  SorobanDataBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiServer } from "../src/api.js";
import { CLI_EXIT_CODES, main } from "../src/cli.js";
import {
  ARC_MAINNET,
  ARC_TESTNET,
  STELLAR_MAINNET,
  STELLAR_TESTNET,
} from "../src/constants.js";
import type { DoctorCheckResult, DoctorReport } from "../src/doctor.js";
import { FileTransferStore } from "../src/execution/file-store.js";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import { MemoryIndexerCursorStore } from "../src/indexer/cursor.js";
import { createStoreServer } from "../src/store-server.js";

const faults = vi.hoisted(() => ({
  writeError: undefined as Error | undefined,
  wsError: undefined as unknown,
  wsChainId: "0x0",
  wsClosed: 0,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    writeFile: (...args: Parameters<typeof actual.writeFile>) =>
      faults.writeError && String(args[0]).includes(".parabola-doctor-")
        ? Promise.reject(faults.writeError)
        : actual.writeFile(...args),
  };
});

vi.mock("viem", async (importOriginal) => ({
  ...(await importOriginal<typeof import("viem")>()),
  webSocket: () => () => ({
    request: async () => faults.wsChainId,
    value: {
      getRpcClient: async () => {
        if (faults.wsError) {
          throw faults.wsError;
        }
        return {
          close: () => {
            faults.wsClosed += 1;
          },
        };
      },
    },
  }),
}));

const ARC_KEY = `0x${"4c".repeat(32)}` as const;
const ARC_ADDRESS = privateKeyToAccount(ARC_KEY).address;
const STELLAR_KEYPAIR = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7));
const TOKEN = "canary-store-token-0123456789abcdefghij";
const API_TOKEN = "canary-api-token-0123456789abcdefghijkl";
const RPC_KEY = "canary-rpc-provider-key";
const ARC_URL = `https://arc.example/v2/${RPC_KEY}`;
const STELLAR_URL = `https://stellar.example/v2/${RPC_KEY}`;
const ENV_NAMES = [
  "PARABOLA_STORE_URL",
  "PARABOLA_STORE_TOKEN",
  "PARABOLA_API_TOKEN",
  "ARC_RPC_URL",
  "STELLAR_RPC_URL",
  "ARC_PRIVATE_KEY",
  "STELLAR_SECRET_KEY",
];

type Responder = (
  init: RequestInit | undefined,
) => Response | Promise<Response>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const hang: Responder = (init) =>
  new Promise((_, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
  });

function jsonRpc(results: Record<string, unknown>): Responder {
  return (init) => {
    const { id, method } = JSON.parse(String(init?.body));
    return json({ jsonrpc: "2.0", id, result: results[method] });
  };
}

function hex(value: bigint, bytes = 0): string {
  return `0x${value.toString(16).padStart(bytes * 2, "0")}`;
}

function arc({
  chainId = ARC_TESTNET.chainId as number,
  native = 25n * 10n ** 18n,
  usdc = 25_000_000n,
} = {}): Responder {
  return jsonRpc({
    eth_chainId: hex(BigInt(chainId)),
    eth_getBalance: hex(native),
    eth_call: hex(usdc, 32),
  });
}

function stellarAccount(balance: bigint) {
  const accountId = STELLAR_KEYPAIR.xdrPublicKey();
  return {
    key: xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId })).toXdr(
      "base64",
    ),
    xdr: xdr.LedgerEntryData.account(
      new xdr.AccountEntry({
        accountId,
        balance,
        seqNum: 1n,
        numSubEntries: 1,
        inflationDest: null,
        flags: 0,
        homeDomain: "",
        thresholds: new Uint8Array([1, 0, 0, 0]),
        signers: [],
        ext: xdr.AccountEntryExt.v0(),
      }),
    ).toXdr("base64"),
    lastModifiedLedgerSeq: 1,
  };
}

function stellar({
  passphrase = STELLAR_TESTNET.networkPassphrase as string,
  xlm = 100_000_000n as bigint | null,
  usdc = 250_000_000n,
  simulationError = undefined as string | undefined,
} = {}): Responder {
  return jsonRpc({
    getNetwork: { passphrase, protocolVersion: 23 },
    getLedgerEntries: {
      latestLedger: 1,
      entries: xlm === null ? [] : [stellarAccount(xlm)],
    },
    simulateTransaction:
      simulationError === undefined
        ? {
            latestLedger: 1,
            minResourceFee: "1",
            transactionData: new SorobanDataBuilder().build().toXdr("base64"),
            results: [
              {
                auth: [],
                xdr: nativeToScVal(usdc, { type: "i128" }).toXdr("base64"),
              },
            ],
          }
        : { latestLedger: 1, error: simulationError, events: [] },
  });
}

const iris: Responder = () =>
  json([
    { finalityThreshold: 1000, minimumFee: 1 },
    { finalityThreshold: 2000, minimumFee: 0 },
  ]);

let root: string;
let endpoints: Record<string, Responder>;
let requested: string[];
const closers: Array<() => Promise<void>> = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "parabola-doctor-test-"));
  await Promise.all(
    ["transfers", "cursors", "inbox"].map((name) => mkdir(join(root, name))),
  );
  for (const name of ENV_NAMES) {
    vi.stubEnv(name, undefined);
  }
  vi.stubEnv("ARC_RPC_URL", ARC_URL);
  vi.stubEnv("STELLAR_RPC_URL", STELLAR_URL);
  faults.writeError = undefined;
  faults.wsError = undefined;
  faults.wsClosed = 0;
  requested = [];
  endpoints = {
    "arc.example": arc(),
    "stellar.example": stellar(),
    "iris-api-sandbox.circle.com": iris,
  };
  const realFetch = fetch;
  vi.stubGlobal(
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      requested.push(url.host);
      const responder = endpoints[url.host];
      if (responder) {
        return responder(init);
      }
      if (url.hostname !== "127.0.0.1") {
        throw new Error(`Unmocked endpoint ${url.host}`);
      }
      return realFetch(input, init);
    },
  );
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await Promise.all(closers.splice(0).map((close) => close()));
  await rm(root, { recursive: true, force: true });
});

const directoryArgs = () => [
  "--store-dir",
  join(root, "transfers"),
  "--cursor-dir",
  join(root, "cursors"),
  "--inbox-dir",
  join(root, "inbox"),
];

async function run(args: string[] = []) {
  let stdout = "";
  let stderr = "";
  const code = await main(
    ["doctor", "--structured-exit-codes", ...args],
    {
      stdout: { write: (chunk) => (stdout += chunk) },
      stderr: { write: (chunk) => (stderr += chunk) },
    },
    {},
  );
  return { code, stdout, stderr };
}

/** Runs against testnet with ephemeral ports, so a busy 8787 cannot matter. */
async function doctor(args: string[] = [], ports = ["0", "0"]) {
  const result = await run([
    "--network",
    "testnet",
    ...directoryArgs(),
    "--api-port",
    ports[0] as string,
    ...(process.env.PARABOLA_STORE_URL
      ? []
      : ["--store-port", ports[1] as string]),
    "--json",
    ...args,
  ]);
  const report = JSON.parse(result.stdout) as DoctorReport;
  const check = (name: string) =>
    report.checks.find((entry) => entry.name === name) as DoctorCheckResult;
  return { ...result, report, check };
}

function expectFailure(
  result: Awaited<ReturnType<typeof doctor>>,
  name: string,
  message: RegExp,
  hint: RegExp,
) {
  expect(result.check(name)).toMatchObject({
    status: "fail",
    message: expect.stringMatching(message),
    hint: expect.stringMatching(hint),
  });
  expect(result.report.ok).toBe(false);
  expect(result.code).toBe(CLI_EXIT_CODES.ERROR);
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  closers.push(() => new Promise((resolve) => server.close(() => resolve())));
  return (server.address() as { port: number }).port;
}

async function useRemoteStore(
  server: Pick<ReturnType<typeof createStoreServer>, "listen" | "close">,
) {
  closers.push(() => server.close());
  const { url } = await server.listen();
  vi.stubEnv("PARABOLA_STORE_URL", url);
  vi.stubEnv("PARABOLA_STORE_TOKEN", TOKEN);
}

const record = {
  idempotencyKey: "order-1",
  phase: "planned" as const,
  from: "arc" as const,
  to: "stellar" as const,
  network: "testnet" as const,
  amount: "1",
  recipient: STELLAR_KEYPAIR.publicKey(),
  createdAt: 1,
  updatedAt: 1,
};

describe("parabola doctor", () => {
  it("passes every check on a healthy deployment", async () => {
    vi.stubEnv("ARC_PRIVATE_KEY", ARC_KEY);
    vi.stubEnv("STELLAR_SECRET_KEY", STELLAR_KEYPAIR.secret());
    vi.stubEnv("PARABOLA_API_TOKEN", API_TOKEN);
    const result = await doctor();

    expect(result.report.checks.map((check) => check.name)).toEqual([
      "config",
      "store:transfers",
      "store:cursors",
      "store:inbox",
      "rpc:arc",
      "rpc:stellar",
      "iris",
      "port:api",
      "port:store",
      "signer:arc",
      "signer:stellar",
    ]);
    expect(
      result.report.checks.filter((check) => check.status !== "pass"),
    ).toEqual([]);
    expect(result.report).toMatchObject({ ok: true, network: "testnet" });
    expect(result.check("signer:arc").message).toBe(
      `Arc account ${ARC_ADDRESS} holds 25 USDC for gas and 25 USDC`,
    );
    expect(result.check("signer:stellar").message).toBe(
      `Stellar account ${STELLAR_KEYPAIR.publicKey()} holds 10 XLM and 25 USDC`,
    );
    expect(result.code).toBe(CLI_EXIT_CODES.OK);
    expect(result.stderr).toBe("");
  });

  it("prints one line per check with its status and remediation", async () => {
    endpoints["iris-api-sandbox.circle.com"] = () => json({}, 503);
    await rm(join(root, "inbox"), { recursive: true });
    const { stdout, code } = await run([
      "--network=testnet",
      ...directoryArgs(),
      "--api-port=0",
      "--store-port=0",
    ]);
    const lines = stdout.trimEnd().split("\n");

    expect(lines).toHaveLength(10);
    expect(lines[0]).toMatch(/^pass {2}config +configuration loads/);
    expect(lines[3]).toMatch(/^warn {2}store:inbox .*\. Fix: .*--inbox-dir/);
    expect(lines[6]).toMatch(/^fail {2}iris .*HTTP 503\. Fix: Retry/);
    expect(lines[9]).toBe("Result: FAILED on testnet (7 pass, 1 warn, 1 fail)");
    expect(code).toBe(CLI_EXIT_CODES.ERROR);
  });

  describe("config", () => {
    it("reports every invalid setting and skips the checks that need it", async () => {
      vi.stubEnv("PARABOLA_STORE_URL", "not a url");
      vi.stubEnv("PARABOLA_STORE_TOKEN", "short");
      vi.stubEnv("PARABOLA_API_TOKEN", "short");
      vi.stubEnv("ARC_RPC_URL", "arc.example");
      vi.stubEnv("ARC_PRIVATE_KEY", ARC_KEY);
      vi.stubEnv("STELLAR_RPC_URL", "http://stellar.example");
      const result = await doctor(["--arc-ws-url", "https://arc.example"]);

      expectFailure(
        result,
        "config",
        /PARABOLA_STORE_URL.*PARABOLA_STORE_TOKEN.*PARABOLA_API_TOKEN.*ARC_RPC_URL.*--arc-ws-url.*STELLAR_RPC_URL/,
        /parabola token generate/,
      );
      for (const name of [
        "store",
        "rpc:arc",
        "rpc:arc-ws",
        "rpc:stellar",
        "signer:arc",
      ]) {
        expect(result.check(name)).toMatchObject({
          status: "warn",
          message: "not checked because config failed",
        });
      }
    });

    it("fails when the Stellar URL has credentials", async () => {
      vi.stubEnv("STELLAR_RPC_URL", "https://user:pass@stellar.example");
      const result = await doctor();
      expectFailure(result, "config", /contains credentials/, /path or query/);
      expect(result.check("rpc:stellar").status).toBe("warn");
    });

    it("fails when both servers share a port", async () => {
      const port = await listen(createServer());
      const result = await doctor([], [String(port), String(port)]);
      expectFailure(result, "config", /both set to port/, /--store-port/);
    });
  });

  describe("file stores", () => {
    it("warns about a missing directory without creating it", async () => {
      await rm(join(root, "transfers"), { recursive: true });
      const result = await doctor();

      expect(result.check("store:transfers")).toMatchObject({
        status: "warn",
        hint: expect.stringContaining("--store-dir"),
      });
      expect(result.code).toBe(CLI_EXIT_CODES.OK);
      expect((await readdir(root)).sort()).toEqual(["cursors", "inbox"]);
    });

    it("fails when a directory cannot be read or written", async () => {
      faults.writeError = Object.assign(new Error("denied"), {
        code: "EACCES",
      });
      const unwritable = await doctor();
      for (const name of ["transfers", "cursors", "inbox"]) {
        expectFailure(
          unwritable,
          `store:${name}`,
          /failed: EACCES/,
          /read and write access/,
        );
      }

      faults.writeError = undefined;
      await rm(join(root, "cursors"), { recursive: true });
      await writeFile(join(root, "cursors"), "a file");
      const unreadable = await doctor();
      expectFailure(unreadable, "store:cursors", /failed: E/, /--cursor-dir/);
    });

    it("accepts older records without rewriting them", async () => {
      const path = join(root, "transfers", "order-1.json");
      await writeFile(path, JSON.stringify(record));
      await mkdir(join(root, "webhooks"));
      const result = await doctor(["--webhook-dir", join(root, "webhooks")]);

      expect(result.check("store:transfers").status).toBe("pass");
      expect(result.check("store:webhooks").status).toBe("pass");
      expect(await readFile(path, "utf8")).toBe(JSON.stringify(record));
      expect(await readdir(join(root, "transfers"))).toEqual(["order-1.json"]);
    });

    it("fails on unsupported and unreadable records", async () => {
      await mkdir(join(root, "webhooks"));
      const newer = JSON.stringify({ schemaVersion: 99 });
      await writeFile(join(root, "transfers", "order-1.json"), newer);
      await writeFile(join(root, "cursors", "arc.cursor.json"), newer);
      await writeFile(join(root, "webhooks", "d.json"), "{");
      const result = await doctor(["--webhook-dir", join(root, "webhooks")]);

      for (const [name, kind] of [
        ["store:transfers", "transfer"],
        ["store:cursors", "cursor"],
      ] as const) {
        expectFailure(
          result,
          name,
          new RegExp(`${kind} schemaVersion 99, but this release supports`),
          /Upgrade @asctp\/parabola/,
        );
      }
      expectFailure(
        result,
        "store:webhooks",
        /not a readable webhookDelivery record/,
        /backup/,
      );
    });
  });

  describe("remote store", () => {
    it("proves the store is writable and leaves nothing behind", async () => {
      const directory = join(root, "transfers");
      await useRemoteStore(
        createStoreServer({
          transferStore: new FileTransferStore(directory),
          token: TOKEN,
          port: 0,
        }),
      );
      const result = await doctor();

      expect(result.check("store")).toMatchObject({ status: "pass" });
      expect(result.check("port:store")).toBeUndefined();
      expect(await readdir(directory)).toEqual([]);
    });

    it("fails on a rejected token", async () => {
      await useRemoteStore(
        createStoreServer({
          transferStore: new MemoryTransferStore(),
          token: API_TOKEN,
          auth: { baseDelayMs: 0 },
          port: 0,
        }),
      );
      expectFailure(
        await doctor(),
        "store",
        /rejected the bearer token \(HTTP 401\)/,
        /PARABOLA_STORE_TOKEN/,
      );
    });

    it("fails when either side does not support the schema version", async () => {
      const directory = join(root, "transfers");
      await writeFile(
        join(directory, "order-1.json"),
        JSON.stringify({ ...record, schemaVersion: 99 }),
      );
      await useRemoteStore(
        createStoreServer({
          transferStore: new FileTransferStore(directory),
          token: TOKEN,
          port: 0,
        }),
      );
      expectFailure(
        await doctor(),
        "store",
        /holds records with a schemaVersion it does not support/,
        /Upgrade the store server/,
      );

      const newerServer = new MemoryTransferStore();
      newerServer.query = async () => ({
        transfers: [{ ...record, schemaVersion: 99 }],
      });
      await useRemoteStore(
        createStoreServer({
          transferStore: newerServer,
          token: TOKEN,
          port: 0,
        }),
      );
      expectFailure(
        await doctor(),
        "store",
        /returns transfer schemaVersion 99/,
        /on this host/,
      );
    });

    it("fails when the store cannot be written", async () => {
      const readOnly = new MemoryTransferStore();
      readOnly.claim = async () => {
        throw new Error("read-only file system");
      };
      await useRemoteStore(
        createStoreServer({ transferStore: readOnly, token: TOKEN, port: 0 }),
      );
      expectFailure(await doctor(), "store", /HTTP 500/, /writable/);
    });

    it("fails when the URL points at something else", async () => {
      await useRemoteStore(
        createApiServer({
          store: new MemoryTransferStore(),
          cursorStore: new MemoryIndexerCursorStore(),
          token: TOKEN,
          port: 0,
        }),
      );
      const wrongServer = /does not answer like a Parabola store server/;
      expectFailure(await doctor(), "store", wrongServer, /parabola store/);

      for (const body of ["<html></html>", "{}"]) {
        const port = await listen(
          createServer((_, response) => response.end(body)),
        );
        vi.stubEnv("PARABOLA_STORE_URL", `http://127.0.0.1:${port}`);
        expectFailure(await doctor(), "store", wrongServer, /parabola store/);
      }
    });

    it("fails when nothing is listening", async () => {
      const server = createServer();
      const port = await listen(server);
      await closers.pop()?.();
      vi.stubEnv("PARABOLA_STORE_URL", `http://127.0.0.1:${port}`);
      expectFailure(await doctor(), "store", /ECONNREFUSED/, /is running/);
    });
  });

  describe("RPC endpoints", () => {
    it("fails when an endpoint serves the other network", async () => {
      endpoints["arc.example"] = arc({ chainId: ARC_MAINNET.chainId });
      endpoints["stellar.example"] = stellar({
        passphrase: STELLAR_MAINNET.networkPassphrase,
      });
      const result = await doctor();

      expectFailure(
        result,
        "rpc:arc",
        /reports chain id 5042, expected 5042002/,
        /Arc testnet endpoint/,
      );
      expectFailure(
        result,
        "rpc:stellar",
        /does not report the testnet network passphrase/,
        /Stellar testnet endpoint/,
      );
    });

    it("fails with the reason when an endpoint does not answer", async () => {
      endpoints["arc.example"] = () => json({ error: "nope" }, 502);
      endpoints["stellar.example"] = () => json({ error: "nope" }, 502);
      const http = await doctor();
      expectFailure(http, "rpc:arc", /HTTP 502/, /ARC_RPC_URL/);
      expectFailure(http, "rpc:stellar", /HTTP 502/, /STELLAR_RPC_URL/);

      const error = { code: -32005, message: "limit" };
      endpoints["arc.example"] = () => json({ jsonrpc: "2.0", id: 1, error });
      endpoints["stellar.example"] = () => {
        throw new TypeError("fetch failed");
      };
      const other = await doctor();
      expectFailure(other, "rpc:arc", /JSON-RPC error -32005/, /ARC_RPC_URL/);
      expectFailure(other, "rpc:stellar", /could not connect/, /STELLAR_RPC/);
    });

    it("checks the Arc WebSocket endpoint only when it is given", async () => {
      const args = ["--arc-ws-url", "wss://arc.example"];
      const name = "rpc:arc-ws";
      faults.wsChainId = hex(BigInt(ARC_TESTNET.chainId));
      expect((await doctor(args)).check(name).status).toBe("pass");
      faults.wsChainId = "0x1";
      expectFailure(await doctor(args), name, /chain id 1,/, /Arc testnet/);
      expect(faults.wsClosed).toBe(2);

      // The ws package reports a code; Node's own WebSocket does not.
      faults.wsError = { type: "error", error: { code: "ECONNREFUSED" } };
      expectFailure(await doctor(args), name, /ECONNREFUSED/, /--arc-ws-url/);
      faults.wsError = { type: "error", error: new Error("non-101") };
      expectFailure(await doctor(args), name, /could not connect/, /--arc-ws/);
      expect((await doctor()).check(name)).toBeUndefined();
    });
  });

  describe("iris", () => {
    it("uses the chosen network and rejects a response that is not Iris", async () => {
      endpoints["iris-api.circle.com"] = () => new Response("<html></html>");
      endpoints["arc.example"] = arc({ chainId: ARC_MAINNET.chainId });
      endpoints["stellar.example"] = stellar({
        passphrase: STELLAR_MAINNET.networkPassphrase,
      });
      const { stdout } = await run([
        ...directoryArgs(),
        "--api-port=0",
        "--store-port=0",
      ]);

      expect(requested).toContain("iris-api.circle.com");
      expect(requested).not.toContain("iris-api-sandbox.circle.com");
      expect(stdout).toMatch(/fail {2}iris .*unexpected response/);
      expect(stdout).toContain("on mainnet (8 pass, 0 warn, 1 fail)");
    });
  });

  it("fails when a server port is taken", async () => {
    const api = await listen(createServer());
    const store = await listen(createServer());
    const result = await doctor([], [String(api), String(store)]);

    expectFailure(result, "port:api", /EADDRINUSE/, /--api-port/);
    expectFailure(result, "port:store", /EADDRINUSE/, /--store-port/);
  });

  describe("signers", () => {
    beforeEach(() => {
      vi.stubEnv("ARC_PRIVATE_KEY", ARC_KEY);
      vi.stubEnv("STELLAR_SECRET_KEY", STELLAR_KEYPAIR.secret());
    });

    it("skips signers whose variables are unset or empty", async () => {
      vi.stubEnv("ARC_PRIVATE_KEY", "");
      vi.stubEnv("STELLAR_SECRET_KEY", undefined);
      const names = (await doctor()).report.checks.map((check) => check.name);
      expect(names.filter((name) => name.startsWith("signer"))).toEqual([]);
    });

    it.each([ARC_KEY.slice(2), `0x${"00".repeat(32)}`, "canary"])(
      "fails when the Arc key does not parse (%#)",
      async (key) => {
        vi.stubEnv("ARC_PRIVATE_KEY", key);
        vi.stubEnv("STELLAR_SECRET_KEY", "SCANARY");
        const result = await doctor();
        expectFailure(result, "signer:arc", /not parse/, /ARC_PRIVATE_KEY/);
        expectFailure(result, "signer:stellar", /not parse/, /STELLAR_SECRET/);
      },
    );

    it("fails when an account does not exist", async () => {
      endpoints["arc.example"] = arc({ native: 0n, usdc: 0n });
      endpoints["stellar.example"] = stellar({ xlm: null });
      const result = await doctor(["--min-usdc", "0"]);
      expectFailure(result, "signer:arc", /is unfunded on testnet/, /gas/);
      expectFailure(result, "signer:stellar", /does not exist/, /reserve/);
    });

    it("compares each balance with its minimum at the right scale", async () => {
      endpoints["arc.example"] = arc({
        native: 5n * 10n ** 17n,
        usdc: 500_000n,
      });
      endpoints["stellar.example"] = stellar({
        xlm: 19_999_999n,
        usdc: 5_000_000n,
      });
      const low = await doctor();
      expectFailure(
        low,
        "signer:arc",
        /holds 0\.5 USDC for gas \(minimum 1\) and 0\.5 USDC \(minimum 1\)/,
        /--min-usdc/,
      );
      expectFailure(
        low,
        "signer:stellar",
        /holds 1\.9999999 XLM \(minimum 2\) and 0\.5 USDC \(minimum 1\)/,
        /--min-xlm/,
      );

      const enough = await doctor(["--min-usdc=0.5", "--min-xlm=1.9999999"]);
      expect(enough.report.ok).toBe(true);
    });

    it("tells a missing trustline from an unreadable balance", async () => {
      endpoints["stellar.example"] = stellar({
        simulationError: "trustline entry is missing for account",
      });
      const missing = await doctor();
      expectFailure(missing, "signer:stellar", /no USDC trustline/, /change/);

      endpoints["stellar.example"] = stellar({ simulationError: "budget" });
      const unreadable = await doctor();
      expectFailure(unreadable, "signer:stellar", /not be read/, /Retry/);
    });

    it("does not report an outage as a missing account", async () => {
      const healthy = stellar();
      endpoints["stellar.example"] = (init) =>
        String(init?.body).includes("getLedgerEntries")
          ? json({}, 500)
          : healthy(init);
      expectFailure(
        await doctor(),
        "signer:stellar",
        /balances failed: HTTP 500/,
        /rpc:stellar/,
      );
    });

    it("is not checked against an endpoint that failed", async () => {
      endpoints["arc.example"] = arc({ chainId: 1 });
      const result = await doctor();
      expect(result.check("signer:arc")).toMatchObject({
        status: "warn",
        message: "not checked because rpc:arc failed",
      });
    });
  });

  it("runs independent checks in parallel", async () => {
    const hosts = Object.entries(endpoints);
    const waiting: Array<() => void> = [];
    for (const [host, respond] of hosts) {
      endpoints[host] = async (init) => {
        // No endpoint answers until all of them have been asked.
        await new Promise<void>((resolve) => {
          waiting.push(resolve);
          if (waiting.length === hosts.length) {
            for (const proceed of waiting) {
              proceed();
            }
          }
        });
        return respond(init);
      };
    }
    expect((await doctor()).report.ok).toBe(true);
  });

  it("times out every endpoint that hangs", async () => {
    for (const host of Object.keys(endpoints)) {
      endpoints[host] = hang;
    }
    const result = await doctor(["--timeout", "100"]);
    for (const name of ["rpc:arc", "rpc:stellar", "iris"]) {
      expectFailure(result, name, /timed out after 100ms/, /--timeout/);
    }
  });

  it("never prints secrets, even when an upstream echoes them", async () => {
    const seed = STELLAR_KEYPAIR.secret();
    const canaries = [TOKEN, API_TOKEN, RPC_KEY, ARC_KEY.slice(2), seed];
    const echo = canaries.join(" ");
    const echoes: Responder[] = [
      () => json({ error: { code: seed, message: echo } }),
      () => json({ error: { code: -32000, message: echo } }, 401),
      () => new Response(echo, { status: 500, statusText: RPC_KEY }),
      () => new Response(echo),
      () => {
        throw new TypeError(echo, { cause: { code: seed, message: echo } });
      },
      () => json({ result: echo, id: 1, jsonrpc: "2.0" }),
    ];
    const port = await listen(
      createServer((_, response) => {
        response.statusCode = 400;
        response.end(JSON.stringify({ error: echo }));
      }),
    );
    const environments: Array<Record<string, string>> = [
      { ARC_PRIVATE_KEY: ARC_KEY, STELLAR_SECRET_KEY: seed },
      { ARC_PRIVATE_KEY: seed, STELLAR_SECRET_KEY: ARC_KEY },
      {
        ARC_RPC_URL: `ftp://user:${RPC_KEY}@arc.example`,
        STELLAR_RPC_URL: `http://user:${RPC_KEY}@stellar.example`,
        PARABOLA_STORE_URL: `http://user:${TOKEN}@127.0.0.1:${port}`,
      },
    ];
    vi.stubEnv("PARABOLA_STORE_URL", `http://127.0.0.1:${port}`);
    vi.stubEnv("PARABOLA_STORE_TOKEN", TOKEN);
    vi.stubEnv("PARABOLA_API_TOKEN", API_TOKEN);
    faults.wsError = { type: "error", message: echo, error: new Error(echo) };

    const formats = ["table", "json", "ndjson"];
    const outputs: string[] = [];
    for (const environment of environments) {
      for (const [name, value] of Object.entries(environment)) {
        vi.stubEnv(name, value);
      }
      for (const respond of echoes) {
        endpoints["iris-api-sandbox.circle.com"] = respond;
        // The second pass fails only the balance reads, so the signer checks run.
        for (const passes of [/^$/, /eth_chainId|getNetwork/]) {
          const failing =
            (healthy: Responder): Responder =>
            (init) =>
              passes.test(String(init?.body)) ? healthy(init) : respond(init);
          endpoints["arc.example"] = failing(arc());
          endpoints["stellar.example"] = failing(stellar());
          const result = await run([
            "--network=testnet",
            "--api-port=0",
            `--arc-ws-url=wss://arc.example/v2/${RPC_KEY}`,
            `--output=${formats[outputs.length % formats.length]}`,
          ]);
          expect(result.code).toBe(CLI_EXIT_CODES.ERROR);
          outputs.push(result.stdout + result.stderr);
        }
      }
    }

    expect(outputs).toHaveLength(36);
    expect(outputs.join("\n")).toContain("arc signer's balances failed");
    for (const canary of canaries) {
      expect(outputs.filter((output) => output.includes(canary))).toEqual([]);
    }
  });

  describe("usage", () => {
    it.each([
      ["--nope", "Unknown option: --nope"],
      ["--network=devnet", "--network must be mainnet or testnet"],
      ["--timeout=0", "--timeout must be a positive integer"],
      ["--api-port=http", "--api-port must be a non-negative integer"],
      ["--min-usdc=lots", "--min-usdc must be a decimal amount"],
      ["--min-xlm=-1", "--min-xlm must be a decimal amount"],
    ])("rejects %s before running any check", async (option, message) => {
      const result = await run([option]);
      expect(result.code).toBe(CLI_EXIT_CODES.USAGE);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(message);
      expect(requested).toEqual([]);
    });

    it("documents the command and its exit codes", async () => {
      let help = "";
      const write = (chunk: string) => {
        help += chunk;
      };
      await main(["help"], { stdout: { write }, stderr: { write } });
      expect(help).toMatch(/doctor +Check the configuration/);
      expect(help).toContain("Exits 0 when no check fails");
    });
  });
});
