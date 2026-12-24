import { homedir } from "node:os";
import { describe, expect, it } from "vitest";
import { thisMachine } from "../core/machine.js";
import { stripEscapesWithMap } from "./screen.js";
import stringWidth from "string-width";
import {
  buildUnifiedDiff,
  formatEditDiffBlock,
  formatElapsed,
  formatEvent,
  formatExitPlanMode,
  formatToolLine,
  isTerminalToolStatus,
  parseAgentMarkdown,
  pickPlanWindow,
  renderToolDetail,
  truncateResultText,
  type FormattedLine,
} from "./format.js";
import type { PlanEntry } from "../core/render-update.js";

// Measure the on-screen width of a rendered table line. Mirrors what
// the screen layer eventually writes: prefix + body, with terminal-kit
// inline SGR span escapes removed, since they occupy no columns on screen.
function visibleWidth(line: FormattedLine): number {
  return stringWidth(stripSgr((line.prefix ?? "") + line.body));
}

// Drop inline SGR spans, leaving any other escape (notably OSC 8) in place.
// Link and emphasis styling is emitted into the body as SGR, so assertions
// about stray control codes have to look past it.
function stripSgr(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

const ESC = "";

describe("parseAgentMarkdown", () => {
  it("expands tabs inside code fences so no raw tab reaches the terminal", () => {
    const lines = parseAgentMarkdown("```jsonc\n{\n\t\"a\": 1,\n\t\t\"b\": 2,\n}\n```");
    const bodies = lines.map((l) => l.body);
    for (const b of bodies) {
      expect(b).not.toContain("\t");
    }
    expect(bodies).toContain('    "a": 1,');
    expect(bodies).toContain('        "b": 2,');
  });

  it("renders prose lines with agent style and no ansi flag", () => {
    const lines = parseAgentMarkdown("hello world\nhow are you");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      body: "hello world",
      bodyStyle: "agent",
    });
    expect(lines[0]?.ansi).toBeUndefined();
  });

  it("renders an unlabeled code fence as plain code, no ansi flag", () => {
    const lines = parseAgentMarkdown("```\nplain code\nmore code\n```");
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line.bodyStyle).toBe("code");
      expect(line.fillRow).toBe(true);
      expect(line.ansi).toBeUndefined();
      expect(line.body).not.toContain(ESC);
    }
    expect(lines[0]?.body).toBe("plain code");
    expect(lines[1]?.body).toBe("more code");
  });

  it("[text](url) keeps balanced parens inside URL (Kibana-style)", () => {
    const url =
      "https://kibana.example.net/app/discover#/?_a=(filters:!((meta:(alias:signature,disabled:!f),query:(match_phrase:(crash_properties.coarseSignature:'ABORT:V8_OOM:6096e1')))))";
    const lines = parseAgentMarkdown(`[Open in Kibana](${url})`);
    expect(lines).toHaveLength(1);
    // The whole URL lands in the sidecar; the bug truncated it at the
    // first inner ')' and spilled the rest into the visible label.
    expect(lines[0]?.links?.[0]?.url).toBe(url);
    expect(lines[0]?.body).not.toContain(")");
  });

  it("[text](url) honors backslash-escaped closing paren in URL", () => {
    const url = "https://example.com/a\\)b";
    const lines = parseAgentMarkdown(`[x](${url})`);
    expect(lines[0]?.links?.[0]?.url).toBe(url);
  });

  it("highlights a ```diff block — +/- lines carry ANSI", () => {
    const lines = parseAgentMarkdown(
      "```diff\n- old line\n+ new line\n@@ -1,1 +1,1 @@\n```",
    );
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(line.bodyStyle).toBe("code");
    }
    // - old line: deletion (red)
    expect(lines[0]?.ansi).toBe(true);
    expect(lines[0]?.body).toContain(ESC);
    // + new line: addition (green)
    expect(lines[1]?.ansi).toBe(true);
    expect(lines[1]?.body).toContain(ESC);
    // @@ ... @@ hunk header: meta (magenta)
    expect(lines[2]?.ansi).toBe(true);
    expect(lines[2]?.body).toContain(ESC);
  });

  it("highlights ```javascript blocks with ANSI", () => {
    const lines = parseAgentMarkdown("```javascript\nconst x = 1;\n```");
    expect(lines).toHaveLength(1);
    expect(lines[0]?.ansi).toBe(true);
    expect(lines[0]?.body).toContain(ESC);
  });

  it("highlights ```typescript blocks — lines with recognized tokens carry ANSI", () => {
    const lines = parseAgentMarkdown(
      "```typescript\nfunction foo(x: number) {\n  return x + 1;\n}\n```",
    );
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(line.bodyStyle).toBe("code");
    }
    // At least one line must have been highlighted to prove the
    // highlighter ran. Lines with no recognized tokens (a bare `}`)
    // can legitimately come back unchanged — that's intentional.
    expect(lines.some((l) => l.ansi === true)).toBe(true);
    expect(lines.some((l) => l.body.includes(ESC))).toBe(true);
  });

  it("highlights ```cpp blocks — lines with recognized tokens carry ANSI", () => {
    const lines = parseAgentMarkdown(
      "```cpp\n#include <iostream>\nint main() { return 0; }\n```",
    );
    expect(lines).toHaveLength(2);
    expect(lines.some((l) => l.ansi === true)).toBe(true);
    expect(lines.some((l) => l.body.includes(ESC))).toBe(true);
  });

  it("falls back to plain code for unknown language tag", () => {
    const lines = parseAgentMarkdown(
      "```nonsensenotalang\nsome text\nmore text\n```",
    );
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line.bodyStyle).toBe("code");
      expect(line.ansi).toBeUndefined();
      expect(line.body).not.toContain(ESC);
    }
  });

  it("emits highlighted lines mid-stream when the closing fence hasn't arrived", () => {
    // Simulates a chunk that opens a fence and emits content but hasn't
    // closed yet — parseAgentMarkdown is re-run on every chunk against
    // the full accumulated buffer, so the in-progress code must still
    // render as code (and be highlighted when a known lang is present).
    const lines = parseAgentMarkdown("```diff\n- old\n+ new");
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line.bodyStyle).toBe("code");
      expect(line.ansi).toBe(true);
    }
  });

  it("renders a Cursor start:end:path citation fence as highlighted code", () => {
    const lines = parseAgentMarkdown(
      "```6689:6690:/abs/src/tui/app.ts\nconst x: number = 1;\nrows.push(x);\n```",
    );
    // Header row plus one row per source line — the fence lines themselves
    // must not survive as prose.
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatchObject({
      body: "/abs/src/tui/app.ts:6689-6690",
      bodyStyle: "muted",
    });
    for (const line of lines.slice(1)) {
      expect(line.bodyStyle).toBe("code");
      expect(line.fillRow).toBe(true);
    }
    expect(lines.some((l) => l.ansi === true)).toBe(true);
    expect(lines.every((l) => !l.body.includes("```"))).toBe(true);
  });

  it("closes a citation fence so following prose is prose again", () => {
    const lines = parseAgentMarkdown(
      "before\n```1:1:/a/b.ts\nconst x = 1;\n```\nafter",
    );
    expect(lines[0]).toMatchObject({ body: "before", bodyStyle: "agent" });
    expect(lines[lines.length - 1]).toMatchObject({
      body: "after",
      bodyStyle: "agent",
    });
    expect(lines.every((l) => !l.body.includes("```"))).toBe(true);
  });

  it("renders a bare-path fence with a header and extension-derived lang", () => {
    const lines = parseAgentMarkdown("```/a/b/c.py\nx = 1\n```");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ body: "/a/b/c.py", bodyStyle: "muted" });
    expect(lines[1]?.bodyStyle).toBe("code");
    expect(lines[1]?.ansi).toBe(true);
  });

  it.skipIf(process.platform === "win32")("contracts a home-prefixed citation path to ~ in the header", () => {
    const home = homedir();
    const lines = parseAgentMarkdown(
      `\`\`\`10:12:${home}/dev/proj/a.ts\nconst x = 1;\n\`\`\``,
    );
    expect(lines[0]?.body).toBe("~/dev/proj/a.ts:10-12");
  });

  it("gives the citation header a sidecar link over the whole header", () => {
    const lines = parseAgentMarkdown(
      "```10:12:/abs/proj/a.ts\nconst x = 1;\n```",
    );
    const header = lines[0]!;
    // Scheme-less + #L<start>: screen.ts owns the file:// decision, and the
    // span is what makes it double-clickable. No escapes emitted here.
    expect(header.links).toEqual([
      { start: 0, end: header.body.length, url: "/abs/proj/a.ts#L10" },
    ]);
    expect(header.body).not.toContain(ESC);
  });

  it.skipIf(process.platform === "win32")("links a home-prefixed citation header with a ~ url", () => {
    const home = homedir();
    const lines = parseAgentMarkdown(
      `\`\`\`10:12:${home}/dev/proj/a.ts\nconst x = 1;\n\`\`\``,
    );
    expect(lines[0]?.links?.[0]?.url).toBe("~/dev/proj/a.ts#L10");
  });

  it("links a bare-path fence header with no line fragment", () => {
    const lines = parseAgentMarkdown("```/a/b/c.py\nx = 1\n```");
    expect(lines[0]?.links).toEqual([
      { start: 0, end: "/a/b/c.py".length, url: "/a/b/c.py" },
    ]);
  });

  it("ignores trailing info-string attributes after the language", () => {
    const lines = parseAgentMarkdown(
      '```javascript title="x.js"\nconst x = 1;\n```',
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]?.bodyStyle).toBe("code");
    expect(lines[0]?.ansi).toBe(true);
  });

  it("does not let an info string mid-block close the fence early", () => {
    const lines = parseAgentMarkdown(
      "```\nplain\n```js\nstill inside\n```",
    );
    // Only the final backticks-only line closes; everything between is code.
    expect(lines.every((l) => l.bodyStyle === "code")).toBe(true);
    expect(lines.some((l) => l.body === "```js")).toBe(true);
  });

  it("does not apply ansi to interleaved prose, only to code-block lines", () => {
    const lines = parseAgentMarkdown(
      "prose line\n```diff\n- old\n```\nmore prose",
    );
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatchObject({ body: "prose line", bodyStyle: "agent" });
    expect(lines[0]?.ansi).toBeUndefined();
    expect(lines[1]?.bodyStyle).toBe("code");
    expect(lines[1]?.ansi).toBe(true);
    expect(lines[2]).toMatchObject({
      body: "more prose",
      bodyStyle: "agent",
    });
    expect(lines[2]?.ansi).toBeUndefined();
  });

  it("renders a basic 2-column pipe table aligned by widest cell", () => {
    const lines = parseAgentMarkdown(
      "| Subscriber concern | Subscribes to |\n|---|---|\n| Queue chip rendering | prompt_queue_added |\n| Turn lifecycle | turn_complete |",
    );
    expect(lines).toHaveLength(4);
    expect(lines[0]?.bodyStyle).toBe("heading-3");
    expect(lines[0]?.body).toBe("Subscriber concern   │ Subscribes to     ");
    expect(lines[1]?.bodyStyle).toBe("muted");
    expect(lines[1]?.body).toBe("─────────────────────┼───────────────────");
    expect(lines[2]?.bodyStyle).toBe("agent");
    expect(lines[2]?.body).toBe("Queue chip rendering │ prompt_queue_added");
    expect(lines[3]?.body).toBe("Turn lifecycle       │ turn_complete     ");
  });

  it("does NOT treat a stray `a | b` in prose as a table", () => {
    const lines = parseAgentMarkdown("here is a thing: a | b in a sentence");
    expect(lines).toHaveLength(1);
    expect(lines[0]?.bodyStyle).toBe("agent");
    expect(lines[0]?.body).toBe("here is a thing: a | b in a sentence");
  });

  it("treats `|` inside an inline code span as literal, not a separator", () => {
    // Regression: the Ayuda crashes table had a signature
    // `` `EXCEPTION|std::exception:terminate_exception:d06da1` `` in
    // column 2 which the row-splitter cleaved into a 4th column,
    // shoving the count out to a phantom cell.
    const lines = parseAgentMarkdown(
      "| # | Signature | Count |\n|---|---|---|\n| 4 | `EXCEPTION|std::exception:terminate_exception:d06da1` | 217,403 |",
    );
    expect(lines).toHaveLength(3);
    const dataRow = lines[2]?.body ?? "";
    expect(dataRow).toContain("EXCEPTION|std::exception:terminate_exception");
    expect(dataRow).toContain("217,403");
    // Count must be in the last column, not orphaned past a phantom 4th.
    expect(dataRow.split("│")).toHaveLength(3);
  });

  it("treats `\\|` as a literal pipe inside a cell", () => {
    const lines = parseAgentMarkdown(
      "| a | b |\n|---|---|\n| x \\| y | z |",
    );
    expect(lines).toHaveLength(3);
    expect(lines[2]?.body).toContain("x | y");
    expect(lines[2]?.body?.split("│")).toHaveLength(2);
  });

  it("renders mid-stream: header + separator with no body rows yet", () => {
    const lines = parseAgentMarkdown("| a | b |\n|---|---|");
    expect(lines).toHaveLength(2);
    expect(lines[0]?.bodyStyle).toBe("heading-3");
    expect(lines[0]?.body).toBe("a │ b");
    expect(lines[1]?.bodyStyle).toBe("muted");
    expect(lines[1]?.body).toBe("──┼──");
  });

  it("accepts tables without outer pipes", () => {
    const lines = parseAgentMarkdown("a | b\n---|---\nfoo | bar");
    expect(lines).toHaveLength(3);
    expect(lines[0]?.bodyStyle).toBe("heading-3");
    expect(lines[0]?.body).toBe("a   │ b  ");
    expect(lines[2]?.bodyStyle).toBe("agent");
    expect(lines[2]?.body).toBe("foo │ bar");
  });

  it("widens column to fit the widest body cell", () => {
    const lines = parseAgentMarkdown(
      "| a | b |\n|---|---|\n| short | a_much_longer_value |",
    );
    expect(lines[0]?.body).toBe("a     │ b                  ");
    expect(lines[2]?.body).toBe("short │ a_much_longer_value");
  });

  it("ignores GFM alignment markers (renders left-aligned) but accepts them as a valid separator", () => {
    const lines = parseAgentMarkdown(
      "| a | b |\n| :--- | ---: |\n| x | y |",
    );
    expect(lines).toHaveLength(3);
    expect(lines[0]?.bodyStyle).toBe("heading-3");
    expect(lines[2]?.body).toBe("x │ y");
  });

  // Alignment regression coverage. Pre-fix, formatTable measured cell
  // widths with .length (UTF-16 code units) and padded by .length, so
  // any cell whose visible width != code-point count produced rows
  // that drifted out of column with the header / separator. The
  // expectation here is that every emitted line of a table block has
  // the same on-screen width.
  it("aligns columns when cells contain non-ASCII (→ rightwards arrow)", () => {
    const lines = parseAgentMarkdown(
      "| a | b |\n|---|---|\n| client→server | x |\n| short | server→client |",
    );
    const widths = lines.map(visibleWidth);
    expect(new Set(widths).size).toBe(1);
  });

  it("aligns columns when cells contain **bold** and `code` markdown", () => {
    const lines = parseAgentMarkdown(
      "| a | b |\n|---|---|\n| **bold cell** | plain |\n| plain | `code cell` |",
    );
    const widths = lines.map(visibleWidth);
    expect(new Set(widths).size).toBe(1);
    // Bold body cell renders via applyInlineMarkup: bold on, full reset.
    expect(lines[2]?.body).toContain("\x1b[1mbold cell\x1b[0m");
    // Code body cell renders via applyInlineMarkup: bright cyan, reset.
    expect(lines[3]?.body).toContain("\x1b[96mcode cell\x1b[0m");
  });

  it("applies inline markup inside headings with level-specific restore closers", () => {
    // Every span closes with a full reset followed by the row's own style, so
    // the rest of the heading keeps bold + its colour. heading-2 swaps the
    // code opener to bright yellow (the default bright cyan would vanish into
    // the heading's own brightCyan); heading-3 has no colour of its own, so
    // its restore is just bold.
    const h1 = parseAgentMarkdown("# pre `cli/` post");
    expect(h1[0]?.bodyStyle).toBe("heading-1");
    expect(h1[0]?.body).toBe("pre \x1b[96mcli/\x1b[0m\x1b[1m\x1b[93m post");

    const h2 = parseAgentMarkdown("## **bold** mid");
    expect(h2[0]?.bodyStyle).toBe("heading-2");
    expect(h2[0]?.body).toBe("\x1b[1mbold\x1b[0m\x1b[1m\x1b[96m mid");

    const h3 = parseAgentMarkdown("### `x` y");
    expect(h3[0]?.bodyStyle).toBe("heading-3");
    expect(h3[0]?.body).toBe("\x1b[96mx\x1b[0m\x1b[1m y");
  });

  it("applies inline markup to header cells using heading-3 closers", () => {
    // heading-3 cells now route through the markup-interpreting writer
    // (term.bold without .noFormat), so applyInlineMarkup is run on the
    // header. heading-3 has no outer colour, so the closer resets and
    // re-bolds:
    // reset everything then re-bold for the rest of the header.
    const lines = parseAgentMarkdown(
      "| **bold header** | b |\n|---|---|\n| x | y |",
    );
    expect(lines[0]?.bodyStyle).toBe("heading-3");
    expect(lines[0]?.body).toContain("\x1b[1mbold header\x1b[0m\x1b[1m");
    expect(lines[0]?.body).not.toContain("**bold header**");
    const widths = lines.map(visibleWidth);
    expect(new Set(widths).size).toBe(1);
  });

  it("italicizes *foo* in prose", () => {
    const lines = parseAgentMarkdown("emphasis *matters* here");
    expect(lines[0]?.body).toContain("\x1b[4mmatters\x1b[0m");
  });

  it("does not italicize globs, pointers, or multiplication", () => {
    const cases = ["run ls src/*.ts", "int *p = &x", "area = w * h"];
    for (const src of cases) {
      const lines = parseAgentMarkdown(src);
      expect(lines[0]?.body, `case: ${src}`).not.toContain("\x1b[4m");
    }
  });

  it("italicizes _foo_ in prose and leaves snake_case alone", () => {
    const lines = parseAgentMarkdown("emphasis _matters_ here");
    expect(lines[0]?.body).toContain("\x1b[4mmatters\x1b[0m");
    const snake = parseAgentMarkdown("call foo_bar_baz now");
    expect(snake[0]?.body).toContain("foo_bar_baz");
    expect(snake[0]?.body).not.toContain("\x1b[4m");
    const multi = parseAgentMarkdown("spans _a b_ fine");
    expect(multi[0]?.body).toContain("\x1b[4ma b\x1b[0m");
  });

  it("styles a link nested inside bold and italic, keeping the sidecar", () => {
    const bold = parseAgentMarkdown("see **[docs](https://x.test/d)** now");
    expect(bold[0]?.body).toContain("docs");
    expect(bold[0]?.body).not.toContain("](");
    expect(bold[0]?.links?.map((l) => l.url)).toEqual(["https://x.test/d"]);
    const italic = parseAgentMarkdown("see *[docs](https://x.test/d)* now");
    expect(italic[0]?.links?.map((l) => l.url)).toEqual(["https://x.test/d"]);
    const offset = bold[0]!.links![0]!;
    const clean = bold[0]!.body.replace(/\x1b\[[0-9;]*m/g, "");
    expect(clean.slice(offset.start, offset.end)).toBe("docs");
  });

  it("honors backslash-escaped asterisks (\\*) to suppress italic", () => {
    const lines = parseAgentMarkdown("run ls \\*foo\\* to see them");
    expect(lines[0]?.body).toContain("*foo*");
    expect(lines[0]?.body).not.toContain("\\*");
    expect(lines[0]?.body).not.toContain("\x1b[4m");
  });

  it("honors backslash-escaped double asterisks (\\**) to suppress bold", () => {
    const lines = parseAgentMarkdown("literal \\**foo\\** here");
    expect(lines[0]?.body).toContain("**foo**");
    expect(lines[0]?.body).not.toContain("\\*");
    expect(lines[0]?.body).not.toContain("\x1b[1m");
  });

  it("keeps _italic_ spans atomic in table cells", () => {
    const lines = parseAgentMarkdown(
      "| a | b |\n|---|---|\n| _italic cell_ | plain |\n| plain | other |",
    );
    expect(lines[2]?.body).toContain("\x1b[4mitalic cell\x1b[0m");
    expect(lines[2]?.body).not.toContain("_italic cell_");
  });

  it("aligns columns when cells contain *italic* markers", () => {
    // applyInlineMarkup rewrites *…* to an underline span (
    // zero-width at render time), so the asterisks contribute nothing
    // to visible width and cellVisibleWidth strips them before the
    // column-width math.
    const lines = parseAgentMarkdown(
      "| a | b |\n|---|---|\n| *italic cell* | plain |\n| plain | other |",
    );
    const widths = lines.map(visibleWidth);
    expect(new Set(widths).size).toBe(1);
    expect(lines[2]?.body).toContain("\x1b[4mitalic cell\x1b[0m");
    expect(lines[2]?.body).not.toContain("*italic cell*");
  });

  it("aligns columns when cells contain wide glyphs (√ check mark)", () => {
    const lines = parseAgentMarkdown(
      "| feature | ok |\n|---|---|\n| basic | √ |\n| longer feature name | √ |",
    );
    const widths = lines.map(visibleWidth);
    expect(new Set(widths).size).toBe(1);
  });

  // Regression: the exact RFD audit table the agent emitted in
  // session hydra_session_w5CYtGbWRDnGOLVa (messageId
  // msg_e4d229630001llp4x7sqsGbWms, lines ~62-74 of the reconstructed
  // markdown), which surfaced the original alignment bug. Inlined
  // verbatim — do not "clean up" the unicode (→, em-dash) or the
  // *italic* markers; they're exactly what triggered the misalign
  // (and now that italic is a real inline style, the width math has
  // to account for the *…* pair being zero-width at render time).
  it("aligns the RFD audit table from hydra_session_w5CYtGbWRDnGOLVa", () => {
    const table = [
      "| RFD requirement | hydra-acp | Status |",
      "|---|---|---|",
      "| `POST /acp` with `application/json` for client→server | Not implemented | **Doesn't implement** (server WS-only — allowed) |",
      "| `GET /acp` SSE stream (connection-scoped) | Not implemented | **Doesn't implement** |",
      "| `GET /acp` SSE stream (session-scoped) | Not implemented | **Doesn't implement** |",
      "| `DELETE /acp` to terminate connection | Not implemented | **Doesn't implement** |",
      "| `Acp-Connection-Id` / `Acp-Session-Id` headers | Not implemented anywhere | **Doesn't implement** |",
      "| `Acp-Protocol-Version` header | Not implemented | **Doesn't implement** (RFD itself defers this to Phase 4) |",
      "| Cookie support for sticky sessions | Not implemented | **Doesn't implement** (RFD makes this a *client* MUST, not server) |",
      "| `initialize` returns 200+JSON over HTTP | N/A — hydra has no HTTP transport | **Doesn't implement** |",
      "| Other POSTs return 202 Accepted | N/A | **Doesn't implement** |",
      "| HTTP/2 required for Streamable HTTP | N/A; hydra serves WS over HTTP/1.1 upgrade, which is fine for the WS profile | **Doesn't implement** |",
      "| Batch JSON-RPC returns 501 | hydra doesn't have a batch path at all | **N/A** |",
    ].join("\n");
    const lines = parseAgentMarkdown(table);
    // header + separator + 11 body rows = 13.
    expect(lines).toHaveLength(13);
    expect(lines[0]?.bodyStyle).toBe("heading-3");
    expect(lines[1]?.bodyStyle).toBe("muted");
    for (let i = 2; i < lines.length; i++) {
      expect(lines[i]?.bodyStyle).toBe("agent");
    }
    const widths = lines.map(visibleWidth);
    expect(
      new Set(widths).size,
      `expected all rows equal width, got widths ${widths.join(",")}`,
    ).toBe(1);
  });

  // When maxWidth is omitted, formatTable keeps its old "natural width"
  // behavior — column widths come from the widest cell, no wrapping. A row
  // of `header + separator + body` should still be the count of source rows.
  it("leaves a narrow table unchanged when no maxWidth is given", () => {
    const lines = parseAgentMarkdown(
      "| a | b |\n|---|---|\n| short | a_much_longer_value |",
    );
    expect(lines).toHaveLength(3);
    expect(lines[2]?.body).toBe("short │ a_much_longer_value");
  });

  // The whole point of the new clamp: when maxWidth is too small for the
  // natural table, columns shrink and long cells split across multiple
  // physical rows — and the `│` separators stay aligned across every
  // physical row of a single source row.
  it("wraps wide table cells when maxWidth is set", () => {
    const table = [
      "| Op | Behavior |",
      "|---|---|",
      "| createBuffer | Validation error fires at the creation call, captured by the current error scope. |",
    ].join("\n");
    const lines = parseAgentMarkdown(table, { maxWidth: 40 });
    expect(lines[0]?.bodyStyle).toBe("heading-3");
    expect(lines[1]?.bodyStyle).toBe("muted");
    // Body has multiple physical rows for the single source row.
    const bodyLines = lines.slice(2);
    expect(bodyLines.length).toBeGreaterThan(1);
    for (const l of bodyLines) {
      expect(l.bodyStyle).toBe("agent");
    }
    // Every emitted line — header, separator, body — has the same visible
    // width (i.e. │ separators line up across the whole block).
    const widths = lines.map(visibleWidth);
    expect(
      new Set(widths).size,
      `expected all rows equal width, got widths ${widths.join(",")}`,
    ).toBe(1);
  });

  // Markup spans must stay intact across wrap — splitting a `**…**` mid-span
  // would emit "**Resource" on one line and "creation**" on another, neither
  // of which would render bold. The tokenizer keeps the span as a single
  // word so the wrap respects that boundary.
  it("keeps **bold** spans atomic across wrap", () => {
    const table = [
      "| Kind | Note |",
      "|---|---|",
      "| **Resource creation** | does X and Y |",
    ].join("\n");
    const lines = parseAgentMarkdown(table, { maxWidth: 28 });
    // Find the line that holds the bold span; it should carry the converted
    // a single styled span, not a half-broken `**Resource` literal.
    const boldLine = lines.find((l) => l.body.includes("Resource creation"));
    expect(boldLine?.body).toContain("\x1b[1mResource creation\x1b[0m");
    expect(boldLine?.body).not.toContain("**Resource");
    expect(boldLine?.body).not.toContain("creation**");
  });

  // Regression: the 3-column table from session hydra_session_qVcKQN67lY6fuNXk
  // — natural column widths summed to ~350 chars, far over a typical 120-col
  // terminal. Without clamp, the screen-layer wrap chops each row mid-content
  // and the divider drifts onto its own line. With clamp, each physical row
  // is exactly maxWidth chars wide (including the prefix) and `│` aligns.
  it("renders the qVcKQN67lY6fuNXk validation-rules table cleanly at width 120", () => {
    const table = [
      "| Operation kind | Per-spec behavior | What the bridge should do |",
      "|---|---|---|",
      "| **Resource creation** (`createBuffer`, `createBindGroup`, `createPipeline`, …) | Validation error fires at the creation call, captured by the current error scope. | Raise on device at creation. (`sendUncaught(target)` does this.) |",
      "| **Encoder operations** (`setVertexBuffer`, `clearBuffer`, `drawIndirect`, …) | NO validation error fires at encode time. Errors accumulate on the encoder. ONE error eventually surfaces at `finish()` (for encode-time sync errors) or `submit()` (for resource-state errors like destroyed). | Use `setFirstError` on the encoder. Never call `device->raiseError` from an encoder lambda. Never produce a `Throwable` error that would route there. |",
      "| **Queue operations** (`writeBuffer`, `writeTexture`, `submit`) | Validation error fires at the call. | Raise on device. |",
    ].join("\n");
    const lines = parseAgentMarkdown(table, { maxWidth: 120 });
    const widths = lines.map(visibleWidth);
    // Every emitted row is the same visible width — the screen layer's
    // mid-row wrap (which produced the broken layout the user reported)
    // never fires because every row already fits inside maxWidth.
    expect(
      new Set(widths).size,
      `expected all rows equal width, got widths ${widths.join(",")}`,
    ).toBe(1);
    expect(widths[0]).toBeLessThanOrEqual(120);
    // Header (1) + separator (1) + 3 body rows that each wrapped to
    // multiple physical rows.
    expect(lines.length).toBeGreaterThan(5);
    expect(lines[0]?.bodyStyle).toBe("heading-3");
    expect(lines[1]?.bodyStyle).toBe("muted");
  });
});

