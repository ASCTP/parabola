import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CLI_EXIT_CODES, type CliIo, main } from "../src/cli.js";
import type { TransferRecord } from "../src/execution/contracts.js";
import { PolicyDeniedError } from "../src/execution/errors.js";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import {
  evaluateTransferPolicy,
  InvalidTransferPolicyError,
  loadTransferPolicyFile,
  type PolicyTransfer,
  parseTransferPolicy,
  startOfDayIn,
  storeUsage,
  type TransferPolicy,
  withPolicyLock,
} from "../src/execution/policy.js";
import type {
  SettlementDependencies,
  SettlementKernel,
} from "../src/kernel/contracts.js";
import { createSettlementKernel } from "../src/kernel/kernel.js";
import { MemoryMetrics } from "../src/observability.js";
import { createSettlementRuntime } from "../src/runtime.js";
import type { SimulateTransferReport, TransferParams } from "../src/types.js";
import { transferWebhookEvent } from "../src/webhooks/transfer-event.js";
import { buildBurnMessage } from "./helpers/cctp-message.js";

const RECIPIENT = "GCY3PLGZQZWVKQELW7GCHQVLVZGRMGI5R4HODX6QZM7ETJSPHBFVJPY2";
const SOURCE = "0xAbCdEf0000000000000000000000000000000001";
const HOUR = 60 * 60_000;

const transfer = (overrides: Partial<PolicyTransfer> = {}): PolicyTransfer => ({
  from: "arc",
  to: "stellar",
  network: "mainnet",
  amount: "10",
  recipient: RECIPIENT,
  sourceAddress: SOURCE,
  ...overrides,
});

const policy = (...rules: TransferPolicy["rules"]): TransferPolicy => ({
  id: "treasury",
  rules,
});

/** A decision that let the transfer through the policy with id `treasury`. */
const ALLOWED: Partial<TransferRecord> = {
  policyDecision: {
    policyId: "treasury",
    allowed: true,
    reason: "allowed",
    evaluatedAt: 1,
  },
};

function record(
  key: string,
  amount: string,
  phase: TransferRecord["phase"],
  createdAt: number,
  extra: Partial<TransferRecord> = {},
): TransferRecord {
  return {
    idempotencyKey: key,
    phase,
    from: "arc",
    to: "stellar",
    network: "mainnet",
    amount,
    recipient: RECIPIENT,
    sourceAddress: SOURCE,
    createdAt,
    updatedAt: createdAt,
    ...extra,
  };
}

