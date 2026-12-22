// The list of sessions that were live at the last clean shutdown.

import * as fsp from "node:fs/promises";
import { writeJsonAtomic } from "./json-store.js";
import { paths } from "./paths.js";

export interface WarmSession {
  sessionId: string;
  lastActivityAt: number;
}

export async function writeWarmSessions(sessions: WarmSession[]): Promise<void> {
  if (sessions.length === 0) {
    await fsp.rm(paths.warmSessionsFile(), { force: true });
    return;
  }
  await writeJsonAtomic(paths.warmSessionsFile(), { sessions });
}

// Reads and deletes, so a session that takes the daemon down on restore is
// not retried on the next boot.
export async function takeWarmSessions(): Promise<WarmSession[]> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fsp.readFile(paths.warmSessionsFile(), "utf8"));
  } catch {
    parsed = undefined;
  }
  await fsp.rm(paths.warmSessionsFile(), { force: true });
  const sessions = (parsed as { sessions?: unknown } | undefined)?.sessions;
  if (!Array.isArray(sessions)) {
    return [];
  }
  return sessions.filter(
    (s): s is WarmSession =>
      typeof s?.sessionId === "string" && typeof s?.lastActivityAt === "number",
  );
}
