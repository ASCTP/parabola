import { readFileSync } from "node:fs";
import { Account, Keypair, rpc } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkStellarRecipientReady,
  mintAndForwardOnStellar,
} from "../src/chains/stellar.js";
import {
  AttestationNotReadyError,
  IrisRequestError,
  SubmissionTimeoutError,
} from "../src/errors.js";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import { fetchFastTransferFeeBps, getAttestation } from "../src/iris/poll.js";
import type {
  FeeRequest,
  RecipientCheckRequest,
  SettlementDependencies,
  SettlementKernel,
  TransferRunOptions,
} from "../src/kernel/contracts.js";
import { createSettlementKernel } from "../src/kernel/kernel.js";
import { MemoryMetrics } from "../src/observability.js";
import { createSettlementRuntime } from "../src/runtime.js";
import type { TransferParams } from "../src/types.js";
import {
  DEFAULT_RETRY_POLICY,
  isTransientError,
  type RetryPolicy,
  resolveRetryPolicy,
  retry,
  retryAfterMs,
} from "../src/utils/retry.js";

/** A clock that only moves when the code under test sleeps. */
function fakeTime(start = 1_000) {
  let now = start;
  const sleeps: number[] = [];
  return {
    now: () => now,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      now += ms;
    },
    sleeps,
  };
}

function httpError(status: number, retryAfter?: number) {
  return Object.assign(new Error(`HTTP ${status}`), {
    status,
    ...(retryAfter === undefined ? {} : { retryAfterMs: retryAfter }),
  });
}

/** Fails with each error in turn, then returns "ok". */
function failing(...errors: unknown[]) {
  const fn = vi.fn(async () => {
    const error = errors.shift();
    if (error !== undefined) {
      throw error;
    }
    return "ok";
  });
  return fn;
}

const POLICY: RetryPolicy = {
  maxAttempts: 4,
  baseDelayMs: 100,
  maxDelayMs: 1_000,
  totalTimeoutMs: 10_000,
  attemptTimeoutMs: 10_000,
};

const NO_WAIT = { baseDelayMs: 0, maxDelayMs: 0 };

afterEach(() => {
  vi.restoreAllMocks();
});

describe("resolveRetryPolicy", () => {
  it("fills missing fields from the defaults", () => {
    expect(resolveRetryPolicy()).toEqual(DEFAULT_RETRY_POLICY);
    expect(resolveRetryPolicy({ maxAttempts: 5 })).toEqual({
      ...DEFAULT_RETRY_POLICY,
      maxAttempts: 5,
    });
  });

  it("turns retries off for false", () => {
    expect(resolveRetryPolicy(false).maxAttempts).toBe(1);
  });

  it.each([
    { maxAttempts: 0 },
    { maxAttempts: 1.5 },
    { baseDelayMs: -1 },
    { totalTimeoutMs: Number.NaN },
  ])("rejects %o", (option) => {
    expect(() => resolveRetryPolicy(option)).toThrow(RangeError);
  });
});

describe("isTransientError", () => {
  it.each([408, 429, 500, 502, 503, 504])("retries HTTP %i", (status) => {
    expect(isTransientError(httpError(status))).toBe(true);
  });

  it.each([400, 401, 403, 404, 409, 422])(
    "does not retry HTTP %i",
    (status) => {
      expect(isTransientError(httpError(status))).toBe(false);
    },
  );

  it("reads the status from axios-style and wrapped errors", () => {
    expect(isTransientError({ response: { status: 429 } })).toBe(true);
    expect(isTransientError({ response: { status: 400 } })).toBe(false);
    expect(isTransientError(new Error("rpc", { cause: { status: 503 } }))).toBe(
      true,
    );
  });

  it("retries connection failures that never got a response", () => {
    expect(isTransientError(new TypeError("fetch failed"))).toBe(true);
    expect(
      isTransientError(Object.assign(new Error("x"), { code: "ECONNRESET" })),
    ).toBe(true);
    expect(
      isTransientError(new Error("x", { cause: { code: "UND_ERR_SOCKET" } })),
    ).toBe(true);
    expect(
      isTransientError(Object.assign(new Error("x"), { name: "TimeoutError" })),
    ).toBe(true);
  });

  it("does not retry an ordinary error, such as a contract revert", () => {
    expect(isTransientError(new Error("execution reverted"))).toBe(false);
    expect(isTransientError("boom")).toBe(false);
    expect(isTransientError(undefined)).toBe(false);
  });
});

