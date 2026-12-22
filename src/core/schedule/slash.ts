import {
  buildTriggers,
  describeState,
  describeTriggers,
  formatWhen,
  localTimeZone,
  parseSlashSchedule,
} from "./parse.js";
import type { Scheduler } from "./scheduler.js";
import { isFinished, shortScheduleId } from "./types.js";

export interface SlashScheduleSession {
  sessionId: string;
  agentId: string;
  cwd: string;
}

// `/hydra schedule` typed in a session. The reply is shown in that session.
export async function runScheduleCommand(
  scheduler: Scheduler,
  session: SlashScheduleSession,
  args: string,
): Promise<string> {
  const command = parseSlashSchedule(args);
  if (command.verb === "list") {
    const rows = scheduler
      .list()
      .filter((s) => !isFinished(s))
      .map(
        (s) =>
          `- \`${shortScheduleId(s.id)}\` ${s.title} (${describeTriggers(s)}, next ${formatWhen(s.nextRunAt)}, ${describeState(s)})`,
      );
    return rows.length === 0 ? "_(Nothing scheduled)_" : rows.join("\n");
  }
  if (command.verb === "rm") {
    await scheduler.remove(command.id);
    return `Removed ${shortScheduleId(command.id)}.`;
  }
  if (command.verb === "run") {
    const started = await scheduler.runNow(command.id);
    return `Started ${started.runId}${started.sessionId ? ` in ${started.sessionId}` : ""}.`;
  }
  const schedule = await scheduler.create(
    {
      prompt: command.prompt,
      target: command.fresh
        ? { new: { agentId: session.agentId, cwd: session.cwd } }
        : { sessionId: session.sessionId },
      triggers: buildTriggers(command.flags, command.timeZone ?? localTimeZone()),
      createdBySession: session.sessionId,
    },
    { kind: "user" },
  );
  const where = command.fresh ? "a new session" : "this session";
  return `Next run ${formatWhen(schedule.nextRunAt)} in ${where}. Id \`${shortScheduleId(schedule.id)}\`.`;
}
