import { describe, expect, it } from "vitest";
import { sortLiveSessions, stepLiveSession } from "./gadgets.js";

const at = (day: number) => `2026-12-0${day}T00:00:00.000Z`;
const row = (id: string, day?: number) =>
  day === undefined ? { id } : { id, createdAt: at(day) };
const ids = (l: { id: string; createdAt?: string }[]) =>
  sortLiveSessions(l, (e) => e.id).map((e) => e.id);

describe("sortLiveSessions", () => {
  it("orders oldest first, whatever order the daemon listed them in", () => {
    expect(ids([row("c", 3), row("a", 1), row("b", 2)])).toEqual(["a", "b", "c"]);
    expect(ids([row("b", 2), row("c", 3), row("a", 1)])).toEqual(["a", "b", "c"]);
  });

  it("puts rows with no creation time last, by id", () => {
    expect(ids([row("z"), row("y"), row("m", 1)])).toEqual(["m", "y", "z"]);
  });
});

describe("stepLiveSession", () => {
  const live = [row("b", 2), row("a", 1), row("d", 4)];

  it("steps through creation order and wraps", () => {
    expect(stepLiveSession(live, row("a", 1), "next")).toBe("b");
    expect(stepLiveSession(live, row("d", 4), "next")).toBe("a");
    expect(stepLiveSession(live, row("a", 1), "prev")).toBe("d");
  });

  it("steps from where an absent cold current session would sort", () => {
    expect(stepLiveSession(live, row("c", 3), "next")).toBe("d");
    expect(stepLiveSession(live, row("c", 3), "prev")).toBe("b");
  });

  it("leaves a cold session for the only live one", () => {
    expect(stepLiveSession([row("a", 1)], row("c", 3), "next")).toBe("a");
    expect(stepLiveSession([row("a", 1)], row("c", 3), "prev")).toBe("a");
  });

  it("has nowhere to go when the current session is the only one", () => {
    expect(stepLiveSession([row("a", 1)], row("a", 1), "next")).toBeUndefined();
    expect(stepLiveSession([], row("c", 3), "next")).toBeUndefined();
  });
});
