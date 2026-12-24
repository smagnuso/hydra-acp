// Render a hydra session Bundle as a human-readable markdown transcript.
// Pure (no I/O); both the CLI's `sessions transcript` command and the
// daemon's GET /v1/sessions/:id/transcript route call into this.

import type { Bundle } from "./bundle.js";
import { mapUpdate, type RenderEvent } from "./render-update.js";
import { stripHydraSessionPrefix } from "./session.js";
import { moveSyntheticAfterMessage } from "./synthetic-chunks.js";
import { lifetimeCostOf } from "./usage-collapse.js";

export interface TranscriptOptions {
  // Include tool-call activity as a bulleted "- √ Read foo.ts" list per
  // turn. Default false — most transcripts read cleaner as pure
  // prose, matching the TUI's collapsed-tools default. Set true to
  // restore the bulleted tool list.
  includeTools?: boolean;
  // Include the agent's reasoning/thought stream as italic paragraphs.
  // Default false, same rationale as includeTools: thoughts are bulky
  // and rarely what a reader of the transcript wants.
  includeThoughts?: boolean;
  // Restrict the rendered body to a slice of the conversation. A turn
  // starts at each user prompt and runs to the next one; everything
  // before the first prompt (cold-start agent output) rides with the
  // first turn's window.
  //
  // Turn numbers are 1-indexed and inclusive on both ends. Negative
  // values count back from the last turn, so -1 is the final turn and
  // `from: -5` is the last five. Reading a peer session usually wants
  // the tail rather than the whole history, which for a long session is
  // the difference between a few hundred tokens and a few hundred
  // thousand.
  from?: number;
  to?: number;
  // Convenience for `from: -last, to: -1`. Wins over from/to when set.
  last?: number;
  // Epoch millis. Keeps turns with any recorded activity at or after
  // this instant, for "what happened while I was building" questions
  // that don't map cleanly onto a turn count.
  sinceMs?: number;
}

interface ResolvedWindow {
  from: number;
  to: number;
  total: number;
}

export function bundleToMarkdown(
  bundle: Bundle,
  options: TranscriptOptions = {},
): string {
  const allEvents = collectEvents(bundle);
  const { events, window } = applyWindow(allEvents, options);
  const toolFinalStates = collectToolFinalStates(events);
  const out: string[] = [];
  emitHeader(out, bundle);
  // Say so when this is a slice. Without it a windowed transcript reads
  // exactly like a short session, and a reader (or an agent) draws
  // conclusions from history that was never shown to it.
  if (window && (window.from > 1 || window.to < window.total)) {
    out.push(
      `_Showing turns ${window.from}-${window.to} of ${window.total}._`,
    );
    out.push("");
  }
  emitBody(out, events, toolFinalStates, {
    includeTools: options.includeTools ?? false,
    includeThoughts: options.includeThoughts ?? false,
  });
  // Single trailing newline.
  let text = out.join("\n");
  if (!text.endsWith("\n")) {
    text += "\n";
  }
  return text;
}

interface TimedEvent {
  event: RenderEvent;
  recordedAt: number;
}

// Map a possibly-negative, possibly-out-of-range turn number onto a
// real one. Negatives index from the end (-1 is the last turn).
function clampTurn(value: number, total: number): number {
  const resolved = value < 0 ? total + value + 1 : value;
  if (resolved < 1) {
    return 1;
  }
  if (resolved > total) {
    return total;
  }
  return resolved;
}

