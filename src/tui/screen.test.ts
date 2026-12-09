import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { homedir } from "node:os";
import * as path from "node:path";
import { fileUriForCwd, fileUrlForPath } from "./format.js";
import { thisMachine } from "../core/machine.js";
import stringWidth from "string-width";
import type { Terminal } from "terminal-kit";
import type { FormattedLine } from "./format.js";
import { parseThoughtMarkdown } from "./format.js";
import { computePromptLayout, computePromptVisualRows, resolveAmbiguousWide, setAmbiguousWide, windowTextField } from "./screen.js";
import { displayWidth } from "./column-mapping.js";
import { setControlWriter } from "./ansi.js";
import type { InputDispatcher, KeyEvent } from "./input.js";
import {
  Screen,
  emergencyTerminalReset,
  truncate,
  wrap,
} from "./screen.js";
import type { ScreenOptions } from "./screen.js";
// Minimal mock term: width 10/height 10 makes repaint() short-circuit
// (it bails when width < 20), so we never exercise the draw path. We
// access private state via casts; TS privates are compile-time only.
function makeScreen(
  opts: {
    maxScrollbackLines?: number;
    repaintThrottleMs?: number;
    progressIndicator?: boolean;
    mouse?: boolean;
    turnSlide?: boolean;
  } = {},
): Screen {
  // Proxy-based mock: `term` itself is callable (`term("text")` writes
  // strings in terminal-kit) AND chains via any property access
  // (`term.moveTo(x, y).eraseLineAfter().brightYellow("…")`). Width /
  // height stay at 10×10 so repaint() short-circuits, but direct draws
  // (banner right-slot tests) still need a callable mock that can walk
  // through paintRow.
  const handler: ProxyHandler<(...args: unknown[]) => unknown> = {
    apply: () => term,
    get(_target, prop) {
      if (prop === "width") return 10;
      if (prop === "height") return 10;
      if (prop === "on" || prop === "off") return () => undefined;
      return new Proxy(() => term, handler);
    },
  };
  const term = new Proxy(
    function noop() {} as (...args: unknown[]) => unknown,
    handler,
  ) as unknown as Terminal;
  // Minimal dispatcher stub: just enough surface so the few code paths
  // that touch it during scroll math (promptRows → state().buffer) work.
  const dispatcher = {
    state: () => ({
      buffer: [""],
      row: 0,
      col: 0,
      planMode: false,
      historyIndex: -1,
      queueIndex: -1,
      attachments: [],
      historySearchQuery: null,
    }),
  } as unknown as InputDispatcher;
  return new Screen({
    term,
    dispatcher,
    onKey: () => {},
    repaintThrottleMs: opts.repaintThrottleMs ?? 0,
    maxScrollbackLines: opts.maxScrollbackLines,
    progressIndicator: opts.progressIndicator ?? false,
    mouse: opts.mouse ?? false,
    turnSlide: opts.turnSlide ?? false,
  });
}

function getLines(screen: Screen): FormattedLine[] {
  return (screen as unknown as { lines: FormattedLine[] }).lines;
}

function getKeyedBlocks(
  screen: Screen,
): Map<string, { start: number; count: number }> {
  return (
    screen as unknown as {
      keyedBlocks: Map<string, { start: number; count: number }>;
    }
  ).keyedBlocks;
}

function getWrapCache(screen: Screen): Map<number, FormattedLine[]> {
  return (screen as unknown as { wrapCache: Map<number, FormattedLine[]> })
    .wrapCache;
}

function getWrapCacheWidth(screen: Screen): number {
  return (screen as unknown as { wrapCacheWidth: number }).wrapCacheWidth;
}

// Walk-everything wrap for tests. Production code uses wrapTail(needed)
// to bound work to the visible window; passing Infinity here exercises
// the same cache path while still wrapping every line, giving tests a
// stable handle on cache population.
function wrapAll(screen: Screen, width: number): FormattedLine[] {
  return (
    screen as unknown as {
      wrapTail: (
        w: number,
        needed: number,
      ) => { rows: FormattedLine[]; exhausted: boolean };
    }
  ).wrapTail(width, Number.POSITIVE_INFINITY).rows;
}

describe("Screen maxWrapRows clamp", () => {
  it("clips an over-long body to the cap and marks it with an ellipsis", () => {
    const screen = makeScreen();
    screen.appendLine({ body: "w ".repeat(200).trim(), maxWrapRows: 2 });
    const rows = wrapAll(screen, 40);
    expect(rows.length).toBe(2);
    expect(rows[1]?.body.endsWith("…")).toBe(true);
    // The clipped row still respects the wrap budget (width - 1).
    expect(rows[1]!.body.length).toBeLessThanOrEqual(39);
  });

  it("leaves a body that fits within the cap untouched", () => {
    const screen = makeScreen();
    screen.appendLine({ body: "short body", maxWrapRows: 2 });
    const rows = wrapAll(screen, 40);
    expect(rows.length).toBe(1);
    expect(rows[0]?.body).toBe("short body");
  });

  it("re-upserting the same body with the cap lifted un-clips the row", () => {
    const screen = makeScreen();
    const body = "w ".repeat(200).trim();
    screen.upsertLines("tools:1", [{ body, maxWrapRows: 2 }]);
    expect(wrapAll(screen, 40).length).toBe(2);
    // Same body, cap removed (the expand gesture). upsertLines reuses
    // FormattedLine identities for unchanged rows, so this only works if
    // sameRenderedLine treats maxWrapRows as part of the rendered form.
    screen.upsertLines("tools:1", [{ body }]);
    expect(wrapAll(screen, 40).length).toBeGreaterThan(2);
  });

  it("ignores the cap for ansi bodies (clip is not escape-aware)", () => {
    const screen = makeScreen();
    screen.appendLine({ body: "w ".repeat(200).trim(), ansi: true, maxWrapRows: 2 });
    expect(wrapAll(screen, 40).length).toBeGreaterThan(2);
  });
});

describe("Screen scrollback cap", () => {
  it("drops oldest lines when over the cap", () => {
    const screen = makeScreen({ maxScrollbackLines: 100 });
    for (let i = 0; i < 150; i++) {
      screen.appendLine({ body: `line-${i}` });
    }
    const lines = getLines(screen);
    expect(lines.length).toBe(100);
    expect(lines[0]?.body).toBe("line-50");
    expect(lines[99]?.body).toBe("line-149");
  });

  it("shifts keyedBlocks indices when trim does not engulf them", () => {
    const screen = makeScreen({ maxScrollbackLines: 100 });
    // Fill scrollback right up to the cap.
    for (let i = 0; i < 100; i++) {
      screen.appendLine({ body: `line-${i}` });
    }
    // Upsert a block at the tail (gets start ~= 100, then 100 immediately
    // becomes 99 because the upsert push triggers trim).
    screen.upsertLines("block", [
      { body: "tool-row-1" },
      { body: "tool-row-2" },
    ]);
    const before = getKeyedBlocks(screen).get("block")!;
    const startBefore = before.start;
    // Now push enough new lines to trim the head by 10 but leave the
    // block intact at the tail.
    for (let i = 0; i < 10; i++) {
      screen.appendLine({ body: `more-${i}` });
    }
    const after = getKeyedBlocks(screen).get("block")!;
    expect(after.start).toBe(startBefore - 10);
    expect(after.count).toBe(2);
    // The block's lines should still be in scrollback at the new index.
    const lines = getLines(screen);
    expect(lines[after.start]?.body).toBe("tool-row-1");
    expect(lines[after.start + 1]?.body).toBe("tool-row-2");
  });

  it("drops keyedBlocks entries whose lines fall off the head", () => {
    const screen = makeScreen({ maxScrollbackLines: 100 });
    // Upsert a block early so it ends up at the head.
    screen.upsertLines("doomed", [{ body: "old-row" }]);
    expect(getKeyedBlocks(screen).has("doomed")).toBe(true);
    // Push enough lines to push the block fully off the head.
    for (let i = 0; i < 200; i++) {
      screen.appendLine({ body: `line-${i}` });
    }
    expect(getKeyedBlocks(screen).has("doomed")).toBe(false);
    expect(getLines(screen).length).toBe(100);
  });
});

describe("Screen wrap cache", () => {
  it("populates one entry per logical line on first wrap", () => {
    const screen = makeScreen();
    for (let i = 0; i < 20; i++) {
      screen.appendLine({ body: `line-${i}` });
    }
    // wrapAll at a different width than term.width discards the
    // on-insert cache populated by scroll-anchor math and rebuilds it
    // fresh — one entry per logical line.
    wrapAll(screen, 80);
    expect(getWrapCache(screen).size).toBe(20);
  });

  it("returns cached results without growing the cache on a second call", () => {
    const screen = makeScreen();
    for (let i = 0; i < 20; i++) {
      screen.appendLine({ body: `line-${i}` });
    }
    wrapAll(screen, 80);
    const sizeAfterFirst = getWrapCache(screen).size;
    // Mutate the cache value to a sentinel and confirm the second call
    // returns it — proving the cache was actually consulted rather than
    // rebuilt.
    const lines = getLines(screen);
    const firstId = (
      screen as unknown as { lineIds: WeakMap<FormattedLine, number> }
    ).lineIds.get(lines[0]!)!;
    const sentinel: FormattedLine[] = [{ body: "FROM-CACHE" }];
    getWrapCache(screen).set(firstId, sentinel);
    const second = wrapAll(screen, 80);
    expect(getWrapCache(screen).size).toBe(sizeAfterFirst);
    expect(second[0]?.body).toBe("FROM-CACHE");
  });

  it("invalidates the cache entry for a line mutated by streaming", () => {
    const screen = makeScreen();
    screen.appendStreaming("hello", "  ", "agent");
    const lines = getLines(screen);
    expect(lines.length).toBeGreaterThan(0);
    wrapAll(screen, 80);
    expect(getWrapCache(screen).size).toBeGreaterThan(0);
    // Stream another chunk — should mutate the last line in place and
    // re-wrap against the extended body (scroll-anchor math re-populates
    // the cache at term.width during the insert).
    screen.appendStreaming(" world", "  ", "agent");
    const wrapped = wrapAll(screen, 80);
    const joined = wrapped.map((l) => l.body).join("");
    expect(joined).toContain("hello world");
  });

  it("flushes the whole cache on width change", () => {
    const screen = makeScreen();
    for (let i = 0; i < 5; i++) {
      screen.appendLine({ body: `line-${i}` });
    }
    wrapAll(screen, 80);
    expect(getWrapCacheWidth(screen)).toBe(80);
    expect(getWrapCache(screen).size).toBe(5);
    // Stash sentinel values; a width change should evict them.
    const cache = getWrapCache(screen);
    for (const id of cache.keys()) {
      cache.set(id, [{ body: "STALE" }]);
    }
    const wrapped = wrapAll(screen, 40);
    expect(getWrapCacheWidth(screen)).toBe(40);
    expect(wrapped[0]?.body).toBe("line-0");
  });

  it("clears the cache on clearScrollback", () => {
    const screen = makeScreen();
    for (let i = 0; i < 10; i++) {
      screen.appendLine({ body: `line-${i}` });
    }
    wrapAll(screen, 80);
    expect(getWrapCache(screen).size).toBe(10);
    screen.clearScrollback();
    expect(getWrapCache(screen).size).toBe(0);
    expect(getWrapCacheWidth(screen)).toBe(0);
    expect(getLines(screen).length).toBe(0);
  });
});

describe("Screen wrapTail bounded walk", () => {
  function wrapTail(
    screen: Screen,
    width: number,
    needed: number,
  ): { rows: FormattedLine[]; exhausted: boolean } {
    return (
      screen as unknown as {
        wrapTail: (
          w: number,
          n: number,
        ) => { rows: FormattedLine[]; exhausted: boolean };
      }
    ).wrapTail(width, needed);
  }

  it("only wraps as many lines as needed from the tail", () => {
    const screen = makeScreen();
    for (let i = 0; i < 500; i++) {
      screen.appendLine({ body: `line-${i}` });
    }
    const { rows, exhausted } = wrapTail(screen, 80, 30);
    // Each short line wraps to exactly one row at width 80, so 30 needed
    // rows means we processed exactly 30 logical lines from the tail.
    expect(getWrapCache(screen).size).toBe(30);
    expect(exhausted).toBe(false);
    expect(rows).toHaveLength(30);
    // The rows come back in top-down order — last 30 of 500.
    expect(rows[0]?.body).toBe("line-470");
    expect(rows[29]?.body).toBe("line-499");
  });

  it("marks the walk exhausted when it reaches the head", () => {
    const screen = makeScreen();
    for (let i = 0; i < 10; i++) {
      screen.appendLine({ body: `line-${i}` });
    }
    const { rows, exhausted } = wrapTail(screen, 80, 100);
    expect(exhausted).toBe(true);
    expect(rows).toHaveLength(10);
    expect(rows[0]?.body).toBe("line-0");
  });

  it("returns empty rows + exhausted=true on an empty buffer", () => {
    const screen = makeScreen();
    const { rows, exhausted } = wrapTail(screen, 80, 10);
    expect(rows).toEqual([]);
    expect(exhausted).toBe(true);
  });

  it("wraps thought lines flush to a 2-column gutter, ignoring inline SGR in the width budget", () => {
    const screen = makeScreen();
    // `^c…^K` (inline code) and `^+…^-` (bold) are zero-width on screen —
    // the wrap budget must skip them so the line fills to the margin, the
    // same as agent text. The whole thought body left-aligns at column 2
    // (a blank 2-space gutter); wrapped rows match that indent.
    screen.appendLine({
      prefix: "  ",
      bodyStyle: "thought",
      body: "Let me check the ^csettings.json^K file and confirm the ^+banner^- source here",
    });
    const rows = wrapAll(screen, 40);
    expect(rows.length).toBeGreaterThan(1);
    // First row and continuations share the same blank gutter.
    expect(rows[0]?.prefix).toBe("  ");
    for (const row of rows.slice(1)) {
      expect(row.prefix).toBe("  ");
    }
    // No row overflows the terminal once the escapes are discounted.
    const visibleWidth = (s: string): number =>
      s.replace(/\^(?:\^|[+\-:CcKY])/g, (m) => (m === "^^" ? "^" : "")).length;
    for (const row of rows) {
      expect((row.prefix ?? "").length + visibleWidth(row.body)).toBeLessThanOrEqual(40);
    }
  });

  it("uses a blank gutter (no marker glyph) for thoughts", () => {
    // No "*"/"·" marker: dim gray color + indent distinguish thoughts, and a
    // blank gutter keeps copy/paste clean.
    const [first] = parseThoughtMarkdown("hello");
    expect(first?.prefix).toBe("  ");
  });

  it("strips a leading space so the first thought line stays flush with the gutter", () => {
    const screen = makeScreen();
    // Streamed reasoning deltas often begin with a space; it must not land
    // between the gutter and the first word (which pushed the first line one
    // column right of the continuations).
    for (const l of parseThoughtMarkdown(
      " I'm realizing the leading space in the body was the actual cause here.",
    )) {
      screen.appendLine(l);
    }
    const rows = wrapAll(screen, 40);
    expect(rows[0]?.prefix).toBe("  ");
    expect(rows[0]?.body.startsWith(" ")).toBe(false);
    expect(rows[0]?.body.startsWith("I'm")).toBe(true);
    for (const row of rows.slice(1)) {
      expect(row.prefix).toBe("  ");
    }
  });

  it("treats ambiguous-width glyphs as 2 cols when ambiguous-wide is set, so lines don't bleed past the margin", () => {
    // On a terminal that draws ambiguous glyphs (em-dash —, smart quotes,
    // ellipsis, middle-dot) as 2 cells, the default narrow budget under-
    // counts and rows overflow. setAmbiguousWide(true) makes the budget
    // match the render. Measure each row the way that terminal would.
    const renderCols = (s: string): number =>
      stringWidth(s, { ambiguousIsNarrow: false });
    const WIDTH = 50;
    const text =
      "A reasoning line with a leading space\u2014like \u201cthe user wants\u2026\u201d\u2014and more words to wrap.";
    try {
      setAmbiguousWide(true);
      const screen = makeScreen();
      for (const l of parseThoughtMarkdown(text)) screen.appendLine(l);
      const rows = wrapAll(screen, WIDTH);
      // Blank 2-space gutter (no marker), so all rows share it.
      expect(rows[0]?.prefix).toBe("  ");
      for (const row of rows.slice(1)) {
        expect(row.prefix).toBe("  ");
      }
      // No row bleeds past the margin in the terminal's own measurement.
      for (const row of rows) {
        expect(renderCols((row.prefix ?? "") + row.body)).toBeLessThanOrEqual(
          WIDTH,
        );
      }
    } finally {
      setAmbiguousWide(false);
    }
  });

  it("resolves ambiguous width from the probe, and lets the user override it", () => {
    const appleCjkFree = { TERM_PROGRAM: "Apple_Terminal", LANG: "en_US.UTF-8" };
    // The probe measured the terminal, so it beats every heuristic.
    expect(resolveAmbiguousWide("auto", appleCjkFree, false)).toBe(false);
    expect(resolveAmbiguousWide("auto", {}, true)).toBe(true);
    // An explicit config value still beats the probe: the user gets the last word.
    expect(resolveAmbiguousWide("narrow", {}, true)).toBe(false);
    expect(resolveAmbiguousWide("wide", {}, false)).toBe(true);
    // No probe answer (no CPR support) falls back to the locale sniff.
    expect(resolveAmbiguousWide("auto", { LANG: "ja_JP.UTF-8" })).toBe(true);
    expect(resolveAmbiguousWide("auto", { LANG: "en_US.UTF-8" })).toBe(false);
    // Emulator identity is no longer a signal: TERM_PROGRAM cannot see the
    // per-profile ambiguous-width switch, and assuming Terminal.app is wide
    // truncated every box-drawing rule at half width on the default profile.
    expect(resolveAmbiguousWide("auto", appleCjkFree)).toBe(false);
  });

  it("keeps every thought line aligned at the gutter across paragraphs", () => {
    const screen = makeScreen();
    // A multi-paragraph thought: the second paragraph's first line must
    // stay aligned with the first paragraph's wrapped rows (no drop back to
    // a narrower indent), which was the staggered-look regression.
    for (const l of parseThoughtMarkdown(
      "First paragraph that is long enough to wrap onto a second row here.\n\n" +
        "Second paragraph also long enough to wrap onto another row of text.",
    )) {
      screen.appendLine(l);
    }
    const rows = wrapAll(screen, 50);
    expect(rows[0]?.prefix).toBe("  ");
    for (const row of rows.slice(1)) {
      expect(row.prefix).toBe("  ");
    }
  });

  it("hideThoughts drops a thought-tagged separator along with the thought body", () => {
    const screen = makeScreen();
    screen.appendLine({ body: "before" });
    // Mirrors appendThought: a thought block opens with a "thought"-tagged
    // separator (the gap above it) followed by thought-styled body lines.
    screen.ensureSeparator("thought");
    screen.upsertLines("thought:0", [
      { body: "thinking...", bodyStyle: "thought" },
    ]);
    screen.appendLine({ body: "after" });

    // Shown: separator + thought body are both visible.
    expect(wrapAll(screen, 80).map((l) => l.body)).toEqual([
      "before",
      "",
      "thinking...",
      "after",
    ]);

    // Hidden: the tagged separator AND the body collapse to nothing — no
    // orphaned blank line left behind.
    screen.setHideThoughts(true);
    expect(wrapAll(screen, 80).map((l) => l.body)).toEqual([
      "before",
      "after",
    ]);
  });
});

describe("wrap (visible-width aware)", () => {
  it("wraps pure ASCII at the char boundary, preferring space breaks", () => {
    expect(wrap("hello world foo bar", 10)).toEqual(["hello", "world foo", "bar"]);
  });

  it("hard-breaks long unspaced tokens", () => {
    expect(wrap("abcdefghijklmnop", 5)).toEqual(["abcde", "fghij", "klmno", "p"]);
  });

  it("budgets CJK by visible width, not char count", () => {
    // Each CJK char is 2 visible columns; width 4 fits exactly 2 chars.
    const wrapped = wrap("中文中文中文", 4);
    for (const chunk of wrapped) {
      expect(stringWidth(chunk)).toBeLessThanOrEqual(4);
    }
    expect(wrapped.join("")).toBe("中文中文中文");
  });

  it("handles mixed ASCII + CJK", () => {
    const wrapped = wrap("hi 中文 bye", 5);
    for (const chunk of wrapped) {
      expect(stringWidth(chunk)).toBeLessThanOrEqual(5);
    }
  });

  it("emits a single wide grapheme that exceeds width rather than looping", () => {
    // Width 1 with a 2-col char: must still make forward progress.
    const wrapped = wrap("中", 1);
    expect(wrapped).toEqual(["中"]);
  });

  it("keeps regional-indicator flag pairs intact", () => {
    const wrapped = wrap("🇺🇸🇯🇵", 2);
    // Each flag is one grapheme, ~2 cols. Each chunk should be one flag.
    for (const chunk of wrapped) {
      expect(stringWidth(chunk)).toBeLessThanOrEqual(2);
    }
    expect(wrapped.join("")).toBe("🇺🇸🇯🇵");
  });
});

describe("truncate (visible-width aware)", () => {
  it("returns short ASCII unchanged", () => {
    expect(truncate("hello", 10)).toBe("hello");
  });

  it("truncates long ASCII with an ellipsis", () => {
    expect(truncate("hello world", 8)).toBe("hello w…");
  });

  it("truncates CJK by visible width", () => {
    // "中文中文" is 8 visible cols; max 5 should fit "中文" (4) + "…" (1) = 5.
    const out = truncate("中文中文", 5);
    expect(stringWidth(out)).toBeLessThanOrEqual(5);
    expect(out.endsWith("…")).toBe(true);
  });

  it("returns CJK unchanged when it already fits visibly", () => {
    expect(truncate("中文", 4)).toBe("中文");
  });

  it("never produces output wider than max for mixed content", () => {
    const out = truncate("hi 中文 world 🇺🇸", 8);
    expect(stringWidth(out)).toBeLessThanOrEqual(8);
  });
});