describe("formatEvent — user-text with attachments", () => {
  it("appends one named line per attachment after the text body", () => {
    const lines = formatEvent({
      kind: "user-text",
      text: "look at this",
      attachments: [
        { mimeType: "image/png", data: "AAAA", name: "a.png", sizeBytes: 3 },
        { mimeType: "image/jpeg", data: "BBBB", name: "b.jpg", sizeBytes: 5 },
      ],
    });
    expect(lines).toHaveLength(3);
    expect(lines[0]?.body).toBe("look at this");
    expect(lines[1]?.body).toBe("[img] a.png");
    expect(lines[2]?.body).toBe("[img] b.jpg");
  });

  it("emits the text body unchanged when there are no attachments", () => {
    const lines = formatEvent({ kind: "user-text", text: "plain" });
    expect(lines).toHaveLength(1);
    expect(lines[0]?.body).toBe("plain");
  });

  it("heads an agent-initiated turn, naming the task that woke it", () => {
    expect(
      formatEvent({
        kind: "turn-started",
        unsolicited: true,
        cause: "gibbon rebuild",
      })[0]?.body,
    ).toBe("agent resumed · gibbon rebuild");
    expect(
      formatEvent({ kind: "turn-started", unsolicited: true })[0]?.body,
    ).toBe("agent resumed");
    // Not ours to head, and the close is a boundary with nothing to draw.
    expect(formatEvent({ kind: "turn-started", unsolicited: false })).toEqual([]);
    expect(formatEvent({ kind: "turn-ended", unsolicited: true })).toEqual([]);
  });
});

