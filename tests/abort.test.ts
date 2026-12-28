import { afterEach, describe, expect, it, vi } from "vitest";
import { TransferAbortedError, TransferError } from "../src/errors.js";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import { pollForAttestation } from "../src/iris/poll.js";
import type {
  AttestationPollRequest,
  ChainAdapter,
  SettlementDependencies,
} from "../src/kernel/contracts.js";
import { createSettlementKernel } from "../src/kernel/kernel.js";
import { createSettlementRuntime } from "../src/runtime.js";
import type { TransferParams } from "../src/types.js";
import { abortableSleep } from "../src/utils/abort.js";
import { buildBurnMessage } from "./helpers/cctp-message.js";

const ARC_SIGNER = { walletClient: {} } as never;
const STELLAR_SIGNER = { publicKey: "GABCD" } as never;
const FORWARD_RECIPIENT =
  "GCY3PLGZQZWVKQELW7GCHQVLVZGRMGI5R4HODX6QZM7ETJSPHBFVJPY2";

type Step = "check" | "burn" | "poll" | "mint";

/**
 * Fake chains and Iris that record each call and can abort the controller while a step
 * runs, which is how a caller's signal fires mid-transfer.
 */
function harness(abortDuring?: Step) {
  const controller = new AbortController();
  const calls: Step[] = [];
  const step = (name: Step) => {
    calls.push(name);
    if (name === abortDuring) {
      controller.abort();
    }
  };

  const arc: ChainAdapter = {
    chain: "arc",
    async burn() {
      step("burn");
      return { transactionHash: "arc-burn" };
    },
    async mint() {
      step("mint");
      return { transactionHash: "arc-mint" };
    },
  };
  const stellar: ChainAdapter = {
    chain: "stellar",
    async burn() {
      step("burn");
      return { transactionHash: "stellar-burn" };
    },
    async mint() {
      step("mint");
      return { transactionHash: "stellar-mint" };
    },
    async assertCanReceive() {
      step("check");
    },
  };
  const attested = {
    message: buildBurnMessage({ forwardRecipient: FORWARD_RECIPIENT }),
    attestation: "0xattestation",
    status: "complete" as const,
  };
  const deps: SettlementDependencies = {
    chains: { arc, stellar },
    attestations: {
      read: async () => attested,
      async poll(request: AttestationPollRequest) {
        step("poll");
        request.signal?.throwIfAborted();
        return attested;
      },
    },
    fees: { fastTransferFeeBps: async () => 0 },
  };
  return { deps, calls, controller, signal: controller.signal };
}

const params = (signal?: AbortSignal): TransferParams => ({
  from: "arc",
  to: "stellar",
  amount: "10",
  recipient: FORWARD_RECIPIENT,
  speed: "standard",
  signer: ARC_SIGNER,
  options: { destinationSigner: STELLAR_SIGNER, signal },
});

