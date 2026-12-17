// State behind the cwd prompt's source mode: the query, the candidates
// the active source returned for it, and the highlighted row. No
// terminal code here; the prompt paints from it and forwards keys.

import type { CwdSourceConfig } from "../core/cwd-source.js";

export type SourceRunner = (
  source: CwdSourceConfig,
  query: string,
) => Promise<string[]>;

export class CwdSourceList {
  private results: string[] = [];
  private index = 0;
  private sourceIdx = 0;
  private seq = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private isActive = false;
  private isLoading = false;
  private currentQuery = "";

  constructor(
    private readonly sources: readonly CwdSourceConfig[],
    private readonly run: SourceRunner,
    private readonly onChange: () => void,
    private readonly debounceMs = 120,
  ) {}

  get available(): boolean {
    return this.sources.length > 0;
  }

  get active(): boolean {
    return this.isActive;
  }

  get loading(): boolean {
    return this.isLoading;
  }

  get query(): string {
    return this.currentQuery;
  }

  get sourceName(): string {
    return this.sources[this.sourceIdx]?.name ?? "";
  }

  get sourceCount(): number {
    return this.sources.length;
  }

  get candidates(): readonly string[] {
    return this.results;
  }

  get selected(): string | undefined {
    return this.results[this.index];
  }

  get selectedIndex(): number {
    return this.index;
  }

  open(): void {
    if (!this.available || this.isActive) {
      return;
    }
    this.isActive = true;
    this.currentQuery = "";
    this.refresh(0);
  }

  close(): void {
    this.isActive = false;
    this.isLoading = false;
    this.seq++;
    this.clearTimer();
    this.results = [];
    this.index = 0;
  }

  setQuery(query: string): void {
    if (!this.isActive || query === this.currentQuery) {
      return;
    }
    this.currentQuery = query;
    this.refresh(this.debounceMs);
  }

  cycleSource(): void {
    if (!this.isActive || this.sources.length < 2) {
      return;
    }
    this.sourceIdx = (this.sourceIdx + 1) % this.sources.length;
    this.refresh(0);
  }

  move(delta: number): void {
    const n = this.results.length;
    if (n === 0) {
      return;
    }
    this.index = (((this.index + delta) % n) + n) % n;
    this.onChange();
  }

  // The window of `rows` candidates that keeps the highlight in view.
  visible(rows: number): { items: string[]; start: number } {
    const n = this.results.length;
    const start = Math.max(
      0,
      Math.min(this.index - Math.floor(rows / 2), n - rows),
    );
    return { items: this.results.slice(start, start + rows), start };
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private refresh(delayMs: number): void {
    this.clearTimer();
    const my = ++this.seq;
    this.isLoading = true;
    const go = (): void => {
      this.timer = null;
      const source = this.sources[this.sourceIdx];
      if (source === undefined) {
        return;
      }
      void this.run(source, this.currentQuery).then(
        (found) => this.settle(my, found),
        () => this.settle(my, []),
      );
    };
    if (delayMs > 0) {
      this.timer = setTimeout(go, delayMs);
    } else {
      go();
    }
    this.onChange();
  }

  // A result for a superseded query, or one that lands after close(),
  // is dropped.
  private settle(my: number, found: string[]): void {
    if (my !== this.seq || !this.isActive) {
      return;
    }
    this.results = found;
    this.index = 0;
    this.isLoading = false;
    this.onChange();
  }
}
