import { customAlphabet } from "nanoid";
import { HYDRA_ID_ALPHABET } from "../session-store.js";
import { nextCronTime, parseCron } from "./cron.js";
import type { ScheduleStore } from "./store.js";
import {
  DEFAULT_TIMEOUT_MINUTES,
  FINISHED_RETENTION_MS,
  RUN_HISTORY_LIMIT,
  SESSION_HISTORY_LIMIT,
  reusableSession,
  SCHEDULE_ID_PREFIX,
  Schedule,
  ScheduleError,
  ScheduleInput,
  ScheduleInputData,
  SchedulePatch,
  SchedulePatchData,
  ScheduleOwner,
  ScheduleRun,
  ScheduleTarget,
  ScheduleView,
  Trigger,
  TriggerInput,
  isActiveRun,
  isFinished,
} from "./types.js";

const generateId = customAlphabet(HYDRA_ID_ALPHABET, 12);

const TICK_MS = 5_000;
// A firing later than this was missed rather than merely late.
const MISFIRE_GRACE_MS = 2 * 60_000;

export interface ScheduledPromptHandle {
  done: Promise<{ stopReason?: string }>;
  // True while this prompt is the turn the agent is working on.
  isRunning(): boolean;
  isBlocked(): boolean;
  cancel(): Promise<void>;
  // Surfaces a session that failed where nobody would otherwise look.
  reveal(): void;
}

export interface ScheduledSession {
  sessionId: string;
  // Set when this run started it.
  created?: ScheduleTarget["new"];
  run(prompt: string, opts: { ancillary: boolean }): ScheduledPromptHandle;
}

export class TargetGoneError extends Error {}

export type OwnerState = "ready" | "waiting" | "gone";

export interface RunChange {
  scheduleId: string;
  runId?: string;
  sessionId?: string;
  status: ScheduleRun["status"] | "suspended";
  error?: string;
}

export interface SchedulerHost {
  // What an existing session runs with; undefined when there is no such session.
  describeSession(sessionId: string): Promise<ScheduleTarget["new"] | undefined>;
  openSession(schedule: Schedule, runId: string): Promise<ScheduledSession>;
  ownerState(schedule: Schedule): OwnerState;
  notifyOwner(owner: ScheduleOwner, change: RunChange): void;
}

export interface SchedulerOptions {
  store: ScheduleStore;
  host: SchedulerHost;
  now?: () => number;
  log?: (message: string) => void;
}

interface ActiveRun {
  scheduleId: string;
  handle?: ScheduledPromptHandle;
  activeMs: number;
  lastTickAt: number;
  abort?: "timeout" | "cancel";
}

export interface StartedRun {
  runId: string;
  sessionId?: string;
}

export class Scheduler {
  private schedules = new Map<string, Schedule>();
  private active = new Map<string, ActiveRun>();
  // The one-time trigger a manual run stands in for, by run id.
  private readonly early = new Map<string, Trigger>();
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private readonly listeners = new Set<() => void>();
  private readonly now: () => number;

  constructor(private readonly opts: SchedulerOptions) {
    this.now = opts.now ?? Date.now;
  }

  async start(): Promise<void> {
    await this.load();
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref?.();
    this.tick();
  }

  async load(): Promise<void> {
    for (const schedule of await this.opts.store.loadAll()) {
      this.schedules.set(schedule.id, schedule);
      let interrupted = false;
      for (const run of schedule.runs.filter(isActiveRun)) {
        run.status = "failed";
        run.error = "interrupted by daemon restart";
        run.completedAt = this.iso();
        interrupted = true;
      }
      if (interrupted) {
        await this.opts.store.write(schedule);
      }
    }
  }

