import { afterEach, describe, expect, it, vi } from "vitest";
import { ComposerSelection } from "./composer-selection.js";
import { computePromptVisualRows } from "./screen.js";

// Editor painted from screen row 10, text starting in column 3.
function editor(lines: string[], opts: { enabled?: boolean; room?: number } = {}) {
  const visualRows = computePromptVisualRows(lines, opts.room ?? 40);
  const copied: string[] = [];
  const selection = new ComposerSelection({
    enabled: () => opts.enabled ?? true,
    buffer: () => lines,
    geometry: () => ({
      top: 10,
      rows: visualRows.length,
      width: 80,
      windowStart: 0,
      visualRows,
    }),
    repaint: () => undefined,
    copy: (text) => copied.push(text),
  });
  const at = (row: number, col: number) => ({ x: col + 3, y: 10 + row });
  const click = (row: number, col: number): boolean => {
    selection.press(at(row, col));
    return selection.release(at(row, col));
  };
  const drag = (from: [number, number], to: [number, number]): void => {
    selection.press(at(...from));
    selection.drag(at(...to));
    selection.release(at(...to));
  };
  return { selection, visualRows, copied, at, click, drag };
}

const LINES = ["alpha beta-gamma, delta", "second line here"];

describe("ComposerSelection", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("copies a drag in either direction, across lines", () => {
    const e = editor(LINES);
    e.drag([0, 6], [1, 6]);
    e.drag([1, 6], [0, 6]);
    expect(e.copied).toEqual(["beta-gamma, delta\nsecond", "beta-gamma, delta\nsecond"]);
  });

  it("snaps a drag outside the editor to the nearest cell", () => {
    const e = editor(LINES);
    e.selection.press(e.at(0, 6));
    e.selection.drag({ x: 500, y: 99 });
    e.selection.release(null);
    expect(e.copied).toEqual(["beta-gamma, delta\nsecond line here"]);
  });

  it("does not copy on a plain click", () => {
    const e = editor(LINES);
    expect(e.click(0, 2)).toBe(false);
    expect(e.copied).toEqual([]);
    expect(e.selection.active).toBe(false);
  });

  it("selects a word, then the line, on repeat clicks", () => {
    const e = editor(LINES);
    e.click(0, 8);
    e.click(0, 8);
    e.click(0, 8);
    expect(e.copied).toEqual(["beta-gamma", "alpha beta-gamma, delta"]);
  });

  it("still selects the line when the word click landed on a space", () => {
    const e = editor(LINES);
    e.click(0, 5);
    e.click(0, 5);
    e.click(0, 5);
    expect(e.copied).toEqual(["alpha beta-gamma, delta"]);
  });

  it("starts over once the repeat window has passed", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    const e = editor(LINES);
    e.click(0, 2);
    now.mockReturnValue(2000);
    e.click(0, 2);
    expect(e.copied).toEqual([]);
  });

  it("extends a held double-click by whole words", () => {
    const e = editor(LINES);
    e.click(0, 8);
    e.drag([0, 8], [0, 20]);
    e.click(1, 0);
    e.click(0, 8);
    e.drag([0, 8], [0, 1]);
    expect(e.copied).toEqual(["beta-gamma, delta", "alpha beta-gamma"]);
  });

  it("extends a held triple-click by whole lines", () => {
    const e = editor(LINES);
    e.click(0, 8);
    e.click(0, 8);
    e.drag([0, 8], [1, 2]);
    expect(e.copied.at(-1)).toBe(LINES.join("\n"));
  });

  it("reports the selected part of each soft-wrapped row", () => {
    const e = editor(["abcdefghij"], { room: 4 });
    e.selection.press(e.at(0, 2));
    e.selection.drag(e.at(2, 1));
    expect(e.visualRows.map((vr) => e.selection.rowRange(vr))).toEqual([
      { start: 2, end: 4 },
      { start: 0, end: 4 },
      { start: 0, end: 1 },
    ]);
  });

  it("drops a drag whose release never arrived on the next press elsewhere", () => {
    const e = editor(LINES);
    e.selection.press(e.at(0, 0));
    e.selection.drag(e.at(0, 5));
    expect(e.selection.press({ x: 3, y: 9 })).toBe(false);
    expect(e.selection.pressed).toBe(false);
    expect(e.copied).toEqual([]);
  });

  it("ignores presses when disabled or off the editor", () => {
    expect(editor(LINES, { enabled: false }).selection.press({ x: 3, y: 10 })).toBe(false);
    expect(editor(LINES).selection.press({ x: 3, y: 9 })).toBe(false);
  });
});
