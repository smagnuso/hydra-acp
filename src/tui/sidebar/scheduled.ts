import { reusableSession, type ScheduleView } from "../../core/schedule/types.js";
import type { SidebarScheduled } from "./types.js";

// The schedules that will put a prompt into this session, soonest first and
// suspended ones last.
export function scheduledFor(
  schedules: Iterable<ScheduleView>,
  sessionId: string,
): SidebarScheduled[] {
  const due: SidebarScheduled[] = [];
  for (const s of schedules) {
    if (!s.enabled || reusableSession(s) !== sessionId) {
      continue;
    }
    if (s.suspended === undefined && s.nextRunAt === undefined) {
      continue;
    }
    due.push({
      title: s.title,
      ...(s.suspended !== undefined ? { suspended: true } : { nextRunAt: s.nextRunAt }),
    });
  }
  const at = (e: SidebarScheduled): number =>
    e.nextRunAt === undefined ? Number.MAX_SAFE_INTEGER : Date.parse(e.nextRunAt);
  return due.sort((a, b) => at(a) - at(b));
}