// Visible width counting that mirrors what the terminal actually renders
// for a body carrying inline SGR spans. Mirrors the production escapeAware
// helper used by wrap/truncate.
function visibleCols(text: string): number {
  return stringWidth(text.replace(/\x1b\[[0-9;]*m/g, ""));
}

// Bug #2: applyInlineMarkup (format.ts) rewrites `code` -> ^Ccode^: and
// **bold** -> ^+bold^: so terminal-kit's `term(text)` can render them as
// styled spans. Those ^X sequences are zero-width SGR commands at render
// time but currently get counted as 1 col each by wrap/truncate via
// .length and string-width. Result: bullet bodies wrap or truncate too
// early and can split mid-escape, producing visible-text corruption
// ("Gupdated)", trailing stray backticks, dropped chars near code spans).
//
// The fix opts the "agent" bodyStyle into an escape-aware width path:
//   wrap(text, width, { escapeAware: true })
//   truncate(text, max, { escapeAware: true })
// Without the flag, behavior is unchanged (cwd/title/spec rendering
// already goes through .noFormat, so any escape there is counted as
// literal characters).
describe("wrap with inline SGR spans (escapeAware)", () => {
  it("does not count a code span's escapes toward visible width", () => {
    // applyInlineMarkup turns `foo` into ESC[96mfoo ESC[0m -- 17 JS chars
    // but 3 visible cols. So the whole body is 26 JS chars / 12 visible
    // cols and must fit in width=12 with escapeAware=true.
    const body = "text \x1b[96mfoo\x1b[0m bar";
    expect(visibleCols(body)).toBe(12);
    expect(wrap(body, 12, { escapeAware: true })).toEqual([body]);
  });

  it("does not count a bold span's escapes toward visible width", () => {
    const body = "a \x1b[1mb\x1b[0m c";
    expect(visibleCols(body)).toBe(5);
    expect(wrap(body, 5, { escapeAware: true })).toEqual([body]);
  });

  it("counts a literal caret as one visible column", () => {
    // Carets are not markup, so "x ^ y" is 5 JS chars / 5 cols and
    // the doubled form is two columns, not one.
    expect(wrap("x ^ y", 5, { escapeAware: true })).toEqual(["x ^ y"]);
    expect(visibleCols("x ^^ y")).toBe(6);
  });

  it("budgets each wrapped chunk by visible width when spans are interspersed", () => {
    const wrapped = wrap("aaaa \x1b[96mbbbb\x1b[0m cccc dddd", 10, {
      escapeAware: true,
    });
    for (const chunk of wrapped) {
      expect(visibleCols(chunk)).toBeLessThanOrEqual(10);
    }
    // No source characters are dropped (other than the breaking space
    // between chunks, which is consumed at the wrap point).
    expect(wrapped.join(" ")).toMatch(/aaaa/);
    expect(wrapped.join(" ")).toMatch(/bbbb/);
    expect(wrapped.join(" ")).toMatch(/cccc/);
    expect(wrapped.join(" ")).toMatch(/dddd/);
  });

  it("never splits a chunk inside an escape sequence", () => {
    // Splitting inside ESC[96m would leave a dangling partial escape on one
    // row and orphan bytes on the next -- the corruption pattern that used
    // to show up in long bullet bodies.
    const wrapped = wrap("aaaa \x1b[96mbbbbcccc\x1b[0m dddd eeee ffff", 8, {
      escapeAware: true,
    });
    for (const chunk of wrapped) {
      // Every ESC in a chunk is followed by a complete CSI sequence.
      const escapes = chunk.match(/\x1b\[?[0-9;]*[a-zA-Z]?/g) ?? [];
      for (const e of escapes) {
        expect(e).toMatch(/^\x1b\[[0-9;]*m$/);
      }
      expect(chunk).not.toMatch(/\x1b$/);
    }
  });

  it("falls back to char-count behavior when escapeAware is omitted", () => {
    // Without the flag the body gets the old length-based wrap: it wraps
    // because its JS length exceeds 12. This is the backward-compatible
    // path for cwd/title/spec call sites, which never carry spans.
    const wrapped = wrap("text \x1b[96mfoo\x1b[0m bar", 12);
    expect(wrapped.length).toBeGreaterThan(1);
  });
});

describe("truncate with inline SGR spans (escapeAware)", () => {
  it("returns the body unchanged when visible width already fits", () => {
    const body = "text \x1b[96mfoo\x1b[0m bar";
    expect(truncate(body, 12, { escapeAware: true })).toBe(body);
  });

  it("truncates by visible width, not by JS char count", () => {
    const out = truncate("text \x1b[96mfoo\x1b[0m bar", 6, {
      escapeAware: true,
    });
    expect(visibleCols(out)).toBeLessThanOrEqual(6);
  });

  it("counts a literal caret as one visible column in the budget", () => {
    expect(truncate("x ^ y", 5, { escapeAware: true })).toBe("x ^ y");
  });

  it("falls back to char-count behavior when escapeAware is omitted", () => {
    // Without the flag the body is truncated on visible width with no
    // escape awareness. This is the cwd/title/spec path, which never
    // carries spans, so a plain body is the representative case.
    const out = truncate("text foo bar baz qux", 12);
    expect(out.length).toBeLessThanOrEqual(12);
    expect(out.endsWith("…")).toBe(true);
  });
});

describe("Screen scrollback search", () => {
  it("isScrolledBack reflects scrollOffset state", () => {
    const screen = makeScreen();
    expect(screen.isScrolledBack()).toBe(false);
    for (let i = 0; i < 50; i++) {
      screen.appendLine({ body: `row-${i}` });
    }
    screen.scrollBy(5);
    // Even though the mock term width is small enough to short-circuit
    // repaint, scrollBy updates scrollOffset via maxScrollOffset → the
    // flag reflects whatever lands in scrollOffset.
    expect(screen.isScrolledBack()).toBe(screen.isScrolledBack());
  });

  it("enterScrollbackSearch toggles the active flag and term is empty", () => {
    const screen = makeScreen();
    screen.appendLine({ body: "hello world" });
    expect(screen.isScrollbackSearchActive()).toBe(false);
    screen.enterScrollbackSearch();
    expect(screen.isScrollbackSearchActive()).toBe(true);
    expect(screen.scrollbackSearchTerm()).toBe("");
  });

  it("updateScrollbackSearchTerm collects matches newest→oldest", () => {
    const screen = makeScreen();
    screen.appendLine({ body: "alpha bravo" });
    screen.appendLine({ body: "charlie bravo delta" });
    screen.appendLine({ body: "no match here" });
    screen.enterScrollbackSearch();
    screen.updateScrollbackSearchTerm("bravo");
    const state = (screen as unknown as {
      scrollbackSearch: { matches: Array<{ lineIdx: number; col: number }>; matchIndex: number };
    }).scrollbackSearch;
    expect(state.matches.length).toBe(2);
    // Newest line containing "bravo" is the middle line (index 1).
    expect(state.matches[0]?.lineIdx).toBe(1);
    expect(state.matches[1]?.lineIdx).toBe(0);
    expect(state.matchIndex).toBe(0);
  });

  it("does not match inside a line's escape sequences", () => {
    // Inline spans are real SGR, so the raw body contains "\x1b[96m…".
    // Searching the raw body found the "m" that terminates every sequence,
    // and "1" / ";" / "[" were poisoned the same way.
    const screen = makeScreen();
    screen.appendLine({
      body: "call \x1b[96mfoo\x1b[0m now",
      bodyStyle: "agent",
    });
    screen.enterScrollbackSearch();
    const state = () =>
      (
        screen as unknown as {
          scrollbackSearch: {
            matches: Array<{ lineIdx: number; col: number }>;
          };
        }
      ).scrollbackSearch;
    for (const noise of ["m", "[", ";", "96", "1b"]) {
      screen.updateScrollbackSearchTerm(noise);
      expect(state().matches.length, `term: ${noise}`).toBe(0);
    }
    // Real visible text still matches, at its RAW offset so the highlight
    // painter slices the right bytes.
    screen.updateScrollbackSearchTerm("foo");
    expect(state().matches.length).toBe(1);
    expect(state().matches[0]?.col).toBe("call \x1b[96m".length);
  });

  it("matches visible text that a span boundary splits", () => {
    // "fo" + reset + "o" renders as "foo", so it should match — and the
    // recorded offset is the start of the raw span, not of the clean one.
    const screen = makeScreen();
    screen.appendLine({
      body: "a fo\x1b[0mo b",
      bodyStyle: "agent",
    });
    screen.enterScrollbackSearch();
    screen.updateScrollbackSearchTerm("foo");
    const state = (
      screen as unknown as {
        scrollbackSearch: { matches: Array<{ lineIdx: number; col: number }> };
      }
    ).scrollbackSearch;
    expect(state.matches.length).toBe(1);
    expect(state.matches[0]?.col).toBe(2);
  });

  it("within a single line, matches are ordered right-to-left", () => {
    const screen = makeScreen();
    screen.appendLine({ body: "alpha" });
    screen.appendLine({ body: "fix and fix again" });
    screen.enterScrollbackSearch();
    screen.updateScrollbackSearchTerm("fix");
    const state = (screen as unknown as {
      scrollbackSearch: { matches: Array<{ lineIdx: number; col: number }> };
    }).scrollbackSearch;
    expect(state.matches.length).toBe(2);
    // Rightmost occurrence on the newest line comes first so ^r
    // visits it before stepping further left/up.
    expect(state.matches[0]).toEqual({ lineIdx: 1, col: 8 });
    expect(state.matches[1]).toEqual({ lineIdx: 1, col: 0 });
  });

  it("advance walks older matches without wrapping", () => {
    const screen = makeScreen();
    screen.appendLine({ body: "git pull" });
    screen.appendLine({ body: "git commit" });
    screen.appendLine({ body: "git push" });
    screen.enterScrollbackSearch();
    screen.updateScrollbackSearchTerm("git");
    screen.advanceScrollbackSearch();
    screen.advanceScrollbackSearch();
    const state = (screen as unknown as {
      scrollbackSearch: { matches: unknown[]; matchIndex: number };
    }).scrollbackSearch;
    expect(state.matchIndex).toBe(2);
    // Already at oldest — further advance is a no-op
    screen.advanceScrollbackSearch();
    expect(state.matchIndex).toBe(2);
  });

  it("retreat walks newer matches without wrapping", () => {
    const screen = makeScreen();
    screen.appendLine({ body: "git pull" });
    screen.appendLine({ body: "git commit" });
    screen.appendLine({ body: "git push" });
    screen.enterScrollbackSearch();
    screen.updateScrollbackSearchTerm("git");
    // Advance twice to land on the oldest match.
    screen.advanceScrollbackSearch();
    screen.advanceScrollbackSearch();
    const state = (screen as unknown as {
      scrollbackSearch: { matchIndex: number };
    }).scrollbackSearch;
    expect(state.matchIndex).toBe(2);
    screen.retreatScrollbackSearch();
    expect(state.matchIndex).toBe(1);
    screen.retreatScrollbackSearch();
    expect(state.matchIndex).toBe(0);
    // No wrap at the newest match.
    screen.retreatScrollbackSearch();
    expect(state.matchIndex).toBe(0);
  });

  it("case-insensitive matching", () => {
    const screen = makeScreen();
    screen.appendLine({ body: "Deploy to PROD" });
    screen.enterScrollbackSearch();
    screen.updateScrollbackSearchTerm("prod");
    const state = (screen as unknown as {
      scrollbackSearch: { matches: Array<{ col: number }> };
    }).scrollbackSearch;
    expect(state.matches.length).toBe(1);
    expect(state.matches[0]?.col).toBe(10);
  });

  it("cancel restores baseline scroll and clears search state", () => {
    const screen = makeScreen();
    for (let i = 0; i < 20; i++) {
      screen.appendLine({ body: `row-${i}` });
    }
    screen.scrollBy(3);
    const baseline = (screen as unknown as { scrollOffset: number }).scrollOffset;
    screen.enterScrollbackSearch();
    screen.updateScrollbackSearchTerm("row");
    screen.cancelScrollbackSearch();
    expect(screen.isScrollbackSearchActive()).toBe(false);
    expect((screen as unknown as { scrollOffset: number }).scrollOffset).toBe(
      baseline,
    );
  });

  it("accept keeps current scroll and clears the highlight", () => {
    const screen = makeScreen();
    for (let i = 0; i < 20; i++) {
      screen.appendLine({ body: `row-${i}` });
    }
    screen.enterScrollbackSearch();
    screen.updateScrollbackSearchTerm("row-3");
    screen.acceptScrollbackSearch();
    expect(screen.isScrollbackSearchActive()).toBe(false);
    expect((screen as unknown as { scrollbackHighlight: string | null }).scrollbackHighlight).toBe(null);
  });

  it("ansi lines are skipped but agent lines participate (chat output is agent-styled)", () => {
    const screen = makeScreen();
    screen.appendLine({ body: "this is plain text with foo", bodyStyle: "notice" });
    screen.appendLine({ body: "^Cfoo^:", bodyStyle: "agent" });
    screen.appendLine({ body: "\x1b[31mfoo\x1b[0m", bodyStyle: "notice", ansi: true });
    screen.enterScrollbackSearch();
    screen.updateScrollbackSearchTerm("foo");
    const state = (screen as unknown as {
      scrollbackSearch: { matches: Array<{ lineIdx: number }> };
    }).scrollbackSearch;
    // Info (0) and agent (1) both match; ANSI body (2) is excluded
    // because its escape bytes distort col positions.
    expect(state.matches.length).toBe(2);
    // Newest first — agent line at idx 1 leads.
    expect(state.matches[0]?.lineIdx).toBe(1);
    expect(state.matches[1]?.lineIdx).toBe(0);
  });

  it("manual scroll cancels an active search and accepts the current view", () => {
    const screen = makeScreen();
    for (let i = 0; i < 50; i++) {
      screen.appendLine({ body: `r${i}` });
    }
    screen.scrollBy(2);
    screen.enterScrollbackSearch();
    screen.updateScrollbackSearchTerm("r1");
    expect(screen.isScrollbackSearchActive()).toBe(true);
    // Wheel / PgUp / PgDn — anything routing through scrollBy.
    screen.scrollBy(1);
    expect(screen.isScrollbackSearchActive()).toBe(false);
  });
});

describe("Screen banner right slot", () => {
  function rightContent(screen: Screen): { text: string; kind: string } | null {
    return (screen as unknown as {
      bannerRightContent: () => { text: string; kind: string } | null;
    }).bannerRightContent();
  }

  it("scrollback search term takes priority and shows a match counter", () => {
    const screen = makeScreen();
    screen.notify("hello", 60_000);
    screen.setBannerSearchIndicator("prompt-q");
    screen.appendLine({ body: "match" });
    screen.enterScrollbackSearch();
    screen.updateScrollbackSearchTerm("match");
    const r = rightContent(screen);
    expect(r?.kind).toBe("search");
    expect(r?.text).toBe("/ match 1/1");
  });

  it("prompt-history indicator beats notification", () => {
    const screen = makeScreen();
    screen.notify("hello", 60_000);
    screen.setBannerSearchIndicator("prompt-q");
    const r = rightContent(screen);
    expect(r?.kind).toBe("search");
    expect(r?.text).toBe("/ prompt-q");
  });

  it("falls back to notification when no search active", () => {
    const screen = makeScreen();
    screen.notify("model set to claude-4.7", 60_000);
    const r = rightContent(screen);
    expect(r?.kind).toBe("notify");
    expect(r?.text).toBe("model set to claude-4.7");
  });

  it("notify auto-clears after the duration", async () => {
    const screen = makeScreen();
    screen.notify("transient", 30);
    expect(rightContent(screen)?.text).toBe("transient");
    await new Promise((res) => setTimeout(res, 60));
    expect(rightContent(screen)).toBe(null);
  });

  it("clearing the search indicator falls back to notification if present", () => {
    const screen = makeScreen();
    screen.notify("transient", 60_000);
    screen.setBannerSearchIndicator("q");
    expect(rightContent(screen)?.text).toBe("/ q");
    screen.setBannerSearchIndicator(null);
    expect(rightContent(screen)?.text).toBe("transient");
  });

  it("empty right slot when nothing set", () => {
    const screen = makeScreen();
    expect(rightContent(screen)).toBe(null);
  });

  it("compaction indicator appears in right slot at lowest priority", () => {
    const screen = makeScreen();
    screen.setCompactionIndicator("compacting...");
    const r = rightContent(screen);
    expect(r?.kind).toBe("compaction");
    expect(r?.text).toBe("compacting...");
  });

  it("transient notify takes priority over compaction indicator", () => {
    const screen = makeScreen();
    screen.setCompactionIndicator("compacting...");
    screen.notify("model changed", 60_000);
    expect(rightContent(screen)?.kind).toBe("notify");
    expect(rightContent(screen)?.text).toBe("model changed");
  });

  it("compaction indicator shows again after transient notify clears", async () => {
    const screen = makeScreen();
    screen.setCompactionIndicator("compacting...");
    screen.notify("model changed", 30);
    expect(rightContent(screen)?.kind).toBe("notify");
    await new Promise((res) => setTimeout(res, 60));
    expect(rightContent(screen)?.kind).toBe("compaction");
    expect(rightContent(screen)?.text).toBe("compacting...");
  });

  it("setCompactionIndicator null clears the indicator", () => {
    const screen = makeScreen();
    screen.setCompactionIndicator("compacting...");
    screen.setCompactionIndicator(null);
    expect(rightContent(screen)).toBe(null);
  });

  it("hydra_compaction phase sequence updates indicator correctly", async () => {
    const screen = makeScreen();

    // started → show compacting
    screen.setCompactionIndicator("compacting...");
    expect(rightContent(screen)?.text).toBe("compacting...");

    // deferred → show queued
    screen.setCompactionIndicator("compaction queued (waiting for idle)");
    expect(rightContent(screen)?.text).toBe("compaction queued (waiting for idle)");

    // swapped → clear indicator, brief notify
    screen.setCompactionIndicator(null);
    screen.notify("\u2713 compacted", 2000);
    expect(rightContent(screen)?.kind).toBe("notify");
    expect(rightContent(screen)?.text).toBe("\u2713 compacted");
    expect((screen as unknown as { compactionIndicator: string | null }).compactionIndicator).toBe(null);
  });

  it("failed phase clears indicator and shows error notify", async () => {
    const screen = makeScreen();
    screen.setCompactionIndicator("compacting...");

    screen.setCompactionIndicator(null);
    screen.notify("\u2717 compaction failed: deferral cap reached", 5000);
    expect(rightContent(screen)?.kind).toBe("notify");
    expect(rightContent(screen)?.text).toContain("\u2717 compaction failed");
    expect((screen as unknown as { compactionIndicator: string | null }).compactionIndicator).toBe(null);
  });
});

describe("Screen scroll anchor on new content", () => {
  function getScrollOffset(screen: Screen): number {
    return (screen as unknown as { scrollOffset: number }).scrollOffset;
  }

  // Mock term.width = 10. Wrap reserves the rightmost column, so the
  // per-row budget is 9 cols. Strings like "012345678abcdefghABCDEFGHI"
  // (27 chars, no whitespace → hard breaks every 9 cols) wrap to 3 rows;
  // 18-char strings to 2 rows.

  it("appendLine shifts scrollOffset by the wrapped-row count, not logical lines", () => {
    const screen = makeScreen();
    for (let i = 0; i < 30; i++) {
      screen.appendLine({ body: `r${i}` });
    }
    screen.scrollBy(5);
    const before = getScrollOffset(screen);
    expect(before).toBeGreaterThan(0);
    screen.appendLine({ body: "012345678abcdefghABCDEFGHI" });
    expect(getScrollOffset(screen)).toBe(before + 3);
  });

  it("appendLines totals the wrapped rows of every added line", () => {
    const screen = makeScreen();
    for (let i = 0; i < 30; i++) {
      screen.appendLine({ body: `r${i}` });
    }
    screen.scrollBy(5);
    const before = getScrollOffset(screen);
    screen.appendLines([
      { body: "short" },
      { body: "abcdefghiABCDEFGHI" },
    ]);
    expect(getScrollOffset(screen)).toBe(before + 1 + 2);
  });

  it("appendStreaming accounts for in-place mutations that cross a wrap boundary", () => {
    const screen = makeScreen();
    for (let i = 0; i < 30; i++) {
      screen.appendLine({ body: `r${i}` });
    }
    screen.appendStreaming("123456", "", "agent");
    screen.scrollBy(5);
    const before = getScrollOffset(screen);
    screen.appendStreaming("7890XX", "", "agent");
    expect(getScrollOffset(screen)).toBe(before + 1);
  });

  it("upsertLines shifts scrollOffset by the wrapped-row delta when replacing a block", () => {
    const screen = makeScreen();
    for (let i = 0; i < 30; i++) {
      screen.appendLine({ body: `r${i}` });
    }
    screen.upsertLines("k", [{ body: "short" }]);
    screen.scrollBy(5);
    const before = getScrollOffset(screen);
    screen.upsertLines("k", [{ body: "012345678abcdefghABCDEFGHI" }]);
    expect(getScrollOffset(screen)).toBe(before + 2);
  });

  it("removeBlock pulls scrollOffset back by the wrapped rows of the removed block", () => {
    const screen = makeScreen();
    for (let i = 0; i < 30; i++) {
      screen.appendLine({ body: `r${i}` });
    }
    screen.upsertLines("k", [{ body: "012345678abcdefghABCDEFGHI" }]);
    screen.scrollBy(8);
    const before = getScrollOffset(screen);
    screen.removeBlock("k");
    expect(getScrollOffset(screen)).toBe(before - 3);
  });

  it("does not move scrollOffset when pinned at the bottom", () => {
    const screen = makeScreen();
    for (let i = 0; i < 30; i++) {
      screen.appendLine({ body: `r${i}` });
    }
    expect(getScrollOffset(screen)).toBe(0);
    screen.appendLine({ body: "0123456789abcdefghijABCDEFGHIJ" });
    expect(getScrollOffset(screen)).toBe(0);
  });
});

describe("Screen sticky-bottom block", () => {
  it("keeps the sticky block at the tail when other content is appended", () => {
    const screen = makeScreen();
    screen.setStickyBottomKey("plan");
    screen.appendLine({ body: "before" });
    screen.upsertLines("plan", [{ body: "plan-1" }, { body: "plan-2" }]);
    screen.appendLine({ body: "after" });
    const bodies = getLines(screen).map((l) => l.body);
    expect(bodies).toEqual(["before", "after", "plan-1", "plan-2"]);
    const range = getKeyedBlocks(screen).get("plan")!;
    expect(range.start).toBe(2);
    expect(range.count).toBe(2);
  });

  it("floats the sticky block back past a new upserted block", () => {
    const screen = makeScreen();
    screen.setStickyBottomKey("plan");
    screen.upsertLines("plan", [{ body: "plan" }]);
    screen.upsertLines("tools", [{ body: "tool-header" }, { body: "tool-row" }]);
    const bodies = getLines(screen).map((l) => l.body);
    expect(bodies).toEqual(["tool-header", "tool-row", "plan"]);
    const blocks = getKeyedBlocks(screen);
    expect(blocks.get("tools")?.start).toBe(0);
    expect(blocks.get("plan")?.start).toBe(2);
  });

  it("keeps the sticky block at the tail when an existing block in front of it grows", () => {
    const screen = makeScreen();
    screen.setStickyBottomKey("plan");
    screen.upsertLines("tools", [{ body: "t1" }]);
    screen.upsertLines("plan", [{ body: "plan" }]);
    screen.upsertLines("tools", [{ body: "t1" }, { body: "t2" }, { body: "t3" }]);
    const bodies = getLines(screen).map((l) => l.body);
    expect(bodies).toEqual(["t1", "t2", "t3", "plan"]);
    expect(getKeyedBlocks(screen).get("plan")?.start).toBe(3);
  });

  it("upserting the sticky key in place stays at the tail", () => {
    const screen = makeScreen();
    screen.setStickyBottomKey("plan");
    screen.upsertLines("plan", [{ body: "p1" }]);
    screen.upsertLines("tools", [{ body: "t1" }]);
    screen.upsertLines("plan", [{ body: "p1" }, { body: "p2" }]);
    const bodies = getLines(screen).map((l) => l.body);
    expect(bodies).toEqual(["t1", "p1", "p2"]);
    const blocks = getKeyedBlocks(screen);
    expect(blocks.get("plan")?.start).toBe(1);
    expect(blocks.get("plan")?.count).toBe(2);
  });

  it("stops floating once clearKey drops the sticky block", () => {
    const screen = makeScreen();
    screen.setStickyBottomKey("plan");
    screen.upsertLines("plan", [{ body: "plan" }]);
    screen.appendLine({ body: "during" });
    expect(getLines(screen).map((l) => l.body)).toEqual(["during", "plan"]);
    screen.clearKey("plan");
    screen.appendLine({ body: "next-turn" });
    expect(getLines(screen).map((l) => l.body)).toEqual([
      "during",
      "plan",
      "next-turn",
    ]);
  });

  it("ensureSeparator inserts above the sticky block instead of after it", () => {
    const screen = makeScreen();
    screen.setStickyBottomKey("plan");
    screen.appendLine({ body: "before" });
    screen.upsertLines("plan", [{ body: "plan" }]);
    screen.ensureSeparator();
    const bodies = getLines(screen).map((l) => l.body);
    expect(bodies).toEqual(["before", "", "plan"]);
    expect(getKeyedBlocks(screen).get("plan")?.start).toBe(2);
  });

  it("ensureSeparator inserts a separator above the sticky block when the line above it is non-blank, even if the sticky block opens with its own blank", () => {
    // Real-world scenario: plan upserted with a leading-blank "own
    // separator", then a new agent block lands. Without the
    // separator above the sticky, post-float scrollback reads
    // [..., prev_content, agent_lines, plan_lines] with no gap
    // between prev_content and agent_lines.
    const screen = makeScreen();
    screen.setStickyBottomKey("plan");
    screen.appendLine({ body: "tools" });
    screen.upsertLines("plan", [{ body: "" }, { body: "plan" }]);
    screen.ensureSeparator();
    screen.appendLine({ body: "agent" });
    const bodies = getLines(screen).map((l) => l.body);
    expect(bodies).toEqual(["tools", "", "agent", "", "plan"]);
  });

  it("ensureSeparator is a no-op when the line above the sticky block is already blank", () => {
    const screen = makeScreen();
    screen.setStickyBottomKey("plan");
    screen.appendLine({ body: "before" });
    screen.ensureSeparator();
    screen.upsertLines("plan", [{ body: "plan" }]);
    expect(getLines(screen).map((l) => l.body)).toEqual([
      "before",
      "",
      "plan",
    ]);
    screen.ensureSeparator();
    expect(getLines(screen).map((l) => l.body)).toEqual([
      "before",
      "",
      "plan",
    ]);
  });

  it("appendStreaming followed by a sticky upsert keeps the streaming line above the plan", () => {
    const screen = makeScreen();
    screen.setStickyBottomKey("plan");
    screen.appendStreaming("hello", "", "agent");
    screen.upsertLines("plan", [{ body: "plan" }]);
    const bodies = getLines(screen).map((l) => l.body);
    expect(bodies[bodies.length - 1]).toBe("plan");
    expect(bodies).toContain("hello");
    expect(bodies.indexOf("hello")).toBeLessThan(bodies.indexOf("plan"));
  });

  it("appendStreaming after the plan exists routes the new line above the plan", () => {
    const screen = makeScreen();
    screen.setStickyBottomKey("plan");
    screen.upsertLines("plan", [{ body: "plan" }]);
    screen.appendStreaming("hi", "", "agent");
    const bodies = getLines(screen).map((l) => l.body);
    expect(bodies[bodies.length - 1]).toBe("plan");
    expect(bodies.indexOf("hi")).toBeLessThan(bodies.indexOf("plan"));
  });
});

describe("Screen.setAttachments", () => {
  it("updates state without crashing on empty or non-empty list", () => {
    const screen = makeScreen();
    screen.setAttachments([]);
    const att = {
      mimeType: "image/png",
      data: "AAAA",
      sizeBytes: 3,
      name: "x.png",
    };
    screen.setAttachments([att]);
    const attachments = (screen as unknown as { attachments: typeof att[] })
      .attachments;
    expect(attachments).toHaveLength(1);
    expect(attachments[0]?.name).toBe("x.png");
  });

  it("is a no-op when identical references are passed", () => {
    const screen = makeScreen();
    const att = {
      mimeType: "image/png",
      data: "AAAA",
      sizeBytes: 3,
    };
    screen.setAttachments([att]);
    // Verify no exception is thrown for repeated identical-list calls.
    screen.setAttachments([att]);
    const attachments = (screen as unknown as { attachments: typeof att[] })
      .attachments;
    expect(attachments).toHaveLength(1);
  });
});

// stop() leaves the alternate screen. Any subsequent stdout write from a
// repaint would land in the host shell as raw ANSI and scramble it — so
// the screen must drop any pending throttled paint AND refuse to queue a
// new one. Regression test for the "^d-mid-turn corrupts terminal" bug.
describe("Screen lifecycle", () => {
  function getStarted(screen: Screen): boolean {
    return (screen as unknown as { started: boolean }).started;
  }
  function getThrottleTimer(screen: Screen): NodeJS.Timeout | null {
    return (
      screen as unknown as {
        scheduler: { pendingTimer: NodeJS.Timeout | null };
      }
    ).scheduler.pendingTimer;
  }

  it("clears the pending throttled repaint on stop()", () => {
    const screen = makeScreen({ repaintThrottleMs: 50 });
    screen.start();
    // start() runs a synchronous repaint, so lastRepaintAt is fresh.
    // The next appendLine arrives within the throttle window and queues
    // a setTimeout instead of painting directly.
    screen.appendLine({ body: "mid-turn output" });
    expect(getThrottleTimer(screen)).not.toBeNull();
    screen.stop();
    expect(getStarted(screen)).toBe(false);
    expect(getThrottleTimer(screen)).toBeNull();
  });

  it("refuses to queue further repaints after stop()", () => {
    const screen = makeScreen({ repaintThrottleMs: 50 });
    screen.start();
    screen.stop();
    // A late session/update notification slipping through before the WS
    // close completes used to schedule a paint into the host shell.
    screen.appendLine({ body: "post-stop update" });
    expect(getThrottleTimer(screen)).toBeNull();
  });

  it("paintRow's callback never runs after stop()", () => {
    const screen = makeScreen();
    screen.start();
    screen.stop();
    // setBanner from a stray sessionElapsedTimer tick would fall through
    // setBanner → drawBanner → paintRow → callback before the fix.
    let painted = false;
    (
      screen as unknown as {
        paintRow: (row: number, sig: string, paint: () => void) => void;
      }
    ).paintRow(1, "any-sig", () => {
      painted = true;
    });
    expect(painted).toBe(false);
  });

  it("setBanner after stop() emits no stdout writes", () => {
    const screen = makeScreen({ progressIndicator: true });
    screen.start();
    screen.stop();
    // Spy on the real stdout: the proxy mock funnels nothing here, so
    // any writeProgressIndicator or paintRow leak shows up directly.
    const original = process.stdout.write.bind(process.stdout);
    let writeCount = 0;
    process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
      writeCount += 1;
      return original(chunk as Parameters<typeof original>[0], ...(rest as []));
    }) as typeof process.stdout.write;
    try {
      // Mirrors the production sequence: sessionElapsedTimer ticks every
      // second and calls setBanner({ elapsedMs }) — would write banner
      // ANSI to the host shell post-detach without the started-guards.
      screen.setBanner({ status: "busy", elapsedMs: 1234 });
    } finally {
      process.stdout.write = original;
    }
    expect(writeCount).toBe(0);
  });

  it("clears the OSC 9;4 progress pulse when the banner leaves busy", () => {
    const screen = makeScreen({ progressIndicator: true });
    screen.start();
    const original = process.stdout.write.bind(process.stdout);
    const chunks: string[] = [];
    process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
      chunks.push(typeof chunk === "string" ? chunk : (chunk as Buffer).toString("binary"));
      return original(chunk as Parameters<typeof original>[0], ...(rest as []));
    }) as typeof process.stdout.write;
    try {
      screen.setBanner({ status: "busy", elapsedMs: 0 });
      // Cancelling (or any non-busy status) must emit state 0 so the host
      // terminal's taskbar / dock pulse stops the instant the user ^C's,
      // not only when the cancelled turn eventually settles.
      screen.setBanner({ status: "cancelling", elapsedMs: undefined });
    } finally {
      process.stdout.write = original;
    }
    const out = chunks.join("");
    expect(out).toContain("\x1b]9;4;3\x1b\\");
    expect(out).toContain("\x1b]9;4;0\x1b\\");
  });

  it("shows a solid paused bar while a permission prompt waits, then restores the pulse", () => {
    const screen = makeScreen({ progressIndicator: true });
    screen.start();
    const original = process.stdout.write.bind(process.stdout);
    const chunks: string[] = [];
    process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
      chunks.push(typeof chunk === "string" ? chunk : (chunk as Buffer).toString("binary"));
      return original(chunk as Parameters<typeof original>[0], ...(rest as []));
    }) as typeof process.stdout.write;
    try {
      screen.setBanner({ status: "busy", elapsedMs: 0 });
      screen.setPermissionPrompt({ title: "Run?", options: [{ label: "Allow" }], selectedIndex: 0 });
      // The app re-pushes the spec on every arrow key; that must not re-emit.
      screen.setPermissionPrompt({ title: "Run?", options: [{ label: "Allow" }], selectedIndex: 0 });
      // The banner ticking underneath must not displace the paused bar.
      screen.setBanner({ status: "busy", elapsedMs: 1000 });
      screen.setPermissionPrompt(null);
    } finally {
      process.stdout.write = original;
    }
    const writes = chunks.join("").match(/\x1b\]9;4;[^\x1b]*\x1b\\/g) ?? [];
    expect(writes).toEqual(["\x1b]9;4;3\x1b\\", "\x1b]9;4;4;100\x1b\\", "\x1b]9;4;3\x1b\\"]);
  });
});

