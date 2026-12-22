// Sidebar blocks that are slow to fetch, parked per session across switches
// (see ../parked-sessions.ts) so switching back shows them at once while the
// polls refresh them.

import type { SidebarSnapshot } from "./types.js";

export const SIDEBAR_CARRY_MAX_AGE_MS = 10 * 60 * 1_000;

export type SidebarCarry = Pick<SidebarSnapshot, "git" | "processOutputs" | "resources" | "scheduled">;
