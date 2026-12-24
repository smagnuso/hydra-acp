// /mcp/hydra-acp-schedule: lets an agent have a prompt sent later. The bearer
// is the session's own MCP token, so the daemon knows who is asking.

import type { FastifyInstance } from "fastify";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  buildTriggers,
  describeState,
  describeTriggers,
  localTimeZone,
} from "../../core/schedule/parse.js";
import type { Scheduler } from "../../core/schedule/scheduler.js";
import { reusableSession, shortScheduleId, type ScheduleView } from "../../core/schedule/types.js";
import { stripHydraSessionPrefix, type Session } from "../../core/session.js";
import { mcpJsonResult } from "./helpers.js";
import { registerSessionMcpRoute } from "./session-route.js";
import type { McpTokenRegistry } from "./token-registry.js";

export const SCHEDULE_MCP_NAME = "hydra-acp-schedule";

function targetLabel(s: ScheduleView): string {
  if (!s.target.reuse) {
    return "a new session each time";
  }
  const kept = reusableSession(s);
  return kept ? stripHydraSessionPrefix(kept) : "its own session, reused";
}

function summary(s: ScheduleView) {
  return {
    id: shortScheduleId(s.id),
    title: s.title,
    when: describeTriggers(s),
    next_run: s.nextRunAt ?? null,
    state: describeState(s),
    target: targetLabel(s),
  };
}

export function buildScheduleMcpServer(
  getScheduler: () => Scheduler,
  getSession: () => Promise<Session>,
): McpServer {
  const server = new McpServer(
    { name: SCHEDULE_MCP_NAME, version: "1.0.0" },
    {
      instructions:
        "Hydra schedules: send a prompt to this session, or a new one, at a later time or on a repeat. They survive restarts and the user can see them with `hydra schedule list`. Prefer these over any scheduling tool of your own.",
    },
  );
  const owned = (s: ScheduleView, sessionId: string): boolean =>
    (s.owner.kind === "session" && s.owner.sessionId === sessionId) ||
    s.createdBySession === sessionId ||
    reusableSession(s) === sessionId;

  server.registerTool(
    "schedule_create",
    {
      description:
        "Schedule a prompt. Give exactly one of in, at, daily, weekdays or cron. By default it is sent back to this session; set new_session to start a fresh one each time, or reuse_session to give the schedule a session of its own that every run continues.",
      inputSchema: {
        prompt: z.string().min(1).describe("The text to send when it fires."),
        in: z.string().optional().describe("Once, after a delay such as 30m, 2h or 1d."),
        at: z.string().optional().describe("Once, at HH:MM or an ISO 8601 time."),
        daily: z.string().optional().describe("Every day at HH:MM."),
        weekdays: z.string().optional().describe("Monday to Friday at HH:MM."),
        cron: z.string().optional().describe("Five-field cron expression."),
        time_zone: z.string().optional().describe("IANA zone; defaults to the daemon's."),
        new_session: z.boolean().optional(),
        reuse_session: z.boolean().optional(),
        title: z.string().optional(),
      },
    },
    async (args) => {
      const session = await getSession();
      const timing = {
        in: args.in,
        at: args.at,
        daily: args.daily,
        weekdays: args.weekdays,
        cron: args.cron,
      };
      if (Object.values(timing).filter((v) => v !== undefined).length !== 1) {
        throw new Error("give exactly one of in, at, daily, weekdays or cron");
      }
      const schedule = await getScheduler().create(
        {
          prompt: args.prompt,
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.new_session || args.reuse_session
            ? {
                target: {
                  new: { agentId: session.agentId, cwd: session.cwd },
                  ...(args.reuse_session ? { reuse: true } : {}),
                },
              }
            : { continueSession: session.sessionId }),
          triggers: buildTriggers(timing, args.time_zone ?? localTimeZone()),
          createdBySession: session.sessionId,
        },
        { kind: "session", sessionId: session.sessionId },
      );
      return mcpJsonResult(summary(schedule));
    },
  );

  server.registerTool(
    "schedule_list",
    { description: "List the schedules belonging to this session." },
    async () => {
      const { sessionId } = await getSession();
      return mcpJsonResult({
        schedules: getScheduler()
          .list()
          .filter((s) => owned(s, sessionId))
          .map(summary),
      });
    },
  );

  server.registerTool(
    "schedule_delete",
    {
      description: "Delete a schedule this session created.",
      inputSchema: { id: z.string() },
    },
    async ({ id }) => {
      const { sessionId } = await getSession();
      const { owner } = getScheduler().get(id);
      if (owner.kind !== "session" || owner.sessionId !== sessionId) {
        throw new Error("only schedules this session created can be deleted");
      }
      await getScheduler().remove(id);
      return mcpJsonResult({ deleted: shortScheduleId(id) });
    },
  );
  return server;
}

export function registerScheduleMcpRoutes(
  app: FastifyInstance,
  tokenRegistry: McpTokenRegistry,
  getScheduler: () => Scheduler,
): void {
  registerSessionMcpRoute(app, tokenRegistry, {
    path: `/mcp/${SCHEDULE_MCP_NAME}`,
    label: "schedule",
    builder: {
      kind: "lazy",
      build: (getSession) => buildScheduleMcpServer(getScheduler, getSession),
    },
  });
}