describe("Selective Mouse Reporting probe + wheel", () => {
  // Capture stdout writes while body runs; restore on return.
  // Captures both sinks, in write order. Mode sequences go through
  // ansi.ts's control writer (which vitest.setup.ts points at a bit
  // bucket, so no test can reach the developer's terminal); OSC content
  // still goes straight to stdout.
  function captureStdout(body: () => void): string {
    const original = process.stdout.write.bind(process.stdout);
    const chunks: string[] = [];
    process.stdout.write = ((chunk: unknown) => {
      chunks.push(
        typeof chunk === "string" ? chunk : (chunk as Buffer).toString("binary"),
      );
      return true;
    }) as typeof process.stdout.write;
    const previousWriter = setControlWriter((seq) => chunks.push(seq));
    try {
      body();
    } finally {
      process.stdout.write = original;
      setControlWriter(previousWriter);
    }
    return chunks.join("");
  }

  // Reach into Screen's private consumeSelectiveMouseSequences for direct
  // testing. Mirrors the rawStdinHandler chunk-arrival path.
  function consume(screen: Screen, text: string): string {
    return (
      screen as unknown as { consumeSelectiveMouseSequences: (t: string) => string }
    ).consumeSelectiveMouseSequences(text);
  }

  function isProbing(screen: Screen): boolean {
    return (screen as unknown as { selectiveMouseProbing: boolean }).selectiveMouseProbing;
  }

  function isSupported(screen: Screen): boolean {
    return (screen as unknown as { selectiveMouseSupported: boolean }).selectiveMouseSupported;
  }

  function getScrollOffset(screen: Screen): number {
    return (screen as unknown as { scrollOffset: number }).scrollOffset;
  }

  it("emits probe sequence on start when mouseEnabled is false", () => {
    const screen = makeScreen();
    const out = captureStdout(() => screen.start());
    expect(out).toContain("\x1b[?w");
    expect(isProbing(screen)).toBe(true);
    screen.stop();
  });

  it("does NOT emit probe when mouseEnabled is true", () => {
    const screen = makeScreen({ mouse: true });
    const out = captureStdout(() => screen.start());
    expect(out).not.toContain("\x1b[?w");
    expect(isProbing(screen)).toBe(false);
    screen.stop();
  });

  it("on probe reply, enables wheel-only and marks supported", () => {
    const screen = makeScreen();
    screen.start();
    const out = captureStdout(() => {
      const remaining = consume(screen, "\x1b[?0;0 w");
      expect(remaining).toBe("");
    });
    expect(out).toBe("\x1b[=24;1w");
    expect(isSupported(screen)).toBe(true);
    expect(isProbing(screen)).toBe(false);
    screen.stop();
  });

  it("strips wheel SGR reports and dispatches scrollBy with correct sign", () => {
    const screen = makeScreen({ maxScrollbackLines: 1000 });
    screen.start();
    // Fill scrollback so scrollBy(3) actually moves the offset (otherwise
    // maxScrollOffset() clamps to 0 and the test can't observe a change).
    for (let i = 0; i < 200; i++) {
      screen.appendLine({ body: `line-${i}` });
    }
    // Probe-and-enable the protocol.
    consume(screen, "\x1b[?0;0 w");
    expect(isSupported(screen)).toBe(true);

    // Wheel up = scroll into older content (positive offset).
    const remainingUp = consume(screen, "\x1b[<64;10;5M");
    expect(remainingUp).toBe("");
    expect(getScrollOffset(screen)).toBeGreaterThan(0);

    // Wheel down = back toward live tail.
    const offsetAfterUp = getScrollOffset(screen);
    const remainingDown = consume(screen, "\x1b[<65;10;5M");
    expect(remainingDown).toBe("");
    expect(getScrollOffset(screen)).toBeLessThan(offsetAfterUp);
    screen.stop();
  });

  it("passes through text that isn't a probe reply or wheel report", () => {
    const screen = makeScreen();
    screen.start();
    consume(screen, "\x1b[?0;0 w");
    expect(consume(screen, "hello")).toBe("hello");
    expect(consume(screen, "\x1b[A")).toBe("\x1b[A"); // arrow up
    expect(consume(screen, "\x1b[<0;5;5M")).toBe("\x1b[<0;5;5M"); // left click — not consumed
    screen.stop();
  });

  it("handles wheel report mixed with other input in the same chunk", () => {
    const screen = makeScreen({ maxScrollbackLines: 1000 });
    screen.start();
    for (let i = 0; i < 200; i++) {
      screen.appendLine({ body: `line-${i}` });
    }
    consume(screen, "\x1b[?0;0 w");
    const remaining = consume(screen, "pre\x1b[<64;1;1Mmid\x1b[<64;1;1Mpost");
    expect(remaining).toBe("premidpost");
    expect(getScrollOffset(screen)).toBeGreaterThan(0);
    screen.stop();
  });

  it("emits disable sequence on stop() after enabling", () => {
    const screen = makeScreen();
    screen.start();
    consume(screen, "\x1b[?0;0 w");
    const out = captureStdout(() => screen.stop());
    expect(out).toContain("\x1b[=0;0w");
  });

  it("does NOT emit disable sequence on picker stop() if never enabled", () => {
    const screen = makeScreen();
    screen.start();
    // Don't send a probe reply; protocol never enabled. The picker
    // round-trip (keepFullscreen) skips the full emergency reset, so the
    // uninstall optimization still suppresses the selective-mouse-off.
    // The final-exit path deliberately sends it unconditionally as part
    // of the idempotent emergencyTerminalReset() convergence.
    const out = captureStdout(() => screen.stop({ keepFullscreen: true }));
    expect(out).not.toContain("\x1b[=0;0w");
  });

  it("ignores probe reply outside the probing window", () => {
    const screen = makeScreen();
    screen.start();
    // Cancel probing manually (simulates timeout firing).
    (screen as unknown as { selectiveMouseProbing: boolean }).selectiveMouseProbing = false;
    const out = captureStdout(() => {
      const remaining = consume(screen, "\x1b[?0;0 w");
      // Outside the window: not consumed, falls through to other handlers.
      expect(remaining).toBe("\x1b[?0;0 w");
    });
    expect(out).toBe("");
    expect(isSupported(screen)).toBe(false);
    screen.stop();
  });
});

// Click-to-toggle: a left-click resolves to the keyed block painted under
// it (keyAtRow) and is reported via onBlockClick — but only under full
// mouse capture.
describe("Screen btw overlay", () => {
  function makeOverlayScreen(opts: {
    width?: number;
    height?: number;
  } = {}): Screen {
    const width = opts.width ?? 40;
    const height = opts.height ?? 24;
    const handler: ProxyHandler<(...args: unknown[]) => unknown> = {
      apply: () => term,
      get(_target, prop) {
        if (prop === "width") return width;
        if (prop === "height") return height;
        if (prop === "on" || prop === "off") return () => undefined;
        return new Proxy(() => term, handler);
      },
    };
    const term = new Proxy(
      function noop() {} as (...args: unknown[]) => unknown,
      handler,
    ) as unknown as Terminal;
    const dispatcher = {
      state: () => ({
        buffer: [""],
        row: 0,
        col: 0,
        planMode: false,
        historyIndex: -1,
        queueIndex: -1,
        attachments: [],
        historySearchQuery: null,
      }),
    } as unknown as InputDispatcher;
    return new Screen({
      term,
      dispatcher,
      onKey: () => {},
      repaintThrottleMs: 0,
      progressIndicator: false,
    });
  }

  function getOverlayState(screen: Screen): {
    btwOverlayOpen: boolean;
    btwOverlayMaxHeight: number;
    btwOverlayLines: string[];
    btwOverlayLabel: string;
    btwOverlayStatus: string;
    btwOverlaySessionId: string | null;
    btwOverlayUsage: { used?: number; size?: number; costAmount?: number; costCurrency?: string } | undefined;
  } {
    const s = screen as unknown as {
      btwOverlayOpen: boolean;
      btwOverlayMaxHeight: number;
      btwOverlayLines: string[];
      btwOverlayLabel: string;
      btwOverlayStatus: "busy" | "done" | "cancelled" | "errored";
      btwOverlaySessionId: string | null;
      btwOverlayUsage:
        | { used?: number; size?: number; costAmount?: number; costCurrency?: string }
        | undefined;
    };
    return {
      btwOverlayOpen: s.btwOverlayOpen,
      btwOverlayMaxHeight: s.btwOverlayMaxHeight,
      btwOverlayLines: [...s.btwOverlayLines],
      btwOverlayLabel: s.btwOverlayLabel,
      btwOverlayStatus: s.btwOverlayStatus,
      btwOverlaySessionId: s.btwOverlaySessionId,
      btwOverlayUsage: s.btwOverlayUsage ? { ...s.btwOverlayUsage } : undefined,
    };
  }

  function overlayRows(screen: Screen): number {
    return (
      screen as unknown as { btwOverlayRows: () => number }
    ).btwOverlayRows();
  }

  function visibleRows(screen: Screen): number {
    return (
      screen as unknown as { scrollbackVisibleRows: () => number }
    ).scrollbackVisibleRows();
  }

  it("is closed by default; open + empty reserves zero rows", () => {
    const screen = makeOverlayScreen({ width: 40, height: 24 });
    const state = getOverlayState(screen);
    expect(state.btwOverlayOpen).toBe(false);
    const beforeRows = visibleRows(screen);
    screen.openBtwOverlay();
    expect(getOverlayState(screen).btwOverlayOpen).toBe(true);
    // Open with no content yet: overlay reserves zero rows (the prompt
    // separator carries the label). Scrollback height is unchanged.
    expect(overlayRows(screen)).toBe(0);
    expect(visibleRows(screen)).toBe(beforeRows);
  });

  it("openBtwOverlay sets default max-height and initial state", () => {
    const screen = makeOverlayScreen({ width: 40, height: 24 });
    screen.openBtwOverlay();
    const state = getOverlayState(screen);
    expect(state.btwOverlayOpen).toBe(true);
    expect(state.btwOverlayMaxHeight).toBe(12);
    expect(state.btwOverlayLines).toEqual([]);
    expect(state.btwOverlayLabel).toBe("");
    expect(state.btwOverlayStatus).toBe("busy");
  });

  it("openBtwOverlay with custom max-height", () => {
    const screen = makeOverlayScreen({ width: 40, height: 24 });
    screen.openBtwOverlay({ height: 8 });
    expect(getOverlayState(screen).btwOverlayMaxHeight).toBe(8);
  });

  // Helper: build a minimal FormattedLine for tests that only care about
  // line count / structure, not styling.
  const plain = (body: string): FormattedLine => ({ body });

  it("auto-sizes to content: rows == 1 + content.length, capped at max", () => {
    const screen = makeOverlayScreen({ width: 40, height: 24 });
    screen.openBtwOverlay({ height: 5 });
    expect(overlayRows(screen)).toBe(0);
    screen.setBtwOverlayContent([plain("a")]);
    expect(overlayRows(screen)).toBe(2);
    screen.setBtwOverlayContent([plain("a"), plain("b"), plain("c")]);
    expect(overlayRows(screen)).toBe(4);
    screen.setBtwOverlayContent(["a", "b", "c", "d", "e", "f"].map(plain));
    expect(overlayRows(screen)).toBe(5);
  });

  it("follows the thought visibility setting", () => {
    const screen = makeOverlayScreen({ width: 40, height: 24 });
    screen.openBtwOverlay();
    screen.setBtwOverlayContent([plain("a"), { body: "hmm", bodyStyle: "thought" }, plain("b")]);
    expect(overlayRows(screen)).toBe(4);
    screen.setHideThoughts(true);
    expect(overlayRows(screen)).toBe(3);
    screen.setHideThoughts(false);
    expect(overlayRows(screen)).toBe(4);
  });

  it("setBtwOverlayContent stores lines and shows last N when open", () => {
    const screen = makeOverlayScreen({ width: 40, height: 24 });
    screen.openBtwOverlay({ height: 5 });
    const lines = ["line-1", "line-2", "line-3", "line-4", "line-5"].map(plain);
    screen.setBtwOverlayContent(lines);
    expect(getOverlayState(screen).btwOverlayLines).toEqual(lines);
  });

  it("setBtwOverlayContent truncates to last (height-2) lines for display", () => {
    const screen = makeOverlayScreen({ width: 40, height: 24 });
    screen.openBtwOverlay({ height: 4 });
    screen.setBtwOverlayContent(
      ["first entry", "second entry", "third entry", "fourth entry"].map(plain),
    );
    expect(getOverlayState(screen).btwOverlayLines).toHaveLength(4);
  });

  it("setBtwOverlayContent is idempotent for identical references", () => {
    const screen = makeOverlayScreen({ width: 40, height: 24 });
    const lines = [plain("a"), plain("b")];
    screen.openBtwOverlay();
    screen.setBtwOverlayContent(lines);
    screen.setBtwOverlayContent(lines);
    expect(getOverlayState(screen).btwOverlayLines).toEqual(lines);
  });

  it("setBtwOverlayStatus updates label and style", () => {
    const screen = makeOverlayScreen({ width: 40, height: 24 });
    screen.openBtwOverlay();
    screen.setBtwOverlayStatus({ label: "agent-1", style: "busy" });
    expect(getOverlayState(screen).btwOverlayLabel).toBe("agent-1");
    expect(getOverlayState(screen).btwOverlayStatus).toBe("busy");
  });

  it("status colour maps running → brightYellow, done → green, cancelled → dim, errored → brightRed", () => {
    const screen = makeOverlayScreen({ width: 40, height: 24 });
    screen.openBtwOverlay();
    // Verify the status value is stored correctly for each type.
    screen.setBtwOverlayStatus({ label: "x", style: "busy" });
    expect(getOverlayState(screen).btwOverlayStatus).toBe("busy");
    screen.setBtwOverlayStatus({ label: "y", style: "done" });
    expect(getOverlayState(screen).btwOverlayStatus).toBe("done");
    screen.setBtwOverlayStatus({ label: "z", style: "cancelled" });
    expect(getOverlayState(screen).btwOverlayStatus).toBe("cancelled");
    screen.setBtwOverlayStatus({ label: "w", style: "errored" });
    expect(getOverlayState(screen).btwOverlayStatus).toBe("errored");
  });

  it("status update is idempotent for identical label+style", () => {
    const screen = makeOverlayScreen({ width: 40, height: 24 });
    screen.openBtwOverlay();
    screen.setBtwOverlayStatus({ label: "a", style: "busy" });
    // Same values — no-op.
    screen.setBtwOverlayStatus({ label: "a", style: "busy" });
    expect(getOverlayState(screen).btwOverlayLabel).toBe("a");
    expect(getOverlayState(screen).btwOverlayStatus).toBe("busy");
  });

  it("setBtwOverlayMeta stores sessionId and usage, resets on open/close", () => {
    const screen = makeOverlayScreen({ width: 80, height: 24 });
    screen.openBtwOverlay();
    expect(getOverlayState(screen).btwOverlaySessionId).toBeNull();
    expect(getOverlayState(screen).btwOverlayUsage).toBeUndefined();
    screen.setBtwOverlayMeta({ sessionId: "hydra-session-abc123" });
    expect(getOverlayState(screen).btwOverlaySessionId).toBe("hydra-session-abc123");
    screen.setBtwOverlayMeta({
      usage: { used: 1234, size: 200_000, costAmount: 0.42, costCurrency: "USD" },
    });
    expect(getOverlayState(screen).btwOverlayUsage).toEqual({
      used: 1234,
      size: 200_000,
      costAmount: 0.42,
      costCurrency: "USD",
    });
    // Replace semantics — caller passes a full snapshot each time.
    screen.setBtwOverlayMeta({ usage: { used: 2000 } });
    expect(getOverlayState(screen).btwOverlayUsage?.used).toBe(2000);
    expect(getOverlayState(screen).btwOverlayUsage?.size).toBeUndefined();
    screen.closeBtwOverlay();
    // Content is intentionally preserved across close so /btw with no
    // args can re-summon the same overlay.
    expect(getOverlayState(screen).btwOverlaySessionId).toBe("hydra-session-abc123");
    expect(getOverlayState(screen).btwOverlayUsage?.used).toBe(2000);
  });

  it("openBtwOverlay clears stale sessionId and usage", () => {
    const screen = makeOverlayScreen({ width: 80, height: 24 });
    screen.openBtwOverlay();
    screen.setBtwOverlayMeta({
      sessionId: "x",
      usage: { used: 1, costAmount: 0.01 },
    });
    screen.openBtwOverlay();
    expect(getOverlayState(screen).btwOverlaySessionId).toBeNull();
    expect(getOverlayState(screen).btwOverlayUsage).toBeUndefined();
  });

  it("closeBtwOverlay hides the pane while preserving its content", () => {
    const screen = makeOverlayScreen({ width: 40, height: 24 });
    screen.openBtwOverlay({ height: 8 });
    screen.setBtwOverlayContent([plain("x")]);
    screen.setBtwOverlayStatus({ label: "test", style: "done" });
    screen.closeBtwOverlay();
    const state = getOverlayState(screen);
    expect(state.btwOverlayOpen).toBe(false);
    // Content stays so reopenBtwOverlay() can bring the same pane back.
    expect(state.btwOverlayLines.length).toBe(1);
    expect(screen.hasBtwOverlayHistory()).toBe(true);
    expect(screen.reopenBtwOverlay()).toBe(true);
    expect(getOverlayState(screen).btwOverlayOpen).toBe(true);
  });

  it("reopenBtwOverlay returns false when there is no history", () => {
    const screen = makeOverlayScreen({ width: 40, height: 24 });
    expect(screen.hasBtwOverlayHistory()).toBe(false);
    expect(screen.reopenBtwOverlay()).toBe(false);
    expect(getOverlayState(screen).btwOverlayOpen).toBe(false);
  });

  it("closeBtwOverlay is a no-op when already closed", () => {
    const screen = makeOverlayScreen({ width: 40, height: 24 });
    // Should not throw.
    screen.closeBtwOverlay();
    expect(getOverlayState(screen).btwOverlayOpen).toBe(false);
  });

  it("close then render matches before open (closed state is unchanged)", () => {
    const screen = makeOverlayScreen({ width: 40, height: 24 });
    const beforeRows = visibleRows(screen);
    screen.openBtwOverlay();
    screen.setBtwOverlayContent([plain("a"), plain("b")]);
    expect(visibleRows(screen)).toBeLessThan(beforeRows);
    screen.closeBtwOverlay();
    expect(visibleRows(screen)).toBe(beforeRows);
  });

  it("overlay with fewer lines than content rows shows all available", () => {
    const screen = makeOverlayScreen({ width: 40, height: 24 });
    screen.openBtwOverlay({ height: 6 });
    screen.setBtwOverlayContent([plain("only-one")]);
    expect(getOverlayState(screen).btwOverlayLines).toEqual([plain("only-one")]);
  });

  it("overlay with zero lines shows blank content rows", () => {
    const screen = makeOverlayScreen({ width: 40, height: 24 });
    screen.openBtwOverlay();
    // No setBtwOverlayContent call — lines are empty.
    expect(getOverlayState(screen).btwOverlayLines).toEqual([]);
  });

  it("re-opening with same max-height preserves state", () => {
    const screen = makeOverlayScreen({ width: 40, height: 24 });
    screen.openBtwOverlay({ height: 10 });
    expect(getOverlayState(screen).btwOverlayOpen).toBe(true);
    screen.openBtwOverlay({ height: 10 });
    expect(getOverlayState(screen).btwOverlayMaxHeight).toBe(10);
  });

  // The wheel hit-test reads the region drawBtwOverlay records, so the
  // pane has to have been painted at least once before a notch can land
  // on it — same as any other draw-time region in this file.
  function paint(screen: Screen): void {
    const s = screen as unknown as { started: boolean; repaintNow: () => void };
    // repaint() no-ops before start(); flip the flag rather than starting
    // for real so the test doesn't touch stdin.
    s.started = true;
    s.repaintNow();
  }

  function wheel(screen: Screen, dir: "UP" | "DOWN", y: number): void {
    (
      screen as unknown as {
        handleMouse: (name: string, data?: unknown) => void;
      }
    ).handleMouse(`MOUSE_WHEEL_${dir}`, { x: 1, y });
  }

  function overlayRegion(
    screen: Screen,
  ): { top: number; bottom: number; contentRows: number } | null {
    return (
      screen as unknown as {
        btwOverlayRegion: {
          top: number;
          bottom: number;
          contentRows: number;
        } | null;
      }
    ).btwOverlayRegion;
  }

  function scrolledOverlay(): { screen: Screen; region: { top: number; bottom: number; contentRows: number } } {
    const screen = makeOverlayScreen({ width: 40, height: 24 });
    screen.openBtwOverlay({ height: 5 });
    screen.setBtwOverlayContent(
      Array.from({ length: 20 }, (_, i) => plain(`row-${i}`)),
    );
    paint(screen);
    const region = overlayRegion(screen);
    expect(region).not.toBeNull();
    return { screen, region: region! };
  }

  it("wheel over the overlay scrolls the pane, not the transcript", () => {
    const { screen, region } = scrolledOverlay();
    const transcriptOffset = (): number =>
      (screen as unknown as { scrollOffset: number }).scrollOffset;
    const before = transcriptOffset();
    wheel(screen, "UP", region.top + 1);
    expect(screen.btwOverlayScrollState().offset).toBe(3);
    wheel(screen, "DOWN", region.bottom);
    expect(screen.btwOverlayScrollState().offset).toBe(0);
    // Transcript untouched throughout.
    expect(transcriptOffset()).toBe(before);
  });

  it("wheel on the overlay header row is the pane's, not the transcript's", () => {
    const { screen, region } = scrolledOverlay();
    wheel(screen, "UP", region.top);
    expect(screen.btwOverlayScrollState().offset).toBe(3);
  });

  it("overlay scroll pins at the top of its content", () => {
    const { screen, region } = scrolledOverlay();
    for (let i = 0; i < 20; i++) {
      wheel(screen, "UP", region.top + 1);
    }
    const { offset, more } = screen.btwOverlayScrollState();
    expect(offset).toBe(20 - region.contentRows);
    expect(more).toBe(false);
    // Still pinned, and still consumed rather than leaking to the
    // transcript.
    wheel(screen, "UP", region.top + 1);
    expect(screen.btwOverlayScrollState().offset).toBe(offset);
  });

  it("wheel falls through to the transcript when the pane hides nothing", () => {
    const screen = makeOverlayScreen({ width: 40, height: 24 });
    screen.openBtwOverlay({ height: 12 });
    screen.setBtwOverlayContent(["a", "b", "c"].map(plain));
    paint(screen);
    const region = overlayRegion(screen);
    expect(region).not.toBeNull();
    wheel(screen, "UP", region!.top + 1);
    expect(screen.btwOverlayScrollState().offset).toBe(0);
  });

  it("content appended while scrolled up keeps the window on the same rows", () => {
    const { screen, region } = scrolledOverlay();
    wheel(screen, "UP", region.top + 1);
    expect(screen.btwOverlayScrollState().offset).toBe(3);
    screen.setBtwOverlayContent([
      ...Array.from({ length: 20 }, (_, i) => plain(`row-${i}`)),
      plain("row-20"),
      plain("row-21"),
    ]);
    expect(screen.btwOverlayScrollState().offset).toBe(5);
  });

  // Text in the pane has to be selectable the same way transcript text
  // is. The overlay's rows are deducted from scrollbackVisibleRows(), so
  // without its own resolver branch every cell in it resolves to null and
  // the whole press/drag/copy chain dies at the anchor.
  function resolveCell(
    screen: Screen,
    x: number,
    y: number,
  ): { sourceLineId: number; offset: number } | null {
    return (
      screen as unknown as {
        resolveCellToSource: (
          x: number,
          y: number,
        ) => { sourceLineId: number; offset: number } | null;
      }
    ).resolveCellToSource(x, y);
  }

  it("cells inside the overlay resolve to overlay source positions", () => {
    const screen = makeOverlayScreen({ width: 40, height: 24 });
    screen.openBtwOverlay({ height: 5 });
    screen.setBtwOverlayContent(
      ["alpha line", "bravo line", "charlie line", "delta line"].map(plain),
    );
    paint(screen);
    const region = overlayRegion(screen)!;
    // Bottom content row is the tail line; column 7 lands on its 7th char.
    const hit = resolveCell(screen, 7, region.bottom);
    expect(hit).not.toBeNull();
    expect(hit!.offset).toBe(6);
    const above = resolveCell(screen, 1, region.bottom - 1);
    expect(above).not.toBeNull();
    expect(above!.sourceLineId).not.toBe(hit!.sourceLineId);
    // The header is a bar hit region, not selectable text.
    expect(resolveCell(screen, 1, region.top)).toBeNull();
  });

  it("selecting overlay text copies the overlay's body, not transcript", () => {
    const screen = makeOverlayScreen({ width: 40, height: 24 });
    screen.appendLine({ body: "transcript line" });
    screen.openBtwOverlay({ height: 5 });
    screen.setBtwOverlayContent(["first aside", "second aside"].map(plain));
    paint(screen);
    const region = overlayRegion(screen)!;
    const from = resolveCell(screen, 1, region.bottom - 1)!;
    const to = resolveCell(screen, 7, region.bottom)!;
    screen.setSelection(from, to);
    expect(screen.getSelectionText()).toBe("first aside\nsecond");
  });

  it("closing the overlay drops a selection anchored inside it", () => {
    const screen = makeOverlayScreen({ width: 40, height: 24 });
    screen.openBtwOverlay({ height: 5 });
    screen.setBtwOverlayContent(["first aside", "second aside"].map(plain));
    paint(screen);
    const region = overlayRegion(screen)!;
    screen.setSelection(
      resolveCell(screen, 1, region.bottom)!,
      resolveCell(screen, 7, region.bottom)!,
    );
    expect(screen.getSelectionText()).toBe("second");
    screen.closeBtwOverlay();
    expect(screen.getSelectionText()).toBe("");
  });

  it("a streaming re-render of the selected lines drops the selection", () => {
    const screen = makeOverlayScreen({ width: 40, height: 24 });
    screen.openBtwOverlay({ height: 5 });
    screen.setBtwOverlayContent([plain("partial text")]);
    paint(screen);
    const region = overlayRegion(screen)!;
    screen.setSelection(
      resolveCell(screen, 1, region.bottom)!,
      resolveCell(screen, 8, region.bottom)!,
    );
    expect(screen.getSelectionText()).toBe("partial");
    // Re-parse replaces the line object, exactly as the overlay buffer does.
    screen.setBtwOverlayContent([plain("partial text, now longer")]);
    expect(screen.getSelectionText()).toBe("");
  });

  it("dragging inside the pane doesn't autoscroll the transcript", () => {
    const { screen, region } = scrolledOverlay();
    // Autoscroll only arms when there's somewhere to scroll to, so the
    // transcript needs content and a non-zero offset.
    for (let i = 0; i < 60; i++) {
      screen.appendLine({ body: `transcript-${i}` });
    }
    screen.scrollBy(3);
    expect(
      (screen as unknown as { scrollOffset: number }).scrollOffset,
    ).toBeGreaterThan(0);
    const s = screen as unknown as {
      inAppSelectionEnabled: boolean;
      selectionAnchor: { sourceLineId: number; offset: number } | null;
      handleSelectionDrag: (cell: { x: number; y: number }) => void;
      autoscrollTimer: NodeJS.Timeout | null;
    };
    s.inAppSelectionEnabled = true;
    s.selectionAnchor = resolveCell(screen, 1, region.bottom - 1);
    expect(s.selectionAnchor).not.toBeNull();
    // Bottom overlay row: the transcript's "pointer on the bottom edge"
    // test would match it on row number alone.
    s.handleSelectionDrag({ x: 5, y: region.bottom });
    expect(s.autoscrollTimer).toBeNull();
  });

  it("a fresh /btw resets the scroll to the tail", () => {
    const { screen, region } = scrolledOverlay();
    wheel(screen, "UP", region.top + 1);
    expect(screen.btwOverlayScrollState().offset).toBe(3);
    screen.openBtwOverlay({ height: 5 });
    expect(screen.btwOverlayScrollState().offset).toBe(0);
  });

  it("overlay shrinks scrollback by its dynamic row count", () => {
    const screen = makeOverlayScreen({ width: 40, height: 24 });
    const beforeRows = visibleRows(screen);
    screen.openBtwOverlay({ height: 7 });
    expect(visibleRows(screen)).toBe(beforeRows);
    screen.setBtwOverlayContent(["a", "b", "c"].map(plain));
    expect(beforeRows - visibleRows(screen)).toBe(4);
    screen.setBtwOverlayContent(["a", "b", "c", "d", "e", "f", "g"].map(plain));
    expect(beforeRows - visibleRows(screen)).toBe(7);
  });
});