describe("formatToolLine", () => {
  it("returns a single line for a non-failed tool", () => {
    const lines = formatToolLine({
      initialTitle: "Terminal",
      latestTitle: "ls -la",
      status: "completed",
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]?.body).toBe("Terminal · ls -la");
  });

  it("appends the detail hint after the verb (bash command / file path)", () => {
    expect(
      formatToolLine({
        initialTitle: "bash",
        latestTitle: "bash",
        detail: "grep -n foo src/x.ts",
        status: "completed",
      })[0]?.body,
    ).toBe("bash · grep -n foo src/x.ts");
    expect(
      formatToolLine({
        initialTitle: "edit",
        latestTitle: "edit",
        detail: "src/tui/format.ts",
        status: "completed",
      })[0]?.body,
    ).toBe("edit · src/tui/format.ts");
  });

  it("appends the result summary after the detail, before the duration", () => {
    const body = formatToolLine(
      {
        initialTitle: "grep",
        latestTitle: "grep",
        resultSummary: "1113 matches, truncated",
        status: "completed",
        startedAt: 1_000,
        endedAt: 3_000,
      },
      3_000,
    )[0]?.body;
    expect(body).toBe("grep · 1113 matches, truncated · 2s");
  });

  it("keeps the path link intact when a result summary is appended", () => {
    const line = formatToolLine({
      initialTitle: "Read",
      latestTitle: "Read",
      detail: "/repo/src/alpha.ts",
      detailFull: "/repo/src/alpha.ts",
      resultSummary: "1 match",
      status: "completed",
    })[0];
    const link = line?.links?.[0];
    expect((line?.body ?? "").slice(link!.start, link!.end)).toBe(
      "/repo/src/alpha.ts",
    );
  });

  it("links the path when the title already carries it (Read/Edit shape)", () => {
    // This is the common filesystem-tool shape: the adapter normalized the
    // title to the full path, so the detail append is skipped as a
    // duplicate. Previously that left the row with no link at all.
    const line = formatToolLine({
      initialTitle: "Read",
      latestTitle: "/repo/src/alpha.ts",
      detail: "/repo/src/alpha.ts",
      detailFull: "/repo/src/alpha.ts",
      locations: [{ path: "/repo/src/alpha.ts" }],
      status: "completed",
    })[0];
    const link = line?.links?.[0];
    expect(link?.url).toBe("/repo/src/alpha.ts");
    expect((line?.body ?? "").slice(link!.start, link!.end)).toBe(
      "/repo/src/alpha.ts",
    );
  });

  it("carries the line number in the fragment when locations report one", () => {
    const line = formatToolLine({
      initialTitle: "Edit",
      latestTitle: "/repo/src/beta.ts",
      locations: [{ path: "/repo/src/beta.ts", line: 42 }],
      status: "completed",
    })[0];
    expect(line?.links?.[0]?.url).toBe("/repo/src/beta.ts#L42");
  });

  it("links a head-clipped path span back to the full path", () => {
    const line = formatToolLine({
      initialTitle: "Read",
      latestTitle: "Read",
      detail: "…/src/alpha.ts",
      detailFull: "/very/long/repo/src/alpha.ts",
      locations: [{ path: "/very/long/repo/src/alpha.ts" }],
      status: "completed",
    })[0];
    const link = line?.links?.[0];
    // Span covers the clipped display form; the URL is the real path.
    expect(link?.url).toBe("/very/long/repo/src/alpha.ts");
    expect((line?.body ?? "").slice(link!.start, link!.end)).toBe(
      "…/src/alpha.ts",
    );
  });

  it("does not link a directory that is only a PREFIX of the displayed path", () => {
    // Real shape from a bash tool: the reported location is the working
    // directory, while the row displays a longer command containing it.
    // indexOf used to match the prefix, underlining ~/…/main and leaving
    // /src/platform/… bare.
    const line = formatToolLine({
      initialTitle: "bash",
      latestTitle: "bash",
      detail: "cd ~/netflix/git/nrdp/nrdp/main/src/platform/gibbon/tsbridge/src/wasm &",
      locations: [{ path: "~/netflix/git/nrdp/nrdp/main" }],
      status: "completed",
    })[0];
    expect(line?.links ?? []).toEqual([]);
  });

  it("still links a path that ends the title (no trailing path chars)", () => {
    const line = formatToolLine({
      initialTitle: "Read",
      latestTitle: "Read",
      detail: "/repo/src/alpha.ts",
      locations: [{ path: "/repo/src/alpha.ts" }],
      status: "completed",
    })[0];
    const link = line?.links?.[0];
    expect((line?.body ?? "").slice(link!.start, link!.end)).toBe(
      "/repo/src/alpha.ts",
    );
  });

  it("does not link a bash command that merely looks wordy", () => {
    const line = formatToolLine({
      initialTitle: "bash",
      latestTitle: "bash",
      detail: "grep -n foo src/x.ts",
      status: "completed",
    })[0];
    // No locations[] and no detailFull => nothing to link.
    expect(line?.links).toBeUndefined();
  });

  it("excludes the duration suffix from the link span", () => {
    const line = formatToolLine(
      {
        initialTitle: "Read",
        latestTitle: "/repo/src/alpha.ts",
        locations: [{ path: "/repo/src/alpha.ts" }],
        status: "completed",
        startedAt: 0,
        endedAt: 1500,
      },
      1500,
    )[0];
    const link = line?.links?.[0];
    const body = line?.body ?? "";
    expect(body).toContain("·");
    expect(body.slice(link!.start, link!.end)).toBe("/repo/src/alpha.ts");
    expect(body.slice(link!.end)).not.toContain("/repo");
  });

  it("strips a leading copy of the title from the detail before appending", () => {
    expect(
      formatToolLine({
        initialTitle: "Read",
        latestTitle: "Read",
        detail: "Read /foo/bar.ts",
        status: "completed",
      })[0]?.body,
    ).toBe("Read · /foo/bar.ts");
  });

  it("doesn't duplicate the detail when the title already contains it", () => {
    expect(
      formatToolLine({
        initialTitle: "src/x.ts",
        latestTitle: "src/x.ts",
        detail: "src/x.ts",
        status: "completed",
      })[0]?.body,
    ).toBe("src/x.ts");
  });

  it("appends an indented error line when status=failed and errorText present", () => {
    const lines = formatToolLine({
      initialTitle: "task",
      latestTitle: "task",
      status: "failed",
      errorText: "Tool execution aborted",
    });
    expect(lines).toHaveLength(2);
    expect(lines[0]?.body).toBe("task");
    expect(lines[0]?.bodyStyle).toBe("tool-status-fail");
    expect(lines[1]?.body).toBe("Tool execution aborted");
    expect(lines[1]?.bodyStyle).toBe("tool-status-fail");
    expect(lines[1]?.prefix).toBe("     ");
  });

  it("returns one line when status=failed but errorText is missing", () => {
    const lines = formatToolLine({
      initialTitle: "task",
      latestTitle: "task",
      status: "failed",
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]?.body).toBe("task");
  });

  it("does not emit an error line when status is not failed even with errorText set", () => {
    const lines = formatToolLine({
      initialTitle: "task",
      latestTitle: "task",
      status: "completed",
      errorText: "stale text",
    });
    expect(lines).toHaveLength(1);
  });

  it("collapses multi-line errorText to a single line", () => {
    const lines = formatToolLine({
      initialTitle: "task",
      latestTitle: "task",
      status: "failed",
      errorText: "line one\nline two\tline three",
    });
    expect(lines).toHaveLength(2);
    expect(lines[1]?.body).toBe("line one line two line three");
  });

  it("omits a duration when startedAt is unset", () => {
    const lines = formatToolLine(
      { initialTitle: "Terminal", latestTitle: "ls", status: "running" },
      10_000,
    );
    expect(lines[0]?.body).toBe("Terminal · ls");
  });

  it("appends a live duration for a running tool using `now`", () => {
    const lines = formatToolLine(
      {
        initialTitle: "Terminal",
        latestTitle: "ls",
        status: "running",
        startedAt: 1_000,
      },
      6_000,
    );
    expect(lines[0]?.body).toBe("Terminal · ls · 5s");
    expect(lines[0]?.bodyStyle).toBe("tool-status-running");
  });

  it("freezes the duration at endedAt for a completed tool", () => {
    const lines = formatToolLine(
      {
        initialTitle: "Terminal",
        latestTitle: "ls",
        status: "completed",
        startedAt: 1_000,
        endedAt: 4_000,
      },
      999_999,
    );
    expect(lines[0]?.body).toBe("Terminal · ls · 3s");
  });

});

