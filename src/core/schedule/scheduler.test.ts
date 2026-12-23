import { describe, expect, it } from "vitest";
import { OwnerState, RunChange, Scheduler, TargetGoneError } from "./scheduler.js";
import type { ScheduleStore } from "./store.js";
import type { Schedule } from "./types.js";

const START = Date.parse("2026-03-02T08:00:00Z");
const MINUTE = 60_000;

function harness(saved: Schedule[] = []) {
  const state = {
    now: START,
    owner: "ready" as OwnerState,
    blocked: false,
    gone: false,
    cancelled: 0,
    revealed: 0,
    prompts: [] as string[],
    changes: [] as RunChange[],
    finish: (_reason: string): void => undefined,
  };
  const files = new Map(saved.map((s) => [s.id, structuredClone(s)]));
  const store = {
    loadAll: async () => [...files.values()].map((s) => structuredClone(s)),
    write: async (s: Schedule) => {
      files.set(s.id, structuredClone(s));
    },
    remove: async (id: string) => {
      files.delete(id);
    },
    flush: async () => undefined,
  } as unknown as ScheduleStore;
  const scheduler = new Scheduler({
    store,
    now: () => state.now,
    host: {
      describeSession: async () => ({ agentId: "a", cwd: "/w" }),
      openSession: async () => {
        if (state.gone) {
          throw new TargetGoneError("target session gone");
        }
        return {
          sessionId: "hydra_session_x",
          run: (prompt) => {
            state.prompts.push(prompt);
            let settle: (v: { stopReason: string }) => void = () => undefined;
            const done = new Promise<{ stopReason: string }>((r) => {
              settle = r;
            });
            state.finish = (stopReason) => settle({ stopReason });
            return {
              done,
              isRunning: () => true,
              isBlocked: () => state.blocked,
              cancel: async () => {
                state.cancelled += 1;
                settle({ stopReason: "cancelled" });
              },
              reveal: () => {
                state.revealed += 1;
              },
            };
          },
        };
      },
      ownerState: () => state.owner,
      notifyOwner: (_owner, change) => {
        state.changes.push(change);
      },
    },
  });
  const settle = async (): Promise<void> => {
    await new Promise((r) => setTimeout(r, 0));
  };
  const advance = async (ms: number): Promise<void> => {
    state.now += ms;
    scheduler.tick();
    await settle();
  };
  return { scheduler, state, files, advance, settle };
}

const hourly = {
  prompt: "go",
  target: { new: {} },
  triggers: [{ kind: "cron" as const, expression: "0 * * * *", timeZone: "UTC" }],
};