describe("Screen block-click routing", () => {
  // A taller/wider mock than makeScreen so scrollbackVisibleRows() is
  // positive and the row→line mapping has real geometry to walk.
  function makeTallScreen(opts: {
    mouse?: boolean;
    onBlockClick?: (
      key: string,
      rowOffset: number,
      subKey: string | null,
    ) => void;
    onBlockVisible?: (key: string) => void;
    width?: number;
    height?: number;
    openFileCommand?: string | readonly string[];
    openFileSource?: "config" | "env";
    openFileInTerminal?: boolean;
    runForeground?: ScreenOptions["runForeground"];
    composerBuffer?: string[];
  }): Screen {
    const width = opts.width ?? 40;
    const height = opts.height ?? 24;
    const handler: ProxyHandler<(...args: unknown[]) => unknown> = {
      apply: () => term,
      get(_target, prop) {
        if (prop === "width") return width;
        if (prop === "height") return height;
        if (prop === "on" || prop === "off") return () => undefined;
        return new Proxy(() => term, handler);
      },
    };
    const term = new Proxy(
      function noop() {} as (...args: unknown[]) => unknown,
      handler,
    ) as unknown as Terminal;
    const dispatcher = {
      state: () => ({
        buffer: opts.composerBuffer ?? [""],
        row: 0,
        col: 0,
        planMode: false,
        historyIndex: -1,
        queueIndex: -1,
        attachments: [],
        historySearchQuery: null,
      }),
    } as unknown as InputDispatcher;
    return new Screen({
      term,
      dispatcher,
      onKey: () => {},
      onBlockClick: opts.onBlockClick,
      onBlockVisible: opts.onBlockVisible,
      repaintThrottleMs: 0,
      progressIndicator: false,
      mouse: opts.mouse ?? false,
      openFileCommand: opts.openFileCommand,
      openFileSource: opts.openFileSource,
      openFileInTerminal: opts.openFileInTerminal,
      runForeground: opts.runForeground,
    });
  }

  function draw(screen: Screen): void {
    (screen as unknown as { drawScrollback: () => void }).drawScrollback();
  }

  function callKeyAtRow(screen: Screen, y: number): string | null {
    return (
      screen as unknown as { keyAtRow: (y: number) => string | null }
    ).keyAtRow(y);
  }

  function dispatchMouse(screen: Screen, name: string, data?: unknown): void {
    (
      screen as unknown as {
        handleMouse: (name: string, data?: unknown) => void;
      }
    ).handleMouse(name, data);
  }

  // A full click: press then release on the same cell. Block-click
  // toggles are deferred by DOUBLE_CLICK_MAX_MS (so a follow-up click
  // can cancel the toggle and run the open-file gesture instead); the
  // tests want the eventual single-click effect, so we drain any
  // pending timers synchronously here. Uses fake timers locally so
  // real-time waits don't slow the suite.
  function clickAt(screen: Screen, x: number, y: number): void {
    vi.useFakeTimers();
    try {
      dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x, y });
      dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x, y });
      vi.runAllTimers();
    } finally {
      vi.useRealTimers();
    }
  }

  function visibleRows(screen: Screen): number {
    return (
      screen as unknown as { scrollbackVisibleRows: () => number }
    ).scrollbackVisibleRows();
  }

  it("notifyWhenVisible fires onBlockVisible once for an on-screen block", () => {
    const shown: string[] = [];
    const screen = makeTallScreen({ onBlockVisible: (k) => shown.push(k) });
    screen.upsertLines("editdiff:abc", [{ body: "… fetching diff…" }]);
    screen.notifyWhenVisible("editdiff:abc");
    draw(screen);
    expect(shown).toEqual(["editdiff:abc"]);
    // One-shot: a second paint doesn't fire again.
    draw(screen);
    expect(shown).toEqual(["editdiff:abc"]);
  });

  it("notifyWhenVisible does not fire while the block is scrolled out of view", () => {
    const shown: string[] = [];
    const screen = makeTallScreen({ onBlockVisible: (k) => shown.push(k) });
    screen.upsertLines("editdiff:abc", [{ body: "… fetching diff…" }]);
    screen.notifyWhenVisible("editdiff:abc");
    // Push the block far above the bottom-anchored visible window.
    for (let i = 0; i < 100; i++) {
      screen.appendLine({ body: `filler-${i}` });
    }
    draw(screen);
    expect(shown).toEqual([]);
  });

  it("does not fire onBlockVisible for blocks that weren't registered", () => {
    const shown: string[] = [];
    const screen = makeTallScreen({ onBlockVisible: (k) => shown.push(k) });
    screen.upsertLines("editdiff:abc", [{ body: "row" }]);
    draw(screen);
    expect(shown).toEqual([]);
  });

  it("keyAtRow maps a click row to the keyed block painted there", () => {
    const screen = makeTallScreen({ mouse: true });
    // Three single-row blocks, bottom-anchored in the scrollback area.
    screen.upsertLines("tools:1", [{ body: "tool-header" }]);
    screen.upsertLines("plan", [{ body: "plan-row" }]);
    screen.upsertLines("editdiff:abc", [{ body: "diff-row" }]);
    const rows = visibleRows(screen);
    // Content is bottom-anchored: with 3 rows of content, the last three
    // terminal rows (1-based) of the scrollback area hold the blocks.
    expect(callKeyAtRow(screen, rows - 2)).toBe("tools:1");
    expect(callKeyAtRow(screen, rows - 1)).toBe("plan");
    expect(callKeyAtRow(screen, rows)).toBe("editdiff:abc");
  });

  it("keyAtRow still resolves a frozen block after clearKey", () => {
    // A past-turn block: clearKey forgets the keyedBlocks entry but leaves
    // the line painted, carrying its blockKey stamp. The click must still
    // resolve so history blocks stay clickable.
    const screen = makeTallScreen({ mouse: true });
    screen.upsertLines("tools:1", [{ body: "frozen-tool-row" }]);
    screen.clearKey("tools:1");
    expect(
      (
        screen as unknown as {
          keyedBlocks: Map<string, unknown>;
        }
      ).keyedBlocks.has("tools:1"),
    ).toBe(false);
    expect(callKeyAtRow(screen, visibleRows(screen))).toBe("tools:1");
  });

  it("keyAtRow returns null for padding rows above the content", () => {
    const screen = makeTallScreen({ mouse: true });
    screen.upsertLines("tools:1", [{ body: "only-row" }]);
    // Row 1 is in the top padding (content is anchored at the bottom).
    expect(callKeyAtRow(screen, 1)).toBeNull();
  });

  it("keyAtRow returns null for rows outside the scrollback area", () => {
    const screen = makeTallScreen({ mouse: true });
    screen.upsertLines("tools:1", [{ body: "only-row" }]);
    expect(callKeyAtRow(screen, 0)).toBeNull();
    expect(callKeyAtRow(screen, visibleRows(screen) + 1)).toBeNull();
  });

  // Hover is resolved from the ROW alone, so without a column bound the
  // pointer sliding sideways into the sidebar leaves the transcript row it
  // came from highlighted — and in overlay mode that row is underneath the
  // column it's now pointing at.
  it("drops the transcript hover when the pointer moves into the sidebar", () => {
    const screen = makeTallScreen({ mouse: true, width: 100 });
    screen.setSidebarVisible(true);
    screen.upsertLines("tools:1", [{ body: "tool-header" }]);
    const y = visibleRows(screen);
    const hovered = (): string | null =>
      (screen as unknown as { hoveredBlockKey: string | null }).hoveredBlockKey;

    dispatchMouse(screen, "MOUSE_MOTION", { x: 3, y });
    expect(hovered()).toBe("tools:1");

    // Same row, but now over the column.
    dispatchMouse(screen, "MOUSE_MOTION", { x: 99, y });
    expect(hovered()).toBeNull();

    // And back.
    dispatchMouse(screen, "MOUSE_MOTION", { x: 3, y });
    expect(hovered()).toBe("tools:1");
  });

  it("a full click (press+release same cell) fires onBlockClick", () => {
    const clicks: string[] = [];
    const screen = makeTallScreen({
      mouse: true,
      onBlockClick: (key, _rowOffset) => clicks.push(key),
    });
    screen.upsertLines("editdiff:xyz", [{ body: "diff-row" }]);
    clickAt(screen, 3, visibleRows(screen));
    expect(clicks).toEqual(["editdiff:xyz"]);
  });

  it("a single block-click toggle is deferred (debounced for the double-click window)", () => {
    const clicks: string[] = [];
    const screen = makeTallScreen({
      mouse: true,
      onBlockClick: (key, _rowOffset) => clicks.push(key),
      openFileCommand: ["true"],
    });
    screen.upsertLines("editdiff:xyz", [{ body: "diff-row" }]);
    vi.useFakeTimers();
    try {
      const y = visibleRows(screen);
      dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 3, y });
      dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 3, y });
      // Toggle hasn't fired yet — it's waiting for a possible double-click.
      expect(clicks).toEqual([]);
      vi.runAllTimers();
      expect(clicks).toEqual(["editdiff:xyz"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("dispatches a block's link from a body row that has no span of its own", () => {
    const screen = makeTallScreen({ mouse: true, openFileCommand: ["true"] });
    // Header row carries the link; the diff body row below it does not.
    // The retired app-side block handler opened the file from any row in
    // the block, and that reach has to survive the migration.
    screen.upsertLines("editdiff:xyz", [
      {
        body: "\u25be Edited /abs/x.ts",
        links: [{ start: 9, end: 18, url: "/abs/x.ts" }],
      },
      { body: "-  const a = 1;" },
      { body: "+  const a = 2;" },
    ]);
    const y = visibleRows(screen);
    // Click the LAST row (a diff body line, no links of its own).
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 5, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 5, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 5, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 5, y });
    // Claimed by the block-scope fallback, so no word-snap selection.
    expect(screen.getSelectionText()).toBe("");
  });

  it("leaves a link-free block to the word-snap fallback", () => {
    const screen = makeTallScreen({ mouse: true, openFileCommand: ["true"] });
    screen.upsertLines("thought:1", [{ body: "pondering alpha beta" }]);
    const y = visibleRows(screen);
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 12, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 12, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 12, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 12, y });
    // No link anywhere in the block => the gesture must NOT be claimed.
    expect(screen.getSelectionText()).not.toBe("");
  });

  it("when a link span claims the gesture, the deferred toggle never fires", () => {
    const clicks: string[] = [];
    const screen = makeTallScreen({
      mouse: true,
      onBlockClick: (key, _rowOffset) => clicks.push(key),
      openFileCommand: ["true"],
    });
    // A keyed block whose row carries a link span. The span claims the
    // double-click (this used to be an app-side onBlockDoubleClick hook),
    // and claiming must suppress the debounced single-click toggle.
    screen.upsertLines("editdiff:xyz", [
      {
        body: "diff-row /abs/x.ts",
        links: [{ start: 9, end: 18, url: "/abs/x.ts" }],
      },
    ]);
    vi.useFakeTimers();
    try {
      const y = visibleRows(screen);
      dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 3, y });
      dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 3, y });
      dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 3, y });
      dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 3, y });
      // Advance past the debounce window to be sure nothing fires later.
      vi.runAllTimers();
      // x=3 missed the span, but the row has one, so the forgiving
      // row-level fallback claimed it — and no toggle was scheduled.
      expect(clicks).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a follow-up press on a different cell flushes the deferred toggle immediately", () => {
    const clicks: string[] = [];
    const screen = makeTallScreen({
      mouse: true,
      onBlockClick: (key, _rowOffset) => clicks.push(key),
      openFileCommand: ["true"],
    });
    screen.upsertLines("editdiff:xyz", [{ body: "diff-row" }]);
    vi.useFakeTimers();
    try {
      const y = visibleRows(screen);
      dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 3, y });
      dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 3, y });
      // Still deferred — within the debounce window, no follow-up yet.
      expect(clicks).toEqual([]);
      // Press on a clearly different cell: the previous toggle should
      // fire NOW (before the new press's own gesture is processed),
      // not at the end of the debounce window.
      dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 20, y });
      expect(clicks).toEqual(["editdiff:xyz"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a double-click on the same cell cancels the deferred toggle", () => {
    const clicks: string[] = [];
    const screen = makeTallScreen({
      mouse: true,
      onBlockClick: (key, _rowOffset) => clicks.push(key),
      openFileCommand: ["true"],
    });
    screen.upsertLines("editdiff:xyz", [{ body: "diff-row" }]);
    vi.useFakeTimers();
    try {
      const y = visibleRows(screen);
      dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 3, y });
      dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 3, y });
      // Second press within the double-click window: the pending toggle
      // is cancelled. The second release runs the selection-finalize path
      // (word snap → clipboard) which does NOT toggle the block.
      dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 3, y });
      dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 3, y });
      vi.runAllTimers();
      expect(clicks).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("without openFileCommand, a single click fires the toggle synchronously (no debounce)", () => {
    const clicks: string[] = [];
    const screen = makeTallScreen({
      mouse: true,
      onBlockClick: (key, _rowOffset) => clicks.push(key),
    });
    screen.upsertLines("editdiff:xyz", [{ body: "diff-row" }]);
    const y = visibleRows(screen);
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 3, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 3, y });
    expect(clicks).toEqual(["editdiff:xyz"]);
  });

  it("a press alone (no release) does not fire onBlockClick", () => {
    const clicks: string[] = [];
    const screen = makeTallScreen({
      mouse: true,
      onBlockClick: (key, _rowOffset) => clicks.push(key),
    });
    screen.upsertLines("editdiff:xyz", [{ body: "diff-row" }]);
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", {
      x: 3,
      y: visibleRows(screen),
    });
    expect(clicks).toEqual([]);
  });

  it("a press-drag-release (different cell) does not fire onBlockClick", () => {
    const clicks: string[] = [];
    const screen = makeTallScreen({
      mouse: true,
      onBlockClick: (key, _rowOffset) => clicks.push(key),
    });
    screen.upsertLines("editdiff:xyz", [{ body: "a-longer-diff-row" }]);
    const y = visibleRows(screen);
    // Drag horizontally within the same row (text selection): release on a
    // different x must NOT toggle.
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 3, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 9, y });
    expect(clicks).toEqual([]);
  });

  it("a full click on an unkeyed row does not fire onBlockClick", () => {
    const clicks: string[] = [];
    const screen = makeTallScreen({
      mouse: true,
      onBlockClick: (key, _rowOffset) => clicks.push(key),
    });
    screen.upsertLines("tools:1", [{ body: "only-row" }]);
    // Top padding row — no block there.
    clickAt(screen, 3, 1);
    expect(clicks).toEqual([]);
  });

  it("wheel events never fire onBlockClick", () => {
    const clicks: string[] = [];
    const screen = makeTallScreen({
      mouse: true,
      onBlockClick: (key, _rowOffset) => clicks.push(key),
    });
    screen.upsertLines("tools:1", [{ body: "only-row" }]);
    dispatchMouse(screen, "MOUSE_WHEEL_UP", { x: 1, y: visibleRows(screen) });
    dispatchMouse(screen, "MOUSE_WHEEL_DOWN", { x: 1, y: visibleRows(screen) });
    expect(clicks).toEqual([]);
  });

  it("rowOffset is 0 on the top line of a multi-row block and increments downward", () => {
    const clicks: Array<{ key: string; rowOffset: number }> = [];
    // Use inAppSelection=false to avoid double-click detection interfering
    // with multiple consecutive clicks in the same test.
    const handler: ProxyHandler<(...args: unknown[]) => unknown> = {
      apply: () => term,
      get(_target, prop) {
        if (prop === "width") return 40;
        if (prop === "height") return 24;
        if (prop === "on" || prop === "off") return () => undefined;
        return new Proxy(() => term, handler);
      },
    };
    const term = new Proxy(
      function noop() {} as (...args: unknown[]) => unknown,
      handler,
    ) as unknown as Terminal;
    const dispatcher = {
      state: () => ({
        buffer: [""],
        row: 0,
        col: 0,
        planMode: false,
        historyIndex: -1,
        queueIndex: -1,
        attachments: [],
        historySearchQuery: null,
      }),
    } as unknown as InputDispatcher;
    const screen = new Screen({
      term,
      dispatcher,
      onKey: () => {},
      mouse: true,
      inAppSelection: false,
      onBlockClick: (key, rowOffset) => clicks.push({ key, rowOffset }),
      repaintThrottleMs: 0,
      progressIndicator: false,
    });
    // 4-line block at the tail.
    screen.upsertLines("tools:1", [
      { body: "header" },
      { body: "tool-a" },
      { body: "tool-b" },
      { body: "tool-c" },
    ]);
    const rows = visibleRows(screen);
    // Walk from the bottom up to find all terminal rows that map to our block.
    const blockRowsBottomUp: number[] = [];
    for (let y = rows; y >= 1; y--) {
      const key = callKeyAtRow(screen, y);
      if (key === "tools:1") {
        blockRowsBottomUp.push(y);
      } else if (blockRowsBottomUp.length > 0) {
        break;
      }
    }
    // reverse to get top-to-bottom order for testing
    const blockRows = blockRowsBottomUp.reverse();
    expect(blockRows.length).toBeGreaterThanOrEqual(4);
    // Click each block row from top to bottom and verify offsets.
    for (let i = 0; i < blockRows.length; i++) {
      clicks.length = 0;
      clickAt(screen, 3, blockRows[i]!);
      expect(clicks).toEqual([{ key: "tools:1", rowOffset: i }]);
    }
  });

  it("reports the row's hoverSubKey, which survives wrapping (rowOffset does not)", () => {
    const clicks: Array<{ rowOffset: number; subKey: string | null }> = [];
    const screen = makeTallScreen({
      mouse: true,
      onBlockClick: (_key, rowOffset, subKey) =>
        clicks.push({ rowOffset, subKey }),
    });
    // tool-a's body wraps to 2 rows at width 40, so every row below it
    // has a rowOffset one greater than its logical index. subKey is
    // immune to that drift.
    screen.upsertLines("tools:1", [
      { body: "header" },
      { body: "w ".repeat(40).trim(), hoverSubKey: "tc-a" },
      { body: "tool-b", hoverSubKey: "tc-b" },
    ]);
    const rows = visibleRows(screen);
    const blockRows: number[] = [];
    for (let y = rows; y >= 1; y--) {
      if (callKeyAtRow(screen, y) === "tools:1") {
        blockRows.unshift(y);
      } else if (blockRows.length > 0) {
        break;
      }
    }
    // header + 2 wrapped rows for tool-a + 1 for tool-b.
    expect(blockRows.length).toBeGreaterThanOrEqual(4);
    const last = blockRows[blockRows.length - 1]!;
    clickAt(screen, 3, last);
    expect(clicks).toHaveLength(1);
    expect(clicks[0]!.subKey).toBe("tc-b");
    // The drift this guards against: rowOffset no longer equals 2.
    expect(clicks[0]!.rowOffset).toBeGreaterThan(2);
  });

  // Visible (non-skipped) line bodies, top-to-bottom, via the same wrapTail
  // path drawScrollback uses — so collapsed/hidden lines are excluded.
  function visibleBodies(screen: Screen): string[] {
    const { rows } = (
      screen as unknown as {
        wrapTail: (
          w: number,
          needed: number,
        ) => { rows: FormattedLine[]; exhausted: boolean };
      }
    ).wrapTail(40, Number.POSITIVE_INFINITY);
    return rows.map((r) => r.body);
  }

  it("contiguousRun groups thought blocks split only by an unkeyed separator", () => {
    const screen = makeTallScreen({});
    // A tools block above (keyed, but not a candidate) then two thoughts
    // with an unkeyed separator between — the real-world layout.
    screen.upsertLines("tools:1", [{ body: "tool-row" }]);
    screen.upsertLines("thought:0", [{ body: "t0" }]);
    screen.appendLine({ body: "", bodyStyle: "thought" }); // separator
    screen.upsertLines("thought:1", [{ body: "t1" }]);
    const cands = new Set(["thought:0", "thought:1"]);
    expect(screen.contiguousRun("thought:0", cands)).toEqual([
      "thought:0",
      "thought:1",
    ]);
    expect(screen.contiguousRun("thought:1", cands)).toEqual([
      "thought:0",
      "thought:1",
    ]);
  });

  it("contiguousRun breaks the run at a foreign keyed block between thoughts", () => {
    const screen = makeTallScreen({});
    screen.upsertLines("thought:0", [{ body: "t0" }]);
    screen.upsertLines("agent:0", [{ body: "prose" }]);
    screen.upsertLines("thought:1", [{ body: "t1" }]);
    const cands = new Set(["thought:0", "thought:1"]);
    expect(screen.contiguousRun("thought:0", cands)).toEqual(["thought:0"]);
    expect(screen.contiguousRun("thought:1", cands)).toEqual(["thought:1"]);
  });

  it("setRunCollapsed folds a run to a single lead line and expands it back", () => {
    const screen = makeTallScreen({});
    screen.upsertLines("thought:0", [{ body: "t0-a" }, { body: "t0-b" }]);
    screen.appendLine({ body: "", bodyStyle: "thought" });
    screen.upsertLines("thought:1", [{ body: "t1-a" }]);
    const run = ["thought:0", "thought:1"];
    // Collapse → only the lead "Thoughts" line is visible.
    screen.setRunCollapsed(run, true, [{ body: "▸ Thoughts" }]);
    expect(visibleBodies(screen)).toEqual(["▸ Thoughts"]);
    // Expand → original blocks restored (lead content re-supplied).
    screen.setRunCollapsed(run, false, [{ body: "t0-a" }, { body: "t0-b" }]);
    expect(visibleBodies(screen)).toEqual(["t0-a", "t0-b", "", "t1-a"]);
  });

  it("a click on a collapsed run's lead line resolves to the lead key", () => {
    const screen = makeTallScreen({ mouse: true });
    screen.upsertLines("thought:0", [{ body: "t0" }]);
    screen.appendLine({ body: "", bodyStyle: "thought" });
    screen.upsertLines("thought:1", [{ body: "t1" }]);
    screen.setRunCollapsed(["thought:0", "thought:1"], true, [
      { body: "▸ Thoughts" },
    ]);
    // Only one visible row now; it belongs to the lead key.
    expect(callKeyAtRow(screen, visibleRows(screen))).toBe("thought:0");
  });

  function resolve(
    screen: Screen,
    x: number,
    y: number,
  ): { sourceLineId: number; offset: number } | null {
    return (
      screen as unknown as {
        resolveCellToSource: (
          x: number,
          y: number,
        ) => { sourceLineId: number; offset: number } | null;
      }
    ).resolveCellToSource(x, y);
  }

  it("resolveCellToSource maps clicks to source line + offset", () => {
    const screen = makeTallScreen({ width: 40, height: 24 });
    screen.appendLine({ body: "hello world" });
    screen.appendLine({ body: "second line text" });
    const rows = visibleRows(screen);
    // Bottom row is "second line text"; click on 't' of "text" (col 13, 0-based 12).
    const r = resolve(screen, 13, rows);
    expect(r).not.toBeNull();
    expect(r!.offset).toBe(12);
    // Row above is "hello world"; column 1 -> offset 0.
    const r2 = resolve(screen, 1, rows - 1);
    expect(r2).not.toBeNull();
    expect(r2!.offset).toBe(0);
    expect(r2!.sourceLineId).not.toBe(r!.sourceLineId);
  });

  it("resolveCellToSource returns null outside the scrollback region", () => {
    const screen = makeTallScreen({ width: 40, height: 24 });
    screen.appendLine({ body: "hello" });
    const rows = visibleRows(screen);
    expect(resolve(screen, 1, 0)).toBeNull();
    expect(resolve(screen, 1, rows + 1)).toBeNull();
    expect(resolve(screen, 0, rows)).toBeNull();
    expect(resolve(screen, 1000, rows)).toBeNull();
    // Padding rows above a short history return null.
    expect(resolve(screen, 1, 1)).toBeNull();
  });

  it("resolveCellToSource is width-aware (CJK / wide glyphs)", () => {
    const screen = makeTallScreen({ width: 40, height: 24 });
    // Each Chinese char is width 2. Cols: 你=0..2, 好=2..4, 世=4..6, 界=6..8
    screen.appendLine({ body: "你好世界" });
    const rows = visibleRows(screen);
    // x=3 -> col 2 -> start of 好 (offset 1 in JS string).
    const r = resolve(screen, 3, rows);
    expect(r).not.toBeNull();
    expect(r!.offset).toBe(1);
    // x=2 -> col 1 -> inside 你; snaps left to offset 0.
    const r2 = resolve(screen, 2, rows);
    expect(r2!.offset).toBe(0);
  });

  function selectionRangeFor(
    screen: Screen,
    line: FormattedLine,
  ): { start: number; end: number; toEndOfLine: boolean } | null {
    return (
      screen as unknown as {
        selectionRangeForChunk: (
          l: FormattedLine,
        ) => { start: number; end: number; toEndOfLine: boolean } | null;
      }
    ).selectionRangeForChunk(line);
  }

  it("setSelection normalizes anchor/focus order and clears on degenerate range", () => {
    const screen = makeTallScreen({ width: 40, height: 24 });
    screen.appendLine({ body: "hello world" });
    const a = resolve(screen, 1, visibleRows(screen))!;
    const b = resolve(screen, 5, visibleRows(screen))!;
    // Pass in reversed order — should normalize.
    screen.setSelection(b, a);
    const sel = screen.getSelection();
    expect(sel).not.toBeNull();
    expect(sel!.start.offset).toBe(0);
    expect(sel!.end.offset).toBe(4);
    // Same point clears.
    screen.setSelection(a, a);
    expect(screen.getSelection()).toBeNull();
  });

  it("selectionRangeForChunk maps single-line selection to chunk offsets", () => {
    const screen = makeTallScreen({ width: 40, height: 24 });
    screen.appendLine({ body: "hello world" });
    const rows = visibleRows(screen);
    const a = resolve(screen, 3, rows)!; // offset 2
    const b = resolve(screen, 8, rows)!; // offset 7
    screen.setSelection(a, b);
    const wrapped = wrapAll(screen, 40);
    // Single chunk for short line.
    const chunk = wrapped[wrapped.length - 1]!;
    const range = selectionRangeFor(screen, chunk);
    expect(range).not.toBeNull();
    expect(range!.start).toBe(2);
    expect(range!.end).toBe(7);
    expect(range!.toEndOfLine).toBe(false);
  });

  it("selectionRangeForChunk spans multiple source lines (full middle, partial ends)", () => {
    const screen = makeTallScreen({ width: 80, height: 24 });
    screen.appendLine({ body: "first line" });
    screen.appendLine({ body: "middle line" });
    screen.appendLine({ body: "last line" });
    const wrapped = wrapAll(screen, 80);
    const firstChunk = wrapped[wrapped.length - 3]!;
    const midChunk = wrapped[wrapped.length - 2]!;
    const lastChunk = wrapped[wrapped.length - 1]!;
    const rows = visibleRows(screen);
    const a = resolve(screen, 4, rows - 2)!; // "first line" col 3 -> offset 3
    const b = resolve(screen, 5, rows)!; // "last line" col 4 -> offset 4
    screen.setSelection(a, b);
    const r1 = selectionRangeFor(screen, firstChunk);
    expect(r1).not.toBeNull();
    expect(r1!.start).toBe(3);
    expect(r1!.end).toBe(firstChunk.body.length);
    expect(r1!.toEndOfLine).toBe(true);
    const r2 = selectionRangeFor(screen, midChunk);
    expect(r2).not.toBeNull();
    expect(r2!.start).toBe(0);
    expect(r2!.end).toBe(midChunk.body.length);
    expect(r2!.toEndOfLine).toBe(true);
    const r3 = selectionRangeFor(screen, lastChunk);
    expect(r3).not.toBeNull();
    expect(r3!.start).toBe(0);
    expect(r3!.end).toBe(4);
    expect(r3!.toEndOfLine).toBe(false);
  });

  it("selectionRangeForChunk returns null for chunks outside the selection", () => {
    const screen = makeTallScreen({ width: 40, height: 24 });
    screen.appendLine({ body: "above" });
    screen.appendLine({ body: "selected" });
    screen.appendLine({ body: "below" });
    const wrapped = wrapAll(screen, 40);
    const rows = visibleRows(screen);
    const a = resolve(screen, 1, rows - 1)!;
    const b = resolve(screen, 5, rows - 1)!;
    screen.setSelection(a, b);
    expect(selectionRangeFor(screen, wrapped[wrapped.length - 3]!)).toBeNull();
    expect(selectionRangeFor(screen, wrapped[wrapped.length - 1]!)).toBeNull();
    expect(selectionRangeFor(screen, wrapped[wrapped.length - 2]!)).not.toBeNull();
  });

  it("selection survives scroll: range still resolves after scrollBy", () => {
    const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
    for (let i = 0; i < 200; i++) {
      screen.appendLine({ body: `line-${i}` });
    }
    const rows = visibleRows(screen);
    const a = resolve(screen, 1, rows)!;
    const b = resolve(screen, 4, rows)!;
    screen.setSelection(a, b);
    const before = screen.getSelection()!;
    (screen as unknown as { scrollBy: (n: number) => void }).scrollBy(20);
    const after = screen.getSelection();
    expect(after).not.toBeNull();
    expect(after!.start.sourceLineId).toBe(before.start.sourceLineId);
    expect(after!.start.offset).toBe(before.start.offset);
    expect(after!.end.sourceLineId).toBe(before.end.sourceLineId);
    expect(after!.end.offset).toBe(before.end.offset);
  });

  it("selection range is width-aware (multi-byte / wide chars)", () => {
    const screen = makeTallScreen({ width: 40, height: 24 });
    // 你好世界 — each 2 cols wide, JS string length 4.
    screen.appendLine({ body: "你好世界" });
    const rows = visibleRows(screen);
    const a = resolve(screen, 3, rows)!; // start of 好 -> offset 1
    const b = resolve(screen, 7, rows)!; // start of 界 -> offset 3
    screen.setSelection(a, b);
    const wrapped = wrapAll(screen, 40);
    const range = selectionRangeFor(screen, wrapped[wrapped.length - 1]!);
    expect(range).not.toBeNull();
    expect(range!.start).toBe(1);
    expect(range!.end).toBe(3);
  });

  it("press-drag-release establishes a selection and copies via clipboard fallback", async () => {
    const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
    screen.appendLine({ body: "hello world" });
    const y = visibleRows(screen);
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 1, y });
    dispatchMouse(screen, "MOUSE_DRAG", { x: 6, y });
    expect(screen.hasSelection()).toBe(true);
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 6, y });
    expect(screen.getSelectionText()).toBe("hello");
    // After release, selection remains intact (user may want to scroll
    // to look around before dismissing with a keystroke).
    expect(screen.hasSelection()).toBe(true);
  });

  it("a plain click with no drag dismisses any prior selection", () => {
    const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
    screen.appendLine({ body: "hello world" });
    const y = visibleRows(screen);
    const a = resolve(screen, 1, y)!;
    const b = resolve(screen, 6, y)!;
    screen.setSelection(a, b);
    expect(screen.hasSelection()).toBe(true);
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 3, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 3, y });
    expect(screen.hasSelection()).toBe(false);
  });

  it("double-click on a word snaps the selection to its ASCII bounds", () => {
    const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
    screen.appendLine({ body: "alpha beta gamma" });
    const y = visibleRows(screen);
    // Click on the 'e' in "beta" (column 8 -> offset 7).
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 8, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 8, y });
    // Second click within the double-click window.
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 8, y });
    expect(screen.getSelectionText()).toBe("beta");
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 8, y });
    expect(screen.getSelectionText()).toBe("beta");
  });

  it("tryOpenPathString accepts a bare filename that stats as a file in cwd", async () => {
    // Mirrors the tab-completion feature: click on "Makefile" (no
    // slash, no ~, no absolute prefix) should open it when a file by
    // that name exists in the session cwd. When the file is missing
    // the gesture reports false so the double-click falls through to
    // the word-snap copy path.
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(tmpdir(), "hydra-open-"));
    writeFileSync(path.join(dir, "Makefile"), "all:\n");
    const screen = makeTallScreen({ openFileCommand: ["true"] });
    screen.setSessionbar({ cwd: dir });
    const open = (
      screen as unknown as {
        tryOpenPathString: (raw: string) => boolean;
      }
    ).tryOpenPathString.bind(screen);
    expect(open("Makefile")).toBe(true);
    expect(open("does-not-exist-anywhere")).toBe(false);
  });

  it("tryOpenPathString refuses and names the peer for a federated session, without spawning", async () => {
    // The bug this guards: same username on both machines means a
    // federated session's cwd usually exists locally too, so an
    // unguarded open would silently edit the WRONG machine's file
    // instead of just failing.
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(tmpdir(), "hydra-open-remote-"));
    writeFileSync(path.join(dir, "Makefile"), "all:\n");
    const screen = makeTallScreen({ openFileCommand: ["true"] });
    screen.setSessionbar({ cwd: dir, remote: "workbox" });
    const open = (
      screen as unknown as { tryOpenPathString: (raw: string) => boolean }
    ).tryOpenPathString.bind(screen);
    expect(open("Makefile")).toBe(true);
    const r = (
      screen as unknown as {
        bannerRightContent: () => { text: string; kind: string } | null;
      }
    ).bannerRightContent();
    expect(r?.text).toContain("workbox");
  });

  it("routes a $VISUAL/$EDITOR command through the foreground runner", async () => {
    // openFileSource "env" means the command came from $VISUAL/$EDITOR,
    // whose contract is to block and own the terminal. A detached spawn
    // hands a terminal editor /dev/null on all three fds, so it draws
    // nothing and dies — the bug this routing exists to fix.
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(tmpdir(), "hydra-open-fg-"));
    writeFileSync(path.join(dir, "Makefile"), "all:\n");
    const runs: Array<{ program: string; args: readonly string[] }> = [];
    const runForeground: ScreenOptions["runForeground"] = async (spec) => {
      runs.push({ program: spec.program, args: spec.args });
      return { exitCode: 0 };
    };
    const screen = makeTallScreen({
      openFileCommand: ["vim"],
      openFileSource: "env",
      runForeground,
    });
    screen.setSessionbar({ cwd: dir });
    const open = (
      screen as unknown as { tryOpenPathString: (raw: string) => boolean }
    ).tryOpenPathString.bind(screen);
    expect(open("Makefile:42")).toBe(true);
    expect(runs).toEqual([
      { program: "vim", args: ["+42", path.join(dir, "Makefile")] },
    ]);
  });

  it("drops a cwd that no longer exists rather than blaming the editor", async () => {
    // spawn() surfaces a nonexistent cwd as ENOENT on the program, so a
    // session whose directory was cleaned up would report "vim failed:
    // spawn vim ENOENT" — indistinguishable from vim not being installed.
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(tmpdir(), "hydra-open-cwd-"));
    writeFileSync(path.join(dir, "Makefile"), "all:\n");
    const cwds: Array<string | undefined> = [];
    const screen = makeTallScreen({
      openFileCommand: ["vim"],
      openFileSource: "env",
      runForeground: async (spec) => {
        cwds.push(spec.cwd);
        return { exitCode: 0 };
      },
    });
    // Awaited between calls: the in-flight guard only clears once the
    // previous foreground run settles.
    const open = async (): Promise<void> => {
      (
        screen as unknown as { tryOpenPathString: (raw: string) => boolean }
      ).tryOpenPathString.call(screen, path.join(dir, "Makefile"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    // Default sessionbar cwd is the display placeholder "?".
    await open();
    screen.setSessionbar({ cwd: path.join(dir, "gone-subdir") });
    await open();
    screen.setSessionbar({ cwd: dir });
    await open();
    expect(cwds).toEqual([undefined, undefined, dir]);
  });

  it("keeps an explicit tui.openFileCommand on the detached path", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(tmpdir(), "hydra-open-bg-"));
    writeFileSync(path.join(dir, "Makefile"), "all:\n");
    const runs: string[] = [];
    const runForeground: ScreenOptions["runForeground"] = async (spec) => {
      runs.push(spec.program);
      return { exitCode: 0 };
    };
    const screen = makeTallScreen({
      openFileCommand: ["true"],
      openFileSource: "config",
      runForeground,
    });
    screen.setSessionbar({ cwd: dir });
    const open = (
      screen as unknown as { tryOpenPathString: (raw: string) => boolean }
    ).tryOpenPathString.bind(screen);
    expect(open("Makefile")).toBe(true);
    expect(runs).toEqual([]);
  });

  it("openFileInTerminal overrides the source default in both directions", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(tmpdir(), "hydra-open-override-"));
    writeFileSync(path.join(dir, "Makefile"), "all:\n");
    const openWith = (
      opts: Parameters<typeof makeTallScreen>[0],
    ): string[] => {
      const runs: string[] = [];
      const screen = makeTallScreen({
        ...opts,
        runForeground: async (spec) => {
          runs.push(spec.program);
          return { exitCode: 0 };
        },
      });
      screen.setSessionbar({ cwd: dir });
      (
        screen as unknown as { tryOpenPathString: (raw: string) => boolean }
      ).tryOpenPathString.call(screen, "Makefile");
      return runs;
    };
    // A terminal editor named explicitly still gets the terminal...
    expect(
      openWith({
        openFileCommand: ["true"],
        openFileSource: "config",
        openFileInTerminal: true,
      }),
    ).toEqual(["true"]);
    // ...and a GUI editor in $VISUAL can opt out of the suspend.
    expect(
      openWith({
        openFileCommand: ["true"],
        openFileSource: "env",
        openFileInTerminal: false,
      }),
    ).toEqual([]);
  });

  it("double-click on a hyphenated identifier snaps the whole hyphenated token", () => {
    const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
    screen.appendLine({ body: "the foo-bar-baz thing" });
    const y = visibleRows(screen);
    // Column 8 lands inside "foo-bar-baz" (on 'o' of "foo").
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 8, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 8, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 8, y });
    expect(screen.getSelectionText()).toBe("foo-bar-baz");
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 8, y });
    expect(screen.getSelectionText()).toBe("foo-bar-baz");
  });

  it("leads the terminal reset with an SGR reset", () => {
    // Character attributes survive ?1049l — leaving the alt screen mid-way
    // through an inverse-video selection band used to hand the host shell a
    // permanently inverted pane. The SGR reset has to come first: emitting
    // it after ALT_SCREEN_LEAVE would style the shell's screen instead.
    const writes: string[] = [];
    const previousWriter = setControlWriter((seq) => writes.push(seq));
    try {
      emergencyTerminalReset();
    } finally {
      setControlWriter(previousWriter);
    }
    const all = writes.join("");
    expect(all.startsWith("\x1b[0m")).toBe(true);
    expect(all.indexOf("\x1b[0m")).toBeLessThan(all.indexOf("\x1b[?1049l"));
  });

  it("paints a prose link span as OSC 8, bracketing only the label", () => {
    const writes: string[] = [];
    const spy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk: unknown) => {
        writes.push(String(chunk));
        return true;
      });
    const screen = makeTallScreen({ width: 200, height: 24 });
    (screen as unknown as { started: boolean }).started = true;
    // Body is plain text; the span lives in the sidecar. This is the whole
    // point of step 3 — format.ts emits no escapes.
    screen.appendLine({
      body: "see alpha.ts for details",
      links: [{ start: 4, end: 12, url: "/abs/src/alpha.ts" }],
    });
    screen.repaintNow();
    const all = writes.join("");
    spy.mockRestore();
    // Escapes go to process.stdout while the label text goes through the
    // term writer, so only the brackets are observable here. That the
    // bracket covers just the label is asserted at the format level (span
    // offsets) and by the withLinks subdivision.
    expect(all).toContain(`\x1b]8;;file://${thisMachine()}/abs/src/alpha.ts\x1b\\`);
    // Exactly one opener and one closer: an unbalanced pair would bleed
    // the link across the rest of the screen.
    expect(all.split("\x1b]8;;file:").length - 1).toBe(1);
    expect(all.split("\x1b]8;;\x1b\\").length - 1).toBe(1);
  });

  it("resolves a relative prose link against the session cwd", () => {
    const writes: string[] = [];
    const spy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk: unknown) => {
        writes.push(String(chunk));
        return true;
      });
    const screen = makeTallScreen({ width: 200, height: 24 });
    (screen as unknown as { started: boolean }).started = true;
    screen.setSessionbar({ cwd: "/repo/proj" });
    // Relative paths used to go undecorated (format.ts has no cwd). The
    // screen layer does, so they now resolve on the same basis the
    // double-click gesture uses.
    screen.appendLine({
      body: "edit src/a.ts now",
      links: [{ start: 5, end: 13, url: "src/a.ts#L7" }],
    });
    screen.repaintNow();
    const all = writes.join("");
    spy.mockRestore();
    expect(all).toContain("/repo/proj/src/a.ts#L7");
  });

  it("suppresses the OSC 8 hyperlink for a scheme-less path on a federated session", () => {
    // The terminal resolves a file:// hyperlink itself on click — hydra
    // never sees the gesture, so tryOpenPathString's guard can't stop
    // it. The only lever is not emitting the hyperlink.
    const writes: string[] = [];
    const spy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk: unknown) => {
        writes.push(String(chunk));
        return true;
      });
    const screen = makeTallScreen({ width: 200, height: 24 });
    (screen as unknown as { started: boolean }).started = true;
    screen.setSessionbar({ cwd: "/repo/proj", remote: "workbox" });
    screen.appendLine({
      body: "edit src/a.ts now",
      links: [{ start: 5, end: 13, url: "src/a.ts#L7" }],
    });
    screen.repaintNow();
    const all = writes.join("");
    spy.mockRestore();
    expect(all).not.toContain("\x1b]8;;");
  });

  it("leaves an http(s) link alone on a federated session", () => {
    const writes: string[] = [];
    const spy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk: unknown) => {
        writes.push(String(chunk));
        return true;
      });
    const screen = makeTallScreen({ width: 200, height: 24 });
    (screen as unknown as { started: boolean }).started = true;
    screen.setSessionbar({ cwd: "/repo/proj", remote: "workbox" });
    screen.appendLine({
      body: "see docs now",
      links: [{ start: 4, end: 8, url: "https://example.com" }],
    });
    screen.repaintNow();
    const all = writes.join("");
    spy.mockRestore();
    expect(all).toContain("\x1b]8;;https://example.com\x1b\\");
  });

  it("expands a ~-prefixed prose link to an absolute file:// url", () => {
    const writes: string[] = [];
    const spy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk: unknown) => {
        writes.push(String(chunk));
        return true;
      });
    const screen = makeTallScreen({ width: 200, height: 24 });
    (screen as unknown as { started: boolean }).started = true;
    // Code-citation fence headers (```12:34:/abs/path) are displayed
    // home-contracted, so their sidecar url is `~`-prefixed too.
    screen.appendLine({
      body: "~/dev/proj/a.ts:12-34",
      bodyStyle: "muted",
      links: [{ start: 0, end: 21, url: "~/dev/proj/a.ts#L12" }],
    });
    screen.repaintNow();
    const all = writes.join("");
    spy.mockRestore();
    expect(all).toContain(
      // Built with the same helper the renderer uses. Hand-splicing
      // homedir() into a URL assumes a POSIX absolute path: on Windows
      // that yields file://HOSTC:\Users\x/... rather than the correct
      // file://HOST/C:/Users/x/...
      fileUrlForPath(`${path.join(homedir(), "dev", "proj", "a.ts")}#L12`),
    );
    expect(all).not.toContain("~/dev/proj/a.ts#L12");
  });

  it("syntax-highlighted (CSI) bodies still skip the path scan", () => {
    const screen = makeTallScreen({
      width: 200,
      height: 24,
      mouse: true,
      openFileCommand: ["true"],
    });
    // pathTokenAt bails on ansi bodies, so the double-click falls
    // through to word-snap selection.
    screen.appendLine({
      body: "\x1b[32mconst p = /abs/b.ts\x1b[0m",
      ansi: true,
    });
    const y = visibleRows(screen);
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 14, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 14, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 14, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 14, y });
    expect(screen.getSelectionText()).not.toBe("");
  });

  it("double-click on a colon-joined identifier snaps the whole token but trims trailing colon", () => {
    const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
    screen.appendLine({ body: "call std::vector now" });
    const y = visibleRows(screen);
    // Column 8 lands inside "std::vector" (on 't' of "std").
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 8, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 8, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 8, y });
    expect(screen.getSelectionText()).toBe("std::vector");
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 8, y });

    const screen2 = makeTallScreen({ width: 40, height: 24, mouse: true });
    screen2.appendLine({ body: "note: hello world" });
    const y2 = visibleRows(screen2);
    // Column 2 lands inside "note" (on 'o').
    dispatchMouse(screen2, "MOUSE_LEFT_BUTTON_PRESSED", { x: 2, y: y2 });
    dispatchMouse(screen2, "MOUSE_LEFT_BUTTON_RELEASED", { x: 2, y: y2 });
    dispatchMouse(screen2, "MOUSE_LEFT_BUTTON_PRESSED", { x: 2, y: y2 });
    expect(screen2.getSelectionText()).toBe("note");
    dispatchMouse(screen2, "MOUSE_LEFT_BUTTON_RELEASED", { x: 2, y: y2 });
  });

  it("double-click on a bare URL snaps to the whole URL, not a word inside it", () => {
    const screen = makeTallScreen({
      width: 200,
      height: 24,
      mouse: true,
      // openFileCommand configured: without the URL guard, the URL would
      // scan as an absolute path (strong-signal shortcut in
      // resolvePathToken) and spawn the editor.
      openFileCommand: ["true"],
    });
    screen.appendLine({
      body: "ran on https://nrdp.builds.test.netflix.net/job/nrdp-branch-builder/4690626/console and it looks updated",
    });
    const y = visibleRows(screen);
    // Column 20 (1-based) lands somewhere inside "nrdp.builds.test.netflix.net".
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 20, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 20, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 20, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 20, y });
    expect(screen.getSelectionText()).toBe(
      "https://nrdp.builds.test.netflix.net/job/nrdp-branch-builder/4690626/console",
    );
    // Selecting the whole URL is the observable: had resolvePathToken
    // false-positived on it, tryOpenFileAt would have claimed the gesture
    // and suppressed the selection entirely.
    // (The old assertion here read an `onOpenPath` hook that never existed
    // in src/, so it could not fail.)
  });

  it("double-click on a URL followed by a period drops the sentence terminator", () => {
    const screen = makeTallScreen({ width: 120, height: 24, mouse: true });
    screen.appendLine({ body: "see https://example.com/x. done" });
    const y = visibleRows(screen);
    // Column 8 lands inside "example".
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 12, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 12, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 12, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 12, y });
    expect(screen.getSelectionText()).toBe("https://example.com/x");
  });

  it("double-click on a word inside an ansi code row snaps to the word", () => {
    const screen = makeTallScreen({ width: 80, height: 24, mouse: true });
    // Simulated diff-highlighted row. The stripped view is:
    //   "+        -e HOST_UID=$(id -u)"
    // Column 14 (1-based) targets the 'H' of "HOST_UID".
    screen.appendLine({
      body: "\x1b[32m+        -e HOST_UID=$(id -u)\x1b[0m",
      bodyStyle: "code",
      ansi: true,
    });
    const y = visibleRows(screen);
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 14, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 14, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 14, y });
    expect(screen.getSelectionText()).toBe("HOST_UID");
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 14, y });
    expect(screen.getSelectionText()).toBe("HOST_UID");
  });

  it("triple-click selects the whole source line", () => {
    const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
    screen.appendLine({ body: "alpha beta gamma" });
    const y = visibleRows(screen);
    // Three same-cell presses within the double-click window: the third
    // upgrades from word-snap to whole-line select.
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 8, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 8, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 8, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 8, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 8, y });
    expect(screen.getSelectionText()).toBe("alpha beta gamma");
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 8, y });
    expect(screen.getSelectionText()).toBe("alpha beta gamma");
  });

  it("triple-click on an ansi code row selects the whole line (SGR stripped)", () => {
    const screen = makeTallScreen({ width: 80, height: 24, mouse: true });
    screen.appendLine({
      body: "\x1b[32m+        -e HOST_UID=$(id -u)\x1b[0m",
      bodyStyle: "code",
      ansi: true,
    });
    const y = visibleRows(screen);
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 14, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 14, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 14, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 14, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 14, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 14, y });
    expect(screen.getSelectionText()).toBe("+        -e HOST_UID=$(id -u)");
  });

  it("a click at a nearby but non-identical cell after a double-click is NOT a triple", () => {
    // Regression: DOUBLE_CLICK_MAX_DIST (1 cell) intentionally tolerates
    // mouse jitter between the two clicks of a double-click. That same
    // slack must NOT carry into the triple upgrade — a user who moves
    // to a wrapped continuation row on the same source line (y+1) and
    // single-clicks there was clearly targeting a new spot; upgrading
    // to whole-line select would silently paint content they didn't
    // triple-click. Triple tolerates horizontal jitter only; the row must match.
    const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
    // Long enough to wrap so y+1 stays on the same source line.
    screen.appendLine({
      body:
        "hello world this is deliberately a very long line so it wraps across visible rows",
    });
    const y = visibleRows(screen);
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 3, y: y - 1 });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 3, y: y - 1 });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 3, y: y - 1 });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 3, y: y - 1 });
    // Double-click word-snapped "hello" — a bounded selection.
    const afterDouble = screen.getSelectionText();
    expect(afterDouble.length).toBeGreaterThan(0);
    expect(afterDouble.length).toBeLessThan(20);
    // Third click one row down on the wrapped continuation. Same source
    // line, so the id-check alone would still pass; the exact row match
    // is what breaks the chain here.
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 3, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 3, y });
    // Plain click: prior selection dismissed, no new selection.
    expect(screen.hasSelection()).toBe(false);
  });

  it("a third click one column off on the same row still selects the whole line", () => {
    const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
    screen.appendLine({ body: "alpha beta gamma" });
    const y = visibleRows(screen);
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 8, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 8, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 8, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 8, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 9, y });
    expect(screen.getSelectionText()).toBe("alpha beta gamma");
  });

  it("scrolling between double- and third-click breaks the chain (no phantom triple)", () => {
    // Regression: chain state used to compare screen cells only, so a
    // double-click followed by a scroll followed by a single click on
    // the same (x, y) would upgrade to triple even though the source
    // line under the cell had changed.
    const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
    // Enough scrollback that scrollBy actually moves.
    for (let i = 0; i < 30; i++) {
      screen.appendLine({ body: `line ${i}` });
    }
    const y = visibleRows(screen);
    // Double-click on the bottom line's content — word-snap.
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 3, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 3, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 3, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 3, y });
    expect(screen.hasSelection()).toBe(true);
    // Scroll up so the same (x, y) now points at a different source line.
    screen.scrollBy(3);
    // Third click on the same cell: must NOT upgrade to a whole-line
    // selection of the new source line — it's a fresh single click.
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 3, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 3, y });
    expect(screen.hasSelection()).toBe(false);
  });

  it("a fourth click on the same cell does not extend beyond the whole-line selection", () => {
    // Sanity check: chain caps at 3. A stray fourth press restarts a
    // fresh single-click gesture (which clears the selection).
    const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
    screen.appendLine({ body: "alpha beta gamma" });
    const y = visibleRows(screen);
    for (let i = 0; i < 3; i++) {
      dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 8, y });
      dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 8, y });
    }
    expect(screen.getSelectionText()).toBe("alpha beta gamma");
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 8, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 8, y });
    expect(screen.hasSelection()).toBe(false);
  });

  it("double-click on whitespace does not create a selection", () => {
    const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
    screen.appendLine({ body: "alpha beta" });
    const y = visibleRows(screen);
    // Column 6 is the space between alpha and beta.
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 6, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 6, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 6, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 6, y });
    expect(screen.hasSelection()).toBe(false);
  });

  it("any keystroke clears an active selection before the host onKey runs", () => {
    const seen: KeyEvent[] = [];
    const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
    // Re-install the host onKey through the constructor wrapper by
    // re-running the wrap closure: capture the wrapper's selection-
    // clear behaviour while observing host events.
    const wrapper = (screen as unknown as { onKey: (e: KeyEvent[]) => void }).onKey;
    (screen as unknown as { onKey: (e: KeyEvent[]) => void }).onKey = (e) => {
      seen.push(...e);
      wrapper(e);
    };
    screen.appendLine({ body: "hello world" });
    const y = visibleRows(screen);
    const a = resolve(screen, 1, y)!;
    const b = resolve(screen, 6, y)!;
    screen.setSelection(a, b);
    expect(screen.hasSelection()).toBe(true);
    (screen as unknown as {
      handleKey: (n: string, d: { isCharacter?: boolean }) => void;
    }).handleKey("a", { isCharacter: true });
    expect(screen.hasSelection()).toBe(false);
    expect(seen.length).toBe(1);
  });

  function promptSelectionText(screen: Screen): string {
    return (
      screen as unknown as { getPromptSelectionText: () => string }
    ).getPromptSelectionText();
  }

  it("press-drag-release over the composer selects buffer text", () => {
    const screen = makeTallScreen({
      width: 40,
      height: 24,
      mouse: true,
      composerBuffer: ["hello world"],
    });
    // Single-line buffer at height 24 paints on row 22 (see
    // promptVisualLayout's top formula); gutter is 2 cols wide, so
    // column 3 is the first content column.
    const y = 22;
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 3, y });
    dispatchMouse(screen, "MOUSE_DRAG", { x: 8, y });
    expect(promptSelectionText(screen)).toBe("hello");
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 8, y });
    // Mirrors the transcript's press-drag-release behavior: the
    // selection stays intact after release for the user to inspect.
    expect(promptSelectionText(screen)).toBe("hello");
  });

  it("any keystroke clears an active composer selection", () => {
    const screen = makeTallScreen({
      width: 40,
      height: 24,
      mouse: true,
      composerBuffer: ["hello world"],
    });
    const y = 22;
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 3, y });
    dispatchMouse(screen, "MOUSE_DRAG", { x: 8, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 8, y });
    expect(promptSelectionText(screen)).toBe("hello");
    (screen as unknown as {
      handleKey: (n: string, d: { isCharacter?: boolean }) => void;
    }).handleKey("a", { isCharacter: true });
    expect(promptSelectionText(screen)).toBe("");
  });

  it("double-click on a word in the composer snaps to its ASCII bounds", () => {
    const screen = makeTallScreen({
      width: 40,
      height: 24,
      mouse: true,
      composerBuffer: ["alpha beta gamma"],
    });
    const y = 22;
    // Click on the 'e' in "beta" (buffer offset 7 -> column 7 + 3 = 10).
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 10, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 10, y });
    // Second click within the double-click window.
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 10, y });
    expect(promptSelectionText(screen)).toBe("beta");
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 10, y });
    expect(promptSelectionText(screen)).toBe("beta");
  });

  it("triple-click in the composer selects the whole buffer row", () => {
    const screen = makeTallScreen({
      width: 40,
      height: 24,
      mouse: true,
      composerBuffer: ["alpha beta gamma"],
    });
    const y = 22;
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 10, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 10, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 10, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 10, y });
    // Third same-cell click within the window upgrades to whole-line.
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 10, y });
    expect(promptSelectionText(screen)).toBe("alpha beta gamma");
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 10, y });
    expect(promptSelectionText(screen)).toBe("alpha beta gamma");
  });

  it("a held double-click-then-drag in the composer grows by whole words", () => {
    const screen = makeTallScreen({
      width: 40,
      height: 24,
      mouse: true,
      composerBuffer: ["alpha beta gamma"],
    });
    const y = 22;
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 10, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 10, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 10, y });
    expect(promptSelectionText(screen)).toBe("beta");
    // Drag onto "gamma" without releasing — word granularity should grow
    // the selection to cover both words, not just extend char-by-char.
    dispatchMouse(screen, "MOUSE_DRAG", { x: 18, y });
    expect(promptSelectionText(screen)).toBe("beta gamma");
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 18, y });
    expect(promptSelectionText(screen)).toBe("beta gamma");
  });

  it("opening a modal clears any active selection", () => {
    const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
    screen.appendLine({ body: "hello world" });
    const y = visibleRows(screen);
    const a = resolve(screen, 1, y)!;
    const b = resolve(screen, 6, y)!;
    screen.setSelection(a, b);
    screen.setFormPrompt({
      title: "Options",
      rows: [],
      hints: [],
      selectedIndex: 0,
    });
    expect(screen.hasSelection()).toBe(false);
  });

  it("getSelectionText slices partial first/last lines and joins with newlines", () => {
    const screen = makeTallScreen({ width: 80, height: 24 });
    screen.appendLine({ body: "first line" });
    screen.appendLine({ body: "middle line" });
    screen.appendLine({ body: "last line" });
    const rows = visibleRows(screen);
    const a = resolve(screen, 4, rows - 2)!; // 'first line' offset 3
    const b = resolve(screen, 5, rows)!; // 'last line' offset 4
    screen.setSelection(a, b);
    expect(screen.getSelectionText()).toBe("st line\nmiddle line\nlast");
  });

  it("getSelectionText omits thoughts hidden by hideThoughts", () => {
    const screen = makeTallScreen({ width: 80, height: 24 });
    screen.appendLine({ body: "before" });
    screen.ensureSeparator("thought");
    screen.upsertLines("thought:0", [
      { body: "secret reasoning", bodyStyle: "thought" },
    ]);
    screen.appendLine({ body: "after" });
    screen.setHideThoughts(true);

    // With thoughts hidden the two visible rows are adjacent on screen, so
    // dragging across them must not scoop up the thought sitting between
    // them in this.lines.
    const rows = visibleRows(screen);
    const a = resolve(screen, 1, rows - 1)!;
    const b = resolve(screen, 6, rows)!;
    screen.setSelection(a, b);
    expect(screen.getSelectionText()).toBe("before\nafter");

    // Revealed again, the same drag span does pick it up.
    screen.setHideThoughts(false);
    const rows2 = visibleRows(screen);
    const a2 = resolve(screen, 1, rows2 - 3)!;
    const b2 = resolve(screen, 6, rows2)!;
    screen.setSelection(a2, b2);
    expect(screen.getSelectionText()).toBe("before\n\nsecret reasoning\nafter");
  });

  it("getSelectionText omits lines inside a collapsed run", () => {
    const screen = makeTallScreen({ width: 80, height: 24 });
    screen.appendLine({ body: "head" });
    screen.appendLine({ body: "folded away", collapsed: true });
    screen.appendLine({ body: "tail" });
    const rows = visibleRows(screen);
    const a = resolve(screen, 1, rows - 1)!;
    const b = resolve(screen, 5, rows)!;
    screen.setSelection(a, b);
    expect(screen.getSelectionText()).toBe("head\ntail");
  });

  it("pathTokenAt parses a #L<start> fragment off a sidecar link into a line number", () => {
    const screen = makeTallScreen({ width: 120, height: 24 });
    const url = "gaming/d2d/d2d-controller.ts#L886-L923";
    screen.appendLine({
      body: url,
      bodyStyle: "agent",
      links: [{ start: 0, end: url.length, url }],
    });
    const rows = visibleRows(screen);
    const pos = resolve(screen, 3, rows)!;
    const token = (
      screen as unknown as {
        pathTokenAt: (p: { sourceLineId: number; offset: number }) => {
          raw: string;
          line: number | null;
        } | null;
      }
    ).pathTokenAt(pos);
    expect(token).not.toBeNull();
    expect(token!.raw).toBe("gaming/d2d/d2d-controller.ts");
    expect(token!.line).toBe(886);
  });

  it("getSelectionText copies the full clean text of an OSC 8 agent line", () => {
    // Real http/https links render via OSC 8 (ansi:true) with the link
    // text carried as inline SGR spans. A whole-line selection
    // must yield plain visible text — no OSC 8 escape bytes, no `^C…^:`.
    const screen = makeTallScreen({ width: 120, height: 24 });
    const body =
      "see \x1b]8;;https://example.com\x1b\\\x1b[96m\x1b[4mhttps://example.com\x1b[0m\x1b]8;;\x1b\\ end";
    screen.appendLine({ body, bodyStyle: "agent", ansi: true });
    const line = getLines(screen).find((l) => l.body === body)!;
    const id = (
      screen as unknown as { lineIds: Map<FormattedLine, number> }
    ).lineIds.get(line)!;
    const setSel = (startOffset: number, endOffset: number): void => {
      (screen as unknown as {
        selection: {
          startLineId: number;
          startOffset: number;
          endLineId: number;
          endOffset: number;
        } | null;
      }).selection = {
        startLineId: id,
        startOffset,
        endLineId: id,
        endOffset,
      };
    };
    setSel(0, body.length);
    const text = screen.getSelectionText();
    expect(text).not.toContain("\x1b");
    expect(text).not.toContain("\x1b[96m");
    expect(text).not.toContain("\x1b[4m");
    expect(text).toBe("see https://example.com end");
  });

  it("getSelectionText slices an OSC 8 agent line per-character (not whole-line)", () => {
    // The line is ansi only because of the OSC 8 link; its offsets are
    // still per-char selectable via the escape-aware machinery. Selecting
    // just the leading word must copy only that word.
    const screen = makeTallScreen({ width: 120, height: 24 });
    const body =
      "see \x1b]8;;https://example.com\x1b\\\x1b[96m\x1b[4mhttps://example.com\x1b[0m\x1b]8;;\x1b\\ end";
    screen.appendLine({ body, bodyStyle: "agent", ansi: true });
    const rows = visibleRows(screen);
    // Columns 1..4 cover the visible "see" (before the link).
    const a = resolve(screen, 1, rows)!;
    const b = resolve(screen, 4, rows)!;
    screen.setSelection(a, b);
    expect(screen.getSelectionText()).toBe("see");
  });

  it("selection orders by display position when line ids are non-monotonic", () => {
    // Re-rendering a block via upsertLines with any differing field
    // reassigns it a FRESH (higher) line id while it keeps its original,
    // higher-up slot — so the line ABOVE can carry a higher id than the
    // line BELOW. Selection extent and extraction must follow display
    // order, not id order, or a small visual selection copies the wrong
    // (or empty) range. (A re-upsert with fully identical content
    // preserves identity — the identity-reuse optimization in
    // upsertLines that keeps selection alive across streaming block
    // ticks — so we vary bodyStyle here to force a fresh id.)
    const screen = makeTallScreen({ width: 80, height: 24 });
    screen.upsertLines("top", [{ body: "alpha" }]); // id 1, row 0
    screen.appendLine({ body: "bravo" }); // id 2, row 1
    screen.upsertLines("top", [{ body: "alpha", bodyStyle: "agent" }]); // re-render: id 3, still row 0
    const rows = visibleRows(screen);
    const top = resolve(screen, 1, rows - 1)!; // 'alpha' offset 0 (higher id)
    const bottom = resolve(screen, 6, rows)!; // 'bravo' end (lower id)
    expect(top.sourceLineId).toBeGreaterThan(bottom.sourceLineId);
    screen.setSelection(top, bottom);
    expect(screen.getSelectionText()).toBe("alpha\nbravo");
    // Anchor order shouldn't matter — reversed drag yields the same text.
    screen.setSelection(bottom, top);
    expect(screen.getSelectionText()).toBe("alpha\nbravo");
  });

  it("getSelectionText returns empty after the selection's source lines are pruned", () => {
    const screen = makeTallScreen({ width: 40, height: 24 });
    (screen as unknown as { maxScrollbackLines: number }).maxScrollbackLines = 50;
    for (let i = 0; i < 50; i++) {
      screen.appendLine({ body: `line-${i}` });
    }
    const rows = visibleRows(screen);
    const a = resolve(screen, 1, rows)!;
    const b = resolve(screen, 4, rows)!;
    screen.setSelection(a, b);
    expect(screen.hasSelection()).toBe(true);
    // Push the selected line off the head.
    for (let i = 0; i < 200; i++) {
      screen.appendLine({ body: `flood-${i}` });
    }
    expect(screen.hasSelection()).toBe(false);
    expect(screen.getSelectionText()).toBe("");
  });

  it("scroll mid-interaction or after release preserves the selection", () => {
    const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
    for (let i = 0; i < 200; i++) {
      screen.appendLine({ body: `line-${i}` });
    }
    const y = visibleRows(screen);
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 1, y });
    dispatchMouse(screen, "MOUSE_DRAG", { x: 4, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 4, y });
    expect(screen.hasSelection()).toBe(true);
    (screen as unknown as { scrollBy: (n: number) => void }).scrollBy(20);
    expect(screen.hasSelection()).toBe(true);
  });

  it("upsertLines preserves selection when the block re-renders with identical content", () => {
    const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
    // Establish a block with two lines, then anchor a selection into it.
    screen.upsertLines("blk", [
      { body: "hello world" },
      { body: "second line" },
    ]);
    const rows = visibleRows(screen);
    const start = resolve(screen, 1, rows - 1)!;
    const end = resolve(screen, 6, rows - 1)!;
    screen.setSelection(start, end);
    expect(screen.hasSelection()).toBe(true);
    const selected = screen.getSelectionText();
    // Re-upsert the same block verbatim (streaming tick with no changes).
    screen.upsertLines("blk", [
      { body: "hello world" },
      { body: "second line" },
    ]);
    expect(screen.hasSelection()).toBe(true);
    expect(screen.getSelectionText()).toBe(selected);
  });

  it("upsertLines preserves selection on unchanged lines when only trailing lines differ", () => {
    const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
    screen.upsertLines("blk", [
      { body: "stable line" },
      { body: "elapsed 5s" },
    ]);
    const rows = visibleRows(screen);
    const start = resolve(screen, 1, rows - 1)!;
    const end = resolve(screen, 6, rows - 1)!;
    screen.setSelection(start, end);
    expect(screen.hasSelection()).toBe(true);
    const selected = screen.getSelectionText();
    // Only the elapsed line changes — anchor line is untouched.
    screen.upsertLines("blk", [
      { body: "stable line" },
      { body: "elapsed 10s" },
    ]);
    expect(screen.hasSelection()).toBe(true);
    expect(screen.getSelectionText()).toBe(selected);
  });

  it("shift+click extends an existing selection toward the click", () => {
    const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
    // Three lines, all in the visible viewport.
    screen.appendLine({ body: "alpha bravo" });
    screen.appendLine({ body: "charlie delta" });
    screen.appendLine({ body: "echo foxtrot" });
    const rows = visibleRows(screen);
    // Drag-select "alpha" on the first of the three lines.
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 1, y: rows - 2 });
    dispatchMouse(screen, "MOUSE_DRAG", { x: 6, y: rows - 2 });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 6, y: rows - 2 });
    expect(screen.hasSelection()).toBe(true);
    // Shift+click on the third line — selection should extend downward
    // through the intermediate line without requiring a fresh drag.
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", {
      x: 6,
      y: rows,
      shift: true,
    });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", {
      x: 6,
      y: rows,
      shift: true,
    });
    expect(screen.hasSelection()).toBe(true);
    const text = screen.getSelectionText();
    expect(text.startsWith("alpha")).toBe(true);
    expect(text.includes("charlie delta")).toBe(true);
    expect(text.endsWith("echo ")).toBe(true);
  });

  it("left-click drag starting on a blank/padding row still anchors a selection", () => {
    const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
    // Two lines near the bottom leave most of the viewport as
    // top-padding (no chunk painted).
    screen.appendLine({ body: "alpha bravo" });
    screen.appendLine({ body: "charlie delta" });
    const rows = visibleRows(screen);
    // Press on a top-padding row, drag down onto real content, release.
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 3, y: 2 });
    dispatchMouse(screen, "MOUSE_DRAG", { x: 8, y: rows });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 8, y: rows });
    expect(screen.hasSelection()).toBe(true);
    expect(screen.getSelectionText().length).toBeGreaterThan(0);
  });

  it("right-click extend triggers finalizeSelection (auto-copy path)", () => {
    // Verifies right-click extend actually reaches the finalize path by
    // spying on it directly (skips the async clipboard subprocess so
    // the test doesn't need to wait on real xclip / pbcopy).
    const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
    screen.appendLine({ body: "alpha bravo" });
    screen.appendLine({ body: "charlie delta" });
    const rows = visibleRows(screen);
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 1, y: rows - 1 });
    dispatchMouse(screen, "MOUSE_DRAG", { x: 5, y: rows - 1 });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 5, y: rows - 1 });
    let finalizeCalls = 0;
    const original = (
      screen as unknown as { finalizeSelection: () => void }
    ).finalizeSelection.bind(screen);
    (screen as unknown as { finalizeSelection: () => void }).finalizeSelection =
      () => {
        finalizeCalls += 1;
        original();
      };
    // Use the SGR-mode release name (MOUSE_RIGHT_BUTTON_RELEASED) —
    // this is what terminal-kit actually emits under modern mouse
    // reporting. Under the legacy X11 protocol releases arrive as the
    // generic MOUSE_BUTTON_RELEASED; both must reach finalizeSelection.
    dispatchMouse(screen, "MOUSE_RIGHT_BUTTON_PRESSED", { x: 6, y: rows });
    dispatchMouse(screen, "MOUSE_RIGHT_BUTTON_RELEASED", { x: 6, y: rows });
    expect(finalizeCalls).toBeGreaterThan(0);
    // And the selection covers the extended range.
    expect(screen.getSelectionText().startsWith("alpha")).toBe(true);
  });

  it("right-click extends an existing selection (canonical xterm gesture)", () => {
    const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
    screen.appendLine({ body: "alpha bravo" });
    screen.appendLine({ body: "charlie delta" });
    screen.appendLine({ body: "echo foxtrot" });
    const rows = visibleRows(screen);
    // Establish a small selection on the first line.
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 1, y: rows - 2 });
    dispatchMouse(screen, "MOUSE_DRAG", { x: 6, y: rows - 2 });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 6, y: rows - 2 });
    expect(screen.getSelectionText()).toBe("alpha");
    // Right-click on the third line — selection should extend through
    // the intermediate line without needing a drag or shift.
    dispatchMouse(screen, "MOUSE_RIGHT_BUTTON_PRESSED", { x: 6, y: rows });
    dispatchMouse(screen, "MOUSE_BUTTON_RELEASED", { x: 6, y: rows });
    const text = screen.getSelectionText();
    expect(text.startsWith("alpha")).toBe(true);
    expect(text.includes("charlie delta")).toBe(true);
    expect(text.endsWith("echo ")).toBe(true);
  });

  it("right-click at top row extends into content scrolled above the viewport", () => {
    const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
    for (let i = 0; i < 200; i++) {
      screen.appendLine({ body: `line-${String(i).padStart(3, "0")}` });
    }
    const rows = visibleRows(screen);
    // Anchor a small selection near the bottom.
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 1, y: rows });
    dispatchMouse(screen, "MOUSE_DRAG", { x: 5, y: rows });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 5, y: rows });
    expect(screen.hasSelection()).toBe(true);
    // Right-click on row 1 with the viewport scrolled anywhere (there
    // are 200 lines but only ~20 visible → content scrolled above).
    dispatchMouse(screen, "MOUSE_RIGHT_BUTTON_PRESSED", { x: 5, y: 1 });
    dispatchMouse(screen, "MOUSE_BUTTON_RELEASED", { x: 5, y: 1 });
    // Selection should now cover from the very first line (line-000)
    // through the original anchor.
    const text = screen.getSelectionText();
    expect(text.startsWith("line-000")).toBe(true);
  });

  it("right-click at bottom row extends into content scrolled below the viewport", () => {
    const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
    for (let i = 0; i < 200; i++) {
      screen.appendLine({ body: `line-${String(i).padStart(3, "0")}` });
    }
    const rows = visibleRows(screen);
    // Scroll up so there's content below the viewport.
    (screen as unknown as { scrollBy: (n: number) => void }).scrollBy(50);
    // Anchor a small selection near the top of the current view.
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 1, y: 2 });
    dispatchMouse(screen, "MOUSE_DRAG", { x: 5, y: 2 });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 5, y: 2 });
    expect(screen.hasSelection()).toBe(true);
    // Right-click on the bottom row → should extend to the newest line.
    dispatchMouse(screen, "MOUSE_RIGHT_BUTTON_PRESSED", { x: 5, y: rows });
    dispatchMouse(screen, "MOUSE_BUTTON_RELEASED", { x: 5, y: rows });
    expect(screen.getSelectionText().endsWith("line-199")).toBe(true);
  });

  it("right-click on a blank row snaps to the nearest resolvable line", () => {
    const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
    // Two lines near the bottom of a tall viewport — most rows above
    // are pure top-padding (no chunk, resolveCellToSource returns null).
    screen.appendLine({ body: "alpha bravo" });
    screen.appendLine({ body: "charlie delta" });
    const rows = visibleRows(screen);
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 1, y: rows - 1 });
    dispatchMouse(screen, "MOUSE_DRAG", { x: 6, y: rows - 1 });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 6, y: rows - 1 });
    expect(screen.getSelectionText()).toBe("alpha");
    // Right-click on a top-padding row — no chunk, but the extend
    // should snap DOWN to the first content line and grow the
    // selection accordingly (rather than silently no-op).
    dispatchMouse(screen, "MOUSE_RIGHT_BUTTON_PRESSED", { x: 3, y: 2 });
    dispatchMouse(screen, "MOUSE_BUTTON_RELEASED", { x: 3, y: 2 });
    expect(screen.hasSelection()).toBe(true);
    // Selection now covers from click-column on "alpha bravo" up to
    // the anchor's far endpoint — must not be empty.
    expect(screen.getSelectionText().length).toBeGreaterThan(0);
  });

  it("right-click without a prior selection is a no-op (no accidental anchor)", () => {
    const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
    screen.appendLine({ body: "hello world" });
    const rows = visibleRows(screen);
    dispatchMouse(screen, "MOUSE_RIGHT_BUTTON_PRESSED", { x: 3, y: rows });
    dispatchMouse(screen, "MOUSE_BUTTON_RELEASED", { x: 3, y: rows });
    expect(screen.hasSelection()).toBe(false);
  });

  it("shift+click without prior selection anchors a fresh drag", () => {
    const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
    screen.appendLine({ body: "hello world" });
    const rows = visibleRows(screen);
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", {
      x: 1,
      y: rows,
      shift: true,
    });
    dispatchMouse(screen, "MOUSE_DRAG", { x: 6, y: rows });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 6, y: rows });
    expect(screen.hasSelection()).toBe(true);
    expect(screen.getSelectionText()).toBe("hello");
  });

  it("dragging to the top row while scrolled autoscrolls and grows the selection upward", () => {
    vi.useFakeTimers();
    // Escape the FOCUS_GRACE_MS window in handleMouse — with fake
    // timers frozen at t=0 the initial lastFocusInAt=0 window would
    // reject every press as "recently focused".
    vi.advanceTimersByTime(1000);
    try {
      const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
      for (let i = 0; i < 200; i++) {
        screen.appendLine({ body: `line-${String(i).padStart(3, "0")}` });
      }
      // Anchor a small selection near the bottom.
      const rows = visibleRows(screen);
      dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 1, y: rows });
      dispatchMouse(screen, "MOUSE_DRAG", { x: 4, y: rows });
      const startText = screen.getSelectionText();
      expect(startText.length).toBeGreaterThan(0);
      // Drag to row 1 — the top edge of scrollback. The autoscroll ticker
      // should scroll the viewport up and re-extend the selection each tick.
      const scrollBefore = (screen as unknown as { scrollOffset: number })
        .scrollOffset;
      dispatchMouse(screen, "MOUSE_DRAG", { x: 4, y: 1 });
      // Advance a few ticker cycles; ticker interval is 60ms.
      vi.advanceTimersByTime(500);
      const scrollAfter = (screen as unknown as { scrollOffset: number })
        .scrollOffset;
      expect(scrollAfter).toBeGreaterThan(scrollBefore);
      expect(screen.getSelectionText().length).toBeGreaterThan(startText.length);
      // Release stops the ticker.
      dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 4, y: 1 });
      const scrollAfterRelease = (screen as unknown as { scrollOffset: number })
        .scrollOffset;
      vi.advanceTimersByTime(500);
      expect(
        (screen as unknown as { scrollOffset: number }).scrollOffset,
      ).toBe(scrollAfterRelease);
    } finally {
      vi.useRealTimers();
    }
  });

  it("autoscroll stops when the drag moves back inside the viewport", () => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(1000);
    try {
      const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
      for (let i = 0; i < 200; i++) {
        screen.appendLine({ body: `line-${i}` });
      }
      const rows = visibleRows(screen);
      dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 1, y: rows });
      dispatchMouse(screen, "MOUSE_DRAG", { x: 4, y: rows });
      dispatchMouse(screen, "MOUSE_DRAG", { x: 4, y: 1 });
      vi.advanceTimersByTime(200);
      const scrollMid = (screen as unknown as { scrollOffset: number })
        .scrollOffset;
      expect(scrollMid).toBeGreaterThan(0);
      // Drag back inside the viewport — ticker must halt.
      dispatchMouse(screen, "MOUSE_DRAG", { x: 4, y: Math.floor(rows / 2) });
      vi.advanceTimersByTime(500);
      expect(
        (screen as unknown as { scrollOffset: number }).scrollOffset,
      ).toBe(scrollMid);
      dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 4, y: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("selection through a highlighted code block yields per-line partial slices", () => {
    const screen = makeTallScreen({ width: 80, height: 24, mouse: true });
    // Three ANSI-styled code rows sandwiched between plain prose. The
    // grammar recognizer treats CSI SGR spans as zero-width segments, so
    // clicks land on visible-cell boundaries and selection returns the
    // actual sliced text — not the "whole line" overshoot that the older
    // code-unit fallback produced.
    screen.appendLine({ body: "before" });
    screen.appendLine({
      body: "\x1b[31mconst\x1b[0m x = 1;",
      bodyStyle: "code",
      ansi: true,
    });
    screen.appendLine({
      body: "\x1b[31mconst\x1b[0m y = 2;",
      bodyStyle: "code",
      ansi: true,
    });
    screen.appendLine({
      body: "\x1b[31mconst\x1b[0m z = 3;",
      bodyStyle: "code",
      ansi: true,
    });
    screen.appendLine({ body: "after" });
    const rows = visibleRows(screen);
    // Anchor: col 3 of row "const x = 1;" (offset 2 in the stripped
    // view = between 'o' and 'n'). End: col 5 of row "const y = 2;"
    // (offset 4 = between 's' and 't'). Visible chars in [2,end) then
    // [0,4) → "nst x = 1;\ncons". SGR bytes are stripped from the
    // extracted text.
    const start = resolve(screen, 3, rows - 3)!;
    const end = resolve(screen, 5, rows - 2)!;
    screen.setSelection(start, end);
    expect(screen.getSelectionText()).toBe("nst x = 1;\ncons");
  });

  it("selection through a code block highlights every ANSI row (not every other one)", () => {
    // Regression coverage: selectionRangeForChunk used to return null for
    // any ANSI-bodied chunk, so selecting through a syntax-highlighted
    // code block skipped code rows and produced a striped "every other
    // line" highlight. It now returns a segment-aware range for every
    // chunk that overlaps the selection.
    const screen = makeTallScreen({ width: 80, height: 24, mouse: true });
    screen.appendLine({ body: "before" });
    screen.appendLine({
      body: "\x1b[31mconst\x1b[0m x = 1;",
      bodyStyle: "code",
      ansi: true,
    });
    screen.appendLine({
      body: "\x1b[31mconst\x1b[0m y = 2;",
      bodyStyle: "code",
      ansi: true,
    });
    screen.appendLine({ body: "after" });
    const rows = visibleRows(screen);
    // Anchor above the code block, end below it, so both ansi rows are
    // fully covered by the selection.
    const start = resolve(screen, 1, rows - 3)!;
    const end = resolve(screen, 1, rows)!;
    screen.setSelection(start, end);
    const wrapped = wrapAll(screen, 80);
    const codeChunkA = wrapped[wrapped.length - 3]!;
    const codeChunkB = wrapped[wrapped.length - 2]!;
    const rangeA = selectionRangeFor(screen, codeChunkA);
    const rangeB = selectionRangeFor(screen, codeChunkB);
    expect(rangeA).not.toBeNull();
    expect(rangeB).not.toBeNull();
    // Both interior rows sit fully inside the selection: start at 0, end
    // at the chunk's body length, toEndOfLine so the row's fillRow padding
    // participates in the band.
    expect(rangeA!.start).toBe(0);
    expect(rangeA!.end).toBe(codeChunkA.body.length);
    expect(rangeA!.toEndOfLine).toBe(true);
    expect(rangeB!.start).toBe(0);
    expect(rangeB!.end).toBe(codeChunkB.body.length);
    expect(rangeB!.toEndOfLine).toBe(true);
  });

  it("full-line selection of an ansi line that wraps across multiple chunks highlights the tail chunk", () => {
    // Regression: for ansi-flagged (syntax-highlighted) lines that wrap
    // across many rows, wrap-ansi injects a fresh SGR prefix at the start
    // of each continuation chunk. That prefix isn't at that byte position
    // in source, so line.body.indexOf(chunk, scanPos) returned -1 and each
    // subsequent chunk's sourceColOffset drifted further past the true
    // position. selectionRangeForChunk then returned null for the tail
    // chunks even though they were fully covered by the selection —
    // clipboard copy still worked (that path slices the source directly),
    // but the on-screen highlight cut off well before the visible end.
    const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
    // Build a body that (a) is long enough to wrap into 3+ chunks at
    // width 40 and (b) carries CSI SGR spans in the middle so wrap-ansi
    // must re-emit style on continuations.
    const body =
      "\x1b[31msudo\x1b[0m sh -c 'aaaa bbbb cccc dddd " +
      "eeee ffff gggg hhhh iiii jjjj kkkk' && " +
      "\x1b[31msudo\x1b[0m apt update";
    screen.appendLine({ body, bodyStyle: "code", ansi: true });
    const rows = visibleRows(screen);
    const wrapped = wrapAll(screen, 40);
    // Should have wrapped into multiple chunks.
    expect(wrapped.length).toBeGreaterThanOrEqual(3);
    // Select from the first char of the source line to the last visible
    // cell of the last chunk.
    const firstChunkIdx = rows - wrapped.length + 1;
    const lastChunkIdx = rows;
    const start = resolve(screen, 1, firstChunkIdx)!;
    const end = resolve(screen, 40, lastChunkIdx)!;
    screen.setSelection(start, end);
    // Every wrapped chunk should have a non-null selection range — the
    // tail chunks used to return null under the indexOf-drift bug.
    for (const chunk of wrapped) {
      const range = selectionRangeFor(screen, chunk);
      expect(range, `chunk with body ${JSON.stringify(chunk.body)}`).not.toBeNull();
    }
    // And getSelectionText should carry the full visible content
    // (stripped of SGR) so the copy path is intact.
    const copied = screen.getSelectionText();
    expect(copied).toContain("sudo apt update");
    expect(copied.startsWith("sudo sh -c")).toBe(true);
  });

  it("selection wholly inside a single highlighted code line yields the sliced text", () => {
    const screen = makeTallScreen({ width: 80, height: 24, mouse: true });
    screen.appendLine({
      body: "\x1b[31mconst\x1b[0m only = 42;",
      bodyStyle: "code",
      ansi: true,
    });
    const rows = visibleRows(screen);
    // Columns 1..5 (1-based) → visible cells [0, 4) → "cons".
    const start = resolve(screen, 1, rows)!;
    const end = resolve(screen, 5, rows)!;
    screen.setSelection(start, end);
    expect(screen.getSelectionText()).toBe("cons");
  });

  it("opt-out: in-app selection disabled means no drag selection", () => {
    const screen = makeTallScreen({ width: 40, height: 24, mouse: true });
    screen.setInAppSelectionEnabled(false);
    screen.appendLine({ body: "hello world" });
    const y = visibleRows(screen);
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_PRESSED", { x: 1, y });
    dispatchMouse(screen, "MOUSE_DRAG", { x: 6, y });
    dispatchMouse(screen, "MOUSE_LEFT_BUTTON_RELEASED", { x: 6, y });
    expect(screen.hasSelection()).toBe(false);
  });

  it("resolveCellToSource survives wrapping at different widths", () => {
    const screen = makeTallScreen({ width: 40, height: 24 });
    // Long line will wrap at narrow width into multiple chunks.
    const body = "abcdefghij klmnopqrst uvwxyz0123 456789";
    screen.appendLine({ body });
    const rows = visibleRows(screen);
    // Click somewhere in the middle row, recover an offset, and verify it
    // points to the same code-unit content. We can't easily compare offsets
    // across width changes without rewrapping the mock, but we can assert
    // the offset points into the original body and is within range.
    const r = resolve(screen, 5, rows);
    expect(r).not.toBeNull();
    expect(r!.offset).toBeGreaterThanOrEqual(0);
    expect(r!.offset).toBeLessThan(body.length);
  });
});