describe("isTerminalToolStatus", () => {
  it("treats completed/failed/etc. as terminal", () => {
    for (const s of [
      "completed",
      "succeeded",
      "ok",
      "failed",
      "error",
      "rejected",
      "cancelled",
    ]) {
      expect(isTerminalToolStatus(s)).toBe(true);
    }
  });

  it("treats in-flight / queued statuses as non-terminal", () => {
    for (const s of ["pending", "in_progress", "running", "updated", "weird"]) {
      expect(isTerminalToolStatus(s)).toBe(false);
    }
  });
});

describe("formatElapsed", () => {
  it("formats seconds, minutes, and hours", () => {
    expect(formatElapsed(5_000)).toBe("5s");
    expect(formatElapsed(65_000)).toBe("1m 5s");
    expect(formatElapsed(120_000)).toBe("2m");
    expect(formatElapsed(3_600_000)).toBe("1h");
    expect(formatElapsed(3_900_000)).toBe("1h 5m");
  });
});


describe("formatEditDiffBlock", () => {
  it("in 'edit' mode emits just the muted path header", () => {
    const lines = formatEditDiffBlock(
      { path: "/repo/src/foo.ts", oldText: "x", newText: "y" },
      "edit",
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]?.body).toBe("▸ Edited /repo/src/foo.ts (+1 -1)");
    expect(lines[0]?.bodyStyle).toBe("muted");
  });

  it("in 'diff' mode emits the header followed by a highlighted diff body", () => {
    const lines = formatEditDiffBlock(
      {
        path: "/repo/src/foo.ts",
        oldText: "old line\n",
        newText: "new line\n",
      },
      "diff",
    );
    // leading blank separator + 1 path header + 2 diff lines (1 removed, 1 added)
    expect(lines).toHaveLength(4);
    expect(lines[0]?.body).toBe("");
    expect(lines[1]?.body).toBe("▾ Edited /repo/src/foo.ts (+1 -1)");
    expect(lines[1]).toMatchObject({
      bodyStyle: "muted",
    });
    expect(lines[2]?.bodyStyle).toBe("code");
    expect(lines[2]?.ansi).toBe(true);
    expect(lines[3]?.bodyStyle).toBe("code");
    expect(lines[3]?.ansi).toBe(true);
  });

  it("omits the header when path is absent", () => {
    const lines = formatEditDiffBlock(
      { oldText: "a\n", newText: "b\n" },
      "diff",
    );
    // leading blank separator + 2 diff lines
    expect(lines).toHaveLength(3);
    expect(lines[0]?.body).toBe("");
    expect(lines[1]?.bodyStyle).toBe("code");
  });

  it("returns no lines when 'diff' mode has nothing to show", () => {
    expect(
      formatEditDiffBlock({ oldText: "", newText: "" }, "diff"),
    ).toEqual([]);
  });

  it("shows a size hint (not counts) for a deferred (references) diff in edit mode", () => {
    const lines = formatEditDiffBlock(
      {
        path: "/repo/foo.ts",
        oldText: "",
        newText: "",
        oldRef: { hash: "a".repeat(64), bytes: 6000 },
        newRef: { hash: "b".repeat(64), bytes: 6500 },
      },
      "edit",
    );
    expect(lines).toHaveLength(1);
    // ~12 KB total, rendered as an approximate size rather than +N/-M.
    expect(lines[0]?.body).toBe("▸ Edited /repo/foo.ts (~12 KB)");
  });

  it("shows a fetching placeholder for a deferred diff expanded to 'diff'", () => {
    const lines = formatEditDiffBlock(
      {
        path: "/repo/foo.ts",
        oldText: "",
        newText: "",
        newRef: { hash: "c".repeat(64), bytes: 2048 },
      },
      "diff",
    );
    const bodies = lines.map((l) => l.body);
    expect(bodies).toContain("▾ Edited /repo/foo.ts (~2 KB)");
    expect(bodies).toContain("… fetching diff…");
  });

  it("renders a failure line for a deferred diff whose fetch failed", () => {
    const lines = formatEditDiffBlock(
      {
        path: "/repo/foo.ts",
        oldText: "",
        newText: "",
        newRef: { hash: "c".repeat(64), bytes: 2048 },
      },
      "diff",
      { deferredStatus: "error" },
    );
    const err = lines.find((l) => l.body === "▲ failed to load diff");
    expect(err).toBeDefined();
    expect(err?.bodyStyle).toBe("tool-status-fail");
    expect(lines.map((l) => l.body)).toContain(
      "▾ Edited /repo/foo.ts (~2 KB)",
    );
  });

  it.skipIf(process.platform === "win32")("contracts a home-prefixed path to ~ in the header", () => {
    const home = homedir();
    const lines = formatEditDiffBlock(
      { path: `${home}/dev/proj/foo.ts`, oldText: "x", newText: "y" },
      "edit",
    );
    expect(lines[0]?.body).toBe("▸ Edited ~/dev/proj/foo.ts (+1 -1)");
  });

  it("summarizes added-only and removed-only edits", () => {
    const added = formatEditDiffBlock(
      { path: "/repo/a.ts", oldText: "", newText: "l1\nl2\nl3\n" },
      "edit",
    );
    expect(added[0]?.body).toBe("▸ Edited /repo/a.ts (+3)");
    const removed = formatEditDiffBlock(
      { path: "/repo/b.ts", oldText: "l1\nl2\n", newText: "" },
      "edit",
    );
    expect(removed[0]?.body).toBe("▸ Edited /repo/b.ts (-2)");
  });

  it("omits the summary when nothing changed", () => {
    const lines = formatEditDiffBlock(
      { path: "/repo/c.ts", oldText: "same\n", newText: "same\n" },
      "edit",
    );
    expect(lines[0]?.body).toBe("▸ Edited /repo/c.ts");
  });
});

