import { randomUUID } from "node:crypto";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Run, Schedule } from "./types.js";

const LOCK_STALE_MS = 30_000;
const LOCK_RETRY_MS = 20;

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException).code === code;
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    if (hasCode(error, "ENOENT")) {
      return undefined;
    }
    throw error;
  }
}

async function writeJson(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2), "utf8");
  await rename(temporary, path);
}

async function listNames(directory: string): Promise<string[]> {
  try {
    const names = await readdir(directory);
    return names.filter((name) => name.endsWith(".json")).sort();
  } catch (error) {
    if (hasCode(error, "ENOENT")) {
      return [];
    }
    throw error;
  }
}

/** Schedules, their run history and the kill switch, as files. Coordinates one host. */
export class FileScheduleStore {
  constructor(private readonly directory: string) {}

  private schedulePath(id: string): string {
    return join(this.directory, "schedules", `${id}.json`);
  }

  private runPath(scheduleId: string, at: number): string {
    return join(this.directory, "runs", scheduleId, `${at}.json`);
  }

  async get(id: string): Promise<Schedule | undefined> {
    return readJson<Schedule>(this.schedulePath(id));
  }

  async list(): Promise<Schedule[]> {
    const names = await listNames(join(this.directory, "schedules"));
    const all = await Promise.all(names.map((n) => this.get(n.slice(0, -5))));
    return all.filter((s): s is Schedule => s !== undefined);
  }

  /** Returns false when a schedule with this id already exists. */
  async create(schedule: Schedule): Promise<boolean> {
    await mkdir(join(this.directory, "schedules"), { recursive: true });
    try {
      await writeFile(
        this.schedulePath(schedule.id),
        JSON.stringify(schedule, null, 2),
        { flag: "wx" },
      );
      return true;
    } catch (error) {
      if (hasCode(error, "EEXIST")) {
        return false;
      }
      throw error;
    }
  }

  async put(schedule: Schedule): Promise<void> {
    await writeJson(this.schedulePath(schedule.id), schedule);
  }

  async runs(scheduleId: string): Promise<Run[]> {
    const directory = join(this.directory, "runs", scheduleId);
    const names = await listNames(directory);
    const all = await Promise.all(
      names.map((name) => readJson<Run>(join(directory, name))),
    );
    return all
      .filter((run): run is Run => run !== undefined)
      .sort((a, b) => a.at - b.at);
  }

  /** Records an occurrence once. Returns false when it is already recorded. */
  async createRun(run: Run): Promise<boolean> {
    await mkdir(join(this.directory, "runs", run.scheduleId), {
      recursive: true,
    });
    try {
      await writeFile(
        this.runPath(run.scheduleId, run.at),
        JSON.stringify(run, null, 2),
        { flag: "wx" },
      );
      return true;
    } catch (error) {
      if (hasCode(error, "EEXIST")) {
        return false;
      }
      throw error;
    }
  }

  async putRun(run: Run): Promise<void> {
    await writeJson(this.runPath(run.scheduleId, run.at), run);
  }

  async killSwitch(): Promise<boolean> {
    try {
      await stat(join(this.directory, "kill-switch"));
      return true;
    } catch (error) {
      if (hasCode(error, "ENOENT")) {
        return false;
      }
      throw error;
    }
  }

  async setKillSwitch(engaged: boolean): Promise<void> {
    const path = join(this.directory, "kill-switch");
    if (engaged) {
      await mkdir(this.directory, { recursive: true });
      await writeFile(path, "");
    } else {
      await rm(path, { force: true });
    }
  }

  /** Serialises decisions about one schedule across scheduler processes. */
  async lock<T>(id: string, work: () => Promise<T>): Promise<T> {
    const locks = join(this.directory, "locks");
    const path = join(locks, id);
    await mkdir(locks, { recursive: true });
    const giveUpAt = Date.now() + LOCK_STALE_MS * 2;

    for (;;) {
      try {
        await mkdir(path);
        break;
      } catch (error) {
        if (!hasCode(error, "EEXIST")) {
          throw error;
        }
      }
      const info = await stat(path).catch(() => undefined);
      if (info && Date.now() - info.mtimeMs > LOCK_STALE_MS) {
        await rmdir(path).catch(() => undefined);
      } else if (Date.now() > giveUpAt) {
        throw new Error(`Timed out locking schedule ${id}`);
      } else {
        await delay(LOCK_RETRY_MS);
      }
    }

    try {
      return await work();
    } finally {
      await rmdir(path).catch(() => undefined);
    }
  }
}