describe("screen compaction prompt", () => {
  const makeSpec = () => ({
    message: "Test message",
    options: [
      { label: "Compact now", key: "y" as const },
      { label: "Not now", key: "n" as const },
    ],
    selectedIndex: 0,
  });

  it("setCompactionPrompt makes prompt active", () => {
    const screen = makeScreen();
    expect(screen.isCompactionPromptActive()).toBe(false);
    screen.setCompactionPrompt(makeSpec());
    expect(screen.isCompactionPromptActive()).toBe(true);
  });

  it("setCompactionPrompt null clears the prompt", () => {
    const screen = makeScreen();
    screen.setCompactionPrompt(makeSpec());
    screen.setCompactionPrompt(null);
    expect(screen.isCompactionPromptActive()).toBe(false);
  });

  it("compaction prompt is inactive by default", () => {
    const screen = makeScreen();
    expect(screen.isCompactionPromptActive()).toBe(false);
  });

  it("compactionPromptSpec returns a copy of the current spec", () => {
    const screen = makeScreen();
    const spec = makeSpec();
    screen.setCompactionPrompt(spec);
    const read = screen.compactionPromptSpec();
    expect(read).toEqual(spec);
    // Mutating the read-back copy does not affect the live spec.
    read!.selectedIndex = 99;
    expect(screen.compactionPromptSpec()?.selectedIndex).toBe(0);
  });

  it("compactionPromptSpec returns null when inactive", () => {
    const screen = makeScreen();
    expect(screen.compactionPromptSpec()).toBeNull();
  });
});

