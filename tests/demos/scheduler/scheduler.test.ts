import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createScheduler,
  newSchedule,
  type SchedulerOptions,
} from "../../../demos/scheduler/src/scheduler.js";
import { FileScheduleStore } from "../../../demos/scheduler/src/store.js";
import type { ScheduleInput } from "../../../demos/scheduler/src/types.js";
import { executeTransfer } from "../../../src/execution/executor.js";
import { FileTransferStore } from "../../../src/execution/file-store.js";
import type { SettlementKernel } from "../../../src/kernel/contracts.js";
import type { TransferParams } from "../../../src/types.js";

const HOUR = 3_600_000;
const START = Date.parse("2027-01-01T00:30:00Z");
const RECIPIENT = `G${"A".repeat(55)}`;

let directory: string;
let store: FileScheduleStore;
let clock: number;
let sent: string[];

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "scheduler-"));
  store = new FileScheduleStore(directory);
  clock = START;
  sent = [];
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const input = (overrides: Partial<ScheduleInput> = {}): ScheduleInput => ({
  id: "rent",
  from: "arc",
  to: "stellar",
  network: "testnet",
  amount: "10",
  recipient: RECIPIENT,
  speed: "standard",
  cron: "0 * * * *",
  timeZone: "UTC",
  missed: "skip",
  limits: {},
  ...overrides,
});

const add = (overrides: Partial<ScheduleInput> = {}) =>
  store.create(newSchedule(input(overrides), clock));

/** A scheduler as a fresh process would build it. */
const scheduler = (overrides: Partial<SchedulerOptions> = {}) =>
  createScheduler({
    store: new FileScheduleStore(directory),
    now: () => clock,
    execute: async (_schedule, run) => {
      sent.push(run.key);
    },
    ...overrides,
  });

const statuses = async () =>
  (await store.runs("rent")).map((run) => [run.status, run.count]);

