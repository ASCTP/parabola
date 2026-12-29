import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttestationNotReadyError, IrisRequestError } from "../src/errors.js";
import {
  fetchFastTransferFeeBps,
  getAttestation,
  pollForAttestation,
} from "../src/iris/poll.js";
import type {
  IrisFeesResponse,
  IrisMessagesResponse,
} from "../src/iris/types.js";

const FIXTURES_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "iris",
);

interface RecordedFixture<T> {
  endpoint: string;
  network: string;
  status: number;
  contentType: string;
  recordedAt: string;
  body: T;
}

function loadFixture<T>(filename: string): RecordedFixture<T> {
  return JSON.parse(
    readFileSync(join(FIXTURES_DIR, filename), "utf8"),
  ) as RecordedFixture<T>;
}

const COMPLETE_FIXTURE = loadFixture<IrisMessagesResponse>(
  "testnet-messages-complete.json",
);
const PENDING_FIXTURE = loadFixture<IrisMessagesResponse>(
  "testnet-messages-pending.json",
);
const NOT_FOUND_FIXTURE = loadFixture<{ error: string }>(
  "testnet-messages-not-found.json",
);
const ERROR_503_FIXTURE = loadFixture<{ error: string }>(
  "testnet-messages-error-503.json",
);
const TESTNET_FEES_FIXTURE = loadFixture<IrisFeesResponse>(
  "testnet-fees-arc-to-stellar.json",
);

function fixtureResponse<T>(fixture: RecordedFixture<T>) {
  return {
    ok: fixture.status >= 200 && fixture.status < 300,
    status: fixture.status,
    statusText: `HTTP ${fixture.status}`,
    json: async () => fixture.body,
  };
}

function errorResponse(status: number) {
  return { ok: false, status, statusText: `HTTP ${status}` };
}

/** Serves a scripted sequence of responses, one per fetch call, and counts the calls. */
function scriptFetch(responses: unknown[]) {
  const calls = { count: 0 };
  global.fetch = vi.fn().mockImplementation(async () => {
    const response = responses[Math.min(calls.count, responses.length - 1)];
    calls.count += 1;
    return response;
  }) as unknown as typeof fetch;
  return calls;
}

const POLL = {
  sourceDomain: 26,
  transactionHash: "0xburn",
  useSandbox: true,
} as const;

describe("fetchFastTransferFeeBps", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("parses Iris's recorded bare-array response shape", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValue(
        fixtureResponse(TESTNET_FEES_FIXTURE),
      ) as unknown as typeof fetch;

    const feeBps = await fetchFastTransferFeeBps(26, 27, true);

    expect(feeBps).toBe(0);
  });

  it("returns the fast-tier minimumFee when non-zero", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => [
        { finalityThreshold: 2000, minimumFee: 5 },
        { finalityThreshold: 1000, minimumFee: 2 },
      ],
    }) as unknown as typeof fetch;

    const feeBps = await fetchFastTransferFeeBps(26, 27, true);

    expect(feeBps).toBe(2);
  });

  it("returns 0 when no entry at or under the fast finality threshold exists", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => [{ finalityThreshold: 2000, minimumFee: 5 }],
    }) as unknown as typeof fetch;

    const feeBps = await fetchFastTransferFeeBps(26, 27, true);

    expect(feeBps).toBe(0);
  });

  it("throws when the request fails", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      statusText: "Internal Server Error",
    }) as unknown as typeof fetch;

    await expect(fetchFastTransferFeeBps(26, 27, true)).rejects.toThrow(
      "Iris fees request failed",
    );
  });
});

describe("getAttestation", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("returns the recorded complete message", async () => {
    scriptFetch([fixtureResponse(COMPLETE_FIXTURE)]);

    const message = await getAttestation(POLL);
    expect(message.status).toBe("complete");
    expect(message.attestation).toBe(
      COMPLETE_FIXTURE.body.messages[0]?.attestation,
    );
  });

  it("throws AttestationNotReadyError on recorded 404 fixture", async () => {
    scriptFetch([fixtureResponse(NOT_FOUND_FIXTURE)]);

    await expect(getAttestation(POLL)).rejects.toBeInstanceOf(
      AttestationNotReadyError,
    );
  });

  it("throws IrisRequestError on recorded 503 fixture once the attempts run out", async () => {
    const calls = scriptFetch([fixtureResponse(ERROR_503_FIXTURE)]);

    await expect(
      getAttestation({
        ...POLL,
        retry: { option: { baseDelayMs: 0, maxDelayMs: 0 } },
      }),
    ).rejects.toBeInstanceOf(IrisRequestError);
    expect(calls.count).toBe(3);
  });
});

describe("pollForAttestation", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("keeps polling through the recorded 404 Iris returns before it has indexed a burn", async () => {
    const calls = scriptFetch([
      fixtureResponse(NOT_FOUND_FIXTURE),
      fixtureResponse(NOT_FOUND_FIXTURE),
      fixtureResponse(COMPLETE_FIXTURE),
    ]);

    const message = await pollForAttestation({
      ...POLL,
      pollInterval: 1,
      pollTimeout: 1000,
    });

    expect(message.attestation).toBe(
      COMPLETE_FIXTURE.body.messages[0]?.attestation,
    );
    expect(calls.count).toBe(3);
  });

  it("throws AttestationNotReadyError when the deadline passes with recorded pending fixture", async () => {
    scriptFetch([fixtureResponse(PENDING_FIXTURE)]);

    const err = await pollForAttestation({
      ...POLL,
      pollInterval: 1,
      pollTimeout: 20,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(AttestationNotReadyError);
    expect((err as AttestationNotReadyError).burnTxHash).toBe("0xburn");
  });

  it("surfaces a persistent recorded 503 as IrisRequestError instead of absorbing it into the timeout", async () => {
    scriptFetch([fixtureResponse(ERROR_503_FIXTURE)]);

    const err = await pollForAttestation({
      ...POLL,
      pollInterval: 1,
      pollTimeout: 10_000,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(IrisRequestError);
    expect((err as IrisRequestError).status).toBe(503);
  });

  it("surfaces a transport failure as IrisRequestError when it persists", async () => {
    global.fetch = vi
      .fn()
      .mockRejectedValue(new Error("ECONNRESET")) as unknown as typeof fetch;

    const err = await pollForAttestation({
      ...POLL,
      pollInterval: 1,
      pollTimeout: 10_000,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(IrisRequestError);
    expect((err as IrisRequestError).status).toBeUndefined();
  });

  it("rides out an isolated failure and still resolves", async () => {
    scriptFetch([errorResponse(500), fixtureResponse(COMPLETE_FIXTURE)]);

    const message = await pollForAttestation({
      ...POLL,
      pollInterval: 1,
      pollTimeout: 1000,
    });

    expect(message.attestation).toBe(
      COMPLETE_FIXTURE.body.messages[0]?.attestation,
    );
  });

  it("counts only consecutive failures, so an interspersed success resets the tally", async () => {
    scriptFetch([
      errorResponse(500),
      errorResponse(500),
      errorResponse(500),
      errorResponse(500),
      fixtureResponse(PENDING_FIXTURE),
      errorResponse(500),
      errorResponse(500),
      errorResponse(500),
      errorResponse(500),
      fixtureResponse(COMPLETE_FIXTURE),
    ]);

    const message = await pollForAttestation({
      ...POLL,
      pollInterval: 1,
      pollTimeout: 5000,
    });

    expect(message.attestation).toBe(
      COMPLETE_FIXTURE.body.messages[0]?.attestation,
    );
  });
});
