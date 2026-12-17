import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CwdSourceList } from "./cwd-source-list.js";

const A = { name: "a", command: ["a"] };
const B = { name: "b", command: ["b"] };

function setup(sources = [A]) {
  const calls: { name: string; query: string; resolve: (v: string[]) => void }[] = [];
  const run = (s: { name: string }, query: string) =>
    new Promise<string[]>((resolve) => {
      calls.push({ name: s.name, query, resolve });
    });
  const onChange = vi.fn();
  const list = new CwdSourceList(sources, run, onChange, 100);
  return { list, calls, onChange };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("CwdSourceList", () => {
  it("is unavailable without sources and never opens", () => {
    const { list, calls } = setup([]);
    list.open();
    expect(list.available).toBe(false);
    expect(list.active).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("queries immediately on open and selects the first result", async () => {
    const { list, calls } = setup();
    list.open();
    expect(list.loading).toBe(true);
    expect(calls[0]).toMatchObject({ name: "a", query: "" });
    calls[0]!.resolve(["/x/", "/y/"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(list.loading).toBe(false);
    expect(list.selected).toBe("/x/");
  });

  it("debounces typing into one query", async () => {
    const { list, calls } = setup();
    list.open();
    calls[0]!.resolve([]);
    await vi.advanceTimersByTimeAsync(0);
    list.setQuery("a");
    list.setQuery("ab");
    await vi.advanceTimersByTimeAsync(99);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.query).toBe("ab");
  });

  it("drops a result that arrives after a newer query", async () => {
    const { list, calls } = setup();
    list.open();
    calls[0]!.resolve(["/old/"]);
    await vi.advanceTimersByTimeAsync(0);
    list.setQuery("n");
    await vi.advanceTimersByTimeAsync(101);
    list.setQuery("ne");
    await vi.advanceTimersByTimeAsync(101);
    calls[2]!.resolve(["/ne/"]);
    await vi.advanceTimersByTimeAsync(0);
    calls[1]!.resolve(["/n-stale/"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(list.candidates).toEqual(["/ne/"]);
  });

  it("drops a result that lands after close", async () => {
    const { list, calls } = setup();
    list.open();
    list.close();
    calls[0]!.resolve(["/late/"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(list.candidates).toEqual([]);
    expect(list.active).toBe(false);
  });

  it("moves with wraparound and reports a visible window", async () => {
    const { list, calls } = setup();
    list.open();
    calls[0]!.resolve(["/1/", "/2/", "/3/", "/4/", "/5/"]);
    await vi.advanceTimersByTimeAsync(0);
    list.move(-1);
    expect(list.selected).toBe("/5/");
    list.move(1);
    expect(list.selected).toBe("/1/");
    list.move(4);
    expect(list.visible(3)).toEqual({ items: ["/3/", "/4/", "/5/"], start: 2 });
  });

  it("cycles sources and re-queries the next one", async () => {
    const { list, calls } = setup([A, B]);
    list.open();
    calls[0]!.resolve(["/a/"]);
    await vi.advanceTimersByTimeAsync(0);
    list.cycleSource();
    expect(calls[1]).toMatchObject({ name: "b" });
    expect(list.sourceName).toBe("b");
    list.cycleSource();
    expect(list.sourceName).toBe("a");
  });

  it("does not cycle with a single source", async () => {
    const { list, calls } = setup();
    list.open();
    list.cycleSource();
    expect(calls).toHaveLength(1);
  });

  it("treats a rejected run as no candidates", async () => {
    const onChange = vi.fn();
    const list = new CwdSourceList([A], () => Promise.reject(new Error("x")), onChange);
    list.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(list.loading).toBe(false);
    expect(list.candidates).toEqual([]);
  });
});
