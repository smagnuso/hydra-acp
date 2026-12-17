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
import { loadGlobalConfig } from "../core/config.js";
import { runCwdSource, type CwdSourceConfig } from "../core/cwd-source.js";
import { CwdSourceList } from "./cwd-source-list.js";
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
  // External directory sources (^N). Defaults to config.cwdSources.
  cwdSources?: CwdSourceConfig[];
  // Overlay only: repaints the frame behind the box. Called when the box
  // shrinks back after the source list closes, so the freed rows show the
  // frame again. Without it they are blanked.
  repaintBehind?: () => void;
}

const SOURCE_LIST_ROWS = 6;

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

  let configuredSources: CwdSourceConfig[] = opts.cwdSources ?? [];
  if (opts.cwdSources === undefined) {
    try {
      configuredSources = (await loadGlobalConfig()).cwdSources ?? [];
    } catch {
      configuredSources = [];
    }
  }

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
  const queryEditor = new LineEditor("");
  const list = new CwdSourceList(
    configuredSources,
    (source, query) => runCwdSource(source, query),
    () => {
      if (layout) {
        paintSourceRegion();
        repaintHint();
      }
    },
  );
  // The box grows while the source list is open and shrinks when it closes.
  let tall = false;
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
  const ACCEPT_LABEL = "Enter accept";
  const BACK_LABEL = "Esc back";
  const hintText = (): string => {
    if (list.active) {
      return " Enter pick · ^N/^P move · Esc cancel";
    }
    if (list.available) {
      return " Enter accept · ^N sources · Esc back";
    }
    return " Enter accept · Esc back";
  };

  const render = (): void => {
    const contentHeight =
      headerRows.length + 6 + (tall ? 1 + SOURCE_LIST_ROWS : 0);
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
      paintHintRow(screenRow);
    }
    paintSourceRegion();
  };

  const shrink = (): void => {
    const old = layout;
    tall = false;
    if (opts.overlay === true && old) {
      if (opts.repaintBehind) {
        opts.repaintBehind();
      } else {
        for (let y = old.y; y < old.y + old.h; y++) {
          term.moveTo(old.x, y);
          term.noFormat(" ".repeat(old.w));
        }
      }
    }
    render();
  };

  const paintHintRow = (screenRow: number): void => {
    if (!layout) {
      return;
    }
    const text = hintText();
    term.moveTo(layout.contentX, screenRow);
    paint(term, "modal-hint", truncate(text, layout.contentW - 2));
    hintRowY = screenRow;
    if (list.active) {
      acceptClickRange = null;
      backClickRange = null;
      return;
    }
    const acceptOffset = text.indexOf(ACCEPT_LABEL);
    const backOffset = text.indexOf(BACK_LABEL);
    acceptClickRange = {
      start: layout.contentX + acceptOffset,
      end: layout.contentX + acceptOffset + ACCEPT_LABEL.length - 1,
    };
    backClickRange = {
      start: layout.contentX + backOffset,
      end: layout.contentX + backOffset + BACK_LABEL.length - 1,
    };
  };

  const repaintHint = (): void => {
    if (!layout || errorLine !== null) {
      return;
    }
    const screenRow = layout.contentY + inputRow() + 2;
    clearBoxRow(screenRow);
    paintHintRow(screenRow);
  };

  const paintSourceRegion = (): void => {
    if (!layout || !tall) {
      return;
    }
    const first = layout.contentY + inputRow() + 3;
    for (let i = 0; i <= SOURCE_LIST_ROWS; i++) {
      clearBoxRow(first + i);
    }
    if (!list.active) {
      return;
    }
    const label =
      list.sourceCount > 1 ? ` ${list.sourceName} (Tab next): ` : ` ${list.sourceName}: `;
    term.moveTo(layout.contentX, first);
    paint(term, "modal-label", label);
    const room = Math.max(1, layout.contentW - label.length - 2);
    const q = queryEditor.text;
    const cur = queryEditor.cursor;
    const shown = q.length >= room ? q.slice(q.length - room + 1) : q;
    const rel = cur - (q.length - shown.length);
    const before = shown.slice(0, Math.max(0, rel));
    const at = shown.slice(Math.max(0, rel), Math.max(0, rel) + 1);
    paint(term, "content", before);
    paint(term, "input-cursor", at === "" ? " " : at);
    paint(term, "content", shown.slice(Math.max(0, rel) + 1));
    if (list.loading) {
      paint(term, "modal-hint", " ...");
    }
    const { items, start } = list.visible(SOURCE_LIST_ROWS);
    if (items.length === 0 && !list.loading) {
      term.moveTo(layout.contentX, first + 1);
      paint(term, "modal-hint", " no matches");
      return;
    }
    items.forEach((item, i) => {
      term.moveTo(layout!.contentX, first + 1 + i);
      const text = truncate(shortenHomePath(item), layout!.contentW - 4);
      if (start + i === list.selectedIndex) {
        paint(term, "list-selected", ` ${text.padEnd(layout!.contentW - 3)}`);
      } else {
        paint(term, "content", ` ${text}`);
      }
    });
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
      paintHintRow(screenRow);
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
      if (list.available && name === "CTRL_C") {
        list.close();
        finish({ kind: "cancel" });
        return;
      }
      if (list.active) {
        if (name === "CTRL_N" || name === "DOWN") {
          list.move(1);
        } else if (name === "CTRL_P" || name === "UP") {
          list.move(-1);
        } else if (name === "TAB") {
          list.cycleSource();
        } else if (name === "ESCAPE") {
          list.close();
          queryEditor.setText("");
          errorLine = null;
          shrink();
        } else if (name === "ENTER" || name === "KP_ENTER") {
          const picked = list.selected;
          if (picked !== undefined) {
            list.close();
            queryEditor.setText("");
            editor.setText(shortenHomePath(picked), { recordUndo: true });
            commitShadow();
            errorLine = null;
            matchesLine = null;
            shrink();
          }
        } else if (queryEditor.handleKey(name, data?.isCharacter === true)) {
          list.setQuery(queryEditor.text);
          paintSourceRegion();
        }
        return;
      }
      if (name === "CTRL_N" && list.available) {
        list.open();
        tall = true;
        render();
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
      if (name !== "MOUSE_LEFT_BUTTON_PRESSED" || list.active) {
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
