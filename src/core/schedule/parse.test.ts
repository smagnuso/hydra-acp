import { describe, expect, it } from "vitest";
import { buildTriggers, parseSlashSchedule } from "./parse.js";

const NOW = Date.parse("2026-03-02T08:00:00Z");

describe("schedule input", () => {
  it("turns friendly forms into triggers", () => {
    expect(buildTriggers({ in: "2h" }, "UTC", NOW)).toEqual([
      { kind: "at", time: "2026-03-02T10:00:00.000Z" },
    ]);
    expect(buildTriggers({ at: "07:00" }, "UTC", NOW)).toEqual([
      { kind: "at", time: "2026-03-03T07:00:00.000Z" },
    ]);
    expect(buildTriggers({ weekdays: "09:30" }, "UTC", NOW)).toEqual([
      { kind: "cron", expression: "30 9 * * 1-5", timeZone: "UTC" },
    ]);
    expect(buildTriggers({}, "UTC", NOW)).toEqual([]);
  });

  it("parses the slash command", () => {
    expect(parseSlashSchedule('--new --cron "0 9 * * *" summarize --all')).toEqual({
      verb: "add",
      fresh: true,
      reuse: false,
      flags: { cron: "0 9 * * *" },
      prompt: "summarize --all",
    });
    expect(parseSlashSchedule("run sched_1")).toEqual({ verb: "run", id: "sched_1" });
    expect(() => parseSlashSchedule("check the build")).toThrow("usage");
    expect(() => parseSlashSchedule("--bogus 1 x")).toThrow("usage");
  });
});
