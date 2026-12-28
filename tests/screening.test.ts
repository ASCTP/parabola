import { describe, expect, it } from "vitest";
import { ConformanceError } from "../src/conformance/chain-adapter.js";
import { assertScreeningProviderConforms } from "../src/conformance/screening.js";
import {
  approveTransfer,
  TransferAwaitingApprovalError,
} from "../src/execution/approvals.js";
import type { TransferRecord } from "../src/execution/contracts.js";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import {
  ScreeningDeniedError,
  type ScreeningOptions,
  ScreeningUnavailableError,
} from "../src/execution/screening.js";
import type { SettlementDependencies } from "../src/kernel/contracts.js";
import { createSettlementKernel } from "../src/kernel/kernel.js";
import { MemoryMetrics } from "../src/observability.js";
import {
  LocalListScreeningProvider,
  type ScreeningDecision,
  type ScreeningProvider,
  ScreeningProviderError,
  type ScreeningRequest,
} from "../src/providers/screening.js";
import { createSettlementRuntime } from "../src/runtime.js";
import type { TransferParams } from "../src/types.js";
import { transferWebhookEvent } from "../src/webhooks/transfer-event.js";
import { buildBurnMessage } from "./helpers/cctp-message.js";

const RECIPIENT = "GCY3PLGZQZWVKQELW7GCHQVLVZGRMGI5R4HODX6QZM7ETJSPHBFVJPY2";
const OTHER = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const SOURCE = `0x${"a".repeat(40)}`;
const CANARY = "CANARY-6f1c-do-not-leak";

/** The real kernel over chain adapters that record every call. */
function recordingDeps() {
  const calls: string[] = [];
  const message = buildBurnMessage({ forwardRecipient: RECIPIENT });
  const record = (name: string, hash: string) => async () => {
    calls.push(name);
    return { transactionHash: hash };
  };
  const deps: SettlementDependencies = {
    chains: {
      arc: {
        chain: "arc",
        burn: record("arc.burn", `0x${"b".repeat(64)}`),
        mint: record("arc.mint", "mint"),
      },
      stellar: {
        chain: "stellar",
        burn: record("stellar.burn", "burn"),
        mint: record("stellar.mint", "mint"),
        async assertCanReceive() {
          calls.push("stellar.check");
        },
      },
    },
    attestations: {
      read: async () => ({ message, attestation: "0xa", status: "complete" }),
      poll: async () => ({ message, attestation: "0xa", status: "complete" }),
    },
    fees: {
      fastTransferFeeBps: async () => {
        calls.push("fees");
        return 0;
      },
    },
  };
  return { deps, calls };
}

const params = (recipient = RECIPIENT): TransferParams => ({
  from: "arc",
  to: "stellar",
  amount: "1000",
  recipient,
  speed: "standard",
  metadata: { note: CANARY },
  signer: {
    walletClient: { account: SOURCE, privateKey: CANARY },
  } as never,
});

/** A provider that answers from a script and records what it was sent. */
function scripted(
  answer: (request: ScreeningRequest) => Promise<ScreeningDecision>,
) {
  const requests: ScreeningRequest[] = [];
  const provider: ScreeningProvider = {
    name: "scripted",
    async screen(request) {
      requests.push(request);
      return answer(request);
    },
  };
  return { provider, requests };
}

const decision = (
  kind: ScreeningDecision["decision"],
  extra: Partial<ScreeningDecision> = {},
): ScreeningDecision => ({
  decision: kind,
  reference: `ref-${Math.random()}`,
  reason: `scripted ${kind}`,
  ...extra,
});

function setup(screening: ScreeningOptions) {
  const { deps, calls } = recordingDeps();
  const store = new MemoryTransferStore();
  const metrics = new MemoryMetrics();
  const runtime = createSettlementRuntime(store, {
    kernel: createSettlementKernel(deps),
    screening,
    metrics,
  });
  const execute = (
    key = "t-1",
    extra: Parameters<typeof runtime.execute>[1] extends infer O
      ? Partial<O>
      : never = {},
  ) =>
    runtime.execute(params(), {
      idempotencyKey: key,
      requestedBy: "alice",
      ...extra,
    });
  const counter = (name: string) =>
    metrics
      .snapshot()
      .filter((sample) => sample.name === name)
      .map((sample) => sample.labels);
  return { store, calls, execute, counter };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (err: unknown) => err,
  );
}

