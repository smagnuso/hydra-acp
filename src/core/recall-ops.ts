// Recall operations over a session's full history (archives plus live).
//
// Shared by the recall MCP server (agents with MCP), the REST routes under
// /v1/sessions/:id/recall/* and the `hydra session recall` verb (agents
// whose ACP adapter drops mcpServers, and federated agents that cannot read
// the daemon's files). One implementation, so the surfaces cannot drift.
//
// Gating on "has this session been compacted" is the caller's business:
// the MCP server applies it, the REST surface deliberately does not.

import type { HistoryEntry, HistoryStore } from "./history-store.js";
import type { Session } from "./session.js";
import {
  type MergedToolCall,
  type SessionUpdate,
  normalizeToolName,
  readMetaToolName,
  readToolOutputText,
  renderTranscript,
} from "./history-transcript.js";
import { classifyUpdate } from "../daemon/mcp/helpers.js";

export interface RecallSource {
  iterNewestFirst(): AsyncIterable<{ entryId: number; entry: HistoryEntry }>;
  totalCount(): Promise<number>;
  slice(fromEntryId: number, toEntryId: number): Promise<HistoryEntry[]>;
}

// Mirrors the speaker classification helper inlined in stdin-server.ts
// for the `search` snippet metadata. Kept private because callers
// outside this file shouldn't need to categorize update kinds.
export function getSpeaker(
  kind: string,
): "user" | "agent" | "tool" {
  switch (kind) {
    case "prompt_received":
      return "user";
    case "tool_call":
    case "tool_call_update":
      return "tool";
    default:
      return "agent";
  }
}

// Per-call and whole-response ceilings on returned tool output. Sized
// off real sessions, where a whole session's output runs tens of KB and
// the largest single result is a couple of KB: generous enough that the
// common call returns complete, bounded enough that recalling twenty
// calls cannot blow the context the agent is trying to conserve.
export const OUTPUT_PER_CALL_MAX_CHARS = 2_000;
export const OUTPUT_TOTAL_MAX_CHARS = 20_000;

// Searchable text for one history entry.
//
// renderTranscript is the right renderer for conversation, but it is the
// wrong one for search over tool activity: it emits a tool line only for
// the opening `tool_call`, whose rawInput is empty, and drops
// tool_call_update entirely. Every command and every byte of output in a
// session was therefore invisible to `search`, which quietly reduced it
// to a search over assistant prose.
//
// Tool entries are matched against their own arguments and output instead,
// so a hit reports the entry that actually contains the text.
function renderEntryForSearch(
  entry: Parameters<typeof renderTranscript>[0][number],
  kind: string,
  update: Record<string, unknown>,
): string {
  if (kind !== "tool_call" && kind !== "tool_call_update") {
    return renderTranscript([entry]);
  }
  const parts: string[] = [];
  const name = readMetaToolName(update as SessionUpdate);
  if (name !== undefined) {
    parts.push(`Tool: ${name}`);
  } else if (typeof update.title === "string" && update.title.length > 0) {
    parts.push(`Tool: ${update.title}`);
  }
  const rawInput = update.rawInput;
  if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
    for (const [key, value] of Object.entries(rawInput as Record<string, unknown>)) {
      if (typeof value === "string" && value.length > 0) {
        parts.push(`${key}=${value}`);
      }
    }
  }
  if (Array.isArray(update.locations)) {
    for (const loc of update.locations as Array<Record<string, unknown>>) {
      if (typeof loc?.path === "string" && loc.path.length > 0) {
        parts.push(loc.path);
      }
    }
  }
  const output = readToolOutputText(update as SessionUpdate);
  if (output !== undefined) {
    parts.push(output);
  }
  return parts.join("\n");
}

// 150-char window centered on the match index. Mirrors the stdin server
// implementation; could move to helpers.ts later if a third caller
// appears.
function makeSnippet(text: string, matchIndex: number): string {
  const ellipsisCount = "\u2026".length * 2;
  const targetLen = 150 - ellipsisCount;
  if (text.length <= targetLen) {
    return text;
  }
  const half = Math.floor(targetLen / 2);
  let start = matchIndex - half;
  if (start < 0) {
    start = 0;
  }
  const end = start + targetLen;
  if (end > text.length) {
    start = text.length - targetLen;
    if (start < 0) {
      start = 0;
    }
  }
  let snippet = text.slice(start, end);
  if (start > 0) {
    snippet = "\u2026" + snippet;
  }
  if (end < text.length) {
    snippet = snippet + "\u2026";
  }
  return snippet;
}

