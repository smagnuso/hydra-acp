// Pre-screen modal that asks the user for a local cwd when they pick
// "Fork locally" on an imported session that has never been launched
// on this machine. Originally a plain stack of text lines under the
// picker; now a centered bordered dialog matching
// promptForImportAction's look.
//
// Esc returns "back" so the caller can re-show the action dialog. ^C
// returns "cancel" which the caller treats as a full TUI exit. Enter
// awaits validateLocalCwd() and only resolves with the path if the
// directory exists; otherwise the error is rendered inline and the
// user keeps editing.

import type { Terminal } from "terminal-kit";
import * as os from "node:os";
import { shortenHomePath } from "../core/paths.js";
import { isPathSeparator, nativeSeparator } from "../core/pathsep.js";
import { stripHydraSessionPrefix } from "../core/session.js";
import {
  completeLocalPath,
  pathShadowBoundary,
  pathShadowCommitBoundary,
  pickInitialLocalCwd,
  validateLocalCwd,
} from "../core/cwd.js";
import type { DiscoveredSession } from "./discovery.js";
import { longestCommonPrefix } from "./completion.js";
import {
  drawBox,
  resetTerminalModes,
  runModalPrompt,
  truncate,
  type BoxLayout,
} from "./prompt-utils.js";
import { LineEditor } from "./line-editor.js";
import { paint } from "./theme/index.js";
import { nextGraphemeOffset, takeWidth, textWidth } from "../core/width.js";

export interface PromptOptions {
  defaultCwd?: string;
  // Box title. Defaults to the fork-locally wording; the dead-cwd repair
  // path overrides it.
  title?: string;
  // Line shown above the input. Defaults to the fork-locally wording.
  intro?: string;
  // Render as an overlay on top of an existing UI (no screen wipe, box
  // interior gets an explicit blank fill so the underlying frame
  // doesn't bleed through the border). The caller is responsible for
  // repainting the underlying frame after the modal resolves.
  overlay?: boolean;
}

export type CwdPromptResult =
  | { kind: "ok"; path: string }
  | { kind: "back" }
  | { kind: "cancel" };