describe("retryAfterMs", () => {
  const withHeader = (value: string | null) => ({
    headers: { get: () => value },
  });

  it("reads delta seconds and HTTP dates", () => {
    expect(retryAfterMs(withHeader("3"), 0)).toBe(3_000);
    expect(
      retryAfterMs(withHeader("Thu, 01 Jan 1970 00:00:10 GMT"), 4_000),
    ).toBe(6_000);
    expect(
      retryAfterMs(withHeader("Thu, 01 Jan 1970 00:00:01 GMT"), 4_000),
    ).toBe(0);
  });

  it("ignores a missing, blank or unreadable header", () => {
    expect(retryAfterMs(withHeader(null), 0)).toBeUndefined();
    expect(retryAfterMs(withHeader("  "), 0)).toBeUndefined();
    expect(retryAfterMs(withHeader("soon"), 0)).toBeUndefined();
    expect(retryAfterMs({}, 0)).toBeUndefined();
  });
});

describe("retry", () => {
  it("returns once a transient failure clears, with jittered doubling waits", async () => {
    const time = fakeTime();
    const fn = failing(httpError(503), httpError(429), httpError(500));

    const value = await retry(fn, POLICY, {
      operation: "test",
      ...time,
      random: () => 0.5,
    });

    expect(value).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(4);
    // Each wait is half the ceiling plus random * half: 100, 200, 400 ceilings at 0.5.
    expect(time.sleeps).toEqual([75, 150, 300]);
  });

  it("keeps the wait between half and all of the ceiling, and under maxDelayMs", async () => {
    for (const random of [0, 0.999]) {
      const time = fakeTime();
      await retry(failing(...Array(3).fill(httpError(503))), POLICY, {
        operation: "test",
        ...time,
        random: () => random,
      });
      time.sleeps.forEach((ms, i) => {
        const ceiling = Math.min(
          POLICY.maxDelayMs,
          POLICY.baseDelayMs * 2 ** i,
        );
        expect(ms).toBeGreaterThanOrEqual(ceiling / 2);
        expect(ms).toBeLessThanOrEqual(ceiling);
      });
    }
  });

  it("throws a non-retryable error at once, unchanged", async () => {
    const time = fakeTime();
    const error = httpError(400);
    const fn = failing(error);

    await expect(
      retry(fn, POLICY, { operation: "test", ...time }),
    ).rejects.toBe(error);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(time.sleeps).toEqual([]);
  });

  it("stops after maxAttempts and rethrows the last error", async () => {
    const time = fakeTime();
    const last = httpError(502);
    const fn = failing(httpError(503), httpError(503), httpError(503), last);

    await expect(
      retry(fn, POLICY, { operation: "test", ...time }),
    ).rejects.toBe(last);
    expect(fn).toHaveBeenCalledTimes(POLICY.maxAttempts);
  });

  it("waits as long as Retry-After asks when that is longer than the backoff", async () => {
    const time = fakeTime();
    await retry(failing(httpError(429, 700)), POLICY, {
      operation: "test",
      ...time,
      random: () => 0,
    });
    expect(time.sleeps).toEqual([700]);
  });

  it("caps a Retry-After at maxDelayMs", async () => {
    const time = fakeTime();
    await retry(failing(httpError(429, 60_000)), POLICY, {
      operation: "test",
      ...time,
    });
    expect(time.sleeps).toEqual([POLICY.maxDelayMs]);
  });

  it("does not start a wait that would end past totalTimeoutMs", async () => {
    const time = fakeTime();
    const fn = failing(...Array(10).fill(httpError(503)));
    const policy = { ...POLICY, maxAttempts: 10, totalTimeoutMs: 500 };

    await expect(
      retry(fn, policy, { operation: "test", ...time, random: () => 0.5 }),
    ).rejects.toMatchObject({ status: 503 });
    // 75 + 150 = 225 fits; the next wait (300) would end at 525.
    expect(time.sleeps).toEqual([75, 150]);
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("makes one attempt when maxAttempts is 1", async () => {
    const fn = failing(httpError(503));
    await expect(
      retry(fn, resolveRetryPolicy(false), {
        operation: "test",
        ...fakeTime(),
      }),
    ).rejects.toMatchObject({ status: 503 });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("counts retries and records why a read finally failed", async () => {
    const metrics = new MemoryMetrics();
    const time = fakeTime();

    await retry(failing(httpError(503), httpError(503)), POLICY, {
      operation: "iris.fees",
      metrics,
      ...time,
    });
    await retry(failing(...Array(4).fill(httpError(503))), POLICY, {
      operation: "iris.fees",
      metrics,
      ...time,
    }).catch(() => undefined);
    await retry(failing(httpError(404)), POLICY, {
      operation: "arc.readContract",
      metrics,
      ...time,
    }).catch(() => undefined);

    const samples = metrics.snapshot();
    const total = (name: string, labels: Record<string, string>) =>
      samples
        .filter(
          (sample) =>
            sample.name === name &&
            Object.entries(labels).every(
              ([key, value]) => sample.labels?.[key] === value,
            ),
        )
        .reduce((sum, sample) => sum + sample.value, 0);

    expect(
      total("parabola_retry_attempts_total", { operation: "iris.fees" }),
    ).toBe(5);
    expect(
      total("parabola_retry_failures_total", {
        operation: "iris.fees",
        reason: "exhausted",
      }),
    ).toBe(1);
    expect(
      total("parabola_retry_failures_total", {
        operation: "arc.readContract",
        reason: "not_retryable",
      }),
    ).toBe(1);
  });
});

const IRIS_COMPLETE_MESSAGE = (
  JSON.parse(
    readFileSync(
      new URL(
        "./fixtures/iris/testnet-messages-complete.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as { body: { messages: Array<Record<string, unknown>> } }
).body.messages[0];

describe("Iris reads", () => {
  const response = (status: number, body?: unknown, retryAfter?: string) => ({
    ok: status >= 200 && status < 300,
    status,
    statusText: `HTTP ${status}`,
    headers: {
      get: (name: string) =>
        name === "retry-after" ? (retryAfter ?? null) : null,
    },
    json: async () => body,
  });

  function scriptFetch(...responses: unknown[]) {
    const fetchMock = vi.fn(async () => {
      const next = responses.shift();
      if (next instanceof Error) {
        throw next;
      }
      return next;
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("retries the fee quote through a 503 and a dropped connection", async () => {
    const fetchMock = scriptFetch(
      response(503),
      new TypeError("fetch failed"),
      response(200, [{ finalityThreshold: 1000, minimumFee: 1 }]),
    );

    await expect(
      fetchFastTransferFeeBps(26, 27, true, undefined, { option: NO_WAIT }),
    ).resolves.toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("aborts a stalled first attempt and returns the retried response", async () => {
    let calls = 0;
    const fetchMock = vi.fn((_url: string, init?: { signal?: AbortSignal }) => {
      calls += 1;
      if (calls === 1) {
        // The server accepts the connection and never answers. Only the attempt signal ends it.
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason),
          );
        });
      }
      return Promise.resolve(
        response(200, [{ finalityThreshold: 1000, minimumFee: 1 }]),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      fetchFastTransferFeeBps(26, 27, true, undefined, {
        option: { ...NO_WAIT, attemptTimeoutMs: 20 },
      }),
    ).resolves.toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry a 400 from the fee endpoint", async () => {
    const fetchMock = scriptFetch(response(400));
    await expect(
      fetchFastTransferFeeBps(26, 27, true, undefined, { option: NO_WAIT }),
    ).rejects.toThrow("Iris fees request failed: 400");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("carries Iris's Retry-After on the error it throws", async () => {
    scriptFetch(response(429, undefined, "2"));
    const error = await fetchFastTransferFeeBps(26, 27, true, undefined, {
      option: false,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(IrisRequestError);
    expect(error).toMatchObject({ status: 429, retryAfterMs: 2_000 });
  });

  it("makes one request when retries are turned off", async () => {
    const fetchMock = scriptFetch(response(503), response(200, []));
    await expect(
      fetchFastTransferFeeBps(26, 27, true, undefined, { option: false }),
    ).rejects.toThrow("Iris fees request failed: 503");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries an attestation read through an unreachable Iris", async () => {
    const message = IRIS_COMPLETE_MESSAGE;
    const fetchMock = scriptFetch(
      new TypeError("fetch failed"),
      response(502),
      response(200, { messages: [message] }),
    );

    await expect(
      getAttestation({
        sourceDomain: 26,
        transactionHash: "0xburn",
        useSandbox: true,
        retry: { option: NO_WAIT },
      }),
    ).resolves.toEqual(message);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("treats a 404 as not indexed yet, without retrying", async () => {
    const fetchMock = scriptFetch(response(404));
    await expect(
      getAttestation({
        sourceDomain: 26,
        transactionHash: "0xburn",
        useSandbox: true,
        retry: { option: NO_WAIT },
      }),
    ).rejects.toBeInstanceOf(AttestationNotReadyError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("Stellar reads", () => {
  const rateLimited = () =>
    Object.assign(new Error("429"), { response: { status: 429 } });

  it("keeps the hash when the status read after a send keeps failing", async () => {
    const signer = Keypair.random();
    vi.spyOn(rpc.Server.prototype, "getAccount").mockResolvedValue(
      new Account(signer.publicKey(), "1"),
    );
    vi.spyOn(rpc.Server.prototype, "prepareTransaction").mockImplementation(
      async (tx) => tx as never,
    );
    vi.spyOn(rpc.Server.prototype, "sendTransaction").mockResolvedValue({
      status: "PENDING",
      hash: "f".repeat(64),
    } as never);
    const getTransaction = vi
      .spyOn(rpc.Server.prototype, "getTransaction")
      .mockRejectedValue(rateLimited());

    const error = await mintAndForwardOnStellar({
      message: "0x00",
      attestation: "0x00",
      signer: { publicKey: signer.publicKey(), keypair: signer },
      network: "testnet",
      retry: { option: { ...NO_WAIT, maxAttempts: 3 } },
    }).catch((e) => e);

    expect(error).toBeInstanceOf(SubmissionTimeoutError);
    expect((error as SubmissionTimeoutError).hash).toBe("f".repeat(64));
    expect(getTransaction).toHaveBeenCalledTimes(3);
  });

  it("confirms once a rate-limited status read clears", async () => {
    const signer = Keypair.random();
    vi.spyOn(rpc.Server.prototype, "getAccount").mockResolvedValue(
      new Account(signer.publicKey(), "1"),
    );
    vi.spyOn(rpc.Server.prototype, "prepareTransaction").mockImplementation(
      async (tx) => tx as never,
    );
    vi.spyOn(rpc.Server.prototype, "sendTransaction").mockResolvedValue({
      status: "PENDING",
      hash: "e".repeat(64),
    } as never);
    vi.spyOn(rpc.Server.prototype, "getTransaction")
      .mockRejectedValueOnce(rateLimited())
      .mockResolvedValue({ status: "SUCCESS" } as never);

    await expect(
      mintAndForwardOnStellar({
        message: "0x00",
        attestation: "0x00",
        signer: { publicKey: signer.publicKey(), keypair: signer },
        network: "testnet",
        retry: { option: NO_WAIT },
      }),
    ).resolves.toBe("e".repeat(64));
  });

  it("does not report a recipient as missing because the RPC rate limited it", async () => {
    vi.spyOn(rpc.Server.prototype, "getAccount").mockRejectedValue(
      rateLimited(),
    );
    await expect(
      checkStellarRecipientReady(
        Keypair.random().publicKey(),
        "testnet",
        undefined,
        {
          option: { ...NO_WAIT, maxAttempts: 2 },
        },
      ),
    ).rejects.toMatchObject({ response: { status: 429 } });
    expect(rpc.Server.prototype.getAccount).toHaveBeenCalledTimes(2);
  });

  it("still reports a recipient that does not exist", async () => {
    vi.spyOn(rpc.Server.prototype, "getAccount").mockRejectedValue(
      new Error("Account not found"),
    );
    await expect(
      checkStellarRecipientReady(
        Keypair.random().publicKey(),
        "testnet",
        undefined,
        {
          option: NO_WAIT,
        },
      ),
    ).resolves.toEqual({ exists: false, hasTrustline: false, ready: false });
    expect(rpc.Server.prototype.getAccount).toHaveBeenCalledTimes(1);
  });
});

describe("retry option wiring", () => {
  const ARC_SIGNER = { walletClient: {} } as never;
  const STELLAR_SIGNER = { publicKey: "GABCD" } as never;

  function capturingDeps() {
    const seen: { fee?: FeeRequest; check?: RecipientCheckRequest } = {};
    const deps: SettlementDependencies = {
      chains: {
        arc: {
          chain: "arc",
          burn: async () => ({ transactionHash: "burn" }),
          mint: async () => ({ transactionHash: "mint" }),
        },
        stellar: {
          chain: "stellar",
          burn: async () => ({ transactionHash: "burn" }),
          mint: async () => ({ transactionHash: "mint" }),
          assertCanReceive: async (request) => {
            seen.check = request;
          },
        },
      },
      attestations: {
        read: async () => ({
          attestation: null,
          message: null,
          status: "pending_confirmations",
        }),
        poll: async () => ({
          attestation: null,
          message: null,
          status: "pending_confirmations",
        }),
      },
      fees: {
        fastTransferFeeBps: async (request) => {
          seen.fee = request;
          return 0;
        },
      },
    };
    return { deps, seen };
  }

  const params = (retryOption?: TransferParams["options"]): TransferParams =>
    ({
      from: "arc",
      to: "stellar",
      amount: "1",
      recipient: "GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI",
      speed: "fast",
      signer: ARC_SIGNER,
      options: { destinationSigner: STELLAR_SIGNER, ...retryOption },
    }) as TransferParams;

  it("hands options.retry and the run's metrics to every read", async () => {
    const { deps, seen } = capturingDeps();
    const metrics = new MemoryMetrics();

    await createSettlementKernel(deps).transfer(
      params({ retry: { maxAttempts: 7 } }),
      { metrics },
    );

    expect(seen.fee?.retry).toEqual({ option: { maxAttempts: 7 }, metrics });
    expect(seen.check?.retry).toEqual({ option: { maxAttempts: 7 }, metrics });
  });

  it("passes no context when nothing was configured, so the defaults apply", async () => {
    const { deps, seen } = capturingDeps();
    await createSettlementKernel(deps).transfer(params());
    expect(seen.fee?.retry).toBeUndefined();
    expect(seen.check?.retry).toBeUndefined();
  });

  it("gives the runtime's metrics to each transfer it executes", async () => {
    const runs: TransferRunOptions[] = [];
    const kernel: SettlementKernel = {
      async transfer(_params, options) {
        runs.push(options ?? {});
        return {
          status: "pending",
          transferMode: "standard",
          burnTxHash: "burn",
          attestationHash: "",
          mintTxHash: "",
          fee: "0",
          durationMs: 1,
        };
      },
      completeMint: async () => {
        throw new Error("unused");
      },
      resolveBurn: async () => {
        throw new Error("unused");
      },
    };
    const metrics = new MemoryMetrics();

    await createSettlementRuntime(new MemoryTransferStore(), {
      kernel,
      metrics,
    }).execute(params(), { idempotencyKey: "retry-metrics" });

    expect(runs[0]?.metrics).toBe(metrics);
  });
});
