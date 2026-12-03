// Local rows and peer rows differ in type but share the fields used here.
export type SessionRow = Record<string, unknown>;

export interface SessionStreamFrame {
  sessions: SessionRow[];
  removed: string[];
  cursor: number;
}

// updatedAt moves on every transcript chunk. Counting it would resend a
// session's row on every tick that another session caused.
function signature(entry: SessionRow): string {
  const { updatedAt: _updatedAt, ...rest } = entry;
  return JSON.stringify(rest);
}

// Per-connection memory of what a client has been sent, so each tick emits
// only rows that changed and ids that left.
export class SessionStreamDiff {
  private known = new Map<string, string>();
  private primed = false;

  constructor(private readonly warmOnly: boolean) {}

  // `deleted` names ids that left: deleted, or changed so the filter no
  // longer matches. A warm-only stream infers departures instead, since a
  // session going cold writes nothing. Later frames forward only ids this
  // client was sent; the first forwards all, because a client resuming
  // with `since` holds rows from an earlier connection.
  next(
    entries: SessionRow[],
    deleted: string[],
    cursor: number,
  ): SessionStreamFrame | null {
    const sessions: SessionRow[] = [];
    const present = new Set<string>();
    for (const entry of entries) {
      present.add(String(entry.sessionId));
      const sig = signature(entry);
      if (this.known.get(String(entry.sessionId)) !== sig) {
        this.known.set(String(entry.sessionId), sig);
        sessions.push(entry);
      }
    }
    const removed: string[] = [];
    if (this.warmOnly) {
      for (const id of [...this.known.keys()]) {
        if (!present.has(id)) {
          this.known.delete(id);
          removed.push(id);
        }
      }
    } else {
      for (const id of deleted) {
        if (this.known.delete(id) || !this.primed) {
          removed.push(id);
        }
      }
    }
    this.primed = true;
    if (sessions.length === 0 && removed.length === 0) {
      return null;
    }
    return { sessions, removed, cursor };
  }
}
