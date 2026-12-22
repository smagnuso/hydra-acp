import { z } from "zod";

export const SCHEDULE_ID_PREFIX = "sched_";
export const DEFAULT_TIMEOUT_MINUTES = 120;
export const RUN_HISTORY_LIMIT = 50;
export const FINISHED_RETENTION_MS = 3 * 24 * 60 * 60_000;

const Misfire = z.enum(["runOnce", "skip"]);

export const TriggerInput = z.discriminatedUnion("kind", [
  z.object({
    id: z.string().optional(),
    kind: z.literal("cron"),
    expression: z.string(),
    timeZone: z.string(),
    misfire: Misfire.optional(),
  }),
  z.object({
    id: z.string().optional(),
    kind: z.literal("at"),
    time: z.string(),
    misfire: Misfire.optional(),
  }),
]);

export const Target = z.union([
  z.object({ sessionId: z.string().min(1) }).strict(),
  z
    .object({
      new: z
        .object({
          agentId: z.string().optional(),
          cwd: z.string().optional(),
          model: z.string().optional(),
          config: z.record(z.string(), z.string()).optional(),
        })
        .strict(),
    })
    .strict(),
]);

export const ScheduleInput = z.object({
  title: z.string().optional(),
  prompt: z.string().min(1),
  target: Target,
  triggers: z.array(TriggerInput).default([]),
  enabled: z.boolean().default(true),
  ancillary: z.boolean().default(false),
  timeoutMinutes: z.number().positive().optional(),
  disableAfterRuns: z.number().int().positive().optional(),
  disableAfterDate: z.string().optional(),
  createdBySession: z.string().optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

export const SchedulePatch = z
  .object({
    title: z.string(),
    prompt: z.string().min(1),
    target: Target,
    triggers: z.array(TriggerInput),
    enabled: z.boolean(),
    ancillary: z.boolean(),
    timeoutMinutes: z.number().positive(),
    disableAfterRuns: z.number().int().positive().nullable(),
    disableAfterDate: z.string().nullable(),
    _meta: z.record(z.string(), z.unknown()),
  })
  .partial()
  .strict();

export type ScheduleInputData = z.input<typeof ScheduleInput>;
export type SchedulePatchData = z.input<typeof SchedulePatch>;
export type ScheduleTarget = z.output<typeof Target>;

export type ScheduleOwner =
  | { kind: "user" }
  | { kind: "extension" | "transformer"; name: string }
  | { kind: "session"; sessionId: string };

export type Trigger = z.output<typeof TriggerInput> & {
  id: string;
  // Absent once an `at` trigger has fired.
  nextRunAt?: string;
};

export type RunStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export interface ScheduleRun {
  id: string;
  origin: "trigger" | "manual";
  status: RunStatus;
  triggerId?: string;
  scheduledFor?: string;
  catchUp?: boolean;
  idempotencyKey?: string;
  sessionId?: string;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  error?: string;
}

export interface Schedule {
  id: string;
  owner: ScheduleOwner;
  createdBySession?: string;
  title: string;
  prompt: string;
  target: ScheduleTarget;
  triggers: Trigger[];
  enabled: boolean;
  ancillary: boolean;
  timeoutMinutes?: number;
  disableAfterRuns?: number;
  disableAfterDate?: string;
  runCount: number;
  // Why the daemon stopped firing it, independent of `enabled`.
  suspended?: string;
  _meta?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  runs: ScheduleRun[];
}

export interface ScheduleView extends Schedule {
  nextRunAt?: string;
  waitingOn?: string;
}

export function isActiveRun(run: ScheduleRun): boolean {
  return run.status === "pending" || run.status === "running";
}

// A one-time schedule that has fired and succeeded. Failed and cancelled ones
// are not finished, so they stay in view.
export function isFinished(schedule: Pick<Schedule, "triggers" | "runs">): boolean {
  return (
    schedule.triggers.length > 0 &&
    schedule.triggers.every((t) => t.kind === "at" && t.nextRunAt === undefined) &&
    schedule.runs.at(-1)?.status === "completed"
  );
}

export class ScheduleError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409,
  ) {
    super(message);
  }
}

// How an id is shown to people; either form is accepted back.
export function shortScheduleId(id: string): string {
  return id.startsWith(SCHEDULE_ID_PREFIX) ? id.slice(SCHEDULE_ID_PREFIX.length) : id;
}
