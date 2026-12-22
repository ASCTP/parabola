import { timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { occurrences, parseCron } from "./cron.js";
import { newSchedule, ScheduleError } from "./scheduler.js";
import type { FileScheduleStore } from "./store.js";
import type { Schedule, ScheduleInput } from "./types.js";

const MAX_BODY_BYTES = 16_384;
const LOOKAHEAD_MS = 366 * 86_400_000;

export interface ServerOptions {
  store: FileScheduleStore;
  /** Every `/api` request must carry this as a bearer token. */
  token: string;
  /** The HTML served at `/`. */
  page: string;
  now?: () => number;
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) {
      throw new ScheduleError("Request body is too large");
    }
    chunks.push(chunk as Buffer);
  }
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof body === "object" && body !== null) {
      return body;
    }
  } catch {
    // Reported below.
  }
  throw new ScheduleError("Request body must be a JSON object");
}

function authorised(request: IncomingMessage, token: string): boolean {
  const given = Buffer.from(request.headers.authorization ?? "");
  const wanted = Buffer.from(`Bearer ${token}`);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

function withNext(schedule: Schedule, at: number) {
  const next = schedule.paused
    ? undefined
    : occurrences(
        parseCron(schedule.cron),
        schedule.timeZone,
        at,
        at + LOOKAHEAD_MS,
      ).next().value;
  return { ...schedule, next: next ?? null };
}

export function createSchedulerServer(options: ServerOptions): Server {
  const { store, token, page } = options;
  const now = options.now ?? Date.now;
  if (!token) {
    throw new Error("A token is required: this API moves money");
  }

  async function handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const path = (request.url ?? "/").split("?")[0] as string;
    const route = `${request.method} ${path}`;

    if (route === "GET /") {
      response.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy":
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
      });
      response.end(page);
      return;
    }
    if (!authorised(request, token)) {
      send(response, 401, { error: "Unauthorized" });
      return;
    }
    if (route === "GET /api/schedules") {
      const schedules = await store.list();
      send(response, 200, {
        killSwitch: await store.killSwitch(),
        schedules: schedules.map((s) => withNext(s, now())),
      });
      return;
    }
    if (route === "POST /api/schedules") {
      const body = (await readBody(request)) as ScheduleInput;
      const schedule = newSchedule(body, now());
      if (await store.create(schedule)) {
        send(response, 201, { schedule: withNext(schedule, now()) });
      } else {
        send(response, 409, { error: "A schedule with this id exists" });
      }
      return;
    }
    if (route === "POST /api/kill-switch") {
      const { engaged } = (await readBody(request)) as { engaged?: unknown };
      if (typeof engaged !== "boolean") {
        throw new ScheduleError("engaged must be true or false");
      }
      await store.setKillSwitch(engaged);
      send(response, 200, { killSwitch: engaged });
      return;
    }

    const match =
      /^\/api\/schedules\/([a-z0-9-]{1,64})(\/pause|\/resume)?$/.exec(path);
    const id = match?.[1];
    if (id && (await store.get(id))) {
      const action = match?.[2];
      if (!action && request.method === "GET") {
        const schedule = (await store.get(id)) as Schedule;
        send(response, 200, {
          schedule: withNext(schedule, now()),
          runs: await store.runs(id),
        });
        return;
      }
      if (action && request.method === "POST") {
        const schedule = await store.lock(id, async () => {
          const current = (await store.get(id)) as Schedule;
          const paused = action === "/pause";
          // Occurrences that passed while paused are not caught up.
          const handledUntil =
            current.paused && !paused ? now() : current.handledUntil;
          const updated = { ...current, paused, handledUntil };
          await store.put(updated);
          return updated;
        });
        send(response, 200, { schedule: withNext(schedule, now()) });
        return;
      }
    }
    send(response, 404, { error: "Not found" });
  }

  return createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      if (error instanceof ScheduleError) {
        send(response, 400, { error: error.message });
        return;
      }
      console.error(error);
      send(response, 500, { error: "Internal server error" });
    });
  });
}
