export const RUNNING_COMMAND_DELAY_MS = 300;

// Slash commands the daemon is running beside the turn. One is only listed
// once it has run for a moment, so a quick command doesn't flash a row.
export class RunningCommands<T> {
  private readonly shown = new Map<string, T>();
  private readonly waiting = new Map<string, NodeJS.Timeout>();

  constructor(private readonly changed: () => void) {}

  start(messageId: string, row: T): void {
    if (this.shown.has(messageId) || this.waiting.has(messageId)) {
      return;
    }
    const timer = setTimeout(() => {
      this.waiting.delete(messageId);
      this.shown.set(messageId, row);
      this.changed();
    }, RUNNING_COMMAND_DELAY_MS);
    timer.unref?.();
    this.waiting.set(messageId, timer);
  }

  end(messageId: string): void {
    clearTimeout(this.waiting.get(messageId));
    this.waiting.delete(messageId);
    if (this.shown.delete(messageId)) {
      this.changed();
    }
  }

  // Adopt the daemon's list, which is complete.
  reset(rows: ReadonlyMap<string, T>): void {
    for (const messageId of [...this.shown.keys(), ...this.waiting.keys()]) {
      if (!rows.has(messageId)) {
        this.end(messageId);
      }
    }
    for (const [messageId, row] of rows) {
      this.start(messageId, row);
    }
  }

  has(messageId: string): boolean {
    return this.shown.has(messageId);
  }

  rows(): T[] {
    return [...this.shown.values()];
  }
}