// Slice the event list down to the requested turns. Returns the events
// unchanged (and no window) when nothing was requested, so the common
// full-transcript path costs one boolean.
function applyWindow(
  events: TimedEvent[],
  options: TranscriptOptions,
): { events: TimedEvent[]; window?: ResolvedWindow } {
  const wantsTurnWindow =
    options.from !== undefined ||
    options.to !== undefined ||
    options.last !== undefined;
  if (!wantsTurnWindow && options.sinceMs === undefined) {
    return { events };
  }

  // Turn 0 is everything before the first user prompt. It rides with
  // turn 1 so a cold-start preamble isn't stranded by `--last`.
  const turnOf: number[] = [];
  let turn = 0;
  for (const { event } of events) {
    if (event.kind === "user-text") {
      turn += 1;
    }
    turnOf.push(turn === 0 ? 1 : turn);
  }
  const total = Math.max(turn, 1);

  let from = 1;
  let to = total;
  if (options.last !== undefined && options.last > 0) {
    from = clampTurn(total - options.last + 1, total);
  } else {
    if (options.from !== undefined) {
      from = clampTurn(options.from, total);
    }
    if (options.to !== undefined) {
      to = clampTurn(options.to, total);
    }
  }
  if (from > to) {
    return { events: [], window: { from, to, total } };
  }

  const sinceMs = options.sinceMs;
  // A turn survives the time filter when anything in it was recorded at
  // or after the cutoff, so a turn that started earlier and is still
  // producing output isn't dropped mid-flight.
  const turnsAfterCutoff = new Set<number>();
  if (sinceMs !== undefined) {
    events.forEach((e, i) => {
      if (e.recordedAt >= sinceMs) {
        turnsAfterCutoff.add(turnOf[i] as number);
      }
    });
  }

  const kept: TimedEvent[] = [];
  let firstKeptTurn: number | undefined;
  let lastKeptTurn: number | undefined;
  events.forEach((e, i) => {
    const t = turnOf[i] as number;
    if (t < from || t > to) {
      return;
    }
    if (sinceMs !== undefined && !turnsAfterCutoff.has(t)) {
      return;
    }
    kept.push(e);
    firstKeptTurn ??= t;
    lastKeptTurn = t;
  });
  return {
    events: kept,
    window: { from: firstKeptTurn ?? from, to: lastKeptTurn ?? to, total },
  };
}

function collectEvents(bundle: Bundle): TimedEvent[] {
  const out: TimedEvent[] = [];
  for (const entry of moveSyntheticAfterMessage(bundle.history)) {
    if (entry.method !== "session/update") {
      continue;
    }
    const params = entry.params as { update?: unknown } | null | undefined;
    if (!params || typeof params !== "object") {
      continue;
    }
    const event = mapUpdate(params.update, { cwd: bundle.session.cwd });
    if (event === null) {
      continue;
    }
    out.push({ event, recordedAt: entry.recordedAt });
  }
  return out;
}

interface ToolFinalState {
  title: string;
  status: string;
}

// First pass: collapse the tool_call / tool_call_update stream into one
// terminal-state record per toolCallId. Title and status both mutate
// over a call's lifetime; we want the last non-empty value for each.
function collectToolFinalStates(
  events: TimedEvent[],
): Map<string, ToolFinalState> {
  const out = new Map<string, ToolFinalState>();
  for (const { event } of events) {
    if (event.kind === "tool-call") {
      const existing = out.get(event.toolCallId);
      out.set(event.toolCallId, {
        title: event.title,
        status: event.status ?? existing?.status ?? "pending",
      });
      continue;
    }
    if (event.kind === "tool-call-update") {
      const existing = out.get(event.toolCallId) ?? {
        title: "tool call",
        status: "pending",
      };
      out.set(event.toolCallId, {
        title: event.title ?? existing.title,
        status: event.status ?? existing.status,
      });
    }
  }
  return out;
}

function emitHeader(out: string[], bundle: Bundle): void {
  const session = bundle.session;
  const shortId = stripHydraSessionPrefix(session.sessionId);
  const title = session.title?.trim() || `Hydra session ${shortId}`;
  out.push(`# ${escapeInline(title)}`);
  out.push("");

  const lines: string[] = [];
  lines.push(`- **Session:** \`${shortId}\` (lineage \`${session.lineageId}\`)`);
  const agentBits = [session.agentId];
  if (session.currentModel) {
    agentBits.push(`model: ${session.currentModel}`);
  }
  if (session.currentMode) {
    agentBits.push(`mode: ${session.currentMode}`);
  }
  lines.push(`- **Agent:** ${agentBits.filter(Boolean).join(" · ")}`);
  lines.push(`- **Cwd:** ${session.cwd}`);
  lines.push(
    `- **Exported:** ${bundle.exportedAt} from ${bundle.exportedFrom.machine}` +
      ` (hydra ${bundle.exportedFrom.hydraVersion})`,
  );
  const usage = session.currentUsage;
  if (
    usage &&
    (usage.used !== undefined ||
      usage.costAmount !== undefined ||
      usage.cumulativeCost !== undefined)
  ) {
    const usageBits: string[] = [];
    if (usage.used !== undefined) {
      const denom =
        usage.size !== undefined ? `${formatNumber(usage.size)}` : undefined;
      usageBits.push(
        denom
          ? `${formatNumber(usage.used)} / ${denom} tokens`
          : `${formatNumber(usage.used)} tokens`,
      );
    }
    // Bundles carry the raw persisted split; collapse it.
    const lifetimeCost = lifetimeCostOf(usage);
    if (lifetimeCost !== undefined) {
      const currency = usage.costCurrency ?? "USD";
      usageBits.push(`$${lifetimeCost.toFixed(2)} ${currency}`);
    }
    lines.push(`- **Usage:** ${usageBits.join(" · ")}`);
  }
  out.push(lines.join("\n"));
  out.push("");
}