  // Fires when what list() returns may have moved. Returns an unsubscribe.
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // Runs still in flight stay "running" on disk, so the next boot reports them.
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
    }
    await this.opts.store.flush();
  }

  list(): ScheduleView[] {
    return [...this.schedules.values()]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((s) => this.view(s));
  }

  get(id: string): ScheduleView {
    return this.view(this.require(id));
  }

  targetsSession(sessionId: string): boolean {
    for (const s of this.schedules.values()) {
      if (reusableSession(s) === sessionId) {
        return true;
      }
    }
    return false;
  }

  async create(
    input: ScheduleInputData,
    owner: ScheduleOwner,
  ): Promise<ScheduleView> {
    const data = parse(ScheduleInput.safeParse(input));
    checkDate(data.disableAfterDate);
    const at = this.iso();
    const { continueSession, target: given, ...fields } = data;
    let target = given;
    let sessions: Schedule["sessions"];
    if ((given === undefined) === (continueSession === undefined)) {
      throw new ScheduleError("give exactly one of target or continueSession", 400);
    }
    if (continueSession !== undefined) {
      const had = await this.opts.host.describeSession(continueSession);
      if (!had) {
        throw new ScheduleError(`no session ${continueSession}`, 400);
      }
      target = { new: { agentId: had.agentId, cwd: had.cwd }, reuse: true };
      sessions = [{ sessionId: continueSession, createdAt: at, spec: had, adopted: true }];
    }
    const schedule: Schedule = {
      ...fields,
      target: target!,
      ...(sessions ? { sessions } : {}),
      id: `${SCHEDULE_ID_PREFIX}${generateId()}`,
      owner,
      title: data.title ?? data.prompt.split("\n")[0]!.slice(0, 60),
      triggers: this.arm(data.triggers),
      runCount: 0,
      createdAt: at,
      updatedAt: at,
      runs: [],
    };
    const past = schedule.triggers.find(
      (t) => t.kind === "at" && Date.parse(t.time) < this.now() - MISFIRE_GRACE_MS,
    );
    if (past) {
      throw new ScheduleError("that time is in the past", 400);
    }
    this.schedules.set(schedule.id, schedule);
    await this.opts.store.write(schedule);
    this.changed();
    return this.view(schedule);
  }

  async update(id: string, patch: SchedulePatchData): Promise<ScheduleView> {
    const schedule = this.require(id);
    const { triggers, disableAfterRuns, disableAfterDate, ...rest } = parse(
      SchedulePatch.safeParse(patch),
    );
    checkDate(disableAfterDate ?? undefined);
    const armed = triggers === undefined ? undefined : this.arm(triggers);
    const resumed = rest.enabled === true && !schedule.enabled;
    Object.assign(schedule, rest);
    if (disableAfterRuns !== undefined) {
      if (schedule.disableAfterRuns === undefined) {
        schedule.runCount = 0;
      }
      schedule.disableAfterRuns = disableAfterRuns ?? undefined;
    }
    if (disableAfterDate !== undefined) {
      schedule.disableAfterDate = disableAfterDate ?? undefined;
    }
    if (armed !== undefined) {
      schedule.triggers = armed;
      // Rescheduled: the earlier success says nothing about the new time.
      if (armed.some((t) => t.kind === "at")) {
        schedule.ranAt = undefined;
      }
    }
    if (resumed) {
      schedule.runCount = 0;
      this.rearm(schedule);
    }
    if (resumed || rest.target !== undefined) {
      schedule.suspended = undefined;
    }
    await this.save(schedule);
    return this.view(schedule);
  }

  async remove(idOrShort: string): Promise<void> {
    const { id } = this.require(idOrShort);
    for (const [runId, run] of this.active) {
      if (run.scheduleId === id) {
        await this.cancel(id, runId);
      }
    }
    this.schedules.delete(id);
    await this.opts.store.remove(id);
    this.changed();
  }

  async runNow(id: string, idempotencyKey?: string): Promise<StartedRun> {
    const schedule = this.require(id);
    if (idempotencyKey !== undefined) {
      const prior = schedule.runs.find((r) => r.idempotencyKey === idempotencyKey);
      if (prior) {
        return { runId: prior.id, sessionId: prior.sessionId };
      }
    }
    const current = schedule.runs.find(isActiveRun);
    if (current) {
      throw new ScheduleError(`run ${current.id} is still in progress`, 409);
    }
    if (this.opts.host.ownerState(schedule) !== "ready") {
      throw new ScheduleError(`${ownerName(schedule.owner)} is not running`, 409);
    }
    const run = this.newRun(schedule, {
      origin: "manual",
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    });
    const [only, ...others] = schedule.triggers;
    if (only?.kind === "at" && others.length === 0) {
      this.early.set(run.id, only);
    }
    await this.save(schedule);
    await this.execute(schedule, run);
    return { runId: run.id, sessionId: run.sessionId };
  }

  async cancel(id: string, runId: string): Promise<void> {
    const run = this.require(id).runs.find((r) => r.id === runId);
    if (!run) {
      throw new ScheduleError(`no run ${runId}`, 404);
    }
    const active = this.active.get(runId);
    if (!active) {
      throw new ScheduleError(`run ${runId} already finished`, 409);
    }
    active.abort = "cancel";
    await active.handle?.cancel();
  }

  tick(): void {
    if (this.stopped) {
      return;
    }
    this.enforceTimeouts();
    for (const schedule of this.schedules.values()) {
      this.consider(schedule);
    }
  }

  private consider(schedule: Schedule): void {
    const now = this.now();
    if (
      isFinished(schedule) &&
      !schedule.runs.some(isActiveRun) &&
      now - Date.parse(schedule.ranAt!) > FINISHED_RETENTION_MS
    ) {
      this.schedules.delete(schedule.id);
      void this.opts.store.remove(schedule.id);
      this.changed();
      return;
    }
    if (!schedule.enabled) {
      return;
    }
    if (schedule.disableAfterDate && now >= Date.parse(schedule.disableAfterDate)) {
      schedule.enabled = false;
      void this.save(schedule);
      return;
    }
    const state = this.opts.host.ownerState(schedule);
    if (state === "gone") {
      const reason = `${ownerName(schedule.owner)} is disabled or removed`;
      if (schedule.suspended !== reason) {
        this.suspend(schedule, reason);
      }
      return;
    }
    if (schedule.suspended !== undefined) {
      if (!schedule.suspended.endsWith("is disabled or removed")) {
        return;
      }
      schedule.suspended = undefined;
      this.rearm(schedule);
      void this.save(schedule);
    }
    if (state === "waiting") {
      return;
    }
    const due = schedule.triggers.filter(
      (t) => t.nextRunAt !== undefined && Date.parse(t.nextRunAt) <= now,
    );
    if (due.length === 0) {
      return;
    }
    let firing: { trigger: Trigger; scheduledFor: string; catchUp: boolean } | undefined;
    for (const trigger of due) {
      const scheduledFor = trigger.nextRunAt!;
      const catchUp = now - Date.parse(scheduledFor) > MISFIRE_GRACE_MS;
      trigger.nextRunAt = nextAfter(trigger, now);
      if (!catchUp || trigger.misfire !== "skip") {
        firing ??= { trigger, scheduledFor, catchUp };
      }
    }
    if (!firing || schedule.runs.some(isActiveRun)) {
      void this.save(schedule);
      return;
    }
    const run = this.newRun(schedule, {
      origin: "trigger",
      triggerId: firing.trigger.id,
      scheduledFor: firing.scheduledFor,
      catchUp: firing.catchUp,
    });
    schedule.runCount += 1;
    if (
      schedule.disableAfterRuns !== undefined &&
      schedule.runCount >= schedule.disableAfterRuns
    ) {
      schedule.enabled = false;
    }
    // The run record and the advanced trigger times land together, before any work.
    void this.save(schedule)
      .then(() => this.execute(schedule, run))
      .catch((err: unknown) => {
        this.finish(schedule, run, "failed", errorText(err));
      });
  }

  // Resolves once the run has a session and its prompt is queued, not when the
  // turn ends.
  private async execute(schedule: Schedule, run: ScheduleRun): Promise<void> {
    const active: ActiveRun = {
      scheduleId: schedule.id,
      activeMs: 0,
      lastTickAt: this.now(),
    };
    this.active.set(run.id, active);
    let handle: ScheduledPromptHandle;
    try {
      const session = await this.opts.host.openSession(schedule, run.id);
      if (session.created) {
        schedule.sessions = [
          ...(schedule.sessions ?? []),
          { sessionId: session.sessionId, createdAt: this.iso(), spec: session.created },
        ].slice(-SESSION_HISTORY_LIMIT);
      }
      if (this.stopped) {
        return;
      }
      if (active.abort) {
        this.finish(schedule, run, "cancelled");
        return;
      }
      run.sessionId = session.sessionId;
      run.status = "running";
      run.startedAt = this.iso();
      await this.save(schedule);
      // Before the prompt, so the owner knows the session is its own first.
      this.notify(schedule, run);
      handle = session.run(schedule.prompt, { ancillary: schedule.ancillary });
      active.handle = handle;
    } catch (err) {
      this.finish(schedule, run, "failed", errorText(err));
      if (err instanceof TargetGoneError) {
        this.suspend(schedule, errorText(err));
      }
      return;
    }
    void handle.done.then(
      ({ stopReason }) => {
        if (active.abort === "timeout") {
          this.finish(schedule, run, "failed", "timed out");
        } else if (active.abort === "cancel" || stopReason === "cancelled") {
          this.finish(schedule, run, "cancelled");
        } else if (stopReason === "error" || stopReason === "refusal") {
          this.finish(schedule, run, "failed", `turn ended with ${stopReason}`);
        } else {
          this.finish(schedule, run, "completed");
        }
      },
      (err: unknown) => {
        this.finish(schedule, run, "failed", errorText(err));
      },
    );
  }

  private enforceTimeouts(): void {
    const now = this.now();
    for (const [runId, active] of this.active) {
      const elapsed = now - active.lastTickAt;
      active.lastTickAt = now;
      const handle = active.handle;
      if (!handle || active.abort || !handle.isRunning() || handle.isBlocked()) {
        continue;
      }
      // Capped so a suspended laptop does not count as time the agent spent.
      active.activeMs += Math.min(elapsed, TICK_MS * 2);
      const minutes =
        this.schedules.get(active.scheduleId)?.timeoutMinutes ??
        DEFAULT_TIMEOUT_MINUTES;
      if (active.activeMs < minutes * 60_000) {
        continue;
      }
      active.abort = "timeout";
      void handle.cancel().catch((err: unknown) => {
        this.opts.log?.(`cancelling timed out run ${runId}: ${errorText(err)}`);
      });
    }
  }

  private newRun(
    schedule: Schedule,
    fields: Partial<ScheduleRun> & { origin: ScheduleRun["origin"] },
  ): ScheduleRun {
    const run: ScheduleRun = {
      id: `run_${generateId()}`,
      status: "pending",
      createdAt: this.iso(),
      ...fields,
    };
    schedule.runs.push(run);
    const excess = schedule.runs.length - RUN_HISTORY_LIMIT;
    if (excess > 0) {
      schedule.runs.splice(0, excess);
    }
    return run;
  }

  private finish(
    schedule: Schedule,
    run: ScheduleRun,
    status: "completed" | "failed" | "cancelled",
    error?: string,
  ): void {
    const active = this.active.get(run.id);
    this.active.delete(run.id);
    const early = this.early.get(run.id);
    this.early.delete(run.id);
    if (this.stopped) {
      return;
    }
    run.status = status;
    run.completedAt = this.iso();
    if (status === "completed") {
      schedule.ranAt = run.completedAt;
      // Not if the triggers were replaced while it ran.
      if (early && schedule.triggers.includes(early)) {
        early.nextRunAt = undefined;
      }
    }
    if (error !== undefined) {
      run.error = error;
      this.opts.log?.(`schedule ${schedule.id} run ${run.id} failed: ${error}`);
    }
    if (status === "failed") {
      active?.handle?.reveal();
    }
    if (this.schedules.has(schedule.id)) {
      void this.save(schedule);
      this.notify(schedule, run);
    }
  }

  private suspend(schedule: Schedule, reason: string): void {
    schedule.suspended = reason;
    void this.save(schedule);
    this.opts.host.notifyOwner(schedule.owner, {
      scheduleId: schedule.id,
      status: "suspended",
      error: reason,
    });
  }

  private notify(schedule: Schedule, run: ScheduleRun): void {
    this.opts.host.notifyOwner(schedule.owner, {
      scheduleId: schedule.id,
      runId: run.id,
      status: run.status,
      ...(run.sessionId !== undefined ? { sessionId: run.sessionId } : {}),
      ...(run.error !== undefined ? { error: run.error } : {}),
    });
  }

  private arm(inputs: Array<ReturnType<typeof TriggerInput.parse>>): Trigger[] {
    return inputs.map((input, i) => {
      const trigger: Trigger = { ...input, id: input.id ?? `t${i + 1}` };
      try {
        if (trigger.kind === "cron") {
          parseCron(trigger.expression);
          trigger.nextRunAt = nextAfter(trigger, this.now());
        } else {
          const time = Date.parse(trigger.time);
          if (Number.isNaN(time)) {
            throw new Error(`invalid time "${trigger.time}"`);
          }
          trigger.nextRunAt = new Date(time).toISOString();
        }
      } catch (err) {
        throw new ScheduleError(errorText(err), 400);
      }
      return trigger;
    });
  }

  // Recompute cron times from now, so a pause is not followed by catch-ups.
  private rearm(schedule: Schedule): void {
    for (const trigger of schedule.triggers) {
      if (trigger.kind === "cron") {
        trigger.nextRunAt = nextAfter(trigger, this.now());
      }
    }
  }

  private view(schedule: Schedule): ScheduleView {
    const next = schedule.triggers
      .map((t) => t.nextRunAt)
      .filter((t): t is string => t !== undefined)
      .sort()[0];
    const waiting =
      schedule.enabled && this.opts.host.ownerState(schedule) === "waiting";
    return {
      ...structuredClone(schedule),
      ...(next !== undefined && schedule.enabled && !schedule.suspended
        ? { nextRunAt: next }
        : {}),
      ...(waiting ? { waitingOn: ownerName(schedule.owner) } : {}),
    };
  }

  private require(id: string): Schedule {
    const schedule = this.schedules.get(id) ?? this.schedules.get(`${SCHEDULE_ID_PREFIX}${id}`);
    if (!schedule) {
      throw new ScheduleError(`no schedule ${id}`, 404);
    }
    return schedule;
  }

  private save(schedule: Schedule): Promise<void> {
    if (!this.schedules.has(schedule.id)) {
      return Promise.resolve();
    }
    schedule.updatedAt = this.iso();
    this.changed();
    return this.opts.store.write(schedule);
  }

  private changed(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }
}

export function ownerName(owner: ScheduleOwner): string {
  if (owner.kind === "user") {
    return "user";
  }
  if (owner.kind === "session") {
    return owner.sessionId;
  }
  return owner.name;
}

function nextAfter(trigger: Trigger, after: number): string | undefined {
  if (trigger.kind !== "cron") {
    return undefined;
  }
  const next = nextCronTime(trigger.expression, trigger.timeZone, after);
  return next === undefined ? undefined : new Date(next).toISOString();
}

function checkDate(value: string | undefined): void {
  if (value !== undefined && Number.isNaN(Date.parse(value))) {
    throw new ScheduleError(`invalid date "${value}"`, 400);
  }
}

function parse<T>(
  result: { success: true; data: T } | { success: false; error: { message: string } },
): T {
  if (!result.success) {
    throw new ScheduleError(result.error.message, 400);
  }
  return result.data;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