describe("buildUnifiedDiff", () => {
  it("renders inserts and deletes around an unchanged context line", () => {
    const out = buildUnifiedDiff({
      oldText: "a\nb\nc\n",
      newText: "a\nB\nc\n",
    });
    expect(out).toBe("  a\n- b\n+ B\n  c");
  });

  it("treats a full-file write (empty oldText) as all-inserts", () => {
    const out = buildUnifiedDiff({
      oldText: "",
      newText: "one\ntwo\n",
    });
    expect(out).toBe("+ one\n+ two");
  });

  it("truncates very large diffs with a … N more footer", () => {
    const newLines = Array.from({ length: 100 }, (_, i) => `line ${i}`);
    const out = buildUnifiedDiff({
      oldText: "",
      newText: newLines.join("\n"),
    });
    const rendered = out.split("\n");
    expect(rendered.length).toBe(40);
    expect(rendered[rendered.length - 1]).toMatch(/^… \d+ more lines$/);
  });

  it("hunks a full-file diff to contextLines around each change", () => {
    // 1-line change in a 30-line file: with 3 lines of context the body is
    // a small hunk, not the whole file.
    const file = (changed: boolean): string =>
      Array.from({ length: 30 }, (_, i) =>
        i === 15 && changed ? "changed" : `line ${i}`,
      ).join("\n");
    const out = buildUnifiedDiff(
      { oldText: file(false), newText: file(true) },
      { maxLines: Infinity, contextLines: 3 },
    );
    const rows = out.split("\n");
    // gap + 3 ctx + (- +) + 3 ctx + gap = 10 rows.
    expect(rows).toEqual([
      "  … 12 unchanged lines",
      "  line 12",
      "  line 13",
      "  line 14",
      "- line 15",
      "+ changed",
      "  line 16",
      "  line 17",
      "  line 18",
      "  … 11 unchanged lines",
    ]);
  });

  it("renders every context line when contextLines is Infinity (CLI path)", () => {
    const file = (changed: boolean): string =>
      Array.from({ length: 10 }, (_, i) =>
        i === 5 && changed ? "changed" : `line ${i}`,
      ).join("\n");
    const out = buildUnifiedDiff(
      { oldText: file(false), newText: file(true) },
      { maxLines: Infinity, contextLines: Infinity },
    );
    // 9 unchanged context lines + 1 removed + 1 added, no gap markers.
    expect(out.split("\n")).toHaveLength(11);
    expect(out).not.toContain("…");
  });

  it("returns an empty body for a no-op edit when hunking", () => {
    expect(
      buildUnifiedDiff(
        { oldText: "a\nb\nc\n", newText: "a\nb\nc\n" },
        { contextLines: 3 },
      ),
    ).toBe("");
  });
});