function emitBody(
  out: string[],
  events: TimedEvent[],
  toolFinalStates: Map<string, ToolFinalState>,
  opts: { includeTools: boolean; includeThoughts: boolean },
): void {
  const { includeTools, includeThoughts } = opts;
  if (!events.some((e) => isVisible(e.event, includeThoughts))) {
    out.push("_No conversation history recorded._");
    out.push("");
    return;
  }

  let turn = 0;
  let agentBuffer = "";
  // Thought fragments stream as many small chunks; buffer and emit as
  // one blockquote so a single sentence doesn't render as a stack of
  // one-word > _..._ lines with blanks between them.
  let thoughtBuffer = "";
  // Consecutive tool-call lines coalesce into one tight list so a run
  // of N calls doesn't render as N paragraphs with blank lines in
  // viewers that treat blank-line-separated bullets as loose lists.
  let pendingToolLines: string[] = [];
  const seenToolIds = new Set<string>();
  let inTurn = false;

  const flushToolLines = (): void => {
    if (pendingToolLines.length === 0) {
      return;
    }
    for (const line of pendingToolLines) {
      out.push(line);
    }
    out.push("");
    pendingToolLines = [];
  };

  const flushAgent = (): void => {
    flushToolLines();
    if (thoughtBuffer.length > 0) {
      // Thoughts render in italic (`*...*`) so viewers style them
      // distinctly from plain agent prose and from bold user prompts —
      // three-way visual separation with no prefix glyphs.
      emitStyledParagraphs(out, thoughtBuffer.trimEnd(), "*");
      out.push("");
      thoughtBuffer = "";
    }
    if (agentBuffer.length === 0) {
      return;
    }
    out.push(agentBuffer.trimEnd());
    out.push("");
    agentBuffer = "";
  };

  const startTurnIfNeeded = (): void => {
    if (inTurn) {
      return;
    }
    // Cold-start (agent output before any user prompt in the bundle):
    // no separator needed, just mark that we're in a turn.
    inTurn = true;
  };

  for (const { event } of events) {
    switch (event.kind) {
      case "user-text": {
        flushAgent();
        // Between turns: a single `---` rule with the required
        // surrounding blank lines. The blockquoted user text plus plain
        // agent prose supplies enough visual contrast that per-turn
        // headings and speaker labels are just noise.
        out.push("---");
        out.push("");
        turn += 1;
        // User prompt is wrapped in `**...**` (bold) so the whole block
        // picks up a distinct face in markdown viewers — no `>` or
        // other prefix glyph needed. Each paragraph gets its own
        // wrapping since bold in CommonMark doesn't span blank lines.
        emitStyledParagraphs(out, event.text, "**");
        out.push("");
        inTurn = true;
        break;
      }
      case "agent-text":
        startTurnIfNeeded();
        agentBuffer += event.text;
        break;
      case "agent-thought": {
        if (!includeThoughts) {
          break;
        }
        startTurnIfNeeded();
        // Flush any buffered agent-text prose first so thought output
        // appears after the text that preceded it, then coalesce this
        // chunk with any already-buffered thought fragments.
        if (agentBuffer.length > 0) {
          out.push(agentBuffer.trimEnd());
          out.push("");
          agentBuffer = "";
        }
        thoughtBuffer += event.text;
        break;
      }
      case "tool-call": {
        if (!includeTools) {
          break;
        }
        startTurnIfNeeded();
        // Flush any buffered prose / thought before starting a tool
        // list, but keep multiple consecutive tool-calls tight.
        if (agentBuffer.length > 0 || thoughtBuffer.length > 0) {
          flushAgent();
        }
        if (seenToolIds.has(event.toolCallId)) {
          break;
        }
        seenToolIds.add(event.toolCallId);
        const final = toolFinalStates.get(event.toolCallId) ?? {
          title: event.title,
          status: event.status ?? "pending",
        };
        pendingToolLines.push(
          `- ${statusGlyph(final.status)} ${formatToolLine(final)}`,
        );
        break;
      }
      case "tool-call-update":
        // Final state was captured in pass 1 and emitted at the
        // tool-call line's first appearance. Updates are no-ops here.
        break;
      case "plan": {
        startTurnIfNeeded();
        flushAgent();
        out.push("**Plan:**");
        out.push("");
        for (const entry of event.entries) {
          const checked =
            entry.status === "completed" ? "[x]" : "[ ]";
          out.push(`- ${checked} ${escapeInline(entry.content)}`);
        }
        out.push("");
        break;
      }
      case "mode-changed":
        startTurnIfNeeded();
        flushAgent();
        out.push(`_mode: ${escapeInline(event.mode)}_`);
        out.push("");
        break;
      case "model-changed":
        startTurnIfNeeded();
        flushAgent();
        out.push(`_model: ${escapeInline(event.model)}_`);
        out.push("");
        break;
      case "turn-complete":
        flushAgent();
        break;
      case "usage-update":
      case "available-commands":
      case "session-info":
      case "unknown":
        // Snapshot/meta events — not part of the readable transcript.
        break;
    }
  }
  flushAgent();
}

