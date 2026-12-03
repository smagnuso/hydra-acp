// Scrollback beyond what session/attach replays. Attach only replays the
// live history.jsonl; everything older lives in the archives and is reached
// a page at a time through GET /v1/sessions/:id/history/page and is
// spliced in above scrollback (see loadOlderHistory in app.ts).

export interface PagedHistoryEntry {
  method: string;
  params: unknown;
  recordedAt?: number;
  seq?: number;
}

export const OLDER_HISTORY_PAGE_TURNS = 10;

export async function fetchHistoryPage(
  target: { baseUrl: string; token: string },
  sessionId: string,
  beforeSeq: number,
  turns: number,
  fetchImpl: typeof fetch = fetch,
): Promise<{ entries: PagedHistoryEntry[]; hasMore: boolean }> {
  const params = new URLSearchParams({ beforeSeq: String(beforeSeq), turns: String(turns) });
  const res = await fetchImpl(
    `${target.baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}/history/page?${params}`,
    { headers: { Authorization: `Bearer ${target.token}` } },
  );
  if (!res.ok) {
    throw new Error(`history page: HTTP ${res.status}`);
  }
  const body = (await res.json()) as { entries?: unknown; hasMore?: unknown };
  const entries = Array.isArray(body.entries)
    ? body.entries.filter(isPagedEntry)
    : [];
  return { entries, hasMore: body.hasMore === true };
}

function isPagedEntry(raw: unknown): raw is PagedHistoryEntry {
  return (
    typeof raw === "object" &&
    raw !== null &&
    typeof (raw as { method?: unknown }).method === "string"
  );
}

export function oldestEntrySeq(entries: readonly PagedHistoryEntry[]): number | undefined {
  let min: number | undefined;
  for (const e of entries) {
    if (typeof e.seq === "number" && (min === undefined || e.seq < min)) {
      min = e.seq;
    }
  }
  return min;
}

// The session/update payloads of a page that render as transcript, in
// order. `skip` names the update kinds the live path handles without
// rendering (state snapshots, resolutions), which replay must drop too.
export function renderableUpdates(
  entries: readonly PagedHistoryEntry[],
  skip: ReadonlySet<string>,
): Array<{ update: unknown; recordedAt?: number; seq?: number }> {
  const out: Array<{ update: unknown; recordedAt?: number; seq?: number }> = [];
  for (const e of entries) {
    if (e.method !== "session/update") {
      continue;
    }
    const update = (e.params as { update?: unknown } | null | undefined)?.update;
    if (!update || typeof update !== "object") {
      continue;
    }
    const tag = (update as { sessionUpdate?: unknown }).sessionUpdate;
    if (typeof tag === "string" && skip.has(tag)) {
      continue;
    }
    out.push({
      update,
      ...(e.recordedAt !== undefined ? { recordedAt: e.recordedAt } : {}),
      ...(e.seq !== undefined ? { seq: e.seq } : {}),
    });
  }
  return out;
}
