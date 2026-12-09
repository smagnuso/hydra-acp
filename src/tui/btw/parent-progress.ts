// What the main session has done since a /btw fork last looked, for its next prompt.

import { renderParentProgress } from "../../core/compaction-seed.js";
import type { RemoteTarget } from "../../core/remote-target.js";
import { fetchHistoryPage } from "../older-history.js";

const PROGRESS_TURNS = 8;

export async function loadParentProgress(
  target: RemoteTarget,
  parentId: string,
  sideId: string,
  seenSeq: number | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<{ context: string; throughSeq: number } | undefined> {
  let after = seenSeq;
  if (after === undefined) {
    const res = await fetchImpl(`${target.baseUrl}/v1/sessions/${encodeURIComponent(sideId)}`, {
      headers: { Authorization: `Bearer ${target.token}` },
    });
    if (!res.ok) {
      return undefined;
    }
    const row = (await res.json()) as { side?: { contextThroughSeq?: number } };
    after = row.side?.contextThroughSeq;
    if (after === undefined) {
      return undefined;
    }
  }
  const page = await fetchHistoryPage(target, parentId, Number.MAX_SAFE_INTEGER, PROGRESS_TURNS, fetchImpl);
  const progress = renderParentProgress(page.entries, after, PROGRESS_TURNS);
  if (progress === undefined) {
    return undefined;
  }
  return {
    context:
      `[Main session update] What session ${parentId} has done since you last looked. ` +
      "This is context only: it is that session's work, not yours to continue.\n" +
      `--- begin update ---\n${progress.text}\n--- end update ---`,
    throughSeq: progress.throughSeq,
  };
}
