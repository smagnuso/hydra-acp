import type { SideInfo } from "../acp/types-side.js";

// A side chat's copied history is context for the agent; clients see only what came after it.
export function ownEntries<T extends { seq?: number }>(entries: readonly T[], side: SideInfo | undefined): T[] {
  const through = side?.contextThroughSeq;
  if (through === undefined) {
    return [...entries];
  }
  return entries.filter((entry) => entry.seq === undefined || entry.seq > through);
}

// Tells a side chat's agent that the session it branched from is live and owns the unfinished work.
export function sideNotice(parentSessionId: string | undefined): string {
  const parent = parentSessionId === undefined ? "another session" : `session ${parentSessionId}`;
  const lookup =
    parentSessionId === undefined
      ? ""
      : ` If asked how it is going, \`hydra session transcript ${parentSessionId}\` shows its current state.`;
  return (
    `[Side conversation] You are a side conversation alongside ${parent}, which may still be working, possibly in this same directory. ` +
    "Any unfinished turn or task in the copied history is its work, not yours: do not continue or finish it. " +
    "Files may be mid-edit, and processes, background tasks and uncommitted changes may belong to it. " +
    "Answer by reading. Do not modify files, run git commands that change state, or kill processes unless the user explicitly asks you to here, " +
    "and if they do, warn them it could collide with that session. This applies for the whole side conversation." +
    lookup
  );
}

// The highest seq among the history copied into a side chat; absent when none of it carries a seq.
export function contextBoundary(copied: readonly { seq?: number }[]): { contextThroughSeq?: number } {
  let through: number | undefined;
  for (const entry of copied) {
    if (entry.seq !== undefined && (through === undefined || entry.seq > through)) {
      through = entry.seq;
    }
  }
  return through === undefined ? {} : { contextThroughSeq: through };
}
