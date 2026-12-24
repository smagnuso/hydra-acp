// Pairs a steer or amend's reply with the end of the turn it started.
//
// Such a turn is counted when its reply arrives, but a fast one can end
// first: its turn_complete is dispatched synchronously while the reply waits
// for a microtask. That end finds the counter at zero, and counting the turn
// afterwards would leave it running forever. An end at zero with no reply
// outstanding is something else (a replay that starts mid-turn) and is not
// remembered, or it would swallow the next turn.
export class TurnReplies {
  private awaiting = 0;
  private early = 0;

  sent(): void {
    this.awaiting += 1;
  }

  endedAtZero(): void {
    if (this.awaiting > 0) {
      this.early += 1;
    }
  }

  // Returns whether the caller should count the turn now.
  settle(startedTurn: boolean): boolean {
    this.awaiting = Math.max(0, this.awaiting - 1);
    const alreadyEnded = startedTurn && this.early > 0;
    if (alreadyEnded) {
      this.early -= 1;
    }
    if (this.awaiting === 0) {
      this.early = 0;
    }
    return startedTurn && !alreadyEnded;
  }
}

// Take the echo a prompt_queue/added belongs to. Arrival order alone is not
// enough: a steer or an out-of-band command waits here too, but never gets a
// queue entry. The head is the fallback for a prompt rewritten on the way.
export function takeEchoFor<T extends { text: string }>(
  pending: T[],
  prompt: unknown,
): T | undefined {
  const blocks = Array.isArray(prompt) ? (prompt as Array<{ type?: unknown; text?: unknown }>) : [];
  const text = blocks.find((b) => b?.type === "text")?.text ?? "";
  const at = pending.findIndex((echo) => echo.text === text);
  return pending.splice(Math.max(0, at), 1)[0];
}