describe("scheduler", () => {
  it("fires once when due and records the outcome", async () => {
    const h = harness();
    const { id } = await h.scheduler.create(hourly, { kind: "user" });
    await h.advance(59 * MINUTE);
    expect(h.state.prompts).toEqual([]);
    await h.advance(MINUTE);
    expect(h.state.prompts).toEqual(["go"]);
    h.state.finish("end_turn");
    await h.settle();
    const s = h.scheduler.get(id);
    expect(s.runs.map((r) => r.status)).toEqual(["completed"]);
    expect(s.id).toMatch(/^sched_[0-9A-Za-z]{12}$/);
    expect(s.runs[0]!.id).toMatch(/^run_[0-9A-Za-z]{12}$/);
    expect(s.nextRunAt).toBe("2026-03-02T10:00:00.000Z");
  });

  it("runs one catch-up however many were missed", async () => {
    const h = harness();
    const { id } = await h.scheduler.create(hourly, { kind: "user" });
    await h.advance(5 * 60 * MINUTE + 30 * MINUTE);
    expect(h.scheduler.get(id).runs).toMatchObject([{ catchUp: true }]);
  });

  it("drops missed runs under the skip policy", async () => {
    const h = harness();
    const { id } = await h.scheduler.create(
      { ...hourly, triggers: [{ ...hourly.triggers[0]!, misfire: "skip" }] },
      { kind: "user" },
    );
    await h.advance(90 * MINUTE);
    expect(h.scheduler.get(id).runs).toEqual([]);
  });

  it("skips a firing while the previous run is going", async () => {
    const h = harness();
    const { id } = await h.scheduler.create(hourly, { kind: "user" });
    await h.advance(60 * MINUTE);
    await h.advance(60 * MINUTE);
    expect(h.scheduler.get(id).runs).toHaveLength(1);
    await expect(h.scheduler.runNow(id)).rejects.toThrow("still in progress");
  });

  it("times out, but not while blocked on the user", async () => {
    const h = harness();
    const { id } = await h.scheduler.create(
      { ...hourly, triggers: [], timeoutMinutes: 1 },
      { kind: "user" },
    );
    await h.scheduler.runNow(id);
    h.state.blocked = true;
    for (let i = 0; i < 20; i += 1) {
      await h.advance(10_000);
    }
    expect(h.state.cancelled).toBe(0);
    h.state.blocked = false;
    for (let i = 0; i < 7; i += 1) {
      await h.advance(10_000);
    }
    expect(h.state.cancelled).toBe(1);
    expect(h.scheduler.get(id).runs[0]).toMatchObject({ status: "failed", error: "timed out" });
    expect(h.state.revealed).toBe(1);
  });

  it("holds an extension's firing while it is down, then catches up", async () => {
    const h = harness();
    const { id } = await h.scheduler.create(hourly, { kind: "extension", name: "e" });
    h.state.owner = "waiting";
    await h.advance(3 * 60 * MINUTE);
    expect(h.scheduler.get(id)).toMatchObject({ runs: [], waitingOn: "e" });
    h.state.owner = "ready";
    await h.advance(MINUTE);
    expect(h.scheduler.get(id).runs).toMatchObject([{ catchUp: true }]);
    expect(h.state.changes.map((c) => c.status)).toEqual(["running"]);
  });

  it("suspends a removed owner's schedule and resumes without a backlog", async () => {
    const h = harness();
    const { id } = await h.scheduler.create(hourly, { kind: "extension", name: "e" });
    h.state.owner = "gone";
    await h.advance(3 * 60 * MINUTE + 30 * MINUTE);
    expect(h.scheduler.get(id).suspended).toContain("disabled or removed");
    h.state.owner = "ready";
    await h.advance(MINUTE);
    expect(h.scheduler.get(id).suspended).toBeUndefined();
    expect(h.scheduler.get(id).runs).toEqual([]);
  });

  it("suspends when the target session is gone", async () => {
    const h = harness();
    h.state.gone = true;
    const { id } = await h.scheduler.create(
      { ...hourly, target: undefined, continueSession: "s" },
      { kind: "user" },
    );
    await h.advance(60 * MINUTE);
    expect(h.scheduler.get(id)).toMatchObject({
      suspended: "target session gone",
      runs: [{ status: "failed" }],
    });
    expect(h.scheduler.targetsSession("s")).toBe(true);
  });

  it("disables after the allowed runs; manual runs do not count", async () => {
    const h = harness();
    const { id } = await h.scheduler.create(
      { ...hourly, disableAfterRuns: 1 },
      { kind: "user" },
    );
    await h.scheduler.runNow(id, "k");
    h.state.finish("end_turn");
    await h.settle();
    expect(await h.scheduler.runNow(id, "k")).toMatchObject({ sessionId: "hydra_session_x" });
    expect(h.state.prompts).toHaveLength(1);
    await h.advance(60 * MINUTE);
    expect(h.scheduler.get(id)).toMatchObject({ enabled: false, runCount: 1 });
  });

  it("removes a completed one-time schedule after a few days, not a failed one", async () => {
    const h = harness();
    const once = {
      prompt: "go",
      target: { new: {} },
      triggers: [{ kind: "at" as const, time: new Date(START + MINUTE).toISOString() }],
    };
    const ok = await h.scheduler.create(once, { kind: "user" });
    await h.advance(MINUTE);
    h.state.finish("end_turn");
    await h.settle();
    const bad = await h.scheduler.create(
      { ...once, triggers: [{ kind: "at", time: new Date(h.state.now + MINUTE).toISOString() }] },
      { kind: "user" },
    );
    await h.advance(MINUTE);
    h.state.finish("error");
    await h.settle();
    await h.advance(2 * 24 * 60 * MINUTE);
    expect(h.scheduler.list()).toHaveLength(2);
    await h.advance(2 * 24 * 60 * MINUTE);
    expect(h.scheduler.list().map((s) => s.id)).toEqual([bad.id]);
    expect(h.files.has(ok.id)).toBe(false);
  });

  it("uses up a lone one-time trigger on a successful manual run", async () => {
    const h = harness();
    const { id } = await h.scheduler.create(
      { prompt: "go", target: { new: {} }, triggers: [{ kind: "at", time: new Date(START + 60 * MINUTE).toISOString() }] },
      { kind: "user" },
    );
    const run = async (stopReason: string) => {
      await h.scheduler.runNow(id);
      await h.settle();
      h.state.finish(stopReason);
      await h.settle();
      return h.scheduler.get(id);
    };
    expect((await run("error")).nextRunAt).toBeDefined();
    expect((await run("end_turn")).nextRunAt).toBeUndefined();
    await h.advance(60 * MINUTE);
    expect(h.state.prompts).toHaveLength(2);
  });

  it("marks a run interrupted by a restart as failed and does not repeat it", async () => {
    const first = harness();
    const { id } = await first.scheduler.create(hourly, { kind: "user" });
    await first.advance(60 * MINUTE);
    const second = harness([...first.files.values()]);
    second.state.now = first.state.now + MINUTE;
    await second.scheduler.load();
    second.scheduler.tick();
    await second.settle();
    expect(second.state.prompts).toEqual([]);
    expect(second.scheduler.get(id).runs).toMatchObject([
      { status: "failed", error: "interrupted by daemon restart" },
    ]);
  });
});