describe("scheduler", () => {
  it("runs each occurrence once, keyed by schedule and time", async () => {
    await add();
    await scheduler().tick();
    expect(sent).toEqual([]);

    clock = Date.parse("2027-01-01T01:00:30Z");
    await scheduler().tick();
    await scheduler().tick();
    expect(sent).toEqual(["rent:2027-01-01T01:00:00.000Z"]);
    expect(await statuses()).toEqual([["done", undefined]]);
  });

  it("skips missed occurrences after downtime", async () => {
    await add();
    clock = START + 5 * HOUR;
    await scheduler().tick();
    expect(sent).toEqual([]);
    expect(await statuses()).toEqual([["skipped", 5]]);
  });

  it("runs once to catch up after downtime", async () => {
    await add({ missed: "run-once" });
    clock = START + 5 * HOUR;
    await scheduler().tick();
    await scheduler().tick();
    expect(sent).toEqual(["rent:2027-01-01T05:00:00.000Z"]);
    expect(await statuses()).toEqual([
      ["skipped", 4],
      ["done", undefined],
    ]);
  });

  it("retries a run under the same key after a crash", async () => {
    await add();
    clock = Date.parse("2027-01-01T01:00:00Z");
    // The process dies mid-transfer: nothing after execute ever happens.
    let started = () => {};
    const reached = new Promise<void>((resolve) => {
      started = resolve;
    });
    void scheduler({
      execute: () => {
        started();
        return new Promise(() => {});
      },
    }).tick();
    await reached;

    await scheduler().tick();
    expect(sent).toEqual([]);
    clock += 6 * 60_000;
    await scheduler().tick();
    expect(sent).toEqual(["rent:2027-01-01T01:00:00.000Z"]);
    expect(await statuses()).toEqual([["done", undefined]]);
  });

  it("never sends one occurrence twice with concurrent schedulers", async () => {
    await add();
    clock = Date.parse("2027-01-01T01:00:00Z");
    await Promise.all(Array.from({ length: 8 }, () => scheduler().tick()));
    expect(sent).toEqual(["rent:2027-01-01T01:00:00.000Z"]);
  });

  it("burns once when two schedulers retry the same stale run", async () => {
    await add();
    let burns = 0;
    const kernel = {
      transfer: async () => {
        burns += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return {
          status: "success",
          transferMode: "standard",
          burnTxHash: "0xburn",
          attestationHash: "0xatt",
          mintTxHash: "mint",
          fee: "0",
          durationMs: 1,
        };
      },
    } as unknown as SettlementKernel;
    const transfers = new FileTransferStore(join(directory, "transfers"));
    const execute: SchedulerOptions["execute"] = async (schedule, run) => {
      await executeTransfer(
        kernel,
        transfers,
        {
          ...schedule,
          signer: { walletClient: { account: "0x1" } },
        } as unknown as TransferParams,
        { idempotencyKey: run.key },
      );
    };
    clock = Date.parse("2027-01-01T01:00:00Z");
    // Retrying immediately forces both to execute the same run.
    await Promise.all([
      scheduler({ execute, retryAfterMs: 0 }).tick(),
      scheduler({ execute, retryAfterMs: 0 }).tick(),
    ]);
    await scheduler({ execute, retryAfterMs: 0 }).tick();
    expect(burns).toBe(1);
    expect(await statuses()).toEqual([["done", undefined]]);
  });

  it("keeps a burned transfer retryable and marks other errors failed", async () => {
    await add();
    clock = Date.parse("2027-01-01T01:00:00Z");
    await scheduler({
      execute: async () => {
        throw Object.assign(new Error("mint failed"), { burnTxHash: "0x1" });
      },
    }).tick();
    expect(await statuses()).toEqual([["recoverable", undefined]]);

    clock += 6 * 60_000;
    await scheduler({
      execute: async () => {
        throw new Error("no funds");
      },
    }).tick();
    expect(await statuses()).toEqual([["failed", undefined]]);

    clock += 6 * 60_000;
    await scheduler().tick();
    expect(sent).toEqual([]);
  });

  it("blocks a transfer that would break a limit before creating it", async () => {
    await add({ limits: { perDay: "20", total: "35" }, amount: "10" });
    for (let hour = 1; hour <= 3; hour += 1) {
      clock = Date.parse("2027-01-01T00:00:00Z") + hour * HOUR;
      await scheduler().tick();
    }
    expect(sent).toHaveLength(2);
    const third = (await store.runs("rent"))[2];
    expect(third?.status).toBe("blocked");
    expect(third?.detail).toContain("daily limit");

    // A day later the daily window has cleared, but the total has not.
    clock = Date.parse("2027-01-02T03:00:00Z");
    await scheduler({ graceMs: 0 }).tick();
    expect(sent).toHaveLength(3);
    clock += HOUR;
    await scheduler().tick();
    expect(sent).toHaveLength(3);
    expect((await store.runs("rent")).at(-1)?.detail).toContain("total limit");
  });

  it("sends nothing while the kill switch is on", async () => {
    await add({ missed: "run-once" });
    await store.setKillSwitch(true);
    clock = Date.parse("2027-01-01T01:00:00Z");
    await scheduler().tick();
    expect(sent).toEqual([]);
    expect(await store.runs("rent")).toEqual([]);

    await store.setKillSwitch(false);
    await scheduler().tick();
    expect(sent).toHaveLength(1);
  });

  it("does not run a paused schedule", async () => {
    await add();
    await store.put({ ...newSchedule(input(), START), paused: true });
    clock = START + 5 * HOUR;
    await scheduler().tick();
    expect(sent).toEqual([]);
  });

  it("rejects schedules that could not run safely", () => {
    for (const bad of [
      { id: "../etc" },
      { amount: "0" },
      { amount: "1.0000001" },
      { to: "arc" as const },
      { recipient: "0x1" },
      { cron: "* *" },
      { timeZone: "Nowhere/Here" },
      { limits: { total: "lots" } },
    ]) {
      expect(() => newSchedule(input(bad), START)).toThrow();
    }
  });
});