async function aborted(
  promise: Promise<unknown>,
): Promise<TransferAbortedError> {
  const error = await promise.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(error).toBeInstanceOf(TransferAbortedError);
  return error as TransferAbortedError;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("abortableSleep", () => {
  it("resolves after the delay when nothing aborts", async () => {
    await expect(abortableSleep(1, new AbortController().signal)).resolves.toBe(
      undefined,
    );
  });

  it("rejects with the signal's reason at once", async () => {
    const controller = new AbortController();
    const reason = new Error("stop");
    const sleeping = abortableSleep(60_000, controller.signal);
    controller.abort(reason);
    await expect(sleeping).rejects.toBe(reason);

    await expect(abortableSleep(60_000, controller.signal)).rejects.toBe(
      reason,
    );
  });
});

describe("kernel.transfer with a signal", () => {
  it("sends nothing when the signal has already fired", async () => {
    const { deps, calls, controller, signal } = harness();
    controller.abort();

    const error = await aborted(
      createSettlementKernel(deps).transfer(params(signal)),
    );

    expect(error).toMatchObject({ phase: "planned", burnTxHash: undefined });
    expect(calls).toEqual([]);
  });

  it("does not burn when the signal fires during the recipient check", async () => {
    const { deps, calls, signal } = harness("check");

    const error = await aborted(
      createSettlementKernel(deps).transfer(params(signal)),
    );

    expect(error.phase).toBe("planned");
    expect(error.burnTxHash).toBeUndefined();
    expect(calls).toEqual(["check"]);
  });

  it("lets a burn in flight finish, then stops with its hash", async () => {
    const { deps, calls, signal } = harness("burn");

    const error = await aborted(
      createSettlementKernel(deps).transfer(params(signal)),
    );

    expect(error).toMatchObject({ phase: "burned", burnTxHash: "arc-burn" });
    expect(calls).toEqual(["check", "burn"]);
  });

  it("stops polling with a TransferAbortedError, not a TransferError", async () => {
    const { deps, calls, signal } = harness("poll");

    const error = await aborted(
      createSettlementKernel(deps).transfer(params(signal)),
    );

    expect(error).not.toBeInstanceOf(TransferError);
    expect(error).toMatchObject({ phase: "attesting", burnTxHash: "arc-burn" });
    expect(error.cause).toBe(signal.reason);
    expect(calls).toEqual(["check", "burn", "poll"]);
  });

  it("reports an adapter's own error thrown after abort as TransferAbortedError", async () => {
    const { deps, calls, controller, signal } = harness();
    const adapterError = new Error("adapter stopped its own poll");
    deps.attestations.poll = async () => {
      calls.push("poll");
      controller.abort();
      throw adapterError;
    };

    const error = await aborted(
      createSettlementKernel(deps).transfer(params(signal)),
    );

    expect(error).not.toBeInstanceOf(TransferError);
    expect(error).toMatchObject({ phase: "attesting", burnTxHash: "arc-burn" });
    expect(error.cause).toBe(adapterError);
    expect(calls).toEqual(["check", "burn", "poll"]);
  });

  it("does not mint when the signal fires once the attestation is in", async () => {
    const { deps, calls, controller, signal } = harness();
    const poll = deps.attestations.poll;
    deps.attestations.poll = async (request) => {
      const attestation = await poll(request);
      controller.abort();
      return attestation;
    };

    const error = await aborted(
      createSettlementKernel(deps).transfer(params(signal)),
    );

    expect(error).toMatchObject({ phase: "attested", burnTxHash: "arc-burn" });
    expect(calls).not.toContain("mint");
  });

  it("lets a mint in flight finish", async () => {
    const { deps, calls, signal } = harness("mint");

    const result = await createSettlementKernel(deps).transfer(params(signal));

    expect(result.status).toBe("success");
    expect(calls).toEqual(["check", "burn", "poll", "mint"]);
  });

  it("prefers the run option's signal over options.signal", async () => {
    const { deps, calls, controller, signal } = harness();
    controller.abort();

    await expect(
      createSettlementKernel(deps).transfer(params(), { signal }),
    ).rejects.toBeInstanceOf(TransferAbortedError);
    expect(calls).toEqual([]);
  });
});

describe("kernel.completeMint with a signal", () => {
  const completeParams = (signal: AbortSignal) => ({
    from: "arc" as const,
    to: "stellar" as const,
    burnTxHash: "arc-burn",
    signer: STELLAR_SIGNER,
    options: { signal },
  });

  it("stops before polling and keeps the burn hash", async () => {
    const { deps, calls, controller, signal } = harness();
    controller.abort();

    const error = await aborted(
      createSettlementKernel(deps).completeMint(completeParams(signal)),
    );

    expect(error).toMatchObject({ phase: "burned", burnTxHash: "arc-burn" });
    expect(calls).toEqual([]);
  });

  it("stops before the mint when the signal fires during the recipient check", async () => {
    const { deps, calls, signal } = harness("check");

    const error = await aborted(
      createSettlementKernel(deps).completeMint(completeParams(signal)),
    );

    expect(error.phase).toBe("attested");
    expect(calls).toEqual(["poll", "check"]);
  });
});

describe("pollForAttestation with a signal", () => {
  it("returns within one poll interval of the abort", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        messages: [
          { status: "pending_confirmations", attestation: null, message: null },
        ],
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const pollInterval = 60_000;

    const polling = pollForAttestation({
      sourceDomain: 26,
      transactionHash: "0xburn",
      useSandbox: true,
      pollInterval,
      pollTimeout: 10 * pollInterval,
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    // Let the loop read the pending response and start waiting for the next poll.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const abortedAt = Date.now();
    controller.abort();

    await expect(polling).rejects.toBe(controller.signal.reason);
    expect(Date.now() - abortedAt).toBeLessThan(pollInterval);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("runtime.execute with a signal", () => {
  function runtimeFor(deps: SettlementDependencies) {
    const store = new MemoryTransferStore();
    const runtime = createSettlementRuntime(store, {
      kernel: createSettlementKernel(deps),
    });
    return { store, runtime };
  }

  it("removes the record and frees the key when stopped before the burn", async () => {
    const { deps, calls, signal } = harness("check");
    const { store, runtime } = runtimeFor(deps);

    await aborted(
      runtime.execute(params(signal), { idempotencyKey: "order-1", signal }),
    );
    expect(await store.get("order-1")).toBeUndefined();

    const { record } = await runtime.execute(params(), {
      idempotencyKey: "order-1",
    });
    expect(record.phase).toBe("minted");
    expect(calls.filter((call) => call === "burn")).toHaveLength(1);
  });

  it.each([
    ["burn", "burned"],
    ["poll", "burned"],
  ] as const)(
    "keeps the last confirmed phase and releases the lease when stopped during the %s",
    async (step, phase) => {
      const { deps, calls, signal } = harness(step);
      const { store, runtime } = runtimeFor(deps);

      const error = await aborted(
        runtime.execute(params(signal), { idempotencyKey: "order-2", signal }),
      );
      expect(error.burnTxHash).toBe("arc-burn");

      const record = await store.get("order-2");
      expect(record).toMatchObject({ phase, burnTxHash: "arc-burn" });
      expect(record?.error).toBeUndefined();
      const claim = await store.claim("order-2", "someone-else", 1_000);
      expect(claim.status).toBe("claimed");
      await store.release("order-2", "someone-else");

      const resumed = await runtime.execute(params(), {
        idempotencyKey: "order-2",
      });
      expect(resumed.record.phase).toBe("minted");
      expect(calls.filter((call) => call === "burn")).toHaveLength(1);
    },
  );

  it("keeps the attested phase when stopped before the mint", async () => {
    const { deps, controller, signal } = harness();
    const poll = deps.attestations.poll;
    deps.attestations.poll = async (request) => {
      const attestation = await poll(request);
      controller.abort();
      return attestation;
    };
    const { store, runtime } = runtimeFor(deps);

    await aborted(
      runtime.execute(params(signal), { idempotencyKey: "order-3", signal }),
    );

    expect(await store.get("order-3")).toMatchObject({
      phase: "attested",
      burnTxHash: "arc-burn",
    });
  });

  it("leaves a resumed transfer resumable when stopped again", async () => {
    const first = harness("poll");
    const { store, runtime } = runtimeFor(first.deps);
    await aborted(
      runtime.execute(params(first.signal), {
        idempotencyKey: "order-4",
        signal: first.signal,
      }),
    );

    const second = new AbortController();
    second.abort();
    const error = await aborted(
      runtime.execute(params(), {
        idempotencyKey: "order-4",
        signal: second.signal,
      }),
    );

    expect(error).toMatchObject({ phase: "burned", burnTxHash: "arc-burn" });
    const record = await store.get("order-4");
    expect(record?.phase).toBe("burned");
    expect(record?.error).toBeUndefined();
    expect((await store.claim("order-4", "someone-else", 1_000)).status).toBe(
      "claimed",
    );
  });
});

describe("runtime.reconcile with a signal", () => {
  it("writes nothing and releases the lease", async () => {
    const { deps, signal } = harness("poll");
    const store = new MemoryTransferStore();
    const runtime = createSettlementRuntime(store, {
      kernel: createSettlementKernel(deps),
    });
    await aborted(
      runtime.execute(params(signal), { idempotencyKey: "order-5", signal }),
    );

    const error = await aborted(
      runtime.reconcile({
        idempotencyKey: "order-5",
        evidence: { mintTxHash: "f".repeat(64) },
        signal,
      }),
    );

    expect(error.phase).toBe("burned");
    const record = await store.get("order-5");
    expect(record?.mintTxHash).toBeUndefined();
    expect((await store.claim("order-5", "someone-else", 1_000)).status).toBe(
      "claimed",
    );
  });
});