export const RECALL_SEARCH_LIMIT_MAX = 50;
export const RECALL_TOOL_CALLS_LIMIT_MAX = 100;

// Bad caller input. The MCP and REST wrappers translate it into their own
// error shape; anything else thrown from here is a real failure.
export class RecallInputError extends Error {}

function checkLimit(name: string, limit: number | undefined, max: number): void {
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > max)) {
    throw new RecallInputError(`${name}: limit must be an integer from 1 to ${max}`);
  }
}

export interface RecallMatch {
  entryId: number;
  speaker: "user" | "agent" | "tool";
  snippet: string;
  timestamp?: string;
}

export async function recallSearch(
  src: RecallSource,
  opts: { query: string; limit?: number; includeToolCalls?: boolean },
): Promise<{ matches: RecallMatch[]; total_matched: number; truncated: boolean }> {
  if (!opts.query) {
    throw new RecallInputError("search: query is required");
  }
  checkLimit("search", opts.limit, RECALL_SEARCH_LIMIT_MAX);
  const limit = opts.limit ?? 10;
  const includeToolCalls = opts.includeToolCalls ?? true;
  const matches: RecallMatch[] = [];
  const needle = opts.query.toLowerCase();
  // Newest-first with early exit: a query satisfied in the live tail never
  // opens an archive.
  for await (const { entryId, entry } of src.iterNewestFirst()) {
    const classified = classifyUpdate(entry);
    if (!classified) {
      continue;
    }
    const { kind, update } = classified;
    if ((kind === "tool_call" || kind === "tool_call_update") && !includeToolCalls) {
      continue;
    }
    const rendered = renderEntryForSearch(
      entry as unknown as Parameters<typeof renderTranscript>[0][number],
      kind,
      update,
    );
    const idx = rendered.toLowerCase().indexOf(needle);
    if (idx < 0) {
      continue;
    }
    matches.push({
      entryId,
      speaker: getSpeaker(kind),
      snippet: makeSnippet(rendered, idx),
      timestamp: typeof entry.recordedAt === "number" ? String(entry.recordedAt) : undefined,
    });
    if (matches.length >= limit) {
      break;
    }
  }
  matches.sort((a, b) => a.entryId - b.entryId);
  return { matches, total_matched: matches.length, truncated: matches.length >= limit };
}

export const RECALL_RANGE_MAX = 50;

// Throws on an inverted or oversized range; the callers map that to their
// own error shape.
export async function recallRange(
  src: RecallSource,
  fromEntry: number,
  toEntry: number,
): Promise<{ text: string; entry_count: number; truncated: boolean }> {
  if (!Number.isInteger(fromEntry) || !Number.isInteger(toEntry) || fromEntry < 0 || toEntry < 0) {
    throw new RecallInputError("range: from and to must be non-negative integers");
  }
  if (toEntry < fromEntry) {
    throw new RecallInputError(`range: to_entry (${toEntry}) must be >= from_entry (${fromEntry})`);
  }
  const rangeSize = toEntry - fromEntry + 1;
  if (rangeSize > RECALL_RANGE_MAX) {
    throw new RecallInputError(
      `range: range size (${rangeSize}) exceeds maximum of ${RECALL_RANGE_MAX} entries`,
    );
  }
  const total = await src.totalCount();
  if (total === 0) {
    return { text: "", entry_count: 0, truncated: false };
  }
  const clampedFrom = Math.min(fromEntry, total - 1);
  const clampedTo = Math.min(toEntry, total - 1);
  const truncated = clampedFrom > fromEntry || clampedTo < toEntry;
  if (clampedFrom > clampedTo) {
    return { text: "", entry_count: 0, truncated };
  }
  const slice = await src.slice(clampedFrom, clampedTo);
  // Output is included here but not in the seed: `range` is an explicit
  // pull, and without it `search` could match text this could not show.
  const text = renderTranscript(slice as unknown as Parameters<typeof renderTranscript>[0], {
    toolOutput: { maxPerCall: OUTPUT_PER_CALL_MAX_CHARS, maxTotal: OUTPUT_TOTAL_MAX_CHARS },
  });
  return { text, entry_count: slice.length, truncated };
}

export interface RecallToolCall {
  entryId: number;
  tool: string;
  kind?: string;
  args: Record<string, unknown>;
  status: string;
  output?: string;
  outputBytes?: number;
  outputTruncated?: boolean;
  timestamp?: string;
}

