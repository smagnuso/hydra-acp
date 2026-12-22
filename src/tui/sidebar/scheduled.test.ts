import { describe, expect, it } from "vitest";
import type { ScheduleView } from "../../core/schedule/types.js";
import { scheduledFor } from "./scheduled.js";

const schedule = (title: string, over: Partial<ScheduleView> = {}): ScheduleView =>
  ({
    title,
    enabled: true,
    target: { new: {}, reuse: true },
    sessions: [{ sessionId: "me", createdAt: "", spec: {} }],
    nextRunAt: "2026-03-02T09:00:00Z",
    ...over,
  }) as ScheduleView;

describe("scheduledFor", () => {
  it("lists what will run here, soonest first", () => {
    const listed = scheduledFor(
      [
        schedule("stuck", { suspended: "gone", nextRunAt: undefined }),
        schedule("later", { nextRunAt: "2026-03-03T09:00:00Z" }),
        schedule("soon"),
        schedule("off", { enabled: false }),
        schedule("done", { nextRunAt: undefined }),
        schedule("fresh", { target: { new: {} } }),
        schedule("elsewhere", { sessions: [{ sessionId: "other", createdAt: "", spec: {} }] }),
      ],
      "me",
    );
    expect(listed.map((e) => e.title)).toEqual(["soon", "later", "stuck"]);
    expect(listed.at(-1)).toEqual({ title: "stuck", suspended: true });
  });
});