describe("parseAgentMarkdown — bullet hanging indent", () => {
  it("sets hangingIndent=2 on a top-level bullet so wrapped lines align under the item text", () => {
    const lines = parseAgentMarkdown("- first bullet body");
    const bullet = lines.find((l) => l.body.includes("• first bullet body"));
    expect(bullet?.hangingIndent).toBe(2);
  });

  it("scales hangingIndent for nested bullets by the leading indent width", () => {
    const lines = parseAgentMarkdown("- outer\n  - nested bullet");
    const bullet = lines.find((l) => l.body.includes("• nested bullet"));
    expect(bullet?.hangingIndent).toBe(4);
  });

  it("sets hangingIndent to num+2 on ordered list items", () => {
    const lines = parseAgentMarkdown("1. one\n10. ten");
    const one = lines.find((l) => l.body.includes("1. one"));
    const ten = lines.find((l) => l.body.includes("10. ten"));
    expect(one?.hangingIndent).toBe(3);
    expect(ten?.hangingIndent).toBe(4);
  });

  it("does not set hangingIndent on plain prose lines", () => {
    const lines = parseAgentMarkdown("just some prose text here");
    expect(lines[0]?.hangingIndent).toBeUndefined();
  });
});

describe("formatExitPlanMode", () => {
  it("renders a Plan header followed by parsed markdown body", () => {
    const lines = formatExitPlanMode({
      plan: "## Step 1\n- do thing\n- do other",
    });
    expect(lines[0]).toMatchObject({ body: "Plan", bodyStyle: "plan" });
    expect(lines[1]).toMatchObject({ body: "Step 1", bodyStyle: "heading-2" });
    expect(lines[2]?.body).toContain("• do thing");
    expect(lines[3]?.body).toContain("• do other");
  });

  it("appends an awaiting-approval footer when status is pending", () => {
    const lines = formatExitPlanMode({ plan: "body", status: "pending" });
    expect(lines.at(-1)).toMatchObject({
      body: "awaiting approval…",
      bodyStyle: "status-idle",
    });
  });

  it("appends √ Approved on completed status", () => {
    const lines = formatExitPlanMode({ plan: "body", status: "completed" });
    expect(lines.at(-1)).toMatchObject({
      body: "√ Approved",
      bodyStyle: "tool-status-ok",
    });
  });

  it("appends × Rejected on rejected status", () => {
    const lines = formatExitPlanMode({ plan: "body", status: "rejected" });
    expect(lines.at(-1)).toMatchObject({
      body: "× Rejected",
      bodyStyle: "tool-status-fail",
    });
  });

  it("omits the footer when status is unset", () => {
    const lines = formatExitPlanMode({ plan: "body" });
    expect(lines.some((l) => l.body === "awaiting approval…")).toBe(false);
    expect(lines.some((l) => l.body.startsWith("√") || l.body.startsWith("×")))
      .toBe(false);
  });
});

describe("pickPlanWindow", () => {
  function entries(statuses: string[]): PlanEntry[] {
    return statuses.map((status, i) => ({ content: `step ${i}`, status }));
  }

  it("returns the full range when there are fewer than the limit", () => {
    const e = entries(["completed", "in_progress", "pending"]);
    expect(pickPlanWindow(e, 5)).toEqual({ start: 0, end: 3 });
  });

  it("returns the full range when exactly at the limit", () => {
    const e = entries(["completed", "pending", "pending", "pending", "pending"]);
    expect(pickPlanWindow(e, 5)).toEqual({ start: 0, end: 5 });
  });

  it("anchors on the in_progress entry with two slots above when possible", () => {
    const e = entries([
      "completed", "completed", "completed", "in_progress",
      "pending", "pending", "pending", "pending", "pending", "pending",
    ]);
    expect(pickPlanWindow(e, 5)).toEqual({ start: 1, end: 6 });
  });

  it("falls back to first pending when nothing is in_progress", () => {
    const e = entries([
      "completed", "completed", "pending",
      "pending", "pending", "pending", "pending",
    ]);
    expect(pickPlanWindow(e, 5)).toEqual({ start: 0, end: 5 });
  });

  it("anchors at the head when no completed entries exist yet", () => {
    const e = entries([
      "in_progress", "pending", "pending", "pending", "pending", "pending",
      "pending",
    ]);
    expect(pickPlanWindow(e, 5)).toEqual({ start: 0, end: 5 });
  });

  it("slides the window left when the anchor sits near the end of the list", () => {
    const e = entries([
      "completed", "completed", "completed", "completed",
      "completed", "completed", "completed", "in_progress", "pending", "pending",
    ]);
    expect(pickPlanWindow(e, 5)).toEqual({ start: 5, end: 10 });
  });

  it("anchors on the last entry when every entry is completed", () => {
    const e = entries([
      "completed", "completed", "completed", "completed", "completed",
      "completed", "completed", "completed",
    ]);
    expect(pickPlanWindow(e, 5)).toEqual({ start: 3, end: 8 });
  });

  it("returns the full range when limit is 0 (unlimited)", () => {
    const e = entries([
      "completed", "completed", "in_progress",
      "pending", "pending", "pending", "pending", "pending",
    ]);
    expect(pickPlanWindow(e, 0)).toEqual({ start: 0, end: 8 });
  });
});

