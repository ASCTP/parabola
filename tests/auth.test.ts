import { afterEach, describe, expect, it } from "vitest";
import {
  BearerAuthGuard,
  compareTokens,
  createApiServer,
  createStoreServer,
  DEFAULT_AUTH_OPTIONS,
  DEFAULT_MIN_TOKEN_LENGTH,
  generateAuthToken,
  validateAuthToken,
  type ApiServer,
  type StoreServer,
} from "../src/api.js";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import { MemoryIndexerCursorStore } from "../src/indexer/cursor.js";
import { JsonLogger, MemoryLogger } from "../src/observability.js";
import { main as cliMain, type CliIo } from "../src/cli.js";

const VALID_TOKEN = "parabola-valid-bearer-token-0123456789abcdef";

const apiServers: ApiServer[] = [];
const storeServers: StoreServer[] = [];

afterEach(async () => {
  await Promise.all([
    ...apiServers.splice(0).map((s) => s.close()),
    ...storeServers.splice(0).map((s) => s.close()),
  ]);
});

function captureCli(): { io: CliIo; stdout: string[]; stderr: string[] } {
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

describe("compareTokens", () => {
  it("matches identical tokens", () => {
    expect(compareTokens(VALID_TOKEN, VALID_TOKEN)).toBe(true);
  });

  it("rejects different tokens of the same length", () => {
    const other = `${VALID_TOKEN.slice(0, -1)}0`;
    expect(other.length).toBe(VALID_TOKEN.length);
    expect(compareTokens(other, VALID_TOKEN)).toBe(false);
  });

  it("rejects tokens of different lengths without throwing", () => {
    expect(compareTokens("", VALID_TOKEN)).toBe(false);
    expect(compareTokens("short", VALID_TOKEN)).toBe(false);
    expect(compareTokens(`${VALID_TOKEN}extra`, VALID_TOKEN)).toBe(false);
    expect(compareTokens(VALID_TOKEN.slice(0, 10), VALID_TOKEN)).toBe(false);
  });

  it("handles unicode tokens safely", () => {
    const unicode = "token-🔐-".repeat(6);
    expect(compareTokens(unicode, unicode)).toBe(true);
    expect(compareTokens(unicode, `${unicode}x`)).toBe(false);
  });
});

describe("validateAuthToken & generateAuthToken", () => {
  it("accepts tokens at or above the minimum length", () => {
    expect(() =>
      validateAuthToken("a".repeat(DEFAULT_MIN_TOKEN_LENGTH)),
    ).not.toThrow();
    expect(() => validateAuthToken(VALID_TOKEN)).not.toThrow();
  });

  it("rejects short tokens with a clear message and generation command, without leaking the token", () => {
    const shortToken = "canary-short-secret-123";
    let caught: unknown;
    try {
      validateAuthToken(shortToken);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RangeError);
    const message = (caught as Error).message;
    expect(message).toContain("parabola token generate");
    expect(message).toContain(String(DEFAULT_MIN_TOKEN_LENGTH));
    expect(message).not.toContain(shortToken);
  });

  it("supports custom minTokenLength and rejects invalid minTokenLength", () => {
    expect(() => validateAuthToken("12345678", 8)).not.toThrow();
    expect(() => validateAuthToken("1234567", 8)).toThrow(RangeError);
    expect(() => validateAuthToken(VALID_TOKEN, 0)).toThrow(RangeError);
  });

  it("generates unique strong URL-safe tokens", () => {
    const first = generateAuthToken();
    const second = generateAuthToken();
    expect(first).not.toBe(second);
    expect(first.length).toBeGreaterThanOrEqual(DEFAULT_MIN_TOKEN_LENGTH);
    expect(first).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(() => validateAuthToken(first)).not.toThrow();
    expect(() => generateAuthToken(16)).toThrow(RangeError);
  });
});

describe("BearerAuthGuard", () => {
  it("applies increasing delays, blocks at threshold with Retry-After, and recovers after block window", async () => {
    let now = 1_000_000;
    const delays: number[] = [];
    const logger = new MemoryLogger();

    const guard = new BearerAuthGuard(
      VALID_TOKEN,
      {
        maxFailedAttempts: 4,
        baseDelayMs: 50,
        maxDelayMs: 150,
        blockDurationMs: 60_000,
        failureWindowMs: 60_000,
        now: () => now,
        sleep: async (ms) => {
          delays.push(ms);
        },
      },
      logger,
    );

    // Failures 1, 2, 3 -> 401 with exponential backoff capped at maxDelayMs
    expect(await guard.verify("10.0.0.1", "Bearer wrong-1")).toEqual({
      ok: false,
      status: 401,
      error: "Unauthorized",
    });
    expect(await guard.verify("10.0.0.1", "Bearer wrong-2")).toEqual({
      ok: false,
      status: 401,
      error: "Unauthorized",
    });
    expect(await guard.verify("10.0.0.1", "Bearer wrong-3")).toEqual({
      ok: false,
      status: 401,
      error: "Unauthorized",
    });
    expect(delays).toEqual([50, 100, 150]);

    // Failure 4 -> hits threshold, returns 429 with Retry-After, no extra sleep
    expect(await guard.verify("10.0.0.1", "Bearer wrong-4")).toEqual({
      ok: false,
      status: 429,
      error: "Too many authentication failures",
      retryAfterSeconds: 60,
    });
    expect(delays).toEqual([50, 100, 150]);

    // Subsequent attempt while blocked (even with valid token) -> 429 with decreasing Retry-After
    now += 15_500;
    expect(await guard.verify("10.0.0.1", `Bearer ${VALID_TOKEN}`)).toEqual({
      ok: false,
      status: 429,
      error: "Too many authentication failures",
      retryAfterSeconds: 45,
    });

    // Another client address is unaffected
    expect(
      await guard.verify("10.0.0.2", `Bearer ${VALID_TOKEN}`),
    ).toMatchObject({
      ok: true,
    });

    // After block window elapses, the first client recovers
    now += 45_000;
    expect(
      await guard.verify("10.0.0.1", `Bearer ${VALID_TOKEN}`),
    ).toMatchObject({
      ok: true,
    });
  });

  it("resets failure counters after failureWindowMs or on successful auth", async () => {
    let now = 1_000;
    const guard = new BearerAuthGuard(VALID_TOKEN, {
      maxFailedAttempts: 3,
      baseDelayMs: 0,
      failureWindowMs: 10_000,
      now: () => now,
    });

    await guard.verify("10.0.0.1", "Bearer bad");
    await guard.verify("10.0.0.1", "Bearer bad");
    // Advance past failure window -> counter resets
    now += 10_000;
    const afterWindow = await guard.verify("10.0.0.1", "Bearer bad");
    expect(afterWindow.ok).toBe(false);
    if (!afterWindow.ok) {
      expect(afterWindow.status).toBe(401);
    }

    // Valid token clears entry
    expect(
      await guard.verify("10.0.0.1", `Bearer ${VALID_TOKEN}`),
    ).toMatchObject({
      ok: true,
    });
    expect(guard.trackedAddressCount).toBe(0);
  });

  it("bounds the tracked address table to maxTrackedAddresses", async () => {
    const guard = new BearerAuthGuard(VALID_TOKEN, {
      maxTrackedAddresses: 3,
      baseDelayMs: 0,
    });

    await guard.verify("10.0.0.1", "Bearer bad");
    await guard.verify("10.0.0.2", "Bearer bad");
    await guard.verify("10.0.0.3", "Bearer bad");
    expect(guard.trackedAddressCount).toBe(3);

    await guard.verify("10.0.0.4", "Bearer bad");
    expect(guard.trackedAddressCount).toBe(3);
  });

  it("validates configuration bounds", () => {
    expect(
      () => new BearerAuthGuard(VALID_TOKEN, { maxFailedAttempts: 0 }),
    ).toThrow(RangeError);
    expect(
      () => new BearerAuthGuard(VALID_TOKEN, { maxTrackedAddresses: 0 }),
    ).toThrow(RangeError);
    expect(() => new BearerAuthGuard(VALID_TOKEN, { baseDelayMs: -1 })).toThrow(
      RangeError,
    );
    expect(DEFAULT_AUTH_OPTIONS.minTokenLength).toBe(32);
  });
});

describe("API and Store server auth hardening", () => {
  it("refuses to start API and store servers with a short token", () => {
    expect(() =>
      createApiServer({
        store: new MemoryTransferStore(),
        cursorStore: new MemoryIndexerCursorStore(),
        token: "too-short",
      }),
    ).toThrow(/parabola token generate/);

    expect(() =>
      createStoreServer({
        transferStore: new MemoryTransferStore(),
        token: "too-short",
      }),
    ).toThrow(/parabola token generate/);
  });

  it("enforces 429 with Retry-After on API server and store server", async () => {
    const api = createApiServer({
      store: new MemoryTransferStore(),
      cursorStore: new MemoryIndexerCursorStore(),
      port: 0,
      token: VALID_TOKEN,
      auth: {
        maxFailedAttempts: 2,
        baseDelayMs: 0,
        blockDurationMs: 30_000,
      },
    });
    apiServers.push(api);
    const apiAddr = await api.listen();

    const r1 = await fetch(`${apiAddr.url}/transfers`, {
      headers: { authorization: "Bearer wrong" },
    });
    expect(r1.status).toBe(401);

    const r2 = await fetch(`${apiAddr.url}/transfers`, {
      headers: { authorization: "Bearer wrong" },
    });
    expect(r2.status).toBe(429);
    expect(Number(r2.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

    const store = createStoreServer({
      transferStore: new MemoryTransferStore(),
      port: 0,
      token: VALID_TOKEN,
      auth: {
        maxFailedAttempts: 2,
        baseDelayMs: 0,
        blockDurationMs: 30_000,
      },
    });
    storeServers.push(store);
    const storeAddr = await store.listen();

    const s1 = await fetch(`${storeAddr.url}/transfers`, {
      headers: { authorization: "Bearer wrong" },
    });
    expect(s1.status).toBe(401);

    const s2 = await fetch(`${storeAddr.url}/transfers`, {
      headers: { authorization: "Bearer wrong" },
    });
    expect(s2.status).toBe(429);
    expect(Number(s2.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
  });

  it("canary: never logs configured or presented tokens, while logging address and failure counter", async () => {
    const configuredCanary = "CANARY_CONFIGURED_TOKEN_9f8e7d6c5b4a3210";
    const presentedCanary1 = "CANARY_PRESENTED_ATTEMPT_ONE_abcdef123456";
    const presentedCanary2 = "CANARY_PRESENTED_ATTEMPT_TWO_fedcba654321";
    const presentedCanary3 = "CANARY_PRESENTED_BLOCKED_9876543210abcdef";

    const lines: string[] = [];
    const jsonLogger = new JsonLogger((line) => lines.push(line));
    const memoryLogger = new MemoryLogger();
    const combinedLogger = {
      log(record: Parameters<MemoryLogger["log"]>[0]) {
        jsonLogger.log(record);
        memoryLogger.log(record);
      },
    };

    const api = createApiServer({
      store: new MemoryTransferStore(),
      cursorStore: new MemoryIndexerCursorStore(),
      port: 0,
      token: configuredCanary,
      logger: combinedLogger,
      auth: {
        maxFailedAttempts: 2,
        baseDelayMs: 0,
        blockDurationMs: 60_000,
      },
    });
    apiServers.push(api);
    const { url } = await api.listen();

    await fetch(`${url}/transfers`, {
      headers: { authorization: `Bearer ${presentedCanary1}` },
    });
    await fetch(`${url}/transfers`, {
      headers: { authorization: `Bearer ${presentedCanary2}` },
    });
    await fetch(`${url}/transfers`, {
      headers: { authorization: `Bearer ${presentedCanary3}` },
    });

    // Request logging adds api.request.completed lines, so the assertions below
    // check for the auth records themselves rather than an exact line count.
    const allLogs = lines.join("\n");
    expect(allLogs).not.toContain(configuredCanary);
    expect(allLogs).not.toContain(presentedCanary1);
    expect(allLogs).not.toContain(presentedCanary2);
    expect(allLogs).not.toContain(presentedCanary3);

    const emitted = lines.map(
      (line) =>
        JSON.parse(line) as {
          event?: string;
          context?: Record<string, unknown>;
        },
    );
    const failedLines = emitted.filter((line) => line.event === "auth.failed");
    expect(failedLines.length).toBeGreaterThan(0);
    expect(
      failedLines.some((line) => typeof line.context?.address === "string"),
    ).toBe(true);
    expect(failedLines.some((line) => line.context?.failures === 1)).toBe(true);
    expect(emitted.some((line) => line.event === "auth.blocked")).toBe(true);

    const records = memoryLogger.snapshot();
    const firstFailure = records.find(
      (record) =>
        record.event === "auth.failed" && record.fields?.failures === 1,
    );
    expect(firstFailure?.fields?.address).toBeTypeOf("string");
    const secondFailure = records.find(
      (record) =>
        record.event === "auth.failed" && record.fields?.failures === 2,
    );
    expect(secondFailure?.fields?.blocked).toBe(true);
    const blocked = records.find((record) => record.event === "auth.blocked");
    expect(blocked?.fields?.failures).toBe(2);
  });
});

describe("parabola token generate CLI", () => {
  it("generates a strong token on stdout", async () => {
    const output = captureCli();
    await expect(cliMain(["token", "generate"], output.io)).resolves.toBe(0);
    const token = output.stdout.join("").trim();
    expect(token.length).toBeGreaterThanOrEqual(DEFAULT_MIN_TOKEN_LENGTH);
    expect(() => validateAuthToken(token)).not.toThrow();
  });

  it("supports --bytes and --json flags", async () => {
    const output = captureCli();
    await expect(
      cliMain(["token", "generate", "--bytes", "48", "--json"], output.io),
    ).resolves.toBe(0);
    const parsed = JSON.parse(output.stdout.join("")) as {
      token: string;
      bytes: number;
    };
    expect(parsed.bytes).toBe(48);
    expect(parsed.token.length).toBeGreaterThanOrEqual(64);
  });

  it("rejects invalid token subcommands", async () => {
    const output = captureCli();
    await expect(cliMain(["token", "unknown"], output.io)).resolves.toBe(1);
    expect(output.stderr.join("")).toContain("Usage: parabola token generate");
  });
});