describe("evaluateTransferPolicy rules", () => {
  it("allows a transfer no rule denies", async () => {
    const decision = await evaluateTransferPolicy(policy(), transfer(), {
      now: 5,
    });
    expect(decision).toEqual({
      policyId: "treasury",
      allowed: true,
      reason: "no rule denied the transfer",
      evaluatedAt: 5,
    });
  });

  it("allows exactly the maximum amount and denies one unit more", async () => {
    const rules = policy({ id: "max", type: "max_amount", maxAmount: "100" });
    expect(
      (await evaluateTransferPolicy(rules, transfer({ amount: "100" })))
        .allowed,
    ).toBe(true);
    expect(
      await evaluateTransferPolicy(rules, transfer({ amount: "100.000001" })),
    ).toMatchObject({ allowed: false, ruleId: "max", ruleType: "max_amount" });
  });

  it("matches EVM addresses without case and Stellar addresses exactly", async () => {
    const sources = policy({
      id: "sources",
      type: "source_allowlist",
      sources: [SOURCE.toLowerCase()],
    });
    expect((await evaluateTransferPolicy(sources, transfer())).allowed).toBe(
      true,
    );
    expect(
      (
        await evaluateTransferPolicy(
          sources,
          transfer({ sourceAddress: undefined }),
        )
      ).allowed,
    ).toBe(false);

    const recipients = policy({
      id: "recipients",
      type: "recipient_allowlist",
      recipients: [RECIPIENT],
    });
    expect((await evaluateTransferPolicy(recipients, transfer())).allowed).toBe(
      true,
    );
    expect(
      (
        await evaluateTransferPolicy(
          recipients,
          transfer({ recipient: RECIPIENT.toLowerCase() }),
        )
      ).allowed,
    ).toBe(false);
  });

  it("allows only listed routes, optionally per network", async () => {
    const routes = policy({
      id: "routes",
      type: "route_allowlist",
      routes: [{ from: "arc", to: "stellar", network: "testnet" }],
    });
    expect(
      (await evaluateTransferPolicy(routes, transfer({ network: "testnet" })))
        .allowed,
    ).toBe(true);
    expect(await evaluateTransferPolicy(routes, transfer())).toMatchObject({
      allowed: false,
      ruleId: "routes",
    });
    expect(
      (
        await evaluateTransferPolicy(
          routes,
          transfer({ from: "stellar", to: "arc", network: "testnet" }),
        )
      ).allowed,
    ).toBe(false);
  });

  it("reports the first rule that denies, in order", async () => {
    const decision = await evaluateTransferPolicy(
      policy(
        { id: "first", type: "max_amount", maxAmount: "1" },
        { id: "second", type: "recipient_allowlist", recipients: ["G..."] },
      ),
      transfer(),
    );
    expect(decision.ruleId).toBe("first");
  });

  it("adds the transfer to the window's usage for a rolling limit", async () => {
    const limit = policy({
      id: "cap",
      type: "rolling_limit",
      maxAmount: "50",
      window: { kind: "rolling", durationMs: HOUR },
    });
    const starts: number[] = [];
    const used = (amount: bigint) => ({
      now: 10 * HOUR,
      usage: async (_rule: unknown, start: number) => {
        starts.push(start);
        return amount;
      },
    });
    const units = 10n ** 18n;
    expect(
      (await evaluateTransferPolicy(limit, transfer(), used(40n * units)))
        .allowed,
    ).toBe(true);
    expect(
      await evaluateTransferPolicy(limit, transfer(), used(40n * units + 1n)),
    ).toMatchObject({ allowed: false, ruleId: "cap" });
    expect(starts).toEqual([9 * HOUR, 9 * HOUR]);
  });
});

describe("calendar day windows", () => {
  it.each([
    ["UTC", "2026-06-15T13:00:00Z", "2026-06-15T00:00:00Z"],
    ["America/New_York", "2026-06-15T03:00:00Z", "2026-06-14T04:00:00Z"],
    ["America/New_York", "2026-06-15T05:00:00Z", "2026-06-15T04:00:00Z"],
    ["Asia/Tokyo", "2026-06-15T13:00:00Z", "2026-06-14T15:00:00Z"],
    ["Asia/Kolkata", "2026-06-15T20:00:00Z", "2026-06-15T18:30:00Z"],
    // New York moves to daylight time at 2am on 8 March 2026: midnight was still EST.
    ["America/New_York", "2026-03-08T15:00:00Z", "2026-03-08T05:00:00Z"],
    // And back on 1 November: midnight was still EDT.
    ["America/New_York", "2026-11-01T15:00:00Z", "2026-11-01T04:00:00Z"],
  ])("starts the day in %s for %s at %s", (timeZone, at, start) => {
    expect(new Date(startOfDayIn(Date.parse(at), timeZone)).toISOString()).toBe(
      new Date(start).toISOString(),
    );
  });
});

