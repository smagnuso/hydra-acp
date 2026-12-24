// Coverage for selection mapping on bodies that carry inline SGR spans
// (the "agent" / heading / thought scrollback styles in format.ts). Two
// properties must hold:
//   1. Click-to-offset maps a visible column to a code-unit offset that
//      never lands inside an escape sequence — the column→offset and
//      offset→column round-trip recovers the original visible column for
//      every visible cell.
//   2. The clipboard payload that getSelectionText would produce for a
//      slice carries the visible characters only (escapes stripped),
//      regardless of whether an escape sits at the start, in the
//      middle, or at the end of the slice.
//
// The grammar definition lives in screen.ts (`matchEscapeAt`,
// `segmentForWidth`, `stripEscapes`). This test exercises those at
// the public boundary so any drift between the two consumers
// (column math vs. clipboard extraction) shows up.
//
// Carets get explicit coverage because they used to be markup: `^C` measured
// zero-width and `^^` was the escape for one literal caret. Both are
// ordinary text now, and a regression would silently corrupt any prose that
// mentions a control-key shortcut.

import { describe, it, expect } from "vitest";
import {
  columnToOffsetFromSegments,
} from "./column-mapping.js";
import { segmentForWidth, stripEscapes } from "./screen.js";

// Visible column of an offset that lies on a segment boundary.
function columnAt(segs: { text: string; width: number }[], offset: number): number {
  let col = 0;
  for (let i = 0, off = 0; off < offset; i++) {
    off += segs[i]!.text.length;
    col += segs[i]!.width;
  }
  return col;
}

describe("inline SGR spans — click-to-offset round trips", () => {
  it("leading bold span: click on the visible chars maps past the escape", () => {
    const body = "\x1b[1mhello\x1b[0m";
    const segs = [...segmentForWidth(body)];
    // Visible cells are [h, e, l, l, o] at columns 0..4.
    expect(columnToOffsetFromSegments(segs, 0)).toBe(0);
    expect(columnToOffsetFromSegments(segs, 1)).toBe("\x1b[1mh".length);
    expect(columnToOffsetFromSegments(segs, 5)).toBe("\x1b[1mhello".length);
    // Full sweep round-trips.
    for (let c = 0; c <= 5; c++) {
      const off = columnToOffsetFromSegments(segs, c);
      expect(columnAt(segs, off)).toBe(c);
    }
  });

  it("interior code span: offsets never split the escape sequence", () => {
    const body = "see \x1b[96mfoo\x1b[0m now";
    const segs = [...segmentForWidth(body)];
    const visible = "see foo now"; // 11 cells
    expect(visible.length).toBe(11);
    for (let c = 0; c <= visible.length; c++) {
      const off = columnToOffsetFromSegments(segs, c);
      // Resulting offset must sit on a segment boundary -> the
      // substring up to `off` is the segment-prefix concatenation.
      let acc = 0;
      let boundary = false;
      for (const s of segs) {
        if (acc === off) {
          boundary = true;
          break;
        }
        acc += s.text.length;
      }
      if (acc === off) boundary = true;
      expect(boundary).toBe(true);
      // Round trip preserves the visible column.
      expect(columnAt(segs, off)).toBe(c);
    }
  });

  it("a caret is an ordinary visible character", () => {
    // Carets used to be markup: "^C" measured zero-width and "^^" was an
    // escape for one literal caret. Neither is true now, so an agent writing
    // "press ^C to quit" measures and copies as typed.
    const body = "press ^C to quit";
    const segs = [...segmentForWidth(body)];
    expect(segs.reduce((n, x) => n + x.width, 0)).toBe(body.length);
    for (let c = 0; c <= body.length; c++) {
      expect(columnToOffsetFromSegments(segs, c)).toBe(c);
    }
  });

  it("a doubled caret is two visible characters", () => {
    const body = "a^^b";
    const segs = [...segmentForWidth(body)];
    expect(segs.reduce((n, x) => n + x.width, 0)).toBe(4);
    expect(columnToOffsetFromSegments(segs, 3)).toBe(3);
  });
});

describe("stripEscapes — clipboard text is escape-free", () => {
  it("leading and trailing style spans are removed", () => {
    expect(stripEscapes("\x1b[1mhello\x1b[0m")).toBe("hello");
  });

  it("interior style spans are removed", () => {
    expect(stripEscapes("see \x1b[96mfoo\x1b[0m now")).toBe("see foo now");
  });

  it("carets are content, not markup, and survive the strip", () => {
    expect(stripEscapes("a^^b")).toBe("a^^b");
    expect(stripEscapes("press ^C to quit")).toBe("press ^C to quit");
    expect(stripEscapes("\x1b[1mpress ^C\x1b[0m")).toBe("press ^C");
  });

  it("plain ASCII passes through unchanged", () => {
    expect(stripEscapes("hello, world!")).toBe("hello, world!");
  });

  it("OSC 8 hyperlink framing is removed, leaving the visible link text", () => {
    // ESC ] 8 ; ; URI ESC \ … ESC ] 8 ; ; ESC \ wraps the styled link
    // text. Both halves plus the SGR spans collapse to the text.
    const body =
      "see \x1b]8;;https://example.com\x1b\\\x1b[96m\x1b[4mlink text\x1b[0m\x1b]8;;\x1b\\ end";
    expect(stripEscapes(body)).toBe("see link text end");
  });

  it("BEL-terminated OSC 8 is also removed", () => {
    const body = "\x1b]8;;https://x\x07\x1b[96m\x1b[4mx\x1b[0m\x1b]8;;\x07";
    expect(stripEscapes(body)).toBe("x");
  });
});

