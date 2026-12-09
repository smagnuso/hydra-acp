import { describe, expect, it } from "vitest";
import { ParkedSessions } from "./parked-sessions.js";

const scroll = (offset: number) => ({ offset, max: 100 });

describe("ParkedSessions", () => {
  it("merges patches and clears a part set to undefined", () => {
    const p = new ParkedSessions();
    p.update("a", { scroll: scroll(5) }, 10);
    p.update("a", { view: { editDiffs: new Map(), toolsExpanded: new Set(["t"]) } }, 10);
    p.update("a", { scroll: undefined }, 10);
    const got = p.take("a");
    expect(got?.scroll).toBeUndefined();
    expect(got?.view?.toolsExpanded.has("t")).toBe(true);
  });

  it("drops a record that ends up empty", () => {
    const p = new ParkedSessions();
    p.update("a", { scroll: scroll(5) }, 10);
    p.update("a", { scroll: undefined }, 10);
    expect(p.size).toBe(0);
  });

  it("take removes the record", () => {
    const p = new ParkedSessions();
    p.update("a", { scroll: scroll(5) }, 10);
    expect(p.take("a")).toBeDefined();
    expect(p.take("a")).toBeUndefined();
  });

  it("evicts the least recently updated beyond the cap", () => {
    const p = new ParkedSessions();
    p.update("a", { scroll: scroll(1) }, 2);
    p.update("b", { scroll: scroll(2) }, 2);
    p.update("a", { scroll: scroll(3) }, 2);
    const evicted = p.update("c", { scroll: scroll(4) }, 2);
    expect(evicted.map(([id]) => id)).toEqual(["b"]);
    expect(p.take("a")?.scroll?.offset).toBe(3);
  });

  it("drain empties and returns everything", () => {
    const p = new ParkedSessions();
    p.update("a", { scroll: scroll(1) }, 10);
    p.update("b", { scroll: scroll(2) }, 10);
    expect(p.drain()).toHaveLength(2);
    expect(p.size).toBe(0);
  });
});
