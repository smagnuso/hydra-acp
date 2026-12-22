import {
  buildTriggers,
  describeState,
  describeTriggers,
  formatWhen,
  localTimeZone,
  TIMING_KEYS,
  TimingFlags,
} from "../../core/schedule/parse.js";
import {
  isFinished,
  reusableSession,
  shortScheduleId,
  type ScheduleRun,
  type ScheduleView,
} from "../../core/schedule/types.js";
import { stripHydraSessionPrefix } from "../../core/session.js";
import { flagString, resolveOption } from "../parse-args.js";
import { daemonFetch } from "./_shared.js";

type Flags = Record<string, string | boolean>;

const USAGE =
  'Usage: hydra schedule add <when> [--session <id> | --agent <id> --cwd <dir> --model <id> --reuse] [--title <t>] [--ancillary] [--timeout <minutes>] [--after-runs <n>] [--until <iso>] "<prompt>"\n' +
  "       <when>: --in 2h | --at 17:00 | --daily 09:00 | --weekdays 09:00 | --cron \"…\" [--tz <zone>]; none means manual only\n" +
  "       hydra schedule [list|show|runs|run|enable|disable|rm] [<id>] [--json]\n" +
  "       list hides completed one-time schedules unless --all; they are removed after 3 days\n" +
  "       hydra schedule cancel <id> <run-id>\n";

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

function requireId(id: string | undefined): string {
  if (!id) {
    fail(USAGE);
  }
  return encodeURIComponent(id);
}

export async function runSchedules(positional: string[], flags: Flags): Promise<void> {
  const [, sub = "list", first, second] = positional;
  const json = flags.json === true;
  const print = (value: unknown, text: string): void => {
    process.stdout.write(json ? `${JSON.stringify(value, null, 2)}\n` : text);
  };

  if (sub === "list") {
    const res = await daemonFetch("/v1/schedules", { expectStatus: 200 });
    const { schedules } = res.body as { schedules: ScheduleView[] };
    const shown =
      flags.all === true ? schedules : schedules.filter((s) => !isFinished(s));
    print(shown, formatList(shown));
    return;
  }
  if (sub === "add") {
    await runAdd(positional.slice(2), flags, print);
    return;
  }
  if (sub === "show") {
    const res = await daemonFetch(`/v1/schedules/${requireId(first)}`, {
      expectStatus: 200,
    });
    process.stdout.write(`${JSON.stringify(res.body, null, 2)}\n`);
    return;
  }
  if (sub === "runs") {
    const res = await daemonFetch(`/v1/schedules/${requireId(first)}/runs`, {
      expectStatus: 200,
    });
    const { runs } = res.body as { runs: ScheduleRun[] };
    print(runs, formatRuns(runs));
    return;
  }
  if (sub === "run") {
    const res = await daemonFetch(`/v1/schedules/${requireId(first)}/run`, {
      method: "POST",
      body: {},
      expectStatus: 202,
    });
    const started = res.body as { runId: string; sessionId?: string };
    print(started, `${started.runId} ${stripHydraSessionPrefix(started.sessionId ?? "")}\n`);
    return;
  }
  if (sub === "enable" || sub === "disable") {
    const res = await daemonFetch(`/v1/schedules/${requireId(first)}`, {
      method: "PATCH",
      body: { enabled: sub === "enable" },
      expectStatus: 200,
    });
    print(res.body, `${sub}d ${shortScheduleId(first!)}\n`);
    return;
  }
  if (sub === "rm" || sub === "remove") {
    await daemonFetch(`/v1/schedules/${requireId(first)}`, {
      method: "DELETE",
      expectStatus: 204,
    });
    process.stdout.write(`removed ${shortScheduleId(first!)}\n`);
    return;
  }
  if (sub === "cancel") {
    await daemonFetch(
      `/v1/schedules/${requireId(first)}/runs/${requireId(second)}/cancel`,
      { method: "POST", body: {}, expectStatus: 202 },
    );
    process.stdout.write(`cancelling ${second}\n`);
    return;
  }
  fail(`Unknown schedule subcommand: ${sub}\n${USAGE}`);
}