export async function recallToolCalls(
  src: RecallSource,
  opts: {
    tool_name?: string;
    kind?: string;
    file_path?: string;
    limit?: number;
    include_output?: boolean;
  },
): Promise<{ calls: RecallToolCall[]; truncated: boolean; outputBudgetExhausted?: boolean }> {
  const { tool_name, kind: kind_filter, file_path } = opts;
  if (!tool_name && !kind_filter && !file_path) {
    throw new RecallInputError(
      "tool_calls: at least one of tool_name, kind, or file_path must be provided",
    );
  }
  checkLimit("tool_calls", opts.limit, RECALL_TOOL_CALLS_LIMIT_MAX);
  const limit = opts.limit ?? 20;
  const include_output = opts.include_output ?? true;
  const hasToolName = typeof tool_name === "string" && tool_name.length > 0;
  const hasKind = typeof kind_filter === "string" && kind_filter.length > 0;
  const hasFilePath = typeof file_path === "string" && file_path.length > 0;
  // Coalesce tool_call + subsequent tool_call_update events for each
  // toolCallId. The initial tool_call typically ships with empty
  // rawInput; the real args (and locations[].path) arrive in
  // follow-up tool_call_update events. Merge them so filters see
  // the full picture.
  //
  // Streaming newest-first with early exit: once we have `limit`
  // completed calls (matching filters), we stop. Because we walk
  // backwards, the first tool_call_update we see for a given id
  // is the LATEST one (final status, most complete rawInput);
  // the initial tool_call event with the name lands last. We
  // merge symmetrically so ordering within an id doesn't matter.
  interface Merged {
    entryId: number;
    toolName: string;
    // Whether toolName came from a source that actually names the
    // tool, as opposed to the opening event's title. Agents rewrite
    // `title` to the command as a call runs, so a name taken from
    // any later event is the command wearing the name's slot.
    nameAuthoritative: boolean;
    kind?: string;
    rawInput: Record<string, unknown>;
    locations: string[];
    status: string;
    output?: string;
    timestamp?: string;
  }
  const merged = new Map<string, Merged>();
  // We only know a call is complete once we've walked past its
  // initial tool_call event, so we can't emit incrementally.
  // Instead we track how many *distinct* toolCallIds we've seen
  // and bail once we've collected ~2x the limit (rough guard
  // against pathological runs of updates without matching calls).
  const softCap = Math.max(limit * 4, 200);

  for await (const { entryId, entry } of src.iterNewestFirst()) {
    const classified = classifyUpdate(entry);
    if (!classified) {
      continue;
    }
    const { kind, update } = classified;
    if (kind !== "tool_call" && kind !== "tool_call_update") {
      continue;
    }
    const id =
      typeof update.toolCallId === "string" && update.toolCallId.length > 0
        ? update.toolCallId
        : `__noid_${entryId}`;

    let m = merged.get(id);
    if (!m) {
      m = {
        entryId,
        toolName: "(unnamed)",
        nameAuthoritative: false,
        rawInput: {},
        locations: [],
        status: "in_progress",
      };
      merged.set(id, m);
    }
    // Keep the LOWEST entryId across all events for a call: that
    // matches the pre-streaming behavior (initial tool_call is
    // the anchor). Walking newest-first means the initial event
    // arrives last, so the smaller entryId always wins here.
    if (entryId < m.entryId) {
      m.entryId = entryId;
    }

    // Name resolution, in descending order of trust. The title
    // branch is gated on this being the OPENING event: walking
    // newest-first, an ungated "first title wins" lands on the
    // final update, whose title is the command text, and then no
    // tool_name filter can ever match it.
    if (!m.nameAuthoritative) {
      const metaName = readMetaToolName(update as SessionUpdate);
      if (metaName !== undefined) {
        m.toolName = metaName;
        m.nameAuthoritative = true;
      } else if (typeof update.name === "string" && update.name.length > 0) {
        m.toolName = update.name;
        m.nameAuthoritative = true;
      } else if (
        kind === "tool_call" &&
        typeof update.title === "string" &&
        update.title.length > 0
      ) {
        m.toolName = update.title;
        m.nameAuthoritative = true;
      }
    }

    if (m.kind === undefined && typeof update.kind === "string" && update.kind.length > 0) {
      m.kind = update.kind;
    }

    if (m.output === undefined) {
      const output = readToolOutputText(update as SessionUpdate);
      if (output !== undefined) {
        m.output = output;
      }
    }

    const ri = update.rawInput;
    if (ri && typeof ri === "object" && !Array.isArray(ri) && Object.keys(ri).length > 0) {
      for (const [k, v] of Object.entries(ri as Record<string, unknown>)) {
        // Newest-first walk means older tool_call_update writes
        // arrive later; don't overwrite a value we already have
        // (which is newer).
        if (m.rawInput[k] === undefined) {
          m.rawInput[k] = v;
        }
      }
    }

    if (Array.isArray(update.locations)) {
      for (const loc of update.locations as Array<Record<string, unknown>>) {
        const p = loc?.path;
        if (typeof p === "string" && p.length > 0 && !m.locations.includes(p)) {
          m.locations.push(p);
        }
      }
    }

    // First status we see (newest-first) is the final one: later
    // updates for the same call are earlier in wall-clock time.
    if (typeof update.status === "string" && m.status === "in_progress") {
      m.status = update.status;
    }

    if (entry.recordedAt !== undefined && m.timestamp === undefined) {
      m.timestamp = String(entry.recordedAt);
    }

    if (merged.size >= softCap) {
      break;
    }
  }

  // Emit oldest first (ascending entryId) to match pre-streaming
  // response ordering.
  const order = [...merged.keys()].sort(
    (a, b) => merged.get(a)!.entryId - merged.get(b)!.entryId,
  );

  const calls: RecallToolCall[] = [];
  let outputBudget = OUTPUT_TOTAL_MAX_CHARS;
  let outputBudgetExhausted = false;

  for (const id of order) {
    const m = merged.get(id)!;
    // The same rule the transcript renderer uses, so a name that is
    // really an echo of the command becomes its ACP kind here too.
    m.toolName = normalizeToolName({
      name: m.toolName,
      rawInput: m.rawInput,
      ...(m.kind !== undefined ? { kind: m.kind } : {}),
    } satisfies MergedToolCall);

    // Substring rather than equality: the same shell tool is "Bash"
    // to claude-acp, "Terminal" in its ACP title, and "bash" to
    // opencode, so an exact match makes the caller guess which
    // agent recorded the session.
    if (hasToolName && !m.toolName.toLowerCase().includes(tool_name!.toLowerCase())) {
      continue;
    }

    if (hasKind && (m.kind ?? "").toLowerCase() !== kind_filter!.toLowerCase()) {
      continue;
    }

    if (hasFilePath) {
      const fpLower = file_path!.toLowerCase();
      const pathKeys = ["file_path", "filePath", "path"];
      let pathMatch = false;
      for (const key of pathKeys) {
        const value = m.rawInput[key];
        if (typeof value === "string" && value.toLowerCase().includes(fpLower)) {
          pathMatch = true;
          break;
        }
      }
      if (!pathMatch) {
        for (const p of m.locations) {
          if (p.toLowerCase().includes(fpLower)) {
            pathMatch = true;
            break;
          }
        }
      }
      if (!pathMatch) {
        continue;
      }
    }

    const args: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(m.rawInput)) {
      if (typeof value === "string") {
        args[key] = value.length > 500 ? value.slice(0, 497) + "\u2026" : value;
      } else if (typeof value === "number" || typeof value === "boolean") {
        args[key] = value;
      }
    }
    if (m.locations.length > 0 && args.locations === undefined) {
      args.locations = m.locations;
    }

    const call: RecallToolCall = {
      entryId: m.entryId,
      tool: m.toolName,
      args,
      status: m.status,
      timestamp: m.timestamp,
    };
    if (m.kind !== undefined) {
      call.kind = m.kind;
    }
    if (include_output && m.output !== undefined) {
      const full = m.output;
      const room = Math.min(OUTPUT_PER_CALL_MAX_CHARS, outputBudget);
      if (room <= 0) {
        outputBudgetExhausted = true;
      } else {
        const kept = full.length <= room ? full : full.slice(0, room - 1) + "…";
        call.output = kept;
        call.outputBytes = full.length;
        call.outputTruncated = kept.length < full.length;
        outputBudget -= kept.length;
      }
    }
    calls.push(call);

    if (calls.length >= limit) {
      break;
    }
  }

  const truncated = calls.length >= limit;

  return {
    calls,
    truncated,
    ...(outputBudgetExhausted ? { outputBudgetExhausted } : {}),
  };
}

export function sessionSource(session: Session): RecallSource {
  return {
    iterNewestFirst: () => session.iterRecallNewestFirst(),
    totalCount: () => session.getRecallTotalCount(),
    slice: (from, to) => session.sliceRecallHistory(from, to),
  };
}

// Works for cold sessions too: the store is keyed by id and needs no Session.
export function storeSource(store: HistoryStore, sessionId: string): RecallSource {
  return {
    iterNewestFirst: () => store.iterRecallNewestFirst(sessionId),
    totalCount: () => store.getRecallTotalCount(sessionId).catch(() => 0),
    slice: async (from, to) =>
      (await store.rangeSlice(sessionId, from, to).catch(() => [])).map((r) => r.entry),
  };
}
