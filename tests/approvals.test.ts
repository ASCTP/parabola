import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CLI_EXIT_CODES, type CliIo, main } from "../src/cli.js";
import {
  ApprovalError,
  approveTransfer,
  expireApprovals,
  listPendingApprovals,
  rejectTransfer,
  TransferAwaitingApprovalError,
} from "../src/execution/approvals.js";
import type { TransferRecord } from "../src/execution/contracts.js";
import { FileTransferStore } from "../src/execution/file-store.js";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import type { SettlementDependencies } from "../src/kernel/contracts.js";
import { createSettlementKernel } from "../src/kernel/kernel.js";
import { createSettlementRuntime } from "../src/runtime.js";
import type { TransferParams } from "../src/types.js";
import { transferWebhookEvent } from "../src/webhooks/transfer-event.js";
import { buildBurnMessage } from "./helpers/cctp-message.js";

const RECIPIENT = "GCY3PLGZQZWVKQELW7GCHQVLVZGRMGI5R4HODX6QZM7ETJSPHBFVJPY2";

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

const params = (amount = "1000"): TransferParams => ({
  from: "arc",
  to: "stellar",
  amount,
  recipient: RECIPIENT,
  speed: "standard",
  signer: { walletClient: { account: `0x${"a".repeat(40)}` } } as never,
});

function setup() {
  const { deps, calls } = recordingDeps();
  const store = new MemoryTransferStore();
  const runtime = createSettlementRuntime(store, {
    kernel: createSettlementKernel(deps),
  });
  const execute = (amount = "1000", key = "payout-1") =>
    runtime.execute(params(amount), {
      idempotencyKey: key,
      approval: { required: 2, minAmount: "500", expiresInMs: 60_000 },
      requestedBy: "alice",
    });
  return { store, calls, execute };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (err: unknown) => err,
  );
}