async function runAdd(
  words: string[],
  flags: Flags,
  print: (value: unknown, text: string) => void,
): Promise<void> {
  const prompt = words.join(" ").trim();
  if (!prompt) {
    fail(USAGE);
  }
  const timing: TimingFlags = {};
  for (const key of TIMING_KEYS) {
    const value = resolveOption(flags, key);
    if (value !== undefined) {
      timing[key] = value;
    }
  }
  let triggers;
  try {
    triggers = buildTriggers(timing, resolveOption(flags, "tz") ?? localTimeZone());
  } catch (err) {
    fail((err as Error).message);
  }
  const number = (name: string): number | undefined => {
    const value = resolveOption(flags, name);
    return value === undefined ? undefined : Number(value);
  };
  // Not resolveOption: an agent's HYDRA_ACP_SESSION would read as --session.
  const sessionId = flagString(flags, "session");
  const agentId = resolveOption(flags, "agent");
  const model = resolveOption(flags, "model");
  const reuse = flags.reuse === true;
  if (reuse && sessionId) {
    fail("--reuse is for schedules that start their own session; it cannot go with --session");
  }
  const res = await daemonFetch("/v1/schedules", {
    method: "POST",
    expectStatus: 201,
    body: {
      prompt,
      triggers,
      ...(sessionId
        ? { continueSession: sessionId }
        : {
            target: {
              new: {
                cwd: resolveOption(flags, "cwd") ?? process.cwd(),
                ...(agentId !== undefined ? { agentId } : {}),
                ...(model !== undefined ? { model } : {}),
              },
              ...(reuse ? { reuse } : {}),
            },
          }),
      title: resolveOption(flags, "title"),
      ancillary: flags.ancillary === true,
      timeoutMinutes: number("timeout"),
      disableAfterRuns: number("after-runs"),
      disableAfterDate: resolveOption(flags, "until"),
      // Informational: names the session whose agent ran this command.
      createdBySession: process.env.HYDRA_ACP_SESSION || undefined,
    },
  });
  const schedule = res.body as ScheduleView;
  print(schedule, `${shortScheduleId(schedule.id)}  next ${formatWhen(schedule.nextRunAt)}\n`);
}

function formatList(schedules: ScheduleView[]): string {
  if (schedules.length === 0) {
    return "Nothing scheduled\n";
  }
  return table([
    ["ID", "OWNER", "SESSION", "WHEN", "NEXT", "STATE", "TITLE"],
    ...schedules.map((s) => [
      shortScheduleId(s.id),
      ownerLabel(s),
      sessionLabel(s),
      describeTriggers(s),
      formatWhen(s.nextRunAt),
      describeState(s),
      s.title,
    ]),
  ]);
}

// Where the next run goes: "-" is a session of its own that does not exist yet,
// "reuse" is the one OWNER already names.
function sessionLabel(s: ScheduleView): string {
  if (!s.target.reuse) {
    return "new";
  }
  const kept = reusableSession(s);
  if (!kept) {
    return "-";
  }
  return kept === ownerSession(s) ? "reuse" : stripHydraSessionPrefix(kept);
}

function ownerSession(s: ScheduleView): string | undefined {
  if (s.owner.kind === "session") {
    return s.owner.sessionId;
  }
  return s.owner.kind === "user" ? s.createdBySession : undefined;
}

function ownerLabel(s: ScheduleView): string {
  if (s.owner.kind === "session") {
    return stripHydraSessionPrefix(s.owner.sessionId);
  }
  if (s.owner.kind === "user") {
    return s.createdBySession ? `user (${stripHydraSessionPrefix(s.createdBySession)})` : "user";
  }
  return s.owner.name;
}

function formatRuns(runs: ScheduleRun[]): string {
  if (runs.length === 0) {
    return "no runs\n";
  }
  return table([
    ["RUN", "ORIGIN", "STATUS", "STARTED", "SESSION", "ERROR"],
    ...[...runs].reverse().map((r) => [
      r.id,
      r.catchUp ? "catch-up" : r.origin,
      r.status,
      formatWhen(r.startedAt ?? r.createdAt),
      r.sessionId ? stripHydraSessionPrefix(r.sessionId) : "-",
      r.error ?? "",
    ]),
  ]);
}

function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  return rows
    .map((r) => r.map((cell, i) => cell.padEnd(widths[i]!)).join("  ").trimEnd())
    .join("\n")
    .concat("\n");
}