describe("screening before the burn", () => {
  it("allows a transfer and stores the decision", async () => {
    const { provider } = scripted(async () =>
      decision("allow", { reference: "ref-allow" }),
    );
    const { calls, execute, counter } = setup({ provider });

    const { record } = await execute();

    expect(calls).toContain("arc.burn");
    expect(record.screening).toMatchObject({
      provider: "scripted",
      decision: "allow",
      reference: "ref-allow",
    });
    expect(counter("parabola_screening_decisions_total")).toEqual([
      { provider: "scripted", decision: "allow" },
    ]);
  });

  it("denies before any chain call and fails the record", async () => {
    const { provider } = scripted(async () => decision("deny"));
    const { store, calls, execute } = setup({ provider });

    const error = await rejection(execute());

    expect(error).toBeInstanceOf(ScreeningDeniedError);
    expect(calls).toEqual([]);
    const stored = (await store.get("t-1")) as TransferRecord;
    expect(stored).toMatchObject({
      phase: "failed",
      screening: { decision: "deny", reason: "scripted deny" },
    });
    expect(transferWebhookEvent(stored)).toMatchObject({
      type: "transfer.failed",
      data: { screening: { decision: "deny" } },
    });
  });

  it("keeps the runtime screening when a call passes an explicit undefined screening", async () => {
    const { provider } = scripted(async () => decision("deny"));
    const { store, calls, execute } = setup({ provider });

    const error = await rejection(execute("t-1", { screening: undefined }));

    expect(error).toBeInstanceOf(ScreeningDeniedError);
    expect(calls).toEqual([]);
    expect(await store.get("t-1")).toMatchObject({
      phase: "failed",
      screening: { decision: "deny" },
    });
  });

  it("holds a review for an approver and then burns without screening again", async () => {
    const { provider, requests } = scripted(async () => decision("review"));
    const { store, calls, execute } = setup({ provider, reviewApprovals: 1 });

    expect(await rejection(execute())).toBeInstanceOf(
      TransferAwaitingApprovalError,
    );
    const held = (await store.get("t-1")) as TransferRecord;
    expect(held).toMatchObject({
      phase: "awaiting_approval",
      screening: { decision: "review" },
      approval: { required: 1, requestedBy: "alice" },
    });
    expect(transferWebhookEvent(held).type).toBe("transfer.approval_requested");
    expect(calls).toEqual([]);

    await approveTransfer(store, "t-1", { approver: "compliance" });
    await execute();

    expect(calls).toContain("arc.burn");
    expect(requests).toHaveLength(1);
  });

  it("screens after an approval hold, so the decision is fresh at the burn", async () => {
    const { provider, requests } = scripted(async () => decision("deny"));
    const { store, calls, execute } = setup({ provider });

    await rejection(execute("t-1", { approval: { required: 1 } }));
    expect(requests).toHaveLength(0);

    await approveTransfer(store, "t-1", { approver: "bob" });
    expect(
      await rejection(execute("t-1", { approval: { required: 1 } })),
    ).toBeInstanceOf(ScreeningDeniedError);
    expect(requests).toHaveLength(1);
    expect(calls).toEqual([]);
  });

  it("screens again when the stored decision has expired", async () => {
    let answer: ScreeningDecision["decision"] = "review";
    const { provider, requests } = scripted(async () =>
      decision(answer, { expiresAt: Date.now() + 60_000 }),
    );
    const { store, calls, execute } = setup({ provider });

    await rejection(execute());
    await approveTransfer(store, "t-1", { approver: "compliance" });
    const record = (await store.get("t-1")) as TransferRecord;
    record.screening = {
      ...(record.screening as NonNullable<TransferRecord["screening"]>),
      expiresAt: Date.now() - 1,
    };
    await store.put(record);

    answer = "allow";
    await execute();
    expect(requests).toHaveLength(2);
    expect(calls).toContain("arc.burn");
  });

  it("fails closed by default and frees the key", async () => {
    let healthy = false;
    const { provider } = scripted(async () => {
      if (!healthy) {
        throw new ScreeningProviderError("scripted", "503 from upstream");
      }
      return decision("allow");
    });
    const { store, calls, execute, counter } = setup({ provider });

    const error = await rejection(execute());
    expect(error).toBeInstanceOf(ScreeningUnavailableError);
    expect((error as Error).cause).toBeInstanceOf(ScreeningProviderError);
    expect(calls).toEqual([]);
    expect(await store.get("t-1")).toBeUndefined();
    expect(counter("parabola_screening_failures_total")).toEqual([
      { provider: "scripted", outcome: "failed_closed" },
    ]);

    healthy = true;
    await execute();
    expect(calls).toContain("arc.burn");
  });

  it("fails closed on a timeout and aborts the provider call", async () => {
    let aborted = false;
    const provider: ScreeningProvider = {
      name: "slow",
      screen: (_request, options) =>
        new Promise(() => {
          options?.signal?.addEventListener("abort", () => {
            aborted = true;
          });
        }),
    };
    const { calls, execute } = setup({ provider, timeoutMs: 20 });

    const error = await rejection(execute());

    expect(error).toBeInstanceOf(ScreeningUnavailableError);
    expect(((error as Error).cause as Error).message).toContain("timed out");
    expect(aborted).toBe(true);
    expect(calls).toEqual([]);
  });

  it("fails open only when asked, and marks the record", async () => {
    const { provider } = scripted(async () => {
      throw new Error("connection refused");
    });
    const { calls, execute, counter } = setup({ provider, failOpen: true });

    const { record } = await execute();

    expect(calls).toContain("arc.burn");
    expect(record.screening).toMatchObject({
      decision: "allow",
      failedOpen: true,
    });
    expect(counter("parabola_screening_failures_total")).toEqual([
      { provider: "scripted", outcome: "failed_open" },
    ]);
  });

  it("sends the provider only the route, amount and addresses", async () => {
    const { provider, requests } = scripted(async () => decision("allow"));
    const { execute } = setup({ provider });

    await execute();

    expect(requests).toHaveLength(1);
    expect(Object.keys(requests[0] as object).sort()).toEqual([
      "amount",
      "from",
      "idempotencyKey",
      "network",
      "recipient",
      "sourceAddress",
      "to",
    ]);
    expect(JSON.stringify(requests)).not.toContain(CANARY);
  });
});

