/** A five-field cron expression: minute, hour, day of month, month, day of week. */
export interface Cron {
  minutes: number[];
  hours: number[];
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  /** When both day fields are restricted, cron runs on either. */
  eitherDay: boolean;
}

const DAY_MS = 86_400_000;

function parseField(field: string, min: number, max: number): number[] {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!match) {
      throw new Error(`Invalid cron field: ${field}`);
    }
    const [, range, from, to, step] = match;
    const start = range === "*" ? min : Number(from);
    // "5/10" means "from 5 to the end, every 10".
    const end =
      range === "*" ? max : Number(to ?? (step === undefined ? from : max));
    const stride = Number(step ?? 1);
    if (start < min || end > max || start > end || stride < 1) {
      throw new Error(`Cron field out of range: ${field}`);
    }
    for (let value = start; value <= end; value += stride) {
      values.add(value);
    }
  }
  return [...values].sort((a, b) => a - b);
}

export function parseCron(expression: string): Cron {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error("A cron expression has five fields");
  }
  const [minute, hour, day, month, weekday] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  return {
    minutes: parseField(minute, 0, 59),
    hours: parseField(hour, 0, 23),
    days: new Set(parseField(day, 1, 31)),
    months: new Set(parseField(month, 1, 12)),
    // 0 and 7 both mean Sunday.
    weekdays: new Set(parseField(weekday, 0, 7).map((value) => value % 7)),
    eitherDay: !day.startsWith("*") && !weekday.startsWith("*"),
  };
}

function offsetLookup(timeZone: string): (at: number) => number {
  // Throws RangeError for an unknown time zone.
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  });
  return (at) => {
    const parts: Record<string, number> = {};
    for (const part of format.formatToParts(at)) {
      parts[part.type] = Number(part.value);
    }
    const wall = Date.UTC(
      parts.year as number,
      (parts.month as number) - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
    );
    return wall - Math.floor(at / 1000) * 1000;
  };
}

function matchesDay(cron: Cron, date: Date): boolean {
  if (!cron.months.has(date.getUTCMonth() + 1)) {
    return false;
  }
  const day = cron.days.has(date.getUTCDate());
  const weekday = cron.weekdays.has(date.getUTCDay());
  return cron.eitherDay ? day || weekday : day && weekday;
}

/**
 * Every instant in `(after, until]` at which the expression fires in `timeZone`, in order.
 *
 * A wall-clock time that daylight saving skips fires once, moved forward by the length of the
 * gap. A wall-clock time that happens twice fires only the first time.
 */
export function* occurrences(
  cron: Cron,
  timeZone: string,
  after: number,
  until: number,
): Generator<number> {
  const offsetAt = offsetLookup(timeZone);
  let previous = after;
  const first = Math.floor(after / DAY_MS) - 1;
  const last = Math.floor(until / DAY_MS) + 1;

  for (let day = first; day <= last; day += 1) {
    const midnight = day * DAY_MS;
    if (!matchesDay(cron, new Date(midnight))) {
      continue;
    }
    // The offsets in force well before and well after this local day.
    const before = offsetAt(midnight - DAY_MS);
    const later = offsetAt(midnight + 2 * DAY_MS);
    const instants: number[] = [];

    for (const hour of cron.hours) {
      for (const minute of cron.minutes) {
        const wall = midnight + hour * 3_600_000 + minute * 60_000;
        if (before === later) {
          instants.push(wall - before);
          continue;
        }
        const real = [wall - before, wall - later].filter(
          (at) => at + offsetAt(at) === wall,
        );
        instants.push(real.length > 0 ? Math.min(...real) : wall - before);
      }
    }

    // A shifted time can land on, or after, a later one.
    for (const at of instants.sort((a, b) => a - b)) {
      if (at > previous && at <= until) {
        previous = at;
        yield at;
      }
    }
  }
}