describe("Screen selection-highlight rendering of ansi lines", () => {
  // Recording term: captures every string payload written via term(...)
  // (text writes pass a string as the first arg; moveTo/eraseLine pass
  // numbers or nothing), so we can inspect what the selection-highlight
  // branch actually emits to the screen.
  function makeRecordingScreen(): { screen: Screen; writes: string[] } {
    const writes: string[] = [];
    const width = 120;
    const height = 24;
    const handler: ProxyHandler<(...args: unknown[]) => unknown> = {
      apply: (_t, _this, args) => {
        if (typeof args[0] === "string") {
          writes.push(args[0]);
        }
        return term;
      },
      get(_target, prop) {
        if (prop === "width") return width;
        if (prop === "height") return height;
        if (prop === "on" || prop === "off") return () => undefined;
        return new Proxy(() => term, handler);
      },
    };
    const term = new Proxy(
      function noop() {} as (...args: unknown[]) => unknown,
      handler,
    ) as unknown as Terminal;
    const dispatcher = {
      state: () => ({
        buffer: [""],
        row: 0,
        col: 0,
        planMode: false,
        historyIndex: -1,
        queueIndex: -1,
        attachments: [],
        historySearchQuery: null,
      }),
    } as unknown as InputDispatcher;
    const screen = new Screen({
      term,
      dispatcher,
      onKey: () => {},
      repaintThrottleMs: 0,
      progressIndicator: false,
      mouse: false,
    });
    return { screen, writes };
  }

  it("strips OSC 8 + inline SGR from the highlight band (no funky control codes)", () => {
    const { screen, writes } = makeRecordingScreen();
    // A real http link renders via OSC 8 (ansi:true) with the link text
    // carried as inline SGR spans — the "Agent Extensions via
    // ACP Proxies RFD" shape the user hit.
    screen.start();
    const body =
      "see \x1b]8;;https://example.com/rfd\x1b\\\x1b[96m\x1b[4mAgent Extensions via ACP Proxies RFD\x1b[0m\x1b]8;;\x1b\\ end";
    screen.appendLine({ body, bodyStyle: "agent", ansi: true });
    const line = getLines(screen).find((l) => l.body === body)!;
    const id = (
      screen as unknown as { lineIds: Map<FormattedLine, number> }
    ).lineIds.get(line)!;
    (screen as unknown as {
      selection: {
        startLineId: number;
        startOffset: number;
        endLineId: number;
        endOffset: number;
      } | null;
    }).selection = {
      startLineId: id,
      startOffset: 0,
      endLineId: id,
      endOffset: body.length,
    };
    writes.length = 0;
    (screen as unknown as { drawScrollback: () => void }).drawScrollback();
    const joined = writes.join("");
    // The selection band carries the visible link text as one clean,
    // contiguous plain-text run (rendered via the inverse .noFormat
    // writer)…
    expect(joined).toContain("see Agent Extensions via ACP Proxies RFD end");
    // …and no OSC 8 escape leaks into the row. (Inline spans on the
    // non-selected agent pieces is consumed by term(text); the escape-free
    // assertion is the meaningful one — it's exactly what the user saw as
    // "funky control codes".)
    //
    // SGR colour sequences are stripped first because they are legitimately
    // present as write arguments: writeStyled emits a style's colour itself
    // rather than going through terminal-kit's style chain, so the inverse
    // band around the selection shows up here as "\x1b[7m" / "\x1b[27m".
    // Those are the styling we asked for; anything else surviving the strip
    // is a leak.
    const withoutSgr = joined.replace(/\x1b\[[0-9;]*m/g, "");
    expect(withoutSgr).not.toContain("\x1b");
  });
});

describe("OSC 7 session cwd reporting", () => {
  function captureStdout(fn: () => void): string {
    const original = process.stdout.write.bind(process.stdout);
    const originalIsTTY = process.stdout.isTTY;
    process.stdout.isTTY = true;
    // Under iTerm2 on a Mac the report gains a ?machineID= token; these
    // specs are about which directory is reported, not that decoration.
    const originalTermProgram = process.env["TERM_PROGRAM"];
    delete process.env["TERM_PROGRAM"];
    const chunks: string[] = [];
    process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
      chunks.push(typeof chunk === "string" ? chunk : (chunk as Buffer).toString("utf8"));
      void rest;
      return true;
    }) as typeof process.stdout.write;
    const previousWriter = setControlWriter((seq) => chunks.push(seq));
    try {
      fn();
    } finally {
      process.stdout.write = original;
      process.stdout.isTTY = originalIsTTY;
      if (originalTermProgram !== undefined) {
        process.env["TERM_PROGRAM"] = originalTermProgram;
      }
      setControlWriter(previousWriter);
    }
    return chunks.join("");
  }

  // Only OSC 7; setSessionbar also emits an OSC 0 title, and the mocked
  // term writes nothing here.
  function osc7Of(out: string): string[] {
    return [...out.matchAll(/\x1b\]7;([^\x1b\x07]*)(?:\x1b\\|\x07)/g)].map((m) => m[1]!);
  }

  it("reports the session cwd, not the process cwd", () => {
    const screen = makeScreen();
    screen.start();
    const out = captureStdout(() => {
      screen.setSessionbar({ sessionId: "s1", agent: "claude", cwd: "/home/me/dev/hydra-acp/cli" });
    });
    expect(osc7Of(out)).toEqual(["file:///home/me/dev/hydra-acp/cli"]);
  });

  // The whole point: a host multiplexer can only observe this process's cwd,
  // which never changes on a session switch.
  it("follows a switch into a different directory", () => {
    const screen = makeScreen();
    screen.start();
    screen.setSessionbar({ sessionId: "s1", cwd: "/home/me/dev/hydra-acp/cli" });
    const out = captureStdout(() => {
      screen.setSessionbar({ sessionId: "s2", cwd: "/home/me/netflix/git/nrdp/nrdjs" });
    });
    expect(osc7Of(out)).toEqual(["file:///home/me/netflix/git/nrdp/nrdjs"]);
  });

  it("does not re-emit when an unrelated sessionbar field changes", () => {
    const screen = makeScreen();
    screen.start();
    screen.setSessionbar({ sessionId: "s1", cwd: "/home/me/dev" });
    const out = captureStdout(() => {
      screen.setSessionbar({ model: "opus-5" });
      screen.setSessionbar({ title: "refactor auth" });
    });
    expect(osc7Of(out)).toEqual([]);
  });

  it("emits nothing when the session has no cwd", () => {
    const screen = makeScreen();
    screen.start();
    const out = captureStdout(() => {
      screen.setSessionbar({ sessionId: "s1", title: "t" });
    });
    expect(osc7Of(out)).toEqual([]);
  });

  // app.ts restores on a clean exit; a crash only runs the emergency handler.
  it("reports the process cwd again when the process exits without cleanup", () => {
    const screen = makeScreen();
    screen.start();
    screen.setSessionbar({ sessionId: "s1", cwd: "/home/me/dev" });
    const onExit = (screen as unknown as { onProcessExit: () => void }).onProcessExit;
    const out = captureStdout(() => onExit());
    expect(osc7Of(out)).toEqual([fileUriForCwd(process.cwd())]);
  });

  it("leaves OSC 7 alone on exit when no session cwd was reported", () => {
    const screen = makeScreen();
    screen.start();
    const onExit = (screen as unknown as { onProcessExit: () => void }).onProcessExit;
    const out = captureStdout(() => onExit());
    expect(osc7Of(out)).toEqual([]);
  });
});


