import { nextCronTime } from "./cron.js";
import type { ScheduleInputData, ScheduleView } from "./types.js";

export type TriggerData = NonNullable<ScheduleInputData["triggers"]>[number];

export interface TimingFlags {
  in?: string;
  at?: string;
  daily?: string;
  weekdays?: string;
  cron?: string;
}

export const TIMING_KEYS = ["in", "at", "daily", "weekdays", "cron"] as const;

const UNIT_MS: Record<string, number> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

export function localTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function clock(value: string): { hour: number; minute: number } {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value);
  const hour = Number(match?.[1]);
  const minute = Number(match?.[2]);
  if (!match || hour > 23 || minute > 59) {
    throw new Error(`expected a time as HH:MM, got "${value}"`);
  }
  return { hour, minute };
}

// No timing flag means a schedule that only runs by hand.
export function buildTriggers(
  flags: TimingFlags,
  timeZone: string,
  now = Date.now(),
): TriggerData[] {
  const out: TriggerData[] = [];
  const cron = (expression: string): void => {
    out.push({ kind: "cron", expression, timeZone });
  };
  if (flags.in !== undefined) {
    const match = /^(\d+)([mhd])$/.exec(flags.in);
    if (!match) {
      throw new Error(`expected --in like 30m, 2h or 1d, got "${flags.in}"`);
    }
    const time = now + Number(match[1]) * UNIT_MS[match[2]!]!;
    out.push({ kind: "at", time: new Date(time).toISOString() });
  }
  if (flags.at !== undefined) {
    let time: number;
    if (/^\d{1,2}:\d{2}$/.test(flags.at)) {
      const { hour, minute } = clock(flags.at);
      time = nextCronTime(`${minute} ${hour} * * *`, timeZone, now)!;
    } else {
      time = Date.parse(flags.at);
      if (Number.isNaN(time)) {
        throw new Error(`expected --at as HH:MM or an ISO time, got "${flags.at}"`);
      }
    }
    out.push({ kind: "at", time: new Date(time).toISOString() });
  }
  if (flags.daily !== undefined) {
    const { hour, minute } = clock(flags.daily);
    cron(`${minute} ${hour} * * *`);
  }
  if (flags.weekdays !== undefined) {
    const { hour, minute } = clock(flags.weekdays);
    cron(`${minute} ${hour} * * 1-5`);
  }
  if (flags.cron !== undefined) {
    cron(flags.cron);
  }
  return out;
}

export function describeTriggers(schedule: Pick<ScheduleView, "triggers">): string {
  if (schedule.triggers.length === 0) {
    return "manual";
  }
  return schedule.triggers
    .map((t) => {
      if (t.kind === "at") {
        return "once";
      }
      const match = /^(\d+) (\d+) \* \* (\*|1-5)$/.exec(t.expression);
      if (!match) {
        return `cron ${t.expression}`;
      }
      const time = `${match[2]!.padStart(2, "0")}:${match[1]!.padStart(2, "0")}`;
      return `${match[3] === "*" ? "daily" : "weekdays"} at ${time}`;
    })
    .join(", ");
}

export function describeState(s: ScheduleView): string {
  if (s.suspended) {
    return `suspended: ${s.suspended}`;
  }
  if (!s.enabled) {
    return "disabled";
  }
  if (s.waitingOn) {
    return `waiting on ${s.waitingOn}`;
  }
  const last = s.runs.at(-1);
  if (last?.status === "running" || last?.status === "pending") {
    return "running";
  }
  return last ? `last ${last.status}` : "scheduled";
}

export function formatWhen(iso: string | undefined): string {
  if (iso === undefined) {
    return "-";
  }
  const d = new Date(iso);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export type SlashSchedule =
  | { verb: "list" }
  | { verb: "rm"; id: string }
  | { verb: "run"; id: string }
  | { verb: "add"; flags: TimingFlags; fresh: boolean; reuse: boolean; timeZone?: string; prompt: string };

export const SLASH_USAGE =
  "usage: /hydra schedule [--new | --reuse] (--in 2h | --at 17:00 | --daily 09:00 | --weekdays 09:00 | --cron \"…\") <prompt>, or list | run <id> | rm <id>";

export function parseSlashSchedule(args: string): SlashSchedule {
  const trimmed = args.trim();
  if (trimmed === "" || trimmed === "list") {
    return { verb: "list" };
  }
  const command = /^(rm|run)\s+(\S+)$/.exec(trimmed);
  if (command) {
    return { verb: command[1] as "rm" | "run", id: command[2]! };
  }
  const flags: TimingFlags = {};
  let fresh = false;
  let reuse = false;
  let timeZone: string | undefined;
  let rest = trimmed;
  for (;;) {
    if (/^--new(\s|$)/.test(rest)) {
      fresh = true;
      rest = rest.slice("--new".length).trimStart();
      continue;
    }
    if (/^--reuse(\s|$)/.test(rest)) {
      reuse = true;
      fresh = true;
      rest = rest.slice("--reuse".length).trimStart();
      continue;
    }
    const flag = /^--(in|at|daily|weekdays|cron|tz)\s+(?:"([^"]*)"|(\S+))\s*/.exec(rest);
    if (!flag) {
      break;
    }
    const value = flag[2] ?? flag[3]!;
    if (flag[1] === "tz") {
      timeZone = value;
    } else {
      flags[flag[1] as keyof TimingFlags] = value;
    }
    rest = rest.slice(flag[0].length);
  }
  if (rest === "" || rest.startsWith("--") || Object.keys(flags).length === 0) {
    throw new Error(SLASH_USAGE);
  }
  return {
    verb: "add",
    flags,
    fresh,
    reuse,
    prompt: rest,
    ...(timeZone !== undefined ? { timeZone } : {}),
  };
}
