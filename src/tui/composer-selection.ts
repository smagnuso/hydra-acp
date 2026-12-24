// Click-drag text selection over an editable buffer, shared by the session
// composer, the picker composer and the picker's find box. A second click
// selects a word, a third the whole line, and holding either one drags at
// that granularity.

import { writeClipboard, type ClipboardTarget } from "./clipboard.js";
import { columnToOffset } from "./column-mapping.js";
import type { PromptVisualRow } from "./screen.js";

export const DOUBLE_CLICK_MAX_MS = 500;
// Cells a repeat click may drift, for terminals that wobble by a column.
export const DOUBLE_CLICK_MAX_DIST = 1;
// ASCII only; hyphen and colon keep "foo-bar" and "std::vector" whole.
export const ASCII_WORD_RE = /[A-Za-z0-9_:\-]/;

// 1-based column of the first text cell: after the gutter or box border.
const TEXT_COLUMN = 3;

interface Cell {
  x: number;
  y: number;
}

interface Position {
  row: number;
  col: number;
}

export interface ComposerGeometry {
  // Screen row of the first painted editor row, and how many are painted.
  top: number;
  rows: number;
  width: number;
  // Index into visualRows of the row painted at `top`.
  windowStart: number;
  visualRows: readonly PromptVisualRow[];
}

export interface ComposerSelectionHost {
  enabled(): boolean;
  buffer(): readonly string[];
  geometry(): ComposerGeometry | null;
  repaint(): void;
  copy(text: string): void;
}

export function copyAndReport(
  text: string,
  target: ClipboardTarget,
  report: (message: string) => void,
): void {
  void writeClipboard(text, { target }).then(
    (result) => {
      report(
        result.ok
          ? `copied ${text.length} char${text.length === 1 ? "" : "s"} to clipboard`
          : `clipboard copy failed: ${result.reason}`,
      );
    },
    (err) => {
      report(`clipboard copy failed: ${(err as Error).message}`);
    },
  );
}

const isBefore = (a: Position, b: Position): boolean =>
  a.row < b.row || (a.row === b.row && a.col < b.col);

export class ComposerSelection {
  private range: { start: Position; end: Position } | null = null;
  // Set from press to release.
  private anchor: Position | null = null;
  private dragged = false;
  // The press was a multi-click that selected something, so release copies
  // even without a drag.
  private multiClicked = false;
  private granularity: "char" | "word" | "line" = "char";
  private anchorWord: { row: number; start: number; end: number } | null = null;
  private clickCount = 1;
  private lastClick: (Cell & { t: number; count: number; row: number | null }) | null =
    null;

  constructor(private readonly host: ComposerSelectionHost) {}

  get pressed(): boolean {
    return this.anchor !== null;
  }

  get active(): boolean {
    return this.range !== null;
  }

  clear(): void {
    if (this.range === null) {
      return;
    }
    this.range = null;
    this.host.repaint();
  }

  // Drop the selection when the caller is about to repaint everything anyway.
  discard(): void {
    this.range = null;
  }

  // Selected [start, end) within one visual row's slice, or null.
  rowRange(vr: PromptVisualRow): { start: number; end: number } | null {
    const range = this.range;
    if (range === null) {
      return null;
    }
    const { start, end } = range;
    if (vr.bufferIdx < start.row || vr.bufferIdx > end.row) {
      return null;
    }
    const s = Math.max(vr.bufferIdx === start.row ? start.col : vr.startCol, vr.startCol);
    const e = Math.min(vr.bufferIdx === end.row ? end.col : vr.endCol, vr.endCol);
    if (e <= s) {
      return null;
    }
    return { start: s - vr.startCol, end: e - vr.startCol };
  }

  // False when the press missed the editor, leaving it for other handlers.
  press(cell: Cell): boolean {
    // The last gesture's release may have gone elsewhere (its box closed).
    this.anchor = null;
    this.dragged = false;
    this.multiClicked = false;
    if (!this.host.enabled()) {
      return false;
    }
    const anchor = this.positionAt(cell);
    if (anchor === null) {
      return false;
    }
    this.anchor = anchor;
    this.clickCount = 1;
    this.granularity = "char";
    this.anchorWord = null;
    this.clear();
    const last = this.lastClick;
    if (
      last === null ||
      Date.now() - last.t > DOUBLE_CLICK_MAX_MS ||
      Math.abs(cell.x - last.x) > DOUBLE_CLICK_MAX_DIST ||
      Math.abs(cell.y - last.y) > DOUBLE_CLICK_MAX_DIST ||
      last.row !== anchor.row
    ) {
      return true;
    }
    if (last.count === 2 && cell.y === last.y) {
      this.clickCount = 3;
      this.granularity = "line";
      this.multiClicked = true;
      this.selectLines(anchor.row, anchor.row);
    } else if (last.count === 1) {
      // Counted even on whitespace, so a third click still selects the line.
      this.clickCount = 2;
      const word = this.wordAt(anchor);
      if (word !== null) {
        this.granularity = "word";
        this.multiClicked = true;
        this.anchorWord = { row: anchor.row, ...word };
        this.select(
          { row: anchor.row, col: word.start },
          { row: anchor.row, col: word.end },
        );
      }
    }
    return true;
  }

