// Per-session TUI state kept while another session is on screen, so that
// switching away and back (^p, ctrl+up/down, /session) restores it. One
// record per session, so a single cap, a single delete and a single take
// cover all of it.
import type { Attachment } from "./input.js";
import type { BtwOverlayBuffer } from "./btw/overlay-buffer.js";
import type { MentionTarget } from "./file-search.js";
import { SIDEBAR_CARRY_MAX_AGE_MS, type SidebarCarry } from "./sidebar/carry.js";
import type { SessionListUsage } from "../acp/types.js";

export interface ParkedBtw {
  forkId: string;
  buffer: BtwOverlayBuffer;
  seenSeq: number | undefined;
  open: boolean;
  usage: SessionListUsage | undefined;
  label: string;
  style: "busy" | "done" | "cancelled" | "errored";
}

export interface ParkedSession {
  draft?: { text: string; attachments: Attachment[]; mentions: Map<string, MentionTarget> };
  // Expand choices keyed by toolCallId, which survives a replay. The per-turn
  // tools block key is a counter and does not, so it is not kept.
  view?: { editDiffs: Map<string, boolean>; toolsExpanded: Set<string> };
  scroll?: { offset: number; max: number };
  // Slow-to-fetch sidebar blocks; unlike the rest this goes stale, so it
  // expires on its own after SIDEBAR_CARRY_MAX_AGE_MS.
  sidebar?: { data: SidebarCarry; savedAt: number };
  // A live daemon session: whoever drops this record must kill the fork.
  btw?: ParkedBtw;
}

export type ParkedEntry = readonly [id: string, parked: ParkedSession];

export class ParkedSessions {
  // Map order is recency of the last update, oldest first.
  private readonly entries = new Map<string, ParkedSession>();

  get size(): number {
    return this.entries.size;
  }

  // Removes and returns the record: whoever takes it owns it. A stale
  // sidebar part is left out.
  take(id: string, now = Date.now()): ParkedSession | undefined {
    const parked = this.entries.get(id);
    this.entries.delete(id);
    if (parked?.sidebar !== undefined && isStale(parked.sidebar.savedAt, now)) {
      delete parked.sidebar;
    }
    return parked;
  }

  // Merges `patch` over the record; a key set to undefined clears that part.
  // Returns the records pushed out to stay within `max`.
  update(id: string, patch: ParkedSession, max: number, now = Date.now()): ParkedEntry[] {
    this.expireSidebars(now);
    const merged: ParkedSession = { ...this.entries.get(id), ...patch };
    for (const key of Object.keys(merged) as Array<keyof ParkedSession>) {
      if (merged[key] === undefined) {
        delete merged[key];
      }
    }
    this.entries.delete(id);
    if (Object.keys(merged).length > 0) {
      this.entries.set(id, merged);
    }
    const evicted: ParkedEntry[] = [];
    for (const [oldest, parked] of this.entries) {
      if (this.entries.size <= max) {
        break;
      }
      this.entries.delete(oldest);
      evicted.push([oldest, parked]);
    }
    return evicted;
  }

  // Runs on every update, so stale sidebar data is released without a timer
  // that would hold the event loop open.
  private expireSidebars(now: number): void {
    for (const [id, parked] of this.entries) {
      if (parked.sidebar !== undefined && isStale(parked.sidebar.savedAt, now)) {
        delete parked.sidebar;
        if (Object.keys(parked).length === 0) {
          this.entries.delete(id);
        }
      }
    }
  }

  drain(): ParkedSession[] {
    const all = [...this.entries.values()];
    this.entries.clear();
    return all;
  }
}

function isStale(savedAt: number, now: number): boolean {
  return now - savedAt > SIDEBAR_CARRY_MAX_AGE_MS;
}
