// Generic multi-keystroke ("chord") prefix-key matcher — e.g. emacs/readline
// style Ctrl+X Ctrl+E. Stateful: feed() consumes one token at a time and
// reports whether to forward it immediately, swallow it because a chord is
// now armed, or drop it because an armed prefix's next key didn't complete
// any registered chord within the timeout.
//
// A stray prefix key followed by ordinary typing must not eat the first
// character, so callers feed() a printable character only when completes()
// says it finishes the armed chord, and otherwise clear() and forward it.
export interface ChordTable<T> {
  readonly chords: ReadonlyMap<T, ReadonlyMap<T, T>>;
  readonly timeoutMs: number;
}

export type ChordFeedResult<T> =
  | { kind: "pass"; token: T }
  | { kind: "armed" }
  | { kind: "aborted" };

export class ChordMatcher<T> {
  private pending: { prefix: T; armedAt: number } | null = null;

  constructor(
    private readonly table: ChordTable<T>,
    private readonly now: () => number = Date.now,
  ) {}

  get isArmed(): boolean {
    return this.pending !== null;
  }

  clear(): void {
    this.pending = null;
  }

  completes(token: T): boolean {
    return (
      this.pending !== null &&
      this.now() - this.pending.armedAt <= this.table.timeoutMs &&
      this.table.chords.get(this.pending.prefix)?.has(token) === true
    );
  }

  feed(token: T): ChordFeedResult<T> {
    if (this.pending) {
      const { prefix, armedAt } = this.pending;
      this.pending = null;
      const inWindow = this.now() - armedAt <= this.table.timeoutMs;
      const resolved = inWindow
        ? this.table.chords.get(prefix)?.get(token)
        : undefined;
      return resolved !== undefined
        ? { kind: "pass", token: resolved }
        : { kind: "aborted" };
    }
    if (this.table.chords.has(token)) {
      this.pending = { prefix: token, armedAt: this.now() };
      return { kind: "armed" };
    }
    return { kind: "pass", token };
  }
}

// Builds a ChordTable from flat [prefix, next, resolved] triples.
export function buildChordTable<T>(
  entries: ReadonlyArray<readonly [T, T, T]>,
  timeoutMs: number,
): ChordTable<T> {
  const chords = new Map<T, Map<T, T>>();
  for (const [prefix, next, resolved] of entries) {
    let inner = chords.get(prefix);
    if (!inner) {
      inner = new Map();
      chords.set(prefix, inner);
    }
    inner.set(next, resolved);
  }
  return { chords, timeoutMs };
}

// Adds user chords ("ctrl-o p") to a table; each resolves to its own spec.
// A prefix pressed twice resolves to the key itself, so it keeps its old job
// unless configured otherwise. toToken respells a key name for tables keyed
// otherwise.
export function withUserChords(
  base: ChordTable<string>,
  specs: readonly string[],
  toToken: (key: string) => string = (key) => key,
): ChordTable<string> {
  const entries: Array<readonly [string, string, string]> = [];
  for (const [prefix, inner] of base.chords) {
    for (const [next, resolved] of inner) {
      entries.push([prefix, next, resolved]);
    }
  }
  for (const spec of specs) {
    const [prefix, second] = spec.split(" ");
    if (second !== undefined) {
      const token = toToken(prefix!);
      entries.push([token, token, token]);
    }
  }
  // After the doubled prefixes, so an explicit "ctrl-o ctrl-o" wins.
  for (const spec of specs) {
    const [first, second] = spec.split(" ");
    if (second === undefined) {
      continue;
    }
    const next = second.length === 1 ? second : toToken(second);
    entries.push([toToken(first!), next, spec]);
  }
  return buildChordTable(entries, base.timeoutMs);
}

// "ctrl-o" -> terminal-kit's "CTRL_O".
export function rawKeyName(key: string): string {
  return key.toUpperCase().replaceAll("-", "_");
}

// Gap allowed between a chord's prefix and its completion key. Generous
// enough to type "Ctrl+X Ctrl+E" deliberately without racing a timer, tight
// enough that an unrelated Ctrl+key minutes later can't complete a stale
// chord.
export const CHORD_TIMEOUT_MS = 1500;

// Raw terminal-kit key names (as delivered by "key" events, e.g. "CTRL_X")
// aren't mapped to the app's KeyName union until they reach `Screen` or a
// composer's own translation — but `runModalPrompt` (prompt-utils.ts) and
// the session picker's raw dispatch (picker.ts) both consume raw names
// directly, ahead of any such mapping. This table lets both share one chord
// registry instead of each inventing its own. `mapKeyName` (screen.ts) has
// a matching case for "CTRL_X_CTRL_E" so a chord resolved here still reaches
// an InputDispatcher via the normal raw-name -> KeyName path (see how
// picker.ts's composer/findComposer translate raw names today).
export const RAW_KEY_CHORD_TABLE: ChordTable<string> = buildChordTable(
  [
    ["CTRL_X", "CTRL_E", "CTRL_X_CTRL_E"],
    ["CTRL_X", "CTRL_N", "CTRL_X_CTRL_N"],
  ],
  CHORD_TIMEOUT_MS,
);
