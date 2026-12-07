// Sidebar blocks that are slow to fetch, held per session across switches so
// switching back shows them at once while the polls refresh them.

import type { SidebarSnapshot } from "./types.js";

export const SIDEBAR_CARRY_MAX_AGE_MS = 10 * 60 * 1_000;

export type SidebarCarry = Pick<SidebarSnapshot, "git" | "processOutputs" | "resources">;

export class SidebarCarryCache {
  private readonly entries = new Map<string, { data: SidebarCarry; savedAt: number }>();

  save(sessionId: string, snapshot: SidebarCarry, now = Date.now()): void {
    for (const [id, entry] of this.entries) {
      if (now - entry.savedAt > SIDEBAR_CARRY_MAX_AGE_MS) {
        this.entries.delete(id);
      }
    }
    this.entries.set(sessionId, {
      data: {
        git: snapshot.git,
        processOutputs: snapshot.processOutputs,
        resources: snapshot.resources,
      },
      savedAt: now,
    });
  }

  load(sessionId: string, now = Date.now()): SidebarCarry | undefined {
    const entry = this.entries.get(sessionId);
    if (entry === undefined || now - entry.savedAt > SIDEBAR_CARRY_MAX_AGE_MS) {
      return undefined;
    }
    return entry.data;
  }
}