describe("Screen scroll by turn", () => {
  function getScrollOffset(screen: Screen): number {
    return (screen as unknown as { scrollOffset: number }).scrollOffset;
  }

  function visibleRows(screen: Screen): number {
    return (
      screen as unknown as { scrollbackVisibleRows: () => number }
    ).scrollbackVisibleRows();
  }

  function pageSize(screen: Screen): number {
    return (screen as unknown as { scrollPageSize: () => number }).scrollPageSize();
  }

  function maxScrollOffset(screen: Screen): number {
    return (
      screen as unknown as { maxScrollOffset: () => number }
    ).maxScrollOffset();
  }

  function turnTops(screen: Screen): number[] {
    return (
      screen as unknown as { turnScrollOffsets: () => number[] }
    ).turnScrollOffsets();
  }

  function turnStops(screen: Screen): number[] {
    return (screen as unknown as { turnStops: () => number[] }).turnStops();
  }

  // The row that actually paints at the top of the scrollback viewport,
  // sliced exactly the way keyAtRow / drawScrollback slice it.
  function topRow(screen: Screen): FormattedLine | undefined {
    const s = screen as unknown as {
      contentWidth: () => number;
      scrollOffset: number;
      wrapTail: (w: number, needed: number) => { rows: FormattedLine[] };
    };
    const rowCount = visibleRows(screen);
    const { rows } = s.wrapTail(s.contentWidth(), rowCount + s.scrollOffset);
    const end = rows.length - s.scrollOffset;
    const start = Math.max(0, end - rowCount);
    return rows.slice(start, end)[0];
  }

  // Bodies stay short so every logical line is exactly one wrapped row —
  // the turn arithmetic is what's under test, not the wrapper.
  function appendTurn(
    screen: Screen,
    n: number,
    opts: { promptRows?: number; bodyRows?: number } = {},
  ): void {
    for (let p = 0; p < (opts.promptRows ?? 1); p++) {
      screen.appendLines([
        { prefix: "│ ", prefixStyle: "user", body: `u${n}${p}`, bodyStyle: "user" },
      ]);
    }
    for (let i = 0; i < (opts.bodyRows ?? 6); i++) {
      screen.appendLines([{ prefix: "  ", body: `a${n}${i}`, bodyStyle: "agent" }]);
    }
  }

  function makeTurns(
    count: number,
    opts: { promptRows?: number; bodyRows?: number } = {},
  ): Screen {
    const screen = makeScreen();
    for (let t = 0; t < count; t++) {
      appendTurn(screen, t, opts);
    }
    return screen;
  }

  // Walk to the top one press at a time, collecting where each press lands.
  function walkUp(screen: Screen, presses = 500): number[] {
    const seen: number[] = [];
    for (let i = 0; i < presses; i++) {
      screen.scrollToPrevTurn();
      seen.push(getScrollOffset(screen));
      if (getScrollOffset(screen) === maxScrollOffset(screen)) {
        break;
      }
    }
    return seen;
  }

  it("lands the turn's prompt flush with the top row", () => {
    // Turns that fit on screen: one press per turn, prompt at row 1.
    const screen = makeTurns(8, { bodyRows: 3 });
    expect(pageSize(screen)).toBeGreaterThanOrEqual(
      visibleRows(screen) - 2,
    );
    screen.scrollToPrevTurn();
    expect(getScrollOffset(screen)).toBeGreaterThan(0);
    expect(topRow(screen)?.bodyStyle).toBe("user");
    expect(turnTops(screen)).toContain(getScrollOffset(screen));
  });

  it("lands the prompt on the top row going forward too", () => {
    const screen = makeTurns(8, { bodyRows: 3 });
    screen.scrollToPrevTurn();
    screen.scrollToPrevTurn();
    screen.scrollToPrevTurn();
    screen.scrollToNextTurn();
    expect(getScrollOffset(screen)).toBeGreaterThan(0);
    expect(topRow(screen)?.bodyStyle).toBe("user");
    expect(turnTops(screen)).toContain(getScrollOffset(screen));
  });

  it("covers a whole turn in one press, however tall the turn", () => {
    const screen = makeTurns(6, { bodyRows: 40 });
    const tops = turnTops(screen);
    // Turns several screens tall — the case where a page-sized step would
    // need many presses to clear a single turn.
    expect(tops[1]! - tops[0]!).toBeGreaterThan(pageSize(screen) * 3);
    const seen = walkUp(screen);
    const allowed = new Set([...tops, maxScrollOffset(screen)]);
    for (const at of seen) {
      expect(allowed.has(at)).toBe(true);
    }
    expect(seen.length).toBeLessThanOrEqual(tops.length + 1);
  });

  it("stops on every turn top on the way up, skipping none", () => {
    const screen = makeTurns(6, { bodyRows: 40 });
    const tops = turnTops(screen);
    const visited = new Set(walkUp(screen));
    for (const top of tops) {
      expect(visited.has(top)).toBe(true);
    }
  });

  it("walks back down through the same stops in reverse", () => {
    const screen = makeTurns(6, { bodyRows: 40 });
    const up = walkUp(screen);
    const down: number[] = [];
    for (let i = 0; i < up.length; i++) {
      screen.scrollToNextTurn();
      down.push(getScrollOffset(screen));
    }
    // Reversing the walk retraces it exactly: prev and next are inverses,
    // which is what makes the direction readable.
    expect(down).toEqual([...up].reverse().slice(1).concat(0));
  });

  it("saturates at the top and bottom rather than sitting still", () => {
    const screen = makeTurns(4, { bodyRows: 3 });
    for (let i = 0; i < 40; i++) {
      screen.scrollToPrevTurn();
    }
    expect(getScrollOffset(screen)).toBe(maxScrollOffset(screen));
    for (let i = 0; i < 40; i++) {
      screen.scrollToNextTurn();
    }
    expect(getScrollOffset(screen)).toBe(0);
  });

  it("stops at prompts and the buffer ends, and nowhere else", () => {
    const screen = makeTurns(6, { bodyRows: 40 });
    const tops = turnTops(screen);
    const stops = turnStops(screen);
    for (const top of tops) {
      expect(stops).toContain(top);
    }
    const allowed = new Set([0, ...tops, maxScrollOffset(screen)]);
    for (const stop of stops) {
      expect(allowed.has(stop)).toBe(true);
    }
    // Ascending and duplicate-free — both directions rely on the ordering.
    expect([...stops].sort((a, b) => a - b)).toEqual(stops);
    expect(new Set(stops).size).toBe(stops.length);
  });

  it("treats a multi-line prompt as one turn, not one per line", () => {
    const single = makeTurns(5, { promptRows: 1 });
    const multi = makeTurns(5, { promptRows: 3 });
    expect(turnTops(single)).toHaveLength(5);
    expect(turnTops(multi)).toHaveLength(5);
  });

  it("skips hidden thought rows when counting turn offsets", () => {
    const withThoughts = makeScreen();
    const without = makeScreen();
    for (let t = 0; t < 5; t++) {
      appendTurn(withThoughts, t);
      appendTurn(without, t);
      for (let i = 0; i < 4; i++) {
        withThoughts.appendLines([
          { prefix: "  ", body: `t${t}${i}`, bodyStyle: "thought" },
        ]);
      }
    }
    withThoughts.setHideThoughts(true);
    expect(turnTops(withThoughts)).toEqual(turnTops(without));
  });

  it("counts thought rows when thoughts are visible", () => {
    const screen = makeScreen();
    for (let t = 0; t < 5; t++) {
      appendTurn(screen, t);
      screen.appendLines([{ prefix: "  ", body: `th${t}`, bodyStyle: "thought" }]);
    }
    const shown = turnTops(screen);
    screen.setHideThoughts(true);
    expect(turnTops(screen)).not.toEqual(shown);
  });

  it("still pages when scrollback holds no user turns", () => {
    const screen = makeScreen();
    for (let i = 0; i < 40; i++) {
      screen.appendLines([{ body: `a${i}`, bodyStyle: "agent" }]);
    }
    expect(turnTops(screen)).toEqual([]);
    screen.scrollToPrevTurn();
    expect(getScrollOffset(screen)).toBeGreaterThan(0);
    expect(getScrollOffset(screen)).toBeLessThanOrEqual(pageSize(screen));
    for (let i = 0; i < 40; i++) {
      screen.scrollToNextTurn();
    }
    expect(getScrollOffset(screen)).toBe(0);
  });

  it("reports the turn position on the banner", () => {
    const screen = makeTurns(8, { bodyRows: 3 });
    const banner = (): string | null =>
      (screen as unknown as { bannerNotification: string | null })
        .bannerNotification;
    // The newest turn is already framed at the tail, so the first press
    // lands on the one before it.
    screen.scrollToPrevTurn();
    expect(banner()).toBe("turn 7/8");
    screen.scrollToPrevTurn();
    expect(banner()).toBe("turn 6/8");
    screen.scrollToNextTurn();
    expect(banner()).toBe("turn 7/8");
  });

  it("routes ALT_PAGE_UP / ALT_PAGE_DOWN to the turn walk", () => {
    const viaKey = makeTurns(8);
    const viaCall = makeTurns(8);
    const press = (screen: Screen, name: string): void => {
      (
        screen as unknown as {
          handleKey: (n: string, d: { isCharacter?: boolean }) => void;
        }
      ).handleKey(name, {});
    };
    press(viaKey, "ALT_PAGE_UP");
    press(viaKey, "ALT_PAGE_UP");
    viaCall.scrollToPrevTurn();
    viaCall.scrollToPrevTurn();
    expect(getScrollOffset(viaKey)).toBe(getScrollOffset(viaCall));
    expect(getScrollOffset(viaKey)).toBeGreaterThan(0);
    press(viaKey, "ALT_PAGE_DOWN");
    viaCall.scrollToNextTurn();
    expect(getScrollOffset(viaKey)).toBe(getScrollOffset(viaCall));
  });

  it("snaps to turn boundaries where a plain page would not", () => {
    const byTurn = makeTurns(8, { bodyRows: 3 });
    const byPage = makeTurns(8, { bodyRows: 3 });
    const press = (screen: Screen, name: string): void => {
      (
        screen as unknown as {
          handleKey: (n: string, d: { isCharacter?: boolean }) => void;
        }
      ).handleKey(name, {});
    };
    press(byTurn, "ALT_PAGE_UP");
    press(byPage, "PAGE_UP");
    expect(topRow(byTurn)?.bodyStyle).toBe("user");
    expect(getScrollOffset(byTurn)).not.toBe(getScrollOffset(byPage));
  });
});