describe("LocalListScreeningProvider", () => {
  const request = (overrides: Partial<ScreeningRequest> = {}) => ({
    idempotencyKey: "k",
    from: "arc" as const,
    to: "stellar" as const,
    network: "mainnet" as const,
    amount: "1",
    recipient: RECIPIENT,
    sourceAddress: SOURCE,
    ...overrides,
  });

  it("denies before review, and matches EVM sources without case", async () => {
    const provider = new LocalListScreeningProvider({
      deny: [SOURCE.toUpperCase().replace("0X", "0x")],
      review: [RECIPIENT],
    });
    expect(await provider.screen(request())).toMatchObject({
      decision: "deny",
      reason: `source ${SOURCE} is on the deny list`,
    });
  });

  it("reviews listed parties and recipients outside the allowed list", async () => {
    const provider = new LocalListScreeningProvider({
      review: [OTHER],
      allowedRecipients: [RECIPIENT],
    });
    expect(
      (await provider.screen(request({ recipient: OTHER }))).decision,
    ).toBe("review");
    expect((await provider.screen(request())).decision).toBe("allow");
    const strict = new LocalListScreeningProvider({
      allowedRecipients: [OTHER],
    });
    expect((await strict.screen(request())).decision).toBe("review");
  });

  it("sets an expiry on allow and review but not on deny", async () => {
    const provider = new LocalListScreeningProvider({
      deny: [OTHER],
      ttlMs: 1_000,
      now: () => 5_000,
    });
    expect((await provider.screen(request())).expiresAt).toBe(6_000);
    expect(
      (await provider.screen(request({ recipient: OTHER }))).expiresAt,
    ).toBeUndefined();
  });
});

describe("assertScreeningProviderConforms", () => {
  const allowed: ScreeningRequest = {
    idempotencyKey: "allowed",
    from: "arc",
    to: "stellar",
    network: "testnet",
    amount: "1",
    recipient: RECIPIENT,
  };
  const denied = { ...allowed, idempotencyKey: "denied", recipient: OTHER };
  const review = {
    ...allowed,
    idempotencyKey: "review",
    sourceAddress: SOURCE,
  };

  it("passes for the reference implementation", async () => {
    await expect(
      assertScreeningProviderConforms(
        new LocalListScreeningProvider({
          deny: [OTHER],
          review: [SOURCE],
          ttlMs: 60_000,
        }),
        { allowed, denied, review },
      ),
    ).resolves.toBeUndefined();
  });

  const reference = new LocalListScreeningProvider({ deny: [OTHER] });
  const broken = (
    screen: ScreeningProvider["screen"],
    name = "broken",
  ): ScreeningProvider => ({ name, screen });

  it.each([
    ["name", broken(reference.screen.bind(reference), "")],
    [
      "allow",
      broken(
        async () =>
          ({ decision: "maybe", reference: "r", reason: "x" }) as never,
      ),
    ],
    [
      "allow",
      broken(async () => ({ decision: "allow", reference: "", reason: "x" })),
    ],
    [
      "allow",
      broken(async () => ({
        decision: "allow",
        reference: `r-${Math.random()}`,
        reason: "x",
        expiresAt: 1,
      })),
    ],
    [
      "deny",
      broken(async () => ({
        decision: "allow",
        reference: `r-${Math.random()}`,
        reason: "x",
      })),
    ],
    [
      "reference",
      broken(async (request) => ({
        decision: request.recipient === OTHER ? "deny" : "allow",
        reference: "always-the-same",
        reason: "x",
      })),
    ],
  ])("fails the %s check", async (check, provider) => {
    const error = await rejection(
      assertScreeningProviderConforms(provider, { allowed, denied }),
    );
    expect(error).toBeInstanceOf(ConformanceError);
    expect((error as ConformanceError).check).toBe(check);
  });

  it("fails a provider that modifies the request", async () => {
    const mutating = broken(async (request) => {
      (request as { amount: string }).amount = "0";
      return reference.screen(request);
    });
    const error = await rejection(
      assertScreeningProviderConforms(mutating, { allowed, denied }),
    );
    expect(error).toMatchObject({
      check: "allow",
      message: "allow: screen() must not modify the request",
    });
    expect(allowed.amount).toBe("1");
  });
});
