import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSchedulerServer } from "../../../demos/scheduler/src/server.js";
import { FileScheduleStore } from "../../../demos/scheduler/src/store.js";

let directory: string;
let server: Server;
let base: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "scheduler-api-"));
  server = createSchedulerServer({
    store: new FileScheduleStore(directory),
    token: "secret",
    page: "<title>Transfer scheduler</title>",
    now: () => Date.parse("2027-01-01T00:30:00Z"),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  base = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  server.close();
  await rm(directory, { recursive: true, force: true });
});

const call = async (path: string, body?: unknown, token = "secret") => {
  const response = await fetch(`${base}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${token}` },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  // biome-ignore lint/suspicious/noExplicitAny: assertions read ad hoc fields
  const json = (await response.json()) as any;
  return { status: response.status, body: json };
};

const schedule = {
  id: "rent",
  from: "arc",
  to: "stellar",
  network: "testnet",
  amount: "10",
  recipient: `G${"A".repeat(55)}`,
  speed: "standard",
  cron: "0 * * * *",
  timeZone: "UTC",
  missed: "skip",
};

describe("scheduler API", () => {
  it("serves the page openly and everything else behind the token", async () => {
    expect(await (await fetch(base)).text()).toContain("Transfer scheduler");
    expect((await call("/api/schedules", undefined, "wrong")).status).toBe(401);
    expect((await call("/api/kill-switch", { engaged: true }, "")).status).toBe(
      401,
    );
  });

  it("creates, lists, pauses, resumes and shows a schedule", async () => {
    expect((await call("/api/schedules", schedule)).status).toBe(201);
    expect((await call("/api/schedules", schedule)).status).toBe(409);

    const list = await call("/api/schedules");
    expect(list.body.killSwitch).toBe(false);
    expect(list.body.schedules[0].next).toBe(
      Date.parse("2027-01-01T01:00:00Z"),
    );

    const paused = await call("/api/schedules/rent/pause", {});
    expect(paused.body.schedule).toMatchObject({ paused: true, next: null });
    const resumed = await call("/api/schedules/rent/resume", {});
    expect(resumed.body.schedule.paused).toBe(false);
    expect((await call("/api/schedules/rent")).body.runs).toEqual([]);
  });

  it("switches all transfers off and reports bad input", async () => {
    const off = await call("/api/kill-switch", { engaged: true });
    expect(off.body).toEqual({ killSwitch: true });
    expect((await call("/api/schedules")).body.killSwitch).toBe(true);

    expect((await call("/api/kill-switch", { engaged: "no" })).status).toBe(
      400,
    );
    expect((await call("/api/schedules", "not json")).status).toBe(400);
    expect(
      (await call("/api/schedules", { ...schedule, amount: "-1" })).status,
    ).toBe(400);
    expect((await call("/api/schedules/missing")).status).toBe(404);
  });
});