describe("CSI SGR — click-to-offset lands on visible-cell boundaries", () => {
  it("treats CSI SGR sequences as zero-width segments", () => {
    // Simulated cli-highlight output: red 'const' followed by reset and
    // the rest of the line. Visible chars: "const x = 1;" (12 cells).
    const body = "\x1b[31mconst\x1b[0m x = 1;";
    const segs = [...segmentForWidth(body)];
    const totalWidth = segs.reduce((n, s) => n + s.width, 0);
    expect(totalWidth).toBe("const x = 1;".length);
  });

  it("offsets snap past preceding SGR openers so a slice starts on a visible char", () => {
    const body = "\x1b[31mconst\x1b[0m only = 42;";
    const segs = [...segmentForWidth(body)];
    // Column 0 clamps to offset 0 by contract (pre-first-cell).
    expect(columnToOffsetFromSegments(segs, 0)).toBe(0);
    // Column 1 must skip the opening `\x1b[31m` and land on 'c' — the
    // regression this fix targets: click-drag on a syntax-highlighted
    // row used to snap to the whole line because the offset landed
    // inside the SGR sequence.
    expect(columnToOffsetFromSegments(segs, 1)).toBe("\x1b[31mc".length);
    // Column 4 sits between 's' and 't' inside the styled span — still
    // in front of the closing `\x1b[0m`.
    expect(columnToOffsetFromSegments(segs, 4)).toBe("\x1b[31mcons".length);
    // Round-trip every visible column.
    const visible = "const only = 42;";
    for (let c = 0; c <= visible.length; c++) {
      const off = columnToOffsetFromSegments(segs, c);
      expect(columnAt(segs, off)).toBe(c);
    }
  });

  it("stripEscapes removes CSI SGR spans from a syntax-highlighted line", () => {
    const body = "\x1b[31mconst\x1b[0m x = \x1b[32m1\x1b[0m;";
    expect(stripEscapes(body)).toBe("const x = 1;");
  });

  it("a mid-line diff-style green span selects to the visible-char slice", () => {
    // Approximation of a highlighted diff line: bright red '-e HOST_UID='
    // hunk sitting inside a green added row.
    const body = "\x1b[32m+        -e HOST_UID=$(id -u)\x1b[0m";
    const segs = [...segmentForWidth(body)];
    const visible = "+        -e HOST_UID=$(id -u)";
    // Selecting "HOST_UID=" (visible cols 12..21).
    const startOff = columnToOffsetFromSegments(segs, 12);
    const endOff = columnToOffsetFromSegments(segs, 21);
    expect(stripEscapes(body.slice(startOff, endOff))).toBe("HOST_UID=");
    // The total visible width matches the stripped length.
    const totalWidth = segs.reduce((n, s) => n + s.width, 0);
    expect(totalWidth).toBe(visible.length);
  });
});

describe("segmentForWidth — OSC 8 is zero-width", () => {
  it("treats an OSC 8 span as a single zero-width segment", () => {
    const body = "a\x1b]8;;https://x\x1b\\b\x1b]8;;\x1b\\c";
    const segs = [...segmentForWidth(body)];
    const totalWidth = segs.reduce((n, s) => n + s.width, 0);
    // Visible cells: a, b, c → width 3, regardless of the OSC 8 bytes.
    expect(totalWidth).toBe(3);
  });

  it("slice-then-strip produces exactly the visible chars under the selection", () => {
    // Simulate the screen.ts pipeline: pick visible columns, ask the
    // segment-aware mapper for the corresponding code-unit slice,
    // strip escapes -> visible substring.
    const body = "\x1b[1mbold\x1b[0m middle \x1b[96mcode\x1b[0m tail";
    const visible = "bold middle code tail";
    const segs = [...segmentForWidth(body)];
    // Select columns [5, 11) -> "middle"
    const start = columnToOffsetFromSegments(segs, 5);
    const end = columnToOffsetFromSegments(segs, 11);
    expect(stripEscapes(body.slice(start, end))).toBe(visible.slice(5, 11));
    // Selection that spans across an escape boundary stays clean.
    const start2 = columnToOffsetFromSegments(segs, 0);
    const end2 = columnToOffsetFromSegments(segs, visible.length);
    expect(stripEscapes(body.slice(start2, end2))).toBe(visible);
  });
});
