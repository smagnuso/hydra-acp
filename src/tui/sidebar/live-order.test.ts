import { describe, expect, it } from "vitest";
import { sortLiveSessions, stepLiveSession } from "./gadgets.js";

const row = (id: string, o: Partial<{ blocked: boolean; busy: boolean; armed: boolean }> = {}) => ({
  id,
  blocked: false,
  busy: false,
  armed: false,
  ...o,
});

describe("sortLiveSessions", () => {
  it("orders by state, then by id, whatever order the daemon listed them in", () => {
    const a = [row("c"), row("a"), row("b", { busy: true })];
    const b = [row("a"), row("b", { busy: true }), row("c")];
    const ids = (l: typeof a) => sortLiveSessions(l, (e) => e.id).map((e) => e.id);
    expect(ids(a)).toEqual(["b", "a", "c"]);
    expect(ids(b)).toEqual(["b", "a", "c"]);
  });
});

describe("stepLiveSession", () => {
  const live = [row("b", { busy: true }), row("a"), row("d")];

  it("steps through the sorted order and wraps", () => {
    expect(stepLiveSession(live, "a", "next")).toBe("d");
    expect(stepLiveSession(live, "d", "next")).toBe("b");
    expect(stepLiveSession(live, "b", "prev")).toBe("d");
  });

  it("steps from where a cold current session would sort", () => {
    expect(stepLiveSession(live, "c", "next")).toBe("d");
    expect(stepLiveSession(live, "c", "prev")).toBe("a");
  });

  it("leaves a cold session for the only live one", () => {
    expect(stepLiveSession([row("a")], "c", "next")).toBe("a");
    expect(stepLiveSession([row("a")], "c", "prev")).toBe("a");
  });

  it("has nowhere to go when the current session is the only one", () => {
    expect(stepLiveSession([row("a")], "a", "next")).toBeUndefined();
    expect(stepLiveSession([], "c", "next")).toBeUndefined();
  });
});

describe("cold unread rows", () => {
  it("sort where they will land once revived, so a jump to one does not move it", () => {
    const live = [row("z"), { ...row("a"), cold: true }, row("m", { busy: true })];
    expect(sortLiveSessions(live, (e) => e.id).map((e) => e.id)).toEqual(["m", "a", "z"]);
    expect(stepLiveSession(live, "m", "next")).toBe("a");
    expect(stepLiveSession(live, "a", "next")).toBe("z");
  });
});