function isVisible(event: RenderEvent, includeThoughts: boolean): boolean {
  switch (event.kind) {
    case "agent-thought":
      return includeThoughts;
    case "usage-update":
    case "available-commands":
    case "session-info":
    case "unknown":
    case "turn-complete":
      return false;
    default:
      return true;
  }
}

function formatToolLine(state: ToolFinalState): string {
  const status = state.status;
  const suffix =
    status === "completed" || status === undefined
      ? ""
      : ` _(${status})_`;
  return `${escapeInline(state.title)}${suffix}`;
}

function statusGlyph(status: string): string {
  switch (status) {
    case "completed":
      return "√";
    case "failed":
      return "×";
    case "cancelled":
    case "rejected":
      return "÷";
    case "in_progress":
      return "▸";
    default:
      return "·";
  }
}

// A tag-shaped run like `<int>` or `<nrdp>` is valid CommonMark raw HTML,
// so a renderer passes it through and the browser drops it as an unknown
// element — pasted C++ and stack traces lose text. `<== CRASH` is safe: a
// tag name has to start with a letter, so it survives as-is.
const HTML_TAGISH_SOURCE = String.raw`<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^<>]*)?\/?>`;
const HTML_TAGISH = new RegExp(HTML_TAGISH_SOURCE);

// Wrap each paragraph of `text` in `marker` (e.g. "**" bold, "*"
// italic). CommonMark emphasis doesn't span blank lines, so we split
// on paragraph breaks and wrap independently. Internal soft line
// breaks inside a paragraph stay put — the emphasis still spans them.
//
// Text carrying tag-shaped runs is fenced instead of emphasized. A fence
// is the only construct where `<int>` reads literally both to a markdown
// viewer and to someone reading the raw file in a terminal; entity-escaping
// would fix the viewer at the cost of `&lt;` noise in every plain-text read.
function emitStyledParagraphs(
  out: string[],
  text: string,
  marker: string,
): void {
  if (HTML_TAGISH.test(text)) {
    emitFenced(out, text);
    return;
  }
  const paragraphs = text.split(/\n\s*\n/);
  for (let p = 0; p < paragraphs.length; p++) {
    const para = paragraphs[p]!;
    if (para.trim().length === 0) {
      continue;
    }
    const lines = para.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i]!;
      out.push(
        i === 0 && i === lines.length - 1
          ? `${marker}${raw}${marker}`
          : i === 0
            ? `${marker}${raw}`
            : i === lines.length - 1
              ? `${raw}${marker}`
              : raw,
      );
    }
    if (p < paragraphs.length - 1) {
      out.push("");
    }
  }
}

function emitFenced(out: string[], text: string): void {
  const body = text.replace(/\s+$/, "");
  if (body.length === 0) {
    return;
  }
  // An embedded ``` run would close our fence early, so outrun the longest one.
  let longest = 0;
  for (const run of body.match(/`+/g) ?? []) {
    longest = Math.max(longest, run.length);
  }
  const fence = "`".repeat(Math.max(3, longest + 1));
  out.push(fence);
  for (const line of body.split("\n")) {
    out.push(line);
  }
  out.push(fence);
}

// Inline contexts (headings, list items, `_italic_` metadata) have no fence
// available, so tag-shaped runs are entity-escaped there and everything else
// — `<==`, bare `<`, `&` — is left alone.
function escapeInline(text: string): string {
  return text.replace(
    new RegExp(HTML_TAGISH_SOURCE, "g"),
    (tag) => tag.replace(/</g, "&lt;").replace(/>/g, "&gt;"),
  );
}

function formatNumber(n: number): string {
  return n.toLocaleString("en-US");
}