describe("transfers held for approval", () => {
  it("does not burn before the threshold and burns once it is met", async () => {
    const { store, calls, execute } = setup();

    const held = await rejection(execute());
    expect(held).toBeInstanceOf(TransferAwaitingApprovalError);
    expect(await store.get("payout-1")).toMatchObject({
      phase: "awaiting_approval",
      approval: { status: "pending", required: 2, requestedBy: "alice" },
    });

    await approveTransfer(store, "payout-1", { approver: "bob" });
    expect(await rejection(execute())).toBeInstanceOf(
      TransferAwaitingApprovalError,
    );
    expect(calls).toEqual([]);

    const approved = await approveTransfer(store, "payout-1", {
      approver: "carol",
      reason: "invoice 42",
    });
    expect(approved.phase).toBe("planned");
    expect(approved.approval?.status).toBe("approved");
    expect(calls).toEqual([]);

    const { record } = await execute();
    expect(calls).toContain("arc.burn");
    // No destination signer, so the mint is deferred after the burn.
    expect(record.phase).toBe("pending");
    expect(record.approval?.approvals.map((entry) => entry.approver)).toEqual([
      "bob",
      "carol",
    ]);
  });

  it("holds a transfer of exactly the minimum amount", async () => {
    const { execute } = setup();
    expect(await rejection(execute("500"))).toBeInstanceOf(
      TransferAwaitingApprovalError,
    );
  });

  it("does not burn a planned record whose approval was never granted", async () => {
    const { store, calls, execute } = setup();
    await rejection(execute());
    const record = (await store.get("payout-1")) as TransferRecord;
    record.phase = "planned";
    await store.put(record);

    expect(await rejection(execute())).toMatchObject({ reason: "in_progress" });
    expect(calls).toEqual([]);
  });

  it("runs transfers under the threshold without approval", async () => {
    const { calls, execute } = setup();
    const { record } = await execute("499.999999");
    expect(record.phase).toBe("pending");
    expect(record.approval).toBeUndefined();
    expect(calls).toContain("arc.burn");
  });

  it("refuses the requester and a repeated approver", async () => {
    const { store, execute } = setup();
    await rejection(execute());

    expect(
      await rejection(
        approveTransfer(store, "payout-1", { approver: "alice" }),
      ),
    ).toMatchObject({ reason: "self_approval" });

    await approveTransfer(store, "payout-1", { approver: "bob" });
    expect(
      await rejection(approveTransfer(store, "payout-1", { approver: "bob" })),
    ).toMatchObject({ reason: "duplicate_approver" });
    expect(
      await rejection(rejectTransfer(store, "payout-1", { approver: "bob" })),
    ).toMatchObject({ reason: "duplicate_approver" });

    expect((await store.get("payout-1"))?.approval?.approvals).toHaveLength(1);
  });

  it("refuses a requester who approves under different letter case", async () => {
    const { store, execute } = setup();
    await rejection(execute());

    expect(
      await rejection(
        approveTransfer(store, "payout-1", { approver: "Alice" }),
      ),
    ).toMatchObject({ reason: "self_approval" });
    expect(
      await rejection(
        approveTransfer(store, "payout-1", { approver: " alice " }),
      ),
    ).toMatchObject({ reason: "self_approval" });
    expect((await store.get("payout-1"))?.approval?.approvals).toHaveLength(0);
  });

  it("counts approvers that differ only by letter case once", async () => {
    const { store, execute } = setup();
    await rejection(execute());

    await approveTransfer(store, "payout-1", { approver: "Bob" });
    expect(
      await rejection(approveTransfer(store, "payout-1", { approver: "bob" })),
    ).toMatchObject({ reason: "duplicate_approver" });
    expect(
      await rejection(
        approveTransfer(store, "payout-1", { approver: " BOB " }),
      ),
    ).toMatchObject({ reason: "duplicate_approver" });

    const record = await store.get("payout-1");
    expect(record?.approval?.approvals.map((entry) => entry.approver)).toEqual([
      "Bob",
    ]);
    expect(record?.phase).toBe("awaiting_approval");
  });

  it("moves to planned once two distinct approvers agree", async () => {
    const { store, execute } = setup();
    await rejection(execute());

    await approveTransfer(store, "payout-1", { approver: "Bob" });
    const approved = await approveTransfer(store, "payout-1", {
      approver: "carol",
    });
    expect(approved).toMatchObject({
      phase: "planned",
      approval: { status: "approved" },
    });
    expect(approved.approval?.approvals.map((entry) => entry.approver)).toEqual(
      ["Bob", "carol"],
    );
  });

  it("fails the transfer on one rejection and never burns", async () => {
    const { store, calls, execute } = setup();
    await rejection(execute());

    const rejected = await rejectTransfer(store, "payout-1", {
      approver: "bob",
      reason: "unknown vendor",
    });
    expect(rejected).toMatchObject({
      phase: "failed",
      error: "Rejected by bob: unknown vendor",
      approval: { status: "rejected" },
    });
    expect(await rejection(execute())).toMatchObject({ reason: "failed" });
    expect(
      await rejection(
        approveTransfer(store, "payout-1", { approver: "carol" }),
      ),
    ).toMatchObject({ reason: "not_awaiting_approval" });
    expect(calls).toEqual([]);
  });

  it("lets the requester withdraw their own request", async () => {
    const { store, execute } = setup();
    await rejection(execute());
    const withdrawn = await rejectTransfer(store, "payout-1", {
      approver: "alice",
    });
    expect(withdrawn.phase).toBe("failed");
  });

  it("expires a stale request on decision, on retry, and in a sweep", async () => {
    const { store, calls, execute } = setup();
    await rejection(execute("1000", "decide"));
    await rejection(execute("1000", "retry"));
    await rejection(execute("1000", "sweep"));
    await rejection(execute("1000", "fresh"));
    const later = Date.now() + 61_000;
    for (const key of ["decide", "retry", "sweep"]) {
      const record = (await store.get(key)) as TransferRecord;
      record.approval = {
        ...(record.approval as NonNullable<TransferRecord["approval"]>),
        expiresAt: Date.now() - 1,
      };
      await store.put(record);
    }

    expect(
      await rejection(approveTransfer(store, "decide", { approver: "bob" })),
    ).toMatchObject({ reason: "expired" });
    expect(await rejection(execute("1000", "retry"))).toMatchObject({
      reason: "expired",
    });
    expect(await expireApprovals(store)).toEqual(["sweep"]);
    expect(await expireApprovals(store, later)).toEqual(["fresh"]);

    for (const key of ["decide", "retry", "sweep", "fresh"]) {
      expect(await store.get(key)).toMatchObject({
        phase: "failed",
        approval: { status: "expired" },
      });
    }
    expect(await listPendingApprovals(store)).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("serializes concurrent approvals through the record lease", async () => {
    const { store, execute } = setup();
    await rejection(execute());
    const outcomes = await Promise.allSettled(
      ["bob", "carol", "dave"].map((approver) =>
        approveTransfer(store, "payout-1", { approver }),
      ),
    );
    const record = (await store.get("payout-1")) as TransferRecord;
    const decided = outcomes.filter(
      (outcome) => outcome.status === "fulfilled",
    );
    expect(record.approval?.approvals).toHaveLength(decided.length);
    for (const outcome of outcomes) {
      if (outcome.status === "rejected") {
        expect(outcome.reason).toBeInstanceOf(ApprovalError);
        expect(["busy", "not_awaiting_approval"]).toContain(
          (outcome.reason as ApprovalError).reason,
        );
      }
    }
  });

  it("rejects an invalid requirement before creating a record", async () => {
    const { store } = setup();
    const runtime = createSettlementRuntime(store, {
      kernel: createSettlementKernel(recordingDeps().deps),
    });
    await expect(
      runtime.execute(params(), {
        idempotencyKey: "bad",
        approval: { required: 0 },
      }),
    ).rejects.toThrow(RangeError);
    expect(await store.get("bad")).toBeUndefined();
  });

  it("emits approval webhook events", async () => {
    const { store, execute } = setup();
    await rejection(execute());
    const requested = (await store.get("payout-1")) as TransferRecord;
    expect(transferWebhookEvent(requested).type).toBe(
      "transfer.approval_requested",
    );
    await approveTransfer(store, "payout-1", { approver: "bob" });
    const approved = await approveTransfer(store, "payout-1", {
      approver: "carol",
    });
    expect(transferWebhookEvent(approved).type).toBe("transfer.approved");
  });
});

describe("parabola approvals", () => {
  let directory: string;
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  async function run(argv: string[]) {
    const stdout: string[] = [];
    const io = {
      stdout: { write: (chunk: string) => stdout.push(String(chunk)) > 0 },
      stderr: { write: () => true },
    } as unknown as CliIo;
    const code = await main(
      [...argv, "--store-dir", directory, "--structured-exit-codes"],
      io,
    );
    return { code, stdout: stdout.join("") };
  }

  it("lists, approves, and rejects held transfers", async () => {
    directory = await mkdtemp(join(tmpdir(), "parabola-approvals-"));
    const store = new FileTransferStore(directory);
    const runtime = createSettlementRuntime(store, {
      kernel: createSettlementKernel(recordingDeps().deps),
    });
    for (const key of ["a", "b"]) {
      await rejection(
        runtime.execute(params(), {
          idempotencyKey: key,
          approval: { required: 1 },
          requestedBy: "alice",
        }),
      );
    }

    const listed = await run(["approvals", "list"]);
    expect(listed.code).toBe(CLI_EXIT_CODES.OK);
    expect(listed.stdout).toContain("0/1 approvals  requested by alice");

    const self = await run([
      "approvals",
      "approve",
      "a",
      "--approver",
      "alice",
    ]);
    expect(self.code).toBe(CLI_EXIT_CODES.CONFLICT);

    const approved = await run([
      "approvals",
      "approve",
      "a",
      "--approver",
      "bob",
    ]);
    expect(approved.code).toBe(CLI_EXIT_CODES.OK);
    expect(approved.stdout).toContain("a: planned (approved)");

    const rejected = await run([
      "approvals",
      "reject",
      "b",
      "--approver",
      "bob",
      "--reason",
      "duplicate",
      "--json",
    ]);
    expect(JSON.parse(rejected.stdout)).toMatchObject({
      phase: "failed",
      approval: { status: "rejected" },
    });

    expect((await run(["approvals", "list"])).stdout).toContain(
      "no transfers awaiting approval",
    );
    expect(
      (await run(["approvals", "approve", "missing", "--approver", "bob"]))
        .code,
    ).toBe(CLI_EXIT_CODES.NOT_FOUND);
    expect((await run(["approvals", "approve"])).code).toBe(
      CLI_EXIT_CODES.USAGE,
    );
  });
});