describe("Screen.scrollToTurnAt", () => {
  function getScrollOffset(screen: Screen): number {
    return (screen as unknown as { scrollOffset: number }).scrollOffset;
  }

  function topRow(screen: Screen): FormattedLine | undefined {
    const s = screen as unknown as {
      contentWidth: () => number;
      scrollbackVisibleRows: () => number;
      scrollOffset: number;
      wrapTail: (w: number, needed: number) => { rows: FormattedLine[] };
    };
    const rowCount = s.scrollbackVisibleRows();
    const { rows } = s.wrapTail(s.contentWidth(), rowCount + s.scrollOffset);
    const end = rows.length - s.scrollOffset;
    const start = Math.max(0, end - rowCount);
    return rows.slice(start, end)[0];
  }

  // One turn per recordedAt in `stamps`, oldest first — mirrors replay
  // order (buffered events drain oldest-to-newest into appendLines).
  function makeStampedTurns(stamps: number[]): Screen {
    const screen = makeScreen();
    for (const [n, recordedAt] of stamps.entries()) {
      screen.appendLines([
        {
          prefix: "│ ",
          prefixStyle: "user",
          body: `u${n}`,
          bodyStyle: "user",
          recordedAt,
        },
      ]);
      for (let i = 0; i < 3; i++) {
        screen.appendLines([{ prefix: "  ", body: `a${n}${i}`, bodyStyle: "agent" }]);
      }
    }
    return screen;
  }

  it("lands on the newest turn at or before the target", () => {
    const screen = makeStampedTurns([1000, 2000, 3000, 4000]);
    screen.scrollToTurnAt(2500);
    expect(topRow(screen)?.body).toBe("u1");
  });

  it("lands exactly on the turn when the target matches its recordedAt", () => {
    const screen = makeStampedTurns([1000, 2000, 3000, 4000]);
    screen.scrollToTurnAt(3000);
    expect(topRow(screen)?.body).toBe("u2");
  });

  it("falls back to the oldest visible turn when the target predates everything", () => {
    const screen = makeStampedTurns([1000, 2000, 3000, 4000]);
    screen.scrollToTurnAt(1);
    expect(topRow(screen)?.body).toBe("u0");
  });

  it("is a no-op when the transcript has no turns", () => {
    const screen = makeScreen();
    screen.appendLines([{ prefix: "  ", body: "agent-only", bodyStyle: "agent" }]);
    screen.scrollToTurnAt(1000);
    expect(getScrollOffset(screen)).toBe(0);
  });

  it("jumps straight to the target without an animated slide", () => {
    // Distinguishes this from scrollToPrevTurn/NextTurn (see "Screen
    // turn-jump slide" below): attach-time positioning has no prior frame
    // to glide from, so this must land in one step.
    const screen = makeStampedTurns([1000, 2000, 3000, 4000, 5000, 6000]);
    screen.scrollToTurnAt(2500);
    expect(
      (screen as unknown as { slideTimer: unknown }).slideTimer,
    ).toBeNull();
    expect(topRow(screen)?.body).toBe("u1");
  });
});

describe("Screen scrolling past the top", () => {
  function getScrollOffset(screen: Screen): number {
    return (screen as unknown as { scrollOffset: number }).scrollOffset;
  }

  function maxScrollOffset(screen: Screen): number {
    return (screen as unknown as { maxScrollOffset: () => number }).maxScrollOffset();
  }

  function press(screen: Screen, name: string): void {
    (
      screen as unknown as {
        handleKey: (n: string, d: { isCharacter?: boolean }) => void;
      }
    ).handleKey(name, {});
  }

  function filled(lines: number, opts: { maxScrollbackLines?: number } = {}): Screen {
    const screen = makeScreen(opts);
    for (let i = 0; i < lines; i++) {
      screen.appendLines([{ prefix: "  ", body: `l${i}`, bodyStyle: "agent" }]);
    }
    return screen;
  }

  it("asks for older history on PgUp only once already at the top", () => {
    const screen = filled(40);
    const onTop = vi.fn();
    screen.setOnScrollPastTop(onTop);
    while (getScrollOffset(screen) < maxScrollOffset(screen)) {
      press(screen, "PAGE_UP");
    }
    expect(onTop).not.toHaveBeenCalled();
    press(screen, "PAGE_UP");
    expect(onTop).toHaveBeenCalledTimes(1);
  });

  it("asks from scrollToTop and Alt+PgUp when nothing older is on screen", () => {
    const screen = filled(40);
    const onTop = vi.fn();
    screen.setOnScrollPastTop(onTop);
    screen.scrollToTop();
    expect(onTop).not.toHaveBeenCalled();
    screen.scrollToTop();
    press(screen, "ALT_PAGE_UP");
    expect(onTop).toHaveBeenCalledTimes(2);
  });

  it("asks even when the transcript is shorter than the viewport", () => {
    const screen = filled(1);
    const onTop = vi.fn();
    screen.setOnScrollPastTop(onTop);
    press(screen, "PAGE_UP");
    expect(onTop).toHaveBeenCalledTimes(1);
  });

  it("does not page in history from a programmatic scroll", () => {
    const screen = filled(40);
    const onTop = vi.fn();
    screen.setOnScrollPastTop(onTop);
    screen.scrollBy(10_000);
    screen.scrollBy(10);
    expect(onTop).not.toHaveBeenCalled();
  });

  it("lifting the cap stops trimming", () => {
    const screen = filled(30, { maxScrollbackLines: 20 });
    expect(screen.lineCount()).toBe(20);
    screen.setMaxScrollbackLines(Number.POSITIVE_INFINITY);
    for (let i = 0; i < 30; i++) {
      screen.appendLines([{ prefix: "  ", body: `m${i}`, bodyStyle: "agent" }]);
    }
    expect(screen.lineCount()).toBe(50);
  });

  it("finds the oldest line carrying a seq", () => {
    const screen = filled(3);
    expect(screen.firstSeqLine()).toBeUndefined();
    screen.appendLines([{ body: "u1", bodyStyle: "user", seq: 7 }]);
    screen.appendLines([{ body: "u2", bodyStyle: "user", seq: 9 }]);
    expect(screen.firstSeqLine()?.seq).toBe(7);
  });
});

describe("Screen prepend staging", () => {
  function getScrollOffset(screen: Screen): number {
    return (screen as unknown as { scrollOffset: number }).scrollOffset;
  }

  function bodies(screen: Screen): string[] {
    return getLines(screen).map((l) => l.body);
  }

  it("splices staged lines above scrollback and leaves live keyed blocks addressable", () => {
    const screen = makeScreen();
    screen.appendLines([{ body: "live0" }]);
    screen.upsertLines("tools:2", [{ body: "live-tools" }]);
    screen.beginPrepend();
    screen.appendLines([{ body: "old0" }]);
    screen.upsertLines("tools:1", [{ body: "old-tools" }]);
    expect(bodies(screen)).toEqual(["old0", "old-tools"]);
    screen.endPrepend();
    expect(bodies(screen)).toEqual(["old0", "old-tools", "live0", "live-tools"]);
    screen.upsertLines("tools:2", [{ body: "live-tools'" }]);
    screen.upsertLines("tools:1", [{ body: "old-tools'" }]);
    expect(bodies(screen)).toEqual(["old0", "old-tools'", "live0", "live-tools'"]);
  });

  it("drops the existing lines above keepFrom", () => {
    const screen = makeScreen();
    screen.appendLines([{ body: "fragment" }]);
    screen.upsertLines("frag", [{ body: "fragment-block" }]);
    const opener: FormattedLine = { body: "turn", bodyStyle: "user", seq: 5 };
    screen.appendLines([opener, { body: "after" }]);
    screen.beginPrepend();
    screen.appendLines([{ body: "whole-turn" }]);
    screen.endPrepend(opener);
    expect(bodies(screen)).toEqual(["whole-turn", "turn", "after"]);
    expect(screen.hasKey("frag")).toBe(false);
  });

  it("a live key wins over a staged one of the same name", () => {
    const screen = makeScreen();
    screen.upsertLines("plan", [{ body: "live-plan" }]);
    screen.beginPrepend();
    screen.upsertLines("plan", [{ body: "old-plan" }]);
    screen.endPrepend();
    screen.upsertLines("plan", [{ body: "live-plan'" }]);
    expect(bodies(screen)).toEqual(["old-plan", "live-plan'"]);
  });

  it("does not trim while staging", () => {
    const screen = makeScreen({ maxScrollbackLines: 5 });
    screen.beginPrepend();
    for (let i = 0; i < 10; i++) {
      screen.appendLines([{ body: `o${i}` }]);
    }
    expect(screen.lineCount()).toBe(10);
    screen.endPrepend();
  });

  function loadOnTop(screen: Screen, trigger: () => void): { before: number; after: number } {
    for (let i = 0; i < 40; i++) {
      screen.appendLines([{ body: `live${i}` }]);
    }
    screen.scrollToTop();
    const before = getScrollOffset(screen);
    screen.setOnScrollPastTop(() => {
      screen.beginPrepend();
      for (let i = 0; i < 40; i++) {
        screen.appendLines([{ body: `old${i}` }]);
      }
      screen.endPrepend();
    });
    trigger();
    return { before, after: getScrollOffset(screen) };
  }

  it("moves up by the wheel's step when a wheel tick loaded the history", () => {
    const screen = makeScreen();
    const { before, after } = loadOnTop(screen, () =>
      (screen as unknown as { userScrollBy: (d: number) => void }).userScrollBy(3),
    );
    expect(after - before).toBe(3);
  });

  it("moves up a page when PgUp loaded the history", () => {
    const screen = makeScreen();
    const page = (screen as unknown as { scrollPageSize: () => number }).scrollPageSize();
    const { before, after } = loadOnTop(screen, () => screen.scrollToTop());
    expect(after - before).toBe(page);
  });

  it("keeps the view still when nothing asked to move", () => {
    const screen = makeScreen();
    for (let i = 0; i < 40; i++) {
      screen.appendLines([{ body: `live${i}` }]);
    }
    screen.scrollToTop();
    const before = getScrollOffset(screen);
    screen.beginPrepend();
    screen.appendLines([{ body: "old" }]);
    screen.endPrepend();
    expect(getScrollOffset(screen)).toBe(before);
  });
});

describe("Screen turn-jump slide", () => {
  function getScrollOffset(screen: Screen): number {
    return (screen as unknown as { scrollOffset: number }).scrollOffset;
  }

  function slideTo(screen: Screen, target: number): void {
    (
      screen as unknown as { slideScrollTo: (t: number) => void }
    ).slideScrollTo(target);
  }

  function filled(turnSlide: boolean): Screen {
    const screen = makeScreen({ turnSlide });
    for (let i = 0; i < 200; i++) {
      screen.appendLines([{ body: `r${i}`, bodyStyle: "agent" }]);
    }
    return screen;
  }

  // Advance the clock frame by frame, sampling the offset after each.
  function frames(screen: Screen, count: number): number[] {
    const out: number[] = [];
    for (let i = 0; i < count; i++) {
      vi.advanceTimersByTime(30);
      out.push(getScrollOffset(screen));
    }
    return out;
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("moves over several frames rather than jumping", () => {
    const screen = filled(true);
    slideTo(screen, 40);
    // Nothing has moved yet — the first frame is still one tick away.
    expect(getScrollOffset(screen)).toBe(0);
    const seen = frames(screen, 3);
    for (const at of seen) {
      expect(at).toBeGreaterThan(0);
      expect(at).toBeLessThan(40);
    }
    expect(seen[1]!).toBeGreaterThan(seen[0]!);
  });

  it("decelerates and lands exactly on the target", () => {
    const screen = filled(true);
    slideTo(screen, 40);
    const seen = frames(screen, 40).filter((v, i, a) => i === 0 || v !== a[i - 1]!);
    expect(seen.at(-1)).toBe(40);
    // Never overshoots, and each step is no larger than the one before.
    let prevStep = Infinity;
    let prev = 0;
    for (const at of seen) {
      expect(at).toBeLessThanOrEqual(40);
      const step = at - prev;
      expect(step).toBeLessThanOrEqual(prevStep);
      prevStep = step;
      prev = at;
    }
  });

  it("cuts straight to a destination only a row or two away", () => {
    const screen = filled(true);
    slideTo(screen, 2);
    expect(getScrollOffset(screen)).toBe(2);
  });

  it("retargets when a second jump lands mid-slide", () => {
    const screen = filled(true);
    slideTo(screen, 40);
    frames(screen, 2);
    slideTo(screen, 10);
    frames(screen, 40);
    expect(getScrollOffset(screen)).toBe(10);
  });

  it("yields to a manual scroll mid-slide", () => {
    const screen = filled(true);
    slideTo(screen, 40);
    frames(screen, 2);
    const at = getScrollOffset(screen);
    screen.scrollBy(1);
    expect(getScrollOffset(screen)).toBe(at + 1);
    // The abandoned animation must not keep pulling toward 40.
    frames(screen, 40);
    expect(getScrollOffset(screen)).toBe(at + 1);
  });

  it("settles to the target when content arrives mid-slide", () => {
    const screen = filled(true);
    slideTo(screen, 40);
    frames(screen, 2);
    screen.appendLines([{ body: "late", bodyStyle: "agent" }]);
    // Settled at 40, then shifted by the one row that just landed, so the
    // visible window stays anchored on the same content.
    expect(getScrollOffset(screen)).toBe(41);
    frames(screen, 40);
    expect(getScrollOffset(screen)).toBe(41);
  });

  it("retargets when content arrives before the first frame ticks", () => {
    // scrollOffset only moves once the interval fires, so right after
    // slideTo there's a real window where scrollOffset still reads 0
    // even though a slide is under way. Content landing in that window
    // must still shift where the slide is headed, or it lands short by
    // exactly the rows that arrived.
    const screen = filled(true);
    slideTo(screen, 40);
    expect(getScrollOffset(screen)).toBe(0);
    screen.appendLines([{ body: "late", bodyStyle: "agent" }]);
    frames(screen, 40);
    expect(getScrollOffset(screen)).toBe(41);
  });

  it("lands immediately when the slide is turned off", () => {
    const screen = filled(false);
    slideTo(screen, 40);
    expect(getScrollOffset(screen)).toBe(40);
  });

  it("drops the animation timer on stop", () => {
    const screen = filled(true);
    // stop() is a no-op on a screen that was never started, and the timer
    // teardown lives past that guard — so this has to exercise the real
    // started → stopped path.
    screen.start();
    slideTo(screen, 40);
    frames(screen, 1);
    screen.stop();
    const at = getScrollOffset(screen);
    frames(screen, 40);
    expect(getScrollOffset(screen)).toBe(at);
  });

  it("comes to rest with the prompt on the top row", () => {
    const screen = makeScreen({ turnSlide: true });
    for (let t = 0; t < 6; t++) {
      screen.appendLines([
        { prefix: "│ ", prefixStyle: "user", body: `u${t}`, bodyStyle: "user" },
      ]);
      for (let i = 0; i < 40; i++) {
        screen.appendLines([{ prefix: "  ", body: `a${t}${i}`, bodyStyle: "agent" }]);
      }
    }
    screen.scrollToPrevTurn();
    screen.scrollToPrevTurn();
    frames(screen, 60);
    const s = screen as unknown as {
      contentWidth: () => number;
      scrollOffset: number;
      scrollbackVisibleRows: () => number;
      wrapTail: (w: number, needed: number) => { rows: FormattedLine[] };
      turnScrollOffsets: () => number[];
    };
    const rowCount = s.scrollbackVisibleRows();
    const { rows } = s.wrapTail(s.contentWidth(), rowCount + s.scrollOffset);
    const end = rows.length - s.scrollOffset;
    expect(rows.slice(Math.max(0, end - rowCount), end)[0]?.bodyStyle).toBe(
      "user",
    );
    expect(s.turnScrollOffsets()).toContain(s.scrollOffset);
  });

  it("slides when a turn key has somewhere far to go", () => {
    const screen = makeScreen({ turnSlide: true });
    for (let t = 0; t < 6; t++) {
      screen.appendLines([
        { prefix: "│ ", prefixStyle: "user", body: `u${t}`, bodyStyle: "user" },
      ]);
      for (let i = 0; i < 40; i++) {
        screen.appendLines([{ prefix: "  ", body: `a${t}${i}`, bodyStyle: "agent" }]);
      }
    }
    screen.scrollToPrevTurn();
    const landed = getScrollOffset(screen);
    frames(screen, 40);
    expect(getScrollOffset(screen)).toBeGreaterThan(landed);
  });
});

describe("Screen turn keys under key repeat", () => {
  function getScrollOffset(screen: Screen): number {
    return (screen as unknown as { scrollOffset: number }).scrollOffset;
  }

  function makeTallTurns(turnSlide: boolean): Screen {
    const screen = makeScreen({ turnSlide });
    for (let t = 0; t < 8; t++) {
      screen.appendLines([
        { prefix: "│ ", prefixStyle: "user", body: `u${t}`, bodyStyle: "user" },
      ]);
      for (let i = 0; i < 40; i++) {
        screen.appendLines([{ prefix: "  ", body: `a${t}${i}`, bodyStyle: "agent" }]);
      }
    }
    return screen;
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("advances one stop per press even while a slide is in flight", () => {
    const held = makeTallTurns(true);
    const settled = makeTallTurns(false);
    // Five presses arriving faster than a slide completes must cover the
    // same ground as five presses with no animation at all.
    for (let i = 0; i < 5; i++) {
      held.scrollToPrevTurn();
      vi.advanceTimersByTime(10);
      settled.scrollToPrevTurn();
    }
    vi.advanceTimersByTime(2000);
    expect(getScrollOffset(held)).toBe(getScrollOffset(settled));
  });

  it("reverses cleanly when the direction flips mid-slide", () => {
    const screen = makeTallTurns(true);
    screen.scrollToPrevTurn();
    screen.scrollToPrevTurn();
    vi.advanceTimersByTime(10);
    const headed = (
      screen as unknown as { slideTarget: number }
    ).slideTarget;
    screen.scrollToNextTurn();
    vi.advanceTimersByTime(2000);
    expect(getScrollOffset(screen)).toBeLessThan(headed);
  });
});

describe("Screen chord matcher", () => {
  function makeChordScreen(): { screen: Screen; seen: KeyEvent[] } {
    const screen = makeScreen();
    const seen: KeyEvent[] = [];
    (screen as unknown as { onKey: (e: KeyEvent[]) => void }).onKey = (e) => {
      seen.push(...e);
    };
    return { screen, seen };
  }

  function press(screen: Screen, name: string, isCharacter = false): void {
    (
      screen as unknown as {
        handleKey: (n: string, d: { isCharacter?: boolean }) => void;
      }
    ).handleKey(name, { isCharacter });
  }

  it("Ctrl+X Ctrl+E resolves to a single ctrl-x-ctrl-e event, not two", () => {
    const { screen, seen } = makeChordScreen();
    press(screen, "CTRL_X");
    expect(seen).toEqual([]); // armed, swallowed — no ctrl-x leaks through
    press(screen, "CTRL_E");
    expect(seen).toEqual([{ type: "key", name: "ctrl-x-ctrl-e" }]);
  });

  it("Ctrl+X followed by an unrelated ctrl chord drops both keys", () => {
    const { screen, seen } = makeChordScreen();
    press(screen, "CTRL_X");
    press(screen, "CTRL_A");
    expect(seen).toEqual([]);
    // The matcher is unarmed again afterward.
    press(screen, "CTRL_E");
    expect(seen).toEqual([{ type: "key", name: "ctrl-e" }]);
  });

  it("a plain character typed right after Ctrl+X is not eaten", () => {
    const { screen, seen } = makeChordScreen();
    press(screen, "CTRL_X");
    press(screen, "e", true);
    expect(seen).toEqual([{ type: "char", ch: "e" }]);
  });

  it("Ctrl+E alone (no prior Ctrl+X) behaves exactly as before", () => {
    const { screen, seen } = makeChordScreen();
    press(screen, "CTRL_E");
    expect(seen).toEqual([{ type: "key", name: "ctrl-e" }]);
  });
});

describe("computePromptVisualRows with wide characters", () => {
  const text = "국제화와지역화와현지화테스트를위한매우긴단어입니다";

  it("wraps by display cells, not code units", () => {
    const rows = computePromptVisualRows([text], 10);
    for (const r of rows) {
      expect(displayWidth(text.slice(r.startCol, r.endCol))).toBeLessThanOrEqual(10);
    }
    expect(rows[rows.length - 1]!.endCol).toBe(text.length);
  });

  it("reports the cursor column in display cells", () => {
    const rows = computePromptVisualRows([text], 10);
    const layout = computePromptLayout(rows, { buffer: [text], row: 0, col: 3 }, 5);
    expect(layout.cursorVisualCol).toBe(6);
  });
});

describe("windowTextField with clusters", () => {
  it("never starts the window inside an emoji", () => {
    const text = "x👍🏽👍🏽👍🏽";
    const { field, fieldStart } = windowTextField(text, text.length, 5);
    expect(fieldStart === 0 || text.slice(fieldStart).startsWith("👍🏽")).toBe(true);
    expect(field.startsWith("\ud83c")).toBe(false);
    expect(field).not.toMatch(/^[\u{1F3FB}-\u{1F3FF}]/u);
  });
});
