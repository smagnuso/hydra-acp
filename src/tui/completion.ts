// Pure helpers for slash-command tab completion. Kept separate from app.ts
// so the behavior can be unit-tested without standing up the whole TUI.

export function longestCommonPrefix(names: string[]): string {
  if (names.length === 0) {
    return "";
  }
  let prefix = names[0] ?? "";
  for (let i = 1; i < names.length; i++) {
    const n = names[i] ?? "";
    let j = 0;
    while (j < prefix.length && j < n.length && prefix[j] === n[j]) {
      j += 1;
    }
    prefix = prefix.slice(0, j);
    if (prefix.length === 0) {
      break;
    }
  }
  return prefix;
}

// Advertised names carry their argument hint ("/cd <dir>"), which is for
// display only and must never be typed into the buffer.
export function commandWords(name: string): string {
  return name.replace(/\s+[<[].*$/, "");
}

// The part of the first line that is still naming a command: everything up
// to the end of the word under the cursor.
export function commandHead(firstLine: string, col: number): string {
  const space = firstLine.indexOf(" ", col);
  return space === -1 ? firstLine : firstLine.slice(0, space);
}

// Commands the head could still become. Empty once it has moved on to the
// arguments, so Tab falls through to path completion there.
export function matchCommands<T extends { name: string }>(
  commands: T[],
  head: string,
): T[] {
  if (!head.startsWith("/")) {
    return [];
  }
  return commands.filter((c) => commandWords(c.name).startsWith(head));
}

// Compute the new first-line text after Tab. Returns null when Tab should
// be a no-op (no matches, or multiple matches and we're already at the
// divergence point — the user needs to type more to disambiguate).
//
// - Single match: commit the full name, with a trailing space ready for an
//   argument unless one already follows.
// - Multiple matches: extend the typed command up to the longest common
//   prefix among the candidates; don't commit any one of them.
export function computeTabCompletion(args: {
  matches: string[];
  firstLine: string;
  col?: number;
}): string | null {
  const { firstLine, col = firstLine.length } = args;
  const matches = args.matches.map(commandWords);
  if (matches.length === 0) {
    return null;
  }
  const head = commandHead(firstLine, col);
  const tail = firstLine.slice(head.length);

  if (matches.length === 1) {
    const name = matches[0] ?? "";
    const suffix = tail.startsWith(" ") ? "" : " ";
    return name + suffix + tail;
  }

  const commonPrefix = longestCommonPrefix(matches);
  if (commonPrefix.length <= head.length) {
    return null;
  }
  return commonPrefix + tail;
}
