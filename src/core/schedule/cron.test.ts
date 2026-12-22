import { describe, expect, it } from "vitest";
import { nextCronTime, parseCron } from "./cron.js";

const next = (expr: string, zone: string, after: string): string | undefined => {
  const ms = nextCronTime(expr, zone, Date.parse(after));
  return ms === undefined ? undefined : new Date(ms).toISOString();
};

describe("cron", () => {
  it("returns the first match strictly after the given time", () => {
    expect(next("30 9 * * *", "UTC", "2026-03-02T09:29:59Z")).toBe("2026-03-02T09:30:00.000Z");
    expect(next("30 9 * * *", "UTC", "2026-03-02T09:30:00Z")).toBe("2026-03-03T09:30:00.000Z");
  });

  it("evaluates in the named zone", () => {
    expect(next("0 3 * * *", "America/Los_Angeles", "2026-01-10T00:00:00Z")).toBe(
      "2026-01-10T11:00:00.000Z",
    );
  });

  it("ORs day-of-month and day-of-week when both are restricted", () => {
    // 2026-03-06 is a Friday, earlier than the 15th.
    expect(next("0 0 15 * FRI", "UTC", "2026-03-02T00:00:00Z")).toBe("2026-03-06T00:00:00.000Z");
  });

  it("accepts names, lists, ranges, steps and 7 as Sunday", () => {
    expect([...parseCron("*/20 1-3,5 * JAN-MAR 7").minute]).toEqual([0, 20, 40]);
    expect([...parseCron("0 1-3,5 * * *").hour]).toEqual([1, 2, 3, 5]);
    expect([...parseCron("0 0 * * 7").dayOfWeek]).toEqual([0]);
  });

  it("does not fire for a minute daylight saving skips", () => {
    // US clocks jump from 02:00 to 03:00 on 2026-03-08.
    expect(next("30 2 * * *", "America/Los_Angeles", "2026-03-07T11:00:00Z")).toBe(
      "2026-03-09T09:30:00.000Z",
    );
  });

  it("fires for both instants of a repeated minute", () => {
    // 01:30 happens twice on 2026-11-01.
    const first = next("30 1 * * *", "America/Los_Angeles", "2026-11-01T07:00:00Z")!;
    expect(first).toBe("2026-11-01T08:30:00.000Z");
    expect(next("30 1 * * *", "America/Los_Angeles", first)).toBe("2026-11-01T09:30:00.000Z");
  });

  it("does not overshoot midnight across a short day", () => {
    expect(next("5 0 9 3 *", "America/Los_Angeles", "2026-03-07T12:00:00Z")).toBe(
      "2026-03-09T07:05:00.000Z",
    );
  });

  it("finds a rare date and gives up on an impossible one", () => {
    expect(next("0 0 29 2 *", "UTC", "2026-01-01T00:00:00Z")).toBe("2028-02-29T00:00:00.000Z");
    expect(next("0 0 30 2 *", "UTC", "2026-01-01T00:00:00Z")).toBeUndefined();
  });

  it("rejects bad input", () => {
    expect(() => parseCron("* * * *")).toThrow();
    expect(() => parseCron("60 * * * *")).toThrow();
    expect(() => parseCron("5/2 * * * *")).toThrow();
    expect(() => nextCronTime("* * * * *", "Nowhere/Nope", 0)).toThrow();
  });
});