  // Cells outside the editor snap to the nearest one inside it.
  drag(cell: Cell): void {
    const anchor = this.anchor;
    const geometry = this.host.geometry();
    if (anchor === null || geometry === null) {
      return;
    }
    const focus = this.positionAt({
      x: Math.max(1, Math.min(geometry.width, cell.x)),
      y: Math.max(geometry.top, Math.min(geometry.top + geometry.rows - 1, cell.y)),
    });
    if (focus === null) {
      return;
    }
    this.dragged = true;
    if (this.granularity === "word") {
      this.extendByWord(focus);
    } else if (this.granularity === "line") {
      this.selectLines(Math.min(anchor.row, focus.row), Math.max(anchor.row, focus.row));
    } else {
      this.select(anchor, focus);
    }
  }

  // True when this completed a selection, false for a plain click.
  release(cell: Cell | null): boolean {
    const completed = this.dragged || this.multiClicked;
    this.anchor = null;
    this.dragged = false;
    this.multiClicked = false;
    if (cell !== null) {
      this.lastClick = {
        x: cell.x,
        y: cell.y,
        t: Date.now(),
        count: this.clickCount,
        row: this.positionAt(cell)?.row ?? null,
      };
    }
    this.clickCount = 1;
    if (!completed) {
      this.clear();
      return false;
    }
    const text = this.text();
    if (text.length > 0) {
      this.host.copy(text);
    }
    return true;
  }

  private positionAt(cell: Cell): Position | null {
    const geometry = this.host.geometry();
    if (geometry === null) {
      return null;
    }
    const offset = cell.y - geometry.top;
    if (offset < 0 || offset >= geometry.rows) {
      return null;
    }
    const vr = geometry.visualRows[geometry.windowStart + offset];
    if (!vr) {
      return null;
    }
    const rowText = this.line(vr.bufferIdx).slice(vr.startCol, vr.endCol);
    const col = columnToOffset(rowText, Math.max(0, cell.x - TEXT_COLUMN));
    return { row: vr.bufferIdx, col: vr.startCol + col };
  }

  private line(row: number): string {
    return this.host.buffer()[row] ?? "";
  }

  private select(a: Position, b: Position): void {
    const [start, end] = isBefore(b, a) ? [b, a] : [a, b];
    if (start.row === end.row && start.col === end.col) {
      this.clear();
      return;
    }
    const current = this.range;
    if (
      current !== null &&
      current.start.row === start.row &&
      current.start.col === start.col &&
      current.end.row === end.row &&
      current.end.col === end.col
    ) {
      return;
    }
    this.range = { start, end };
    this.host.repaint();
  }

  private selectLines(first: number, last: number): void {
    this.select({ row: first, col: 0 }, { row: last, col: this.line(last).length });
  }

  private wordAt(pos: Position): { start: number; end: number } | null {
    const line = this.line(pos.row);
    if (line.length === 0) {
      return null;
    }
    const index = Math.max(0, Math.min(line.length - 1, pos.col));
    if (!ASCII_WORD_RE.test(line[index]!)) {
      return null;
    }
    let start = index;
    while (start > 0 && ASCII_WORD_RE.test(line[start - 1]!)) {
      start--;
    }
    let end = index + 1;
    while (end < line.length && ASCII_WORD_RE.test(line[end]!)) {
      end++;
    }
    return { start, end };
  }

  // The double-clicked word stays selected while the other end snaps to
  // whichever word the pointer is over.
  private extendByWord(focus: Position): void {
    const word = this.anchorWord;
    if (word === null) {
      return;
    }
    let start: Position = { row: word.row, col: word.start };
    let end: Position = { row: word.row, col: word.end };
    if (isBefore(focus, start)) {
      const over = this.wordAt(focus);
      start = over !== null ? { row: focus.row, col: over.start } : focus;
    } else if (isBefore(end, focus)) {
      const over = this.wordAt(focus);
      end = over !== null ? { row: focus.row, col: over.end } : focus;
    }
    this.select(start, end);
  }

  text(): string {
    if (this.range === null) {
      return "";
    }
    const { start, end } = this.range;
    if (start.row === end.row) {
      return this.line(start.row).slice(start.col, end.col);
    }
    const parts = [this.line(start.row).slice(start.col)];
    for (let row = start.row + 1; row < end.row; row++) {
      parts.push(this.line(row));
    }
    parts.push(this.line(end.row).slice(0, end.col));
    return parts.join("\n");
  }
}