describe("formatEvent plan windowing", () => {
  function planEvent(
    statuses: string[],
    opts: { stopped?: boolean; amended?: boolean } = {},
  ) {
    return {
      kind: "plan" as const,
      entries: statuses.map((status, i) => ({
        content: `step ${i}`,
        status,
      })),
      ...(opts.stopped !== undefined ? { stopped: opts.stopped } : {}),
      ...(opts.amended !== undefined ? { amended: opts.amended } : {}),
    };
  }

  it("omits the summary suffix when the plan fits in the visible window", () => {
    const lines = formatEvent(
      planEvent(["completed", "in_progress", "pending"]),
    );
    expect(lines[0]).toMatchObject({ body: "Plan" });
    expect(lines).toHaveLength(4);
  });

  it("appends a `X done · Y left` summary when truncating", () => {
    const lines = formatEvent(
      planEvent([
        "completed", "completed", "completed",
        "in_progress",
        "pending", "pending", "pending", "pending", "pending", "pending",
      ]),
    );
    expect(lines[0]?.body).toBe("Plan · 3 done · 7 left");
  });

  it("renders only the windowed entries when truncating", () => {
    const lines = formatEvent(
      planEvent([
        "completed", "completed", "completed",
        "in_progress",
        "pending", "pending", "pending", "pending", "pending", "pending",
      ]),
    );
    // 1 header + 5 entries = 6 lines
    expect(lines).toHaveLength(6);
    const entryBodies = lines.slice(1).map((l) => l.body);
    expect(entryBodies).toEqual([
      "[x] step 1",
      "[x] step 2",
      "[~] step 3",
      "[ ] step 4",
      "[ ] step 5",
    ]);
  });

  it("includes the last completed entry as context above the in_progress anchor", () => {
    const lines = formatEvent(
      planEvent([
        "completed", "completed", "completed", "completed", "completed",
        "completed",
        "in_progress",
        "pending", "pending", "pending",
      ]),
    );
    expect(lines[0]?.body).toBe("Plan · 6 done · 4 left");
    const bodies = lines.slice(1).map((l) => l.body);
    expect(bodies[0]).toBe("[x] step 4");
    expect(bodies[1]).toBe("[x] step 5");
    expect(bodies[2]).toBe("[~] step 6");
  });

  it("counts all done when the plan is fully completed and truncates", () => {
    const lines = formatEvent(
      planEvent([
        "completed", "completed", "completed", "completed",
        "completed", "completed", "completed", "completed",
      ]),
    );
    expect(lines[0]?.body).toBe("Plan · 8 done");
    expect(lines[0]?.bodyStyle).toBe("plan-done");
    expect(lines).toHaveLength(6);
  });

  it("renders every entry and skips the summary when maxPlanItems is 0", () => {
    const lines = formatEvent(
      planEvent([
        "completed", "completed", "completed",
        "in_progress",
        "pending", "pending", "pending", "pending", "pending", "pending",
      ]),
      { maxPlanItems: 0 },
    );
    expect(lines[0]?.body).toBe("Plan");
    expect(lines).toHaveLength(11);
  });

  it("respects an explicit maxPlanItems override", () => {
    const lines = formatEvent(
      planEvent([
        "completed", "in_progress", "pending", "pending", "pending",
        "pending", "pending",
      ]),
      { maxPlanItems: 3 },
    );
    expect(lines[0]?.body).toBe("Plan · 1 done · 6 left");
    expect(lines).toHaveLength(4);
  });

  it("strips a leading N/M progress prefix from each entry's content", () => {
    const lines = formatEvent({
      kind: "plan" as const,
      entries: [
        { content: "1/3 First step", status: "completed" },
        { content: "2/3 Second step", status: "in_progress" },
        { content: "3/3 Third step", status: "pending" },
      ],
    });
    const bodies = lines.slice(1).map((l) => l.body);
    expect(bodies).toEqual([
      "[x] First step",
      "[~] Second step",
      "[ ] Third step",
    ]);
  });

  it("strips a trailing parenthesised (N/M) progress suffix", () => {
    const lines = formatEvent({
      kind: "plan" as const,
      entries: [
        { content: "First step (1/3)", status: "completed" },
        { content: "Second step (2/3)", status: "in_progress" },
        { content: "Third step (3/3)", status: "pending" },
      ],
    });
    const bodies = lines.slice(1).map((l) => l.body);
    expect(bodies).toEqual([
      "[x] First step",
      "[~] Second step",
      "[ ] Third step",
    ]);
  });

  it("strips a trailing bare N/M progress suffix", () => {
    const lines = formatEvent({
      kind: "plan" as const,
      entries: [{ content: "Read config 1/5", status: "completed" }],
    });
    expect(lines[1]?.body).toBe("[x] Read config");
  });

  it("leaves fractions inside an entry intact", () => {
    const lines = formatEvent({
      kind: "plan" as const,
      entries: [
        { content: "Reduce 1/5 of records before sweep", status: "pending" },
      ],
    });
    expect(lines[1]?.body).toBe(
      "[ ] Reduce 1/5 of records before sweep",
    );
  });

  it("preserves the stopped header style when truncating", () => {
    const lines = formatEvent(
      planEvent(
        [
          "completed", "completed",
          "in_progress",
          "pending", "pending", "pending", "pending",
        ],
        { stopped: true },
      ),
    );
    expect(lines[0]?.bodyStyle).toBe("tool-status-fail");
    expect(lines[0]?.body).toBe("Plan · 2 done · 5 left");
  });
});

describe("truncateResultText", () => {
  it("returns text unchanged when under both limits", () => {
    const result = truncateResultText("line one\nline two\nline three");
    expect(result.truncated).toBe(false);
    expect(result.text).toBe("line one\nline two\nline three");
  });

  it("truncates at 4096 characters even with few lines", () => {
    const longLine = "x".repeat(5000);
    const result = truncateResultText(longLine);
    expect(result.truncated).toBe(true);
    expect(result.text.length).toBe(4096);
  });

  it("truncates at 40 lines even with few characters", () => {
    const lines = Array.from({ length: 50 }, (_, i) => `line ${i}`);
    const text = lines.join("\n");
    const result = truncateResultText(text);
    expect(result.truncated).toBe(true);
    const resultLines = result.text.split("\n");
    expect(resultLines.length).toBe(40);
  });

  it("character cap fires first when text is long but few lines", () => {
    const oneLine = "a".repeat(5000);
    const result = truncateResultText(oneLine);
    expect(result.truncated).toBe(true);
    expect(result.text.length).toBe(4096);
    expect(result.text.split("\n").length).toBe(1);
  });

  it("line cap fires first when many short lines stay under char limit", () => {
    const lines = Array.from({ length: 50 }, () => "x");
    const text = lines.join("\n");
    expect(text.length).toBeLessThan(4096);
    const result = truncateResultText(text);
    expect(result.truncated).toBe(true);
    expect(result.text.split("\n").length).toBe(40);
  });

  it("simulates two successive updates: second replaces first", () => {
    // First update — small result, not truncated.
    const state1 = { text: "first result", truncated: false };
    const r1 = truncateResultText(state1.text);
    expect(r1.truncated).toBe(false);
    expect(r1.text).toBe("first result");

    // Second update — larger result, replaces first.
    const state2 = { text: "second result", truncated: false };
    const r2 = truncateResultText(state2.text);
    expect(r2.truncated).toBe(false);
    expect(r2.text).toBe("second result");
  });

  it("flips truncated to true when second update exceeds limits", () => {
    // First update: small, not truncated.
    const r1 = truncateResultText("small");
    expect(r1.truncated).toBe(false);

    // Second update: large, triggers truncation.
    const bigText = "line\n".repeat(50);
    const r2 = truncateResultText(bigText);
    expect(r2.truncated).toBe(true);
  });
});