describe("storeUsage", () => {
  it("counts only transfers that got past the policy, in the window", async () => {
    const store = new MemoryTransferStore();
    await store.create(record("old", "100", "minted", 1, ALLOWED));
    await store.create(record("minted", "10", "minted", 100, ALLOWED));
    await store.create(record("burning", "5", "burning", 100, ALLOWED));
    await store.create(
      record("recoverable", "2.5", "recoverable", 100, ALLOWED),
    );
    await store.create(record("failed", "1000", "failed", 100, ALLOWED));
    await store.create(record("planned", "1000", "planned", 100, ALLOWED));
    await store.create(record("self", "7", "burning", 100, ALLOWED));

    const usage = storeUsage(store, "treasury", "self");
    const rule = {
      id: "cap",
      type: "rolling_limit" as const,
      maxAmount: "1",
      window: { kind: "rolling" as const, durationMs: 1 },
    };
    expect(await usage(rule, 50, transfer())).toBe(175n * 10n ** 17n);
  });

  it("ignores transfers under another policy, with no policy, or denied by this one", async () => {
    const store = new MemoryTransferStore();
    await store.create(record("ours", "10", "minted", 100, ALLOWED));
    await store.create(
      record("other", "20", "minted", 100, {
        policyDecision: {
          policyId: "payroll",
          allowed: true,
          reason: "allowed",
          evaluatedAt: 1,
        },
      }),
    );
    await store.create(record("none", "30", "minted", 100));
    await store.create(
      record("denied", "40", "failed", 100, {
        policyDecision: {
          policyId: "treasury",
          allowed: false,
          ruleId: "max",
          ruleType: "max_amount",
          reason: "over the cap",
          evaluatedAt: 1,
        },
      }),
    );
    const rule = {
      id: "cap",
      type: "rolling_limit" as const,
      maxAmount: "1",
      window: { kind: "rolling" as const, durationMs: 1 },
    };
    expect(await storeUsage(store, "treasury")(rule, 0, transfer())).toBe(
      10n * 10n ** 18n,
    );
  });

  it("scopes the total to one recipient or source when asked", async () => {
    const store = new MemoryTransferStore();
    await store.create(record("a", "10", "minted", 100, ALLOWED));
    await store.create(
      record("b", "20", "minted", 100, {
        ...ALLOWED,
        recipient: "GOTHER",
        sourceAddress: "0x2",
      }),
    );
    const rule = (per: "recipient" | "source" | "policy") => ({
      id: "cap",
      type: "rolling_limit" as const,
      maxAmount: "1",
      window: { kind: "rolling" as const, durationMs: 1 },
      per,
    });
    const usage = storeUsage(store, "treasury");
    const units = 10n ** 18n;
    expect(await usage(rule("policy"), 0, transfer())).toBe(30n * units);
    expect(await usage(rule("recipient"), 0, transfer())).toBe(10n * units);
    expect(
      await usage(rule("source"), 0, transfer({ sourceAddress: "0x2" })),
    ).toBe(20n * units);
  });

  it("reads past one page of results", async () => {
    const store = new MemoryTransferStore();
    for (let index = 0; index < 450; index += 1) {
      await store.create(
        record(`t-${index}`, "1", "minted", 100 + index, ALLOWED),
      );
    }
    const rule = {
      id: "cap",
      type: "rolling_limit" as const,
      maxAmount: "1",
      window: { kind: "rolling" as const, durationMs: 1 },
    };
    expect(await storeUsage(store, "treasury")(rule, 0, transfer())).toBe(
      450n * 10n ** 18n,
    );
  });
});

describe("parseTransferPolicy", () => {
  it("accepts every rule type", () => {
    const value = {
      id: "treasury",
      rules: [
        { id: "max", type: "max_amount", maxAmount: "1000" },
        { id: "to", type: "recipient_allowlist", recipients: [RECIPIENT] },
        { id: "from", type: "source_allowlist", sources: [SOURCE] },
        {
          id: "routes",
          type: "route_allowlist",
          routes: [{ from: "arc", to: "stellar", network: "mainnet" }],
        },
        {
          id: "daily",
          type: "rolling_limit",
          maxAmount: "5000",
          window: { kind: "calendar_day", timeZone: "Africa/Lagos" },
          per: "source",
        },
        {
          id: "hourly",
          type: "rolling_limit",
          maxAmount: "500",
          window: { kind: "rolling", durationMs: HOUR },
        },
      ],
    };
    expect(parseTransferPolicy(value)).toEqual(value);
  });

  it.each([
    [null, "$"],
    [{ id: "p" }, "$.rules"],
    [{ id: "p", rules: [{ id: "a", type: "nope" }] }, "$.rules[0].type"],
    [
      { id: "p", rules: [{ id: "a", type: "max_amount", maxAmount: "1e3" }] },
      "$.rules[0].maxAmount",
    ],
    [
      {
        id: "p",
        rules: [
          {
            id: "a",
            type: "rolling_limit",
            maxAmount: "1",
            window: { kind: "calendar_day", timeZone: "Mars/Olympus" },
          },
        ],
      },
      "$.rules[0].window.timeZone",
    ],
    [
      {
        id: "p",
        rules: [
          {
            id: "a",
            type: "rolling_limit",
            maxAmount: "1",
            window: { kind: "rolling", durationMs: 0 },
          },
        ],
      },
      "$.rules[0].window.durationMs",
    ],
    [
      {
        id: "p",
        rules: [
          {
            id: "a",
            type: "route_allowlist",
            routes: [{ from: "x", to: "arc" }],
          },
        ],
      },
      "$.rules[0].routes[0].from",
    ],
    [
      {
        id: "p",
        rules: [
          { id: "a", type: "max_amount", maxAmount: "1" },
          { id: "a", type: "max_amount", maxAmount: "2" },
        ],
      },
      "$.rules[1].id",
    ],
  ])("rejects %j at %s", (value, path) => {
    expect(() => parseTransferPolicy(value)).toThrow(
      InvalidTransferPolicyError,
    );
    try {
      parseTransferPolicy(value);
    } catch (error) {
      expect((error as InvalidTransferPolicyError).path).toBe(path);
    }
  });
});