export async function promptForImportCwd(
  term: Terminal,
  session: DiscoveredSession | undefined,
  opts: PromptOptions = {},
): Promise<CwdPromptResult> {
  // Shown with ~ for home; accepting expands it again (validateLocalCwd).
  const defaultCwd = shortenHomePath(
    opts.defaultCwd ??
      (session ? await pickInitialLocalCwd(session.cwd) : undefined) ??
      os.homedir(),
  );
  resetTerminalModes();

  const title = opts.title ?? "Fork locally — choose cwd";
  const intro = opts.intro ?? "Pick a local cwd for this session:";
  // The "from:" row only makes sense for imported sessions; the dead-cwd
  // repair path has no origin machine, so it's omitted there. When there
  // is no session (picker-cwd-change path), the whole header block is
  // dropped.
  const headerRows = session
    ? [
        { label: "session: ", value: stripHydraSessionPrefix(session.sessionId) },
        ...(session.importedFromMachine
          ? [{ label: "from:    ", value: session.importedFromMachine }]
          : []),
        { label: "cwd:     ", value: shortenHomePath(session.cwd) },
      ]
    : [];

  // A directory path always ends in a separator here (matching Emacs's
  // `default-directory` convention) so that typing a bare "~" or a
  // second "/" right away is enough to trigger the shadow below — the
  // user shouldn't have to type a separating "/" themselves first. The
  // separator is the platform's own, and a path that already ends in
  // either kind is left alone.
  const editor = new LineEditor(
    isPathSeparator(defaultCwd[defaultCwd.length - 1])
      ? defaultCwd
      : defaultCwd + nativeSeparator(),
  );
  // Once a shadow trigger is unambiguous — a real "/" after "~", or a
  // doubled "//" — actually drop the shadowed prefix instead of leaving
  // it dimmed forever. A dangling "~" alone stays dimmed-but-present
  // (see pathShadowCommitBoundary) since it might still grow into
  // "~user", a literal path rather than a home-dir marker.
  const commitShadow = (): void => {
    const boundary = pathShadowCommitBoundary(editor.text);
    if (boundary > 0) {
      editor.setText(editor.text.slice(boundary));
    }
  };
  let errorLine: string | null = null;
  let matchesLine: string | null = null;
  let busy = false;
  let layout: BoxLayout | null = null;
  // Screen coord bookkeeping for the mouse handler. `hintRowY` is the
  // absolute row where the "Enter accept · Tab complete · Esc back ·
  // ^U clear" line paints (only meaningful when errorLine === null;
  // when set, the error replaces the hint at the same row). Ranges are
  // screen columns (1-indexed, inclusive).
  let hintRowY: number | null = null;
  let acceptClickRange: { start: number; end: number } | null = null;
  let backClickRange: { start: number; end: number } | null = null;

  // Single source of truth for the hint text so paint + hit-test can't
  // drift. Tab-completion and ^U are still bound at the key level but
  // aren't advertised — the intro line above already establishes the
  // context, so the hint stays minimal.
  const HINT_TEXT = " Enter accept · Esc back";
  const ACCEPT_LABEL = "Enter accept";
  const BACK_LABEL = "Esc back";
  const acceptOffset = HINT_TEXT.indexOf(ACCEPT_LABEL);
  const backOffset = HINT_TEXT.indexOf(BACK_LABEL);

  const render = (): void => {
    const contentHeight = headerRows.length + 6;
    layout = drawBox(term, {
      contentHeight,
      title,
      overlay: opts.overlay === true,
    });
    const innerW = layout.contentW;
    let row = 0;
    for (const hr of headerRows) {
      term.moveTo(layout.contentX, layout.contentY + row);
      paint(term, "modal-label", ` ${hr.label}`);
      paint(term, "content", truncate(hr.value, innerW - hr.label.length - 2));
      row++;
    }
    row++;
    term.moveTo(layout.contentX, layout.contentY + row);
    paint(term, "content", ` ${intro}`);
    row += 2;
    paintInputRow(row);
    row += 2;
    const screenRow = layout.contentY + row;
    if (errorLine !== null) {
      term.moveTo(layout.contentX, screenRow);
      paint(term, "input-error", ` ${truncate(errorLine, innerW - 2)}`);
      hintRowY = null;
      acceptClickRange = null;
      backClickRange = null;
    } else {
      term.moveTo(layout.contentX, screenRow);
      paint(term, "modal-hint", HINT_TEXT);
      hintRowY = screenRow;
      acceptClickRange = {
        start: layout.contentX + acceptOffset,
        end: layout.contentX + acceptOffset + ACCEPT_LABEL.length - 1,
      };
      backClickRange = {
        start: layout.contentX + backOffset,
        end: layout.contentX + backOffset + BACK_LABEL.length - 1,
      };
    }
  };

  // Header rows, one blank, the intro line, one blank — then the input.
  const inputRow = (): number => headerRows.length + 3;

  // Horizontal scroll offset for the input window. Adjusted on every
  // paint so the cursor stays visible; leading "…" surfaces when the
  // window has scrolled off the left.
  let scrollOffset = 0;

  // Blank one row inside the box and redraw its right border. Not
  // eraseLineAfter: as an overlay, whatever sits right of the box (the
  // chat's sidebar) would be wiped to the edge of the screen.
  const clearBoxRow = (y: number): void => {
    if (!layout) {
      return;
    }
    const right = layout.x + layout.w - 1;
    term.moveTo(layout.contentX, y);
    term.noFormat(" ".repeat(Math.max(0, right - layout.contentX)));
    term.moveTo(right, y);
    paint(term, "box-border", "│");
  };

  const paintInputRow = (rowOffset?: number): void => {
    if (!layout) {
      return;
    }
    const r = rowOffset ?? inputRow();
    clearBoxRow(layout.contentY + r);
    // Single leading space of padding; the intro line above ("Pick a
    // local cwd for this session:" / "New cwd for the picker …")
    // already establishes what's being edited, so no "cwd:" label.
    term.moveTo(layout.contentX, layout.contentY + r);
    term.noFormat(" ");
    const label = 1;
    const available = Math.max(1, layout.contentW - label - 2);
    const text = editor.text;
    const cur = editor.cursor;
    if (cur < scrollOffset) {
      scrollOffset = cur;
    }
    while (
      scrollOffset < cur &&
      textWidth(text.slice(scrollOffset, cur)) >= available
    ) {
      scrollOffset = nextGraphemeOffset(text, scrollOffset);
    }
    const visible = takeWidth(text.slice(scrollOffset), available);
    // A scrolled-off prefix is flagged by an ellipsis over the first cell(s).
    const lead =
      scrollOffset > 0 && visible.length > 0 && cur > scrollOffset
        ? nextGraphemeOffset(visible, 0)
        : 0;
    // Mirrors `file-name-shadow-mode`: a prefix that
    // `substitute-in-file-name`-style collapsing would discard (a stray
    // "/foo/~/" or "/foo//") renders dimmed rather than disappearing.
    // The buffer keeps the full text — backspacing un-shadows it — and
    // only the value used on accept/Tab is the collapsed one.
    const boundary = pathShadowBoundary(text);
    const paintSegment = (segStart: number, seg: string): void => {
      if (seg.length === 0) {
        return;
      }
      const segEnd = segStart + seg.length;
      if (boundary <= segStart) {
        paint(term, "content", seg);
      } else if (boundary >= segEnd) {
        paint(term, "modal-hint", seg);
      } else {
        const cut = boundary - segStart;
        paint(term, "modal-hint", seg.slice(0, cut));
        paint(term, "content", seg.slice(cut));
      }
    };
    const rel = cur - scrollOffset;
    const paintBody = (from: number, to: number): void => {
      if (lead > 0 && from < lead) {
        const w = textWidth(visible.slice(0, lead));
        paint(term, "content", "…" + " ".repeat(Math.max(0, w - 1)));
        from = lead;
      }
      if (from < to) {
        paintSegment(scrollOffset + from, visible.slice(from, to));
      }
    };
    if (busy) {
      paintBody(0, visible.length);
      return;
    }
    if (rel >= visible.length) {
      paintBody(0, visible.length);
      paint(term, "input-cursor", " ");
    } else {
      const next = nextGraphemeOffset(visible, rel);
      paintBody(0, rel);
      paint(term, "input-cursor", visible.slice(rel, next));
      paintBody(next, visible.length);
    }
  };

  const repaintInput = (): void => {
    paintInputRow();
    // The hint/error row sits right below; repaint it too so an error
    // appearing or clearing updates immediately.
    if (!layout) {
      return;
    }
    const matchRow = layout.contentY + inputRow() + 1;
    clearBoxRow(matchRow);
    if (matchesLine !== null) {
      term.moveTo(layout.contentX, matchRow);
      paint(term, "modal-hint", ` ${truncate(matchesLine, layout.contentW - 2)}`);
    }
    const errRow = inputRow() + 2;
    clearBoxRow(layout.contentY + errRow);
    const screenRow = layout.contentY + errRow;
    term.moveTo(layout.contentX, screenRow);
    if (errorLine !== null) {
      paint(term, "input-error", ` ${truncate(errorLine, layout.contentW - 2)}`);
      hintRowY = null;
      acceptClickRange = null;
      backClickRange = null;
    } else {
      paint(term, "modal-hint", HINT_TEXT);
      hintRowY = screenRow;
      acceptClickRange = {
        start: layout.contentX + acceptOffset,
        end: layout.contentX + acceptOffset + ACCEPT_LABEL.length - 1,
      };
      backClickRange = {
        start: layout.contentX + backOffset,
        end: layout.contentX + backOffset + BACK_LABEL.length - 1,
      };
    }
  };

  // Extracted so both Enter and a click on "Enter accept" run the same
  // validate-then-finish flow.
  const submit = (finish: (v: CwdPromptResult) => void): void => {
    if (busy) {
      return;
    }
    const candidate = editor.text;
    busy = true;
    errorLine = null;
    repaintInput();
    void validateLocalCwd(candidate).then((result) => {
      busy = false;
      if (result.ok) {
        finish({ kind: "ok", path: result.path });
        return;
      }
      errorLine = result.reason;
      repaintInput();
    });
  };
  return runModalPrompt<CwdPromptResult>({
    term,
    render,
    overlay: opts.overlay === true,
    onKey: (name, _matches, data, finish) => {
      if (busy) {
        return;
      }
      if (name === "ENTER" || name === "KP_ENTER") {
        submit(finish);
        return;
      }
      if (name === "ESCAPE") {
        finish({ kind: "back" });
        return;
      }
      if (name === "CTRL_C") {
        finish({ kind: "cancel" });
        return;
      }
      if (name === "CTRL_D") {
        editor.deleteForward();
        errorLine = null;
        matchesLine = null;
        repaintInput();
        return;
      }
      if (name === "TAB") {
        busy = true;
        const head = editor.text.slice(0, editor.cursor);
        const tail = editor.text.slice(editor.cursor);
        void completeLocalPath(head).then((result) => {
          busy = false;
          if (result.matches.length === 0) {
            return;
          }
          let done: string;
          if (result.matches.length === 1) {
            done = result.prefix + result.matches[0]!;
          } else {
            const lcp = longestCommonPrefix(result.matches);
            if (lcp.length <= result.basePrefix.length) {
              matchesLine = result.matches.join("  ");
              repaintInput();
              return;
            }
            done = result.prefix + lcp;
          }
          if (done + tail === editor.text) {
            return;
          }
          editor.setText(done + tail, { recordUndo: true });
          editor.setCursor(done.length);
          commitShadow();
          errorLine = null;
          matchesLine = null;
          repaintInput();
        });
        return;
      }
      if (editor.handleKey(name, data?.isCharacter === true)) {
        commitShadow();
        errorLine = null;
        matchesLine = null;
        repaintInput();
        return;
      }
    },
    // Click the "Enter accept" or "Esc back" hint labels to trigger
    // their key equivalents. Only the two words carry click semantics;
    // "Tab complete" needs a target string, "^U clear" is destructive.
    // Enabling mouse here disables terminal-native text selection in
    // the modal — accept that trade-off for the click affordance.
    onMouse: (name, data, finish) => {
      if (busy) {
        return;
      }
      if (name !== "MOUSE_LEFT_BUTTON_PRESSED") {
        return;
      }
      const x = data?.x;
      const y = data?.y;
      if (typeof x !== "number" || typeof y !== "number") {
        return;
      }
      // Click outside the box → cancel (Esc equivalent).
      if (
        layout !== null &&
        (x < layout.x ||
          x >= layout.x + layout.w ||
          y < layout.y ||
          y >= layout.y + layout.h)
      ) {
        finish({ kind: "back" });
        return;
      }
      if (hintRowY === null) {
        return;
      }
      if (y !== hintRowY) {
        return;
      }
      if (
        acceptClickRange !== null &&
        x >= acceptClickRange.start &&
        x <= acceptClickRange.end
      ) {
        submit(finish);
        return;
      }
      if (
        backClickRange !== null &&
        x >= backClickRange.start &&
        x <= backClickRange.end
      ) {
        finish({ kind: "back" });
        return;
      }
    },
  });
}
