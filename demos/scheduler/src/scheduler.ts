import { occurrences, parseCron } from "./cron.js";
import type { FileScheduleStore } from "./store.js";
import type { Run, Schedule, ScheduleInput } from "./types.js";

const DAY_MS = 86_400_000;
/** How late an occurrence may be and still count as on time. */
const DEFAULT_GRACE_MS = 2 * 60_000;
const DEFAULT_RETRY_AFTER_MS = 5 * 60_000;

export class ScheduleError extends Error {}

/** USDC to whole millionths, so limits are compared exactly. */
function units(amount: unknown, name: string): bigint {
  if (typeof amount !== "string" || !/^\d{1,12}(\.\d{1,6})?$/.test(amount)) {
    throw new ScheduleError(`${name} must be a USDC amount such as "25.50"`);
  }
  const [whole, fraction = ""] = amount.split(".");
  const value = BigInt(`${whole}${fraction.padEnd(6, "0")}`);
  if (value <= 0n) {
    throw new ScheduleError(`${name} must be greater than zero`);
  }
  return value;
}

/** Checks untrusted input and returns the schedule it describes. */
export function newSchedule(input: ScheduleInput, now: number): Schedule {
  const {
    id,
    from,
    to,
    network,
    amount,
    recipient,
    speed,
    cron,
    timeZone,
    missed,
  } = input;
  const limits = input.limits ?? {};
  const check = (ok: boolean, message: string) => {
    if (!ok) {
      throw new ScheduleError(message);
    }
  };

  check(
    /^[a-z0-9][a-z0-9-]{0,63}$/.test(id),
    "id must be lower case letters, digits and dashes",
  );
  check(
    (from === "arc" && to === "stellar") ||
      (from === "stellar" && to === "arc"),
    "the route must be arc to stellar or stellar to arc",
  );
  check(
    network === "mainnet" || network === "testnet",
    "network must be mainnet or testnet",
  );
  check(speed === "fast" || speed === "standard", "unknown speed");
  check(missed === "run-once" || missed === "skip", "unknown missed policy");
  check(
    typeof recipient === "string" &&
      (to === "arc" ? /^0x[0-9a-fA-F]{40}$/ : /^[GC][A-Z2-7]{55}$/).test(
        recipient,
      ),
    `recipient is not a valid ${to} address`,
  );
  units(amount, "amount");
  if (limits.perDay !== undefined) {
    units(limits.perDay, "limits.perDay");
  }
  if (limits.total !== undefined) {
    units(limits.total, "limits.total");
  }
  try {
    parseCron(cron);
    new Intl.DateTimeFormat("en-US", { timeZone: timeZone || "invalid" });
  } catch (error) {
    throw new ScheduleError((error as Error).message);
  }

  return {
    id,
    from,
    to,
    network,
    amount,
    recipient,
    speed,
    cron,
    timeZone,
    missed,
    limits: { perDay: limits.perDay, total: limits.total },
    paused: false,
    createdAt: now,
    handledUntil: now,
  };
}

/** The limit a transfer at `at` would break, if any. */
function brokenLimit(
  schedule: Schedule,
  history: Run[],
  at: number,
): string | undefined {
  // Failed runs count too: a limit should err towards sending less.
  const spent = history.filter(
    (run) => run.status !== "skipped" && run.status !== "blocked",
  );
  const sum = (runs: Run[]) =>
    runs.reduce(
      (total, run) => total + units(run.amount, "amount"),
      units(schedule.amount, "amount"),
    );
  const { perDay, total } = schedule.limits;
  if (total !== undefined && sum(spent) > units(total, "limits.total")) {
    return `would exceed the total limit of ${total} USDC`;
  }
  const recent = spent.filter((run) => Math.abs(at - run.at) < DAY_MS);
  if (perDay !== undefined && sum(recent) > units(perDay, "limits.perDay")) {
    return `would exceed the daily limit of ${perDay} USDC`;
  }
  return undefined;
}

export interface SchedulerOptions {
  store: FileScheduleStore;
  /**
   * Performs the transfer for one occurrence, using `run.key` as its idempotency key. It is
   * called again with the same key after a restart, so it must never send twice for one key.
   * The durable runtime's `execute` gives that guarantee.
   */
  execute: (schedule: Schedule, run: Run) => Promise<void>;
  now?: () => number;
  graceMs?: number;
  retryAfterMs?: number;
}

export interface Scheduler {
  /** Decides what is due, then executes it. Safe to run in several processes. */
  tick(): Promise<void>;
}

export function createScheduler(options: SchedulerOptions): Scheduler {
  const { store, execute } = options;
  const now = options.now ?? Date.now;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const retryAfterMs = options.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS;

  /** Claims due occurrences and stale unfinished runs. Call under the lock. */
  async function claim(id: string): Promise<[Schedule, Run][]> {
    const schedule = await store.get(id);
    if (!schedule || schedule.paused || (await store.killSwitch())) {
      return [];
    }
    const at = now();
    const history = await store.runs(id);
    const claimed: [Schedule, Run][] = [];

    for (const run of history) {
      const unfinished =
        run.status === "claimed" || run.status === "recoverable";
      if (unfinished && at - run.claimedAt >= retryAfterMs) {
        run.claimedAt = at;
        await store.putRun(run);
        claimed.push([schedule, run]);
      }
    }

    const onTime: number[] = [];
    let missed = 0;
    let firstMissed = 0;
    let lastMissed = 0;
    for (const due of occurrences(
      parseCron(schedule.cron),
      schedule.timeZone,
      schedule.handledUntil,
      at,
    )) {
      if (at - due <= graceMs) {
        onTime.push(due);
        continue;
      }
      missed += 1;
      firstMissed ||= due;
      lastMissed = due;
    }

    const catchUp = schedule.missed === "run-once" && missed > 0;
    const skipped = catchUp ? missed - 1 : missed;
    const entry = (due: number): Run => ({
      key: `${id}:${new Date(due).toISOString()}`,
      scheduleId: id,
      at: due,
      status: "claimed",
      amount: schedule.amount,
      claimedAt: at,
    });

    if (skipped > 0) {
      await store.createRun({
        ...entry(firstMissed),
        status: "skipped",
        count: skipped,
        detail: "came due while no scheduler was running",
      });
    }
    for (const due of catchUp ? [lastMissed, ...onTime] : onTime) {
      const run = entry(due);
      const limit = brokenLimit(schedule, history, due);
      if (limit) {
        run.status = "blocked";
        run.detail = limit;
      }
      if (await store.createRun(run)) {
        history.push(run);
        if (!limit) {
          claimed.push([schedule, run]);
        }
      }
    }

    if (at > schedule.handledUntil) {
      await store.put({ ...schedule, handledUntil: at });
    }
    return claimed;
  }

  async function settle(schedule: Schedule, run: Run): Promise<void> {
    // Checked again here: the switch may have been engaged since the claim.
    if (await store.killSwitch()) {
      return;
    }
    try {
      await execute(schedule, run);
      run.status = "done";
      delete run.detail;
    } catch (error) {
      const { reason, burnTxHash } = error as {
        reason?: string;
        burnTxHash?: string;
      };
      run.detail = error instanceof Error ? error.message : String(error);
      if (reason === "recoverable" || burnTxHash) {
        run.status = "recoverable";
      } else if (reason !== "in_progress") {
        run.status = "failed";
      }
    }
    await store.putRun(run);
  }

  return {
    async tick() {
      for (const { id } of await store.list()) {
        for (const [schedule, run] of await store.lock(id, () => claim(id))) {
          await settle(schedule, run);
        }
      }
    },
  };
}