/** The real kernel over chain adapters that record every call. */
function recordingDeps() {
  const calls: string[] = [];
  const message = buildBurnMessage({ forwardRecipient: RECIPIENT });
  const deps: SettlementDependencies = {
    chains: {
      arc: {
        chain: "arc",
        async burn() {
          calls.push("arc.burn");
          // Yield so concurrent executions interleave here.
          await new Promise((resolve) => setTimeout(resolve, 5));
          return { transactionHash: `0x${"b".repeat(64)}` };
        },
        async mint() {
          calls.push("arc.mint");
          return { transactionHash: "mint" };
        },
      },
      stellar: {
        chain: "stellar",
        async burn() {
          calls.push("stellar.burn");
          return { transactionHash: "burn" };
        },
        async mint() {
          calls.push("stellar.mint");
          return { transactionHash: "mint" };
        },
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

const params = (amount: string): TransferParams => ({
  from: "arc",
  to: "stellar",
  amount,
  recipient: RECIPIENT,
  speed: "standard",
  signer: { walletClient: { account: SOURCE } } as never,
});

describe("executing under a policy", () => {
  it("denies before any chain call and records the decision", async () => {
    const { deps, calls } = recordingDeps();
    const store = new MemoryTransferStore();
    const metrics = new MemoryMetrics();
    const runtime = createSettlementRuntime(store, {
      kernel: createSettlementKernel(deps),
      policy: policy({ id: "max", type: "max_amount", maxAmount: "5" }),
      metrics,
    });

    const error = await runtime
      .execute(params("10"), { idempotencyKey: "big" })
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(PolicyDeniedError);
    expect((error as PolicyDeniedError).decision.ruleId).toBe("max");
    expect(calls).toEqual([]);
    const stored = await store.get("big");
    expect(stored).toMatchObject({
      phase: "failed",
      policyDecision: { allowed: false, ruleId: "max", ruleType: "max_amount" },
    });
    expect(stored?.burnTxHash).toBeUndefined();
    expect(transferWebhookEvent(stored as TransferRecord)).toMatchObject({
      type: "transfer.failed",
      data: { policyDecision: { allowed: false, ruleId: "max" } },
    });
    expect(
      metrics
        .snapshot()
        .find((sample) => sample.name === "parabola_policy_decisions_total")
        ?.labels,
    ).toEqual({ policy: "treasury", decision: "denied", rule: "max" });
  });

  it("records the allowing decision and runs the transfer", async () => {
    const { deps, calls } = recordingDeps();
    const store = new MemoryTransferStore();
    const runtime = createSettlementRuntime(store, {
      kernel: createSettlementKernel(deps),
      policy: policy({ id: "max", type: "max_amount", maxAmount: "50" }),
    });

    await runtime.execute(params("10"), { idempotencyKey: "ok" });

    expect(calls).toContain("arc.burn");
    expect((await store.get("ok"))?.policyDecision).toMatchObject({
      allowed: true,
      policyId: "treasury",
    });
  });

  it("enforces the runtime policy when execute passes policy as undefined", async () => {
    const { deps, calls } = recordingDeps();
    const store = new MemoryTransferStore();
    const runtime = createSettlementRuntime(store, {
      kernel: createSettlementKernel(deps),
      policy: policy({ id: "max", type: "max_amount", maxAmount: "5" }),
    });

    const error = await runtime
      .execute(params("10"), {
        idempotencyKey: "undefined-policy",
        policy: undefined,
      })
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(PolicyDeniedError);
    expect((error as PolicyDeniedError).decision.ruleId).toBe("max");
    expect(calls).toEqual([]);
  });

  it("lets a per-call policy override the runtime's", async () => {
    const { deps, calls } = recordingDeps();
    const runtime = createSettlementRuntime(new MemoryTransferStore(), {
      kernel: createSettlementKernel(deps),
      policy: policy({ id: "max", type: "max_amount", maxAmount: "5" }),
    });
    await runtime.execute(params("10"), {
      idempotencyKey: "override",
      policy: policy(),
    });
    expect(calls).toContain("arc.burn");
  });

  it("never lets concurrent transfers jointly pass a rolling limit", async () => {
    const { deps, calls } = recordingDeps();
    const store = new MemoryTransferStore();
    const runtime = createSettlementRuntime(store, {
      kernel: createSettlementKernel(deps),
      policy: policy({
        id: "cap",
        type: "rolling_limit",
        maxAmount: "100",
        window: { kind: "rolling", durationMs: HOUR },
      }),
    });

    const outcomes = await Promise.allSettled(
      Array.from({ length: 8 }, (_, index) =>
        runtime.execute(params("30"), { idempotencyKey: `race-${index}` }),
      ),
    );

    expect(
      outcomes.filter((outcome) => outcome.status === "fulfilled"),
    ).toHaveLength(3);
    const denied = outcomes.filter((outcome) => outcome.status === "rejected");
    expect(denied).toHaveLength(5);
    for (const outcome of denied) {
      expect((outcome as PromiseRejectedResult).reason).toBeInstanceOf(
        PolicyDeniedError,
      );
    }
    expect(calls.filter((call) => call === "arc.burn")).toHaveLength(3);
  });

  it("frees the key when the policy cannot be loaded", async () => {
    const { deps } = recordingDeps();
    const store = new MemoryTransferStore();
    const runtime = createSettlementRuntime(store, {
      kernel: createSettlementKernel(deps),
    });

    await expect(
      runtime.execute(params("10"), {
        idempotencyKey: "retry-me",
        policy: async () => {
          throw new Error("policy store unavailable");
        },
      }),
    ).rejects.toThrow("policy store unavailable");
    expect(await store.get("retry-me")).toBeUndefined();

    const { record: done } = await runtime.execute(params("10"), {
      idempotencyKey: "retry-me",
      policy: async () => policy(),
    });
    expect(done.phase).not.toBe("failed");
  });

  it("times out instead of waiting forever on a held policy lock", async () => {
    const store = new MemoryTransferStore();
    const limited = policy({
      id: "cap",
      type: "rolling_limit",
      maxAmount: "1",
      window: { kind: "rolling", durationMs: 1 },
    });
    await store.claim("parabola-policy-lock:treasury", "someone", 60_000);
    await expect(
      withPolicyLock(store, limited, async () => "ran", 50),
    ).rejects.toThrow("Timed out waiting for the lock on policy treasury");
  });
});

describe("dry evaluation", () => {
  const report: SimulateTransferReport = {
    ok: true,
    from: "arc",
    to: "stellar",
    network: "mainnet",
    amount: "10",
    recipient: RECIPIENT,
    transferMode: "standard",
    fee: "0",
    minFinalityThreshold: 2000,
    approvalNeeded: false,
    singleCallCompletion: false,
    checks: [],
  };
  const kernel = {
    simulateTransfer: async () => report,
  } as unknown as SettlementKernel;

  it("adds the policy decision to simulateTransfer", async () => {
    const runtime = createSettlementRuntime(new MemoryTransferStore(), {
      kernel,
      policy: policy({ id: "max", type: "max_amount", maxAmount: "5" }),
    });
    const result = await runtime.simulateTransfer({
      from: "arc",
      to: "stellar",
      amount: "10",
      recipient: RECIPIENT,
      speed: "standard",
    });
    expect(result.ok).toBe(false);
    expect(result.checks.at(-1)).toEqual({
      name: "policy",
      status: "fail",
      reason: "rule max: amount 10 exceeds the maximum of 5",
    });
  });

  it("leaves the report alone without a policy", async () => {
    const runtime = createSettlementRuntime(new MemoryTransferStore(), {
      kernel,
    });
    expect(
      await runtime.simulateTransfer({
        from: "arc",
        to: "stellar",
        amount: "10",
        recipient: RECIPIENT,
        speed: "standard",
      }),
    ).toBe(report);
  });
});

describe("parabola policy check", () => {
  let directory: string;
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  async function run(argv: string[]) {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io = {
      stdout: { write: (chunk: string) => stdout.push(String(chunk)) > 0 },
      stderr: { write: (chunk: string) => stderr.push(String(chunk)) > 0 },
    } as CliIo;
    const code = await main([...argv, "--structured-exit-codes"], io);
    return { code, stdout: stdout.join(""), stderr: stderr.join("") };
  }

  async function setup(policyJson: unknown) {
    directory = await mkdtemp(join(tmpdir(), "parabola-policy-"));
    const file = join(directory, "policy.json");
    await writeFile(file, JSON.stringify(policyJson));
    return [
      "policy",
      "check",
      "--policy",
      file,
      "--store-dir",
      join(directory, "transfers"),
      "--from",
      "arc",
      "--to",
      "stellar",
      "--recipient",
      RECIPIENT,
    ];
  }

  it("exits 0 when allowed and 4 when denied", async () => {
    const args = await setup({
      id: "treasury",
      rules: [{ id: "max", type: "max_amount", maxAmount: "100" }],
    });

    const allowed = await run([...args, "--amount", "100"]);
    expect(allowed.code).toBe(CLI_EXIT_CODES.OK);
    expect(allowed.stdout).toContain("allowed by policy treasury");

    const denied = await run([...args, "--amount", "101", "--json"]);
    expect(denied.code).toBe(CLI_EXIT_CODES.CONFLICT);
    expect(JSON.parse(denied.stdout)).toMatchObject({
      allowed: false,
      ruleId: "max",
    });
  });

  it("evaluates a calendar day as of --at", async () => {
    const args = await setup({
      id: "treasury",
      rules: [
        {
          id: "daily",
          type: "rolling_limit",
          maxAmount: "1",
          window: { kind: "calendar_day", timeZone: "Africa/Lagos" },
        },
      ],
    });
    const result = await run([
      ...args,
      "--amount",
      "1",
      "--at",
      "2026-06-15T12:00:00Z",
      "--json",
    ]);
    expect(result.code).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(result.stdout).evaluatedAt).toBe(
      Date.parse("2026-06-15T12:00:00Z"),
    );
  });

  it("loads a policy file and reports a file that is not JSON", async () => {
    const args = await setup({ id: "file", rules: [] });
    const file = args[3] as string;
    expect(await loadTransferPolicyFile(file)).toEqual({
      id: "file",
      rules: [],
    });
    await writeFile(file, "{ not json");
    await expect(loadTransferPolicyFile(file)).rejects.toMatchObject({
      name: "InvalidTransferPolicyError",
      path: "$",
    });
  });

  it("rejects an invalid policy file and a bad --at", async () => {
    const args = await setup({ id: "treasury", rules: [{ id: "x" }] });
    const invalid = await run([...args, "--amount", "1"]);
    expect(invalid.code).not.toBe(CLI_EXIT_CODES.OK);
    expect(invalid.stderr).toContain("$.rules[0].type");

    const badTime = await run([...args, "--amount", "1", "--at", "soon"]);
    expect(badTime.code).toBe(CLI_EXIT_CODES.USAGE);
  });
});