describe("renderToolDetail", () => {
  it("returns empty array when editDiff is set", () => {
    const lines = renderToolDetail({
      initialTitle: "edit",
      latestTitle: "edit",
      status: "completed",
      editDiff: { path: "/foo/bar.ts", oldText: "x", newText: "y" },
    });
    expect(lines).toHaveLength(0);
  });

  it("returns empty array when no body content is available", () => {
    const lines = renderToolDetail({
      initialTitle: "Terminal",
      latestTitle: "ls",
      status: "completed",
    });
    expect(lines).toHaveLength(0);
  });

  it("emits a dim detail line when detail is set", () => {
    const lines = renderToolDetail({
      initialTitle: "bash",
      latestTitle: "bash",
      status: "completed",
      detail: "grep -n foo src/x.ts",
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      prefix: "     ",
      body: "grep -n foo src/x.ts",
      bodyStyle: "tool-output",
    });
  });

  it("emits an error line when status is failed and errorText is set", () => {
    const lines = renderToolDetail({
      initialTitle: "task",
      latestTitle: "task",
      status: "failed",
      errorText: "Tool execution aborted",
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      prefix: "     ",
      body: "Tool execution aborted",
      bodyStyle: "tool-status-fail",
    });
  });

  it("does not emit error line when status is not failed", () => {
    const lines = renderToolDetail({
      initialTitle: "task",
      latestTitle: "task",
      status: "completed",
      errorText: "stale text",
    });
    expect(lines).toHaveLength(0);
  });

  it("emits resultText lines split by newline in dim style", () => {
    const lines = renderToolDetail({
      initialTitle: "Terminal",
      latestTitle: "ls",
      status: "completed",
      resultText: "line one\nline two\nline three",
    });
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(line.prefix).toBe("     ");
      expect(line.bodyStyle).toBe("tool-output");
    }
    expect(lines[0]?.body).toBe("line one");
    expect(lines[1]?.body).toBe("line two");
    expect(lines[2]?.body).toBe("line three");
  });

  it("appends truncated trailer when resultTruncated is true", () => {
    const lines = renderToolDetail({
      initialTitle: "Terminal",
      latestTitle: "ls",
      status: "completed",
      resultText: "content",
      resultTruncated: true,
    });
    expect(lines).toHaveLength(2);
    expect(lines[1]?.body).toBe("\u2026 (truncated)");
    expect(lines[1]?.bodyStyle).toBe("muted");
  });

  it("includes detail + errorText when both present and failed", () => {
    const lines = renderToolDetail({
      initialTitle: "bash",
      latestTitle: "bash",
      status: "failed",
      detail: "cat /nonexistent",
      errorText: "No such file",
    });
    expect(lines).toHaveLength(2);
    expect(lines[0]?.bodyStyle).toBe("tool-output");
    expect(lines[1]?.bodyStyle).toBe("tool-status-fail");
  });

  it("includes detail + resultText when both present and completed", () => {
    const lines = renderToolDetail({
      initialTitle: "Terminal",
      latestTitle: "ls",
      status: "completed",
      detail: "ls -la /tmp",
      resultText: "total 0\ndrwxrwxrwt",
    });
    expect(lines).toHaveLength(3);
    // detail line first, then each resultText line.
    expect(lines[0]?.body).toBe("ls -la /tmp");
    expect(lines[1]?.body).toBe("total 0");
    expect(lines[2]?.body).toBe("drwxrwxrwt");
  });

  it("recognizes hydra://sessions/<id> links and includes them in the sidecar", () => {
    const lines = parseAgentMarkdown("[join session](hydra://sessions/abc123)");
    expect(lines).toHaveLength(1);
    const body = lines[0]?.body ?? "";
    // hydra:// session URLs go to the sidecar only (no OSC 8 wrapping),
    // so findLinkUrlAt (which bails on ansi lines) can resolve the click.
    expect(body).not.toContain("\x1b]8;;");
    const links = lines[0]?.links;
    expect(links).toHaveLength(1);
    expect(links?.[0]?.url).toBe("hydra://sessions/abc123");
  });

  it("recognizes hydra:// with host:port in the sidecar", () => {
    const lines = parseAgentMarkdown("[join](hydra://demo.ngrok.app:443/sessions/xyz789)");
    expect(lines).toHaveLength(1);
    const links = lines[0]?.links;
    expect(links).toHaveLength(1);
    expect(links?.[0]?.url).toBe("hydra://demo.ngrok.app:443/sessions/xyz789");
  });

  it("recognizes hydra://sessions/<id>#turn-<n> fragment in the sidecar", () => {
    const lines = parseAgentMarkdown("[jump](hydra://sessions/abc123#turn-5)");
    expect(lines).toHaveLength(1);
    const links = lines[0]?.links;
    expect(links).toHaveLength(1);
    expect(links?.[0]?.url).toBe("hydra://sessions/abc123#turn-5");
  });

  it("recognizes hydra:// with both host:port and fragment", () => {
    const lines = parseAgentMarkdown("[go](hydra://tunnel.example.com:7000/sessions/def456#turn-2)");
    expect(lines).toHaveLength(1);
    const links = lines[0]?.links;
    expect(links).toHaveLength(1);
    expect(links?.[0]?.url).toBe("hydra://tunnel.example.com:7000/sessions/def456#turn-2");
  });

  it("http URLs go in the sidecar like every other link", () => {
    // format.ts no longer discriminates by scheme: every link is a span,
    // and the screen layer decides what the terminal can open.
    const lines = parseAgentMarkdown("[open](https://example.com/page)");
    expect(lines).toHaveLength(1);
    expect(lines[0]?.links?.[0]?.url).toBe("https://example.com/page");
    expect(stripSgr(lines[0]?.body ?? "")).not.toContain("\x1b");
  });

  it("scheme-less path links (file-links skill #L) go in the sidecar, not OSC 8", () => {
    const lines = parseAgentMarkdown(
      "[d2d-controller.ts:886](gaming/d2d/d2d-controller.ts#L886-L923)",
    );
    expect(lines).toHaveLength(1);
    const body = lines[0]?.body ?? "";
    // Local path: NOT OSC 8-wrapped and NOT flagged ansi (so selection-
    // copy stays clean and the terminal doesn't try to open it as a URL).
    expect(body).not.toContain("\x1b]8;;");
    expect(lines[0]?.ansi).toBeFalsy();
    // In the sidecar so the double-click gesture can open it.
    const links = lines[0]?.links;
    expect(links).toHaveLength(1);
    expect(links?.[0]?.url).toBe("gaming/d2d/d2d-controller.ts#L886-L923");
  });

  it("scheme-less path link without a line fragment goes in the sidecar", () => {
    const lines = parseAgentMarkdown(
      "[game-loader-resource.ts](gaming/d2d/game-loader-resource.ts)",
    );
    const links = lines[0]?.links;
    expect(links).toHaveLength(1);
    expect(links?.[0]?.url).toBe("gaming/d2d/game-loader-resource.ts");
    expect(lines[0]?.ansi).toBeFalsy();
  });

  it("absolute path links become a sidecar span with no escapes in body", () => {
    const lines = parseAgentMarkdown("[foo.ts:42](/abs/src/foo.ts#L42)");
    expect(lines).toHaveLength(1);
    // No OSC 8 in the body and not ansi-flagged: the screen layer brackets
    // the span at paint time, so width accounting and the path scanner stay
    // on the simple path. SGR is stripped first because the link's own
    // cyan-underline styling is emitted inline and is expected here.
    expect(stripSgr(lines[0]?.body ?? "")).not.toContain("\x1b");
    expect(lines[0]?.ansi).toBeFalsy();
    const link = lines[0]?.links?.[0];
    expect(link?.url).toBe("/abs/src/foo.ts#L42");
    // Span covers exactly the visible label. Offsets are CLEAN-body
    // coords (they have to survive the zero-width escapes the link
    // styling wears), so compare against the stripped view.
    const clean = stripEscapesWithMap(lines[0]?.body ?? "").clean;
    expect(clean.slice(link!.start, link!.end)).toBe("foo.ts:42");
  });

  it("file:// links keep their scheme verbatim in the sidecar", () => {
    const lines = parseAgentMarkdown("[bar.ts](file:///abs/src/bar.ts)");
    expect(lines[0]?.links?.[0]?.url).toBe("file:///abs/src/bar.ts");
    expect(stripSgr(lines[0]?.body ?? "")).not.toContain("\x1b");
  });

  it("relative path links are sidecar spans too (screen resolves the cwd)", () => {
    const lines = parseAgentMarkdown("[a.ts](src/a.ts#L7)");
    expect(lines[0]?.links?.[0]?.url).toBe("src/a.ts#L7");
    expect(lines[0]?.ansi).toBeFalsy();
  });

});


describe("edit-diff header hyperlink", () => {
  const diff = (path: string) => ({
    path,
    oldText: "a\nb\n",
    newText: "a\nc\n",
  });

  it("links only the path span, not the marker or the +/- summary", () => {
    const lines = formatEditDiffBlock(diff("/repo/src/alpha.ts"), "edit");
    expect(lines).toHaveLength(1);
    const body = lines[0]?.body ?? "";
    expect(body).not.toContain("\x1b");
    expect(lines[0]?.ansi).toBeFalsy();
    const link = lines[0]?.links?.[0];
    expect(link?.url).toBe("/repo/src/alpha.ts");
    expect(body.slice(link!.start, link!.end)).toBe("/repo/src/alpha.ts");
    // Marker before, summary after, both outside the span.
    expect(body.slice(0, link!.start)).toBe("\u25b8 Edited ");
    expect(body.slice(link!.end)).toBe(" (+1 -1)");
  });

  it("links a relative path too — the screen layer resolves it", () => {
    const lines = formatEditDiffBlock(diff("src/rel.ts"), "edit");
    expect(lines[0]?.links?.[0]?.url).toBe("src/rel.ts");
    expect(lines[0]?.ansi).toBeFalsy();
  });
});

describe("formatToolLine execute output hints", () => {
  it("appends exit code and line count for shell rows", () => {
    const [line] = formatToolLine({
      initialTitle: "bash",
      latestTitle: "ls",
      status: "failed",
      startedAt: 0,
      endedAt: 1000,
      rawKind: "execute",
      outputLineCount: 12,
      resultSummary: "exit 2",
    });
    expect(line?.body).toBe("bash · ls · exit 2, 12 lines · 1s");
  });

  it("omits the line count for non-shell rows", () => {
    const [line] = formatToolLine({
      initialTitle: "read",
      latestTitle: "read",
      status: "completed",
      startedAt: 0,
      endedAt: 1000,
      rawKind: "read",
      outputLineCount: 400,
    });
    expect(line?.body).toBe("read · 1s");
  });
});
