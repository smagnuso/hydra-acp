// Five-field cron with AHP's rules: day-of-month and day-of-week are OR'd when
// both are restricted, a local minute skipped by daylight saving never fires,
// and a repeated one fires for each instant.

export interface CronExpression {
  minute: Set<number>;
  hour: Set<number>;
  dayOfMonth: Set<number>;
  month: Set<number>;
  dayOfWeek: Set<number>;
  anyDayOfMonth: boolean;
  anyDayOfWeek: boolean;
}

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const WEEKDAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
const MINUTE_MS = 60_000;
// Long enough for "29 February on a Monday" never to matter in practice.
const SEARCH_LIMIT_MS = 5 * 366 * 24 * 60 * MINUTE_MS;

function parseField(
  field: string,
  min: number,
  max: number,
  names: string[] = [],
): Set<number> {
  const value = (token: string): number => {
    const named = names.indexOf(token.toUpperCase());
    if (named >= 0) {
      return named + min;
    }
    if (!/^\d+$/.test(token)) {
      throw new Error(`invalid cron value "${token}"`);
    }
    const n = Number(token);
    if (n < min || n > max) {
      throw new Error(`cron value ${n} is outside ${min}-${max}`);
    }
    return n;
  };

  const out = new Set<number>();
  for (const part of field.split(",")) {
    const match = /^(\*|[^-/]+(?:-[^-/]+)?)(?:\/(\d+))?$/.exec(part);
    if (!match) {
      throw new Error(`invalid cron field "${field}"`);
    }
    const [, range = "", stepText] = match;
    let from = min;
    let to = max;
    if (range !== "*") {
      const [a = "", b] = range.split("-");
      from = value(a);
      to = b === undefined ? from : value(b);
      if (b === undefined && stepText !== undefined) {
        throw new Error(`a cron step needs "*" or a range: "${part}"`);
      }
    }
    const step = stepText === undefined ? 1 : Number(stepText);
    if (step < 1 || to < from) {
      throw new Error(`invalid cron field "${field}"`);
    }
    for (let n = from; n <= to; n += step) {
      out.add(n);
    }
  }
  return out;
}

export function parseCron(expression: string): CronExpression {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`cron expression needs five fields: "${expression}"`);
  }
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  const weekdays = parseField(dayOfWeek, 0, 7, WEEKDAYS);
  if (weekdays.delete(7)) {
    weekdays.add(0);
  }
  return {
    minute: parseField(minute, 0, 59),
    hour: parseField(hour, 0, 23),
    dayOfMonth: parseField(dayOfMonth, 1, 31),
    month: parseField(month, 1, 12, MONTHS),
    dayOfWeek: weekdays,
    anyDayOfMonth: dayOfMonth === "*",
    anyDayOfWeek: dayOfWeek === "*",
  };
}

interface LocalTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

function localClock(timeZone: string): (ms: number) => LocalTime {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  });
  return (ms) => {
    const out: Record<string, number> = {};
    for (const part of format.formatToParts(ms)) {
      out[part.type] = Number(part.value);
    }
    return out as unknown as LocalTime;
  };
}

function matchesDay(cron: CronExpression, t: LocalTime): boolean {
  if (!cron.month.has(t.month)) {
    return false;
  }
  const dom = cron.dayOfMonth.has(t.day);
  const dow = cron.dayOfWeek.has(
    new Date(Date.UTC(t.year, t.month - 1, t.day)).getUTCDay(),
  );
  if (!cron.anyDayOfMonth && !cron.anyDayOfWeek) {
    return dom || dow;
  }
  return dom && dow;
}

// The first matching instant strictly after `afterMs`, or undefined when the
// expression can never match. Throws on a bad expression or time zone.
export function nextCronTime(
  expression: string,
  timeZone: string,
  afterMs: number,
): number | undefined {
  const cron = parseCron(expression);
  const clock = localClock(timeZone);
  let ms = (Math.floor(afterMs / MINUTE_MS) + 1) * MINUTE_MS;
  const limit = ms + SEARCH_LIMIT_MS;
  while (ms < limit) {
    const t = clock(ms);
    if (!matchesDay(cron, t)) {
      // Stop two hours short of midnight so a shortened day cannot be overshot.
      const rest = 24 * 60 - (t.hour * 60 + t.minute);
      ms += Math.max(60 - t.minute, rest - 120) * MINUTE_MS;
    } else if (!cron.hour.has(t.hour)) {
      ms += (60 - t.minute) * MINUTE_MS;
    } else if (!cron.minute.has(t.minute)) {
      ms += MINUTE_MS;
    } else {
      return ms;
    }
  }
  return undefined;
}
