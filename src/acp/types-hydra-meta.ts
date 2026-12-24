import { z } from "zod";
import { SideInfoSchema, type SideInfo } from "./types-side.js";
import { SessionResumeHints } from "./types-session.js";
import { SessionListUsage } from "./types-session-list.js";

export const HYDRA_META_KEY = "hydra-acp";

export interface HydraAdvertisedCommand {
  name: string;
  description?: string;
}

export interface HydraAdvertisedMode {
  id: string;
  name?: string;
  description?: string;
}

export interface HydraAdvertisedModel {
  modelId: string;
  name?: string;
  description?: string;
}

// Identity of the client whose composer originated a prompt. Used as
// the `originator` field on prompt_queue_* notifications so peer
// clients can render "queued from <name>" chips.
export interface PromptOriginator {
  clientId: string;
  name?: string;
  version?: string;
  // Provenance the sender asserted per-prompt, above the connection's
  // clientInfo. `name` says which program delivered the prompt
  // (hydra-acp-cat, hydra-acp-slack); these say who was behind it.
  // Populated from `_meta["hydra-acp"].sentBy` on session/prompt.
  //
  // Untrusted by construction: any holder of the token can assert any
  // value, so render it as an attribution and never gate a permission
  // decision on it. The daemon does resolve fromSession against its own
  // session table and drops it when unknown, which makes a stale id
  // fail closed rather than mislead.
  fromSession?: string;
  fromSessionTitle?: string;
  fromLabel?: string;
  // Hops taken by this chain of agent-originated messages. Daemon
  // computed, never client asserted. 0 (or absent) is a turn the user
  // typed; each agent-to-agent hop adds one, and the daemon refuses
  // past MAX_MESSAGE_DEPTH so a ping-pong terminates.
  depth?: number;
}

// One entry in the daemon-owned prompt queue, surfaced to clients via
// the attach-response queue snapshot and the prompt_queue_added
// notification. `prompt` is the original session/prompt prompt array
// (text + attachments) so peer clients can render the chip preview
// without needing the prompt to start before they see what it is.
export interface PromptQueueEntry {
  messageId: string;
  originator: PromptOriginator;
  prompt: unknown[];
  // 0 = currently in-flight (head); 1..N = waiting. At enqueue time
  // this is the count of entries already ahead of the new one.
  position: number;
  enqueuedAt: number;
}

// A slash command the daemon is running beside the turn. It never enters the
// queue; clients learn about it from hydra-acp/command/started and, on
// attach, from `_meta["hydra-acp"].runningCommands`.
export interface RunningCommandEntry {
  messageId: string;
  originator: PromptOriginator;
  prompt: unknown[];
  // Whether hydra-acp/prompt/cancel can stop it.
  cancellable: boolean;
  startedAt: number;
}

// Daemon prompt-surface capabilities, advertised under
// `_meta["hydra-acp"].prompt` on the initialize response. Each flag gates
// a hydra-acp/prompt/* method (or the streaming-input absorption path).
export interface HydraPromptCapabilities {
  // Accepts concurrent session/prompt requests, queueing the second
  // behind the first — clients can stop running their own local queues.
  queueing?: boolean;
  // hydra-acp/prompt/cancel — cancel a queued (not-yet-running) prompt.
  cancelling?: boolean;
  // hydra-acp/prompt/update — edit the content of a queued prompt.
  updating?: boolean;
  // hydra-acp/prompt/amend — interrupt the in-flight head turn with a
  // replacement (cancel-and-resubmit, partial response preserved).
  amending?: boolean;
  // Forwards concurrent session/prompt requests directly to the agent
  // (only when the agent absorbs streaming input). Implies queueing.
  pipelining?: boolean;
}

// Daemon agent-catalog capabilities, advertised under
// `_meta["hydra-acp"].agents` on the initialize response.
export interface HydraAgentCapabilities {
  // hydra-acp/agents/list is available (entries carry install state).
  list?: boolean;
  // hydra-acp/agents/install_progress notifications are emitted while an
  // agent is fetched during session/new or session/attach.
  installProgress?: boolean;
}

/** `_meta["hydra-acp"].workspace` on a session/new REQUEST. */
export interface WorkspaceRequestMeta {
  /** Human-meaningful name; a filesystem-safe form appears in the path. */
  label?: string;
  /**
   * Opaque provider-issued snapshot to derive from. Omit for "current
   * state of cwd". Never construct one by hand: it is only ever a token
   * a provider handed out earlier, and its format is provider-specific.
   */
  from?: string;
  /**
   * Name of a line of development to start from, such as a git branch or
   * tag. Resolved by the provider when the workspace is created; a ref
   * that does not resolve fails the create. Mutually exclusive with `from`.
   */
  ref?: string;
  /**
   * Fail session creation rather than falling back to the source tree.
   *
   * Default (false) is fail-open, which suits an interactive session. A
   * caller running N agents against one tree wants the opposite: a
   * silent fallback puts them all back in one directory, which is the
   * failure isolation exists to prevent, reached quietly.
   */
  required?: boolean;
  /** Provider kind. Defaults to git. */
  provider?: string;
  /**
   * Bind to an EXISTING workspace with this label instead of creating one.
   * Requires `label`. Never creates and never suffixes.
   *
   * Distinct from what `/hydra workspace start <name>` does: that joins a
   * workspace only while a LIVE session is still in it, and suffixes past
   * a dormant one on purpose, because a human who types `start` over an
   * abandoned name does not mean "adopt whatever I walked away from."
   * A caller that provisioned the workspace itself and is bringing a
   * second session to it later — a retried task, a reviewer sent to look
   * at the tree the work happened in — means exactly that.
   *
   * A miss is an error even under `required: false`: falling back to a
   * fresh workspace would hand back a tree that silently lacks the work
   * the caller asked to work in, which is the failure this flag exists to
   * prevent.
   */
  adopt?: boolean;
}

/** `_meta["hydra-acp"].workspaceInfo` on session-describing RESPONSES. */
export interface WorkspaceInfoMeta {
  /** Absolute path; equals the session's effective top-level `cwd`. */
  path: string;
  /** Absolute path of the tree this was derived from. */
  sourceCwd: string;
  label: string;
  provider: string;
  /** Opaque. Never parse. */
  snapshot?: string;
  /**
   * Provider-specific display detail (git puts branch/base here).
   * Readers MUST tolerate absence: a copy-provider workspace has no
   * branch, and a client that depends on this breaks on the second
   * provider.
   */
  vcs?: Record<string, string>;
}

/**
 * One background job the agent is running right now.
 *
 * Two sources produce these and they carry different keys. A level-sourced
 * entry (claude-acp) has `taskId` and `taskType` but NO `toolCallId`: the
 * agent reports its live set without attribution, and the daemon is
 * forbidden from joining it back to the tool-call stream. An edge-sourced
 * entry (every other agent) has `toolCallId` and is best-effort.
 *
 * So `toolCallId` is the wrong thing to key a UI on. Use `taskId` when
 * present, and treat `toolCallId` purely as an optional bonus for
 * annotating an already-rendered tool call.
 */
export interface HydraArmedTask {
  /** Agent-authored, one line. Safe to render; already length-capped. */
  label: string;
  /** Stable identity where the agent gives one. */
  taskId?: string;
  /** e.g. "local_bash". Level-sourced entries only. */
  taskType?: string;
  /** Edge-sourced entries only; joins to a rendered tool-call block. */
  toolCallId?: string;
  /**
   * The agent never reports this job ending (opencode's backgrounded shell),
   * so the entry can outlive the job. Render it as "started", not as a
   * promise that the agent will wake itself up.
   */
  endUnobservable?: true;
  /**
   * When the daemon first saw THIS job, for a per-task elapsed readout.
   * Not the agent's own start time: the level carries none, so this is
   * later by the delivery latency (milliseconds in practice).
   */
  since: number;
}

export interface HydraMeta {
  upstreamSessionId?: string;
  agentId?: string;
  cwd?: string;
  // The per-attachment client id the daemon bound to this connection.
  // Surfaced on session/new and session/load responses under _meta (NOT
  // top-level — those are core ACP spec methods). On the RFD-track
  // session/attach response it stays top-level per that method's surface.
  clientId?: string;
  // Hydra-specific session/attach REQUEST options. Ride under _meta so
  // session/attach keeps only RFD #533's own fields at the top level.
  // `readonly`: observe-only attach (mutating methods rejected with
  // -32011; cold sessions stream from disk instead of resurrecting).
  // `replayMode`/`dripSpeed`: debug-only replay pacing.
  readonly?: boolean;
  replayMode?: "instant" | "drip";
  dripSpeed?: number;
  // How tool payload is delivered on replay. "inline" (default) sends full
  // content; "references" sends blob refs and the client fetches bodies on
  // demand via GET /v1/sessions/:id/tools/:hash. Opt-in for lean clients.
  toolContent?: "inline" | "references";
  // Opt-in override for how many history entries a replay may carry.
  // Absent means the daemon's own cap. 0 means no cap: send it only for
  // an explicit user action such as the browser's "Load full history",
  // since an unbounded replay of a long session is a large payload.
  // Whatever the value, the replay still snaps back to a turn boundary
  // (Session.loadReplay) so it never opens part-way through a turn.
  historyLimit?: number;
  // Hydra-specific session/detach RESPONSE field (the detach outcome).
  detachStatus?: "detached";
  // Session label (Session.title). Read off session/new params (the
  // `--name`/HYDRA_ACP_NAME label) and off the session-describing
  // responses. Spec-aligned with the top-level `title` on session/list.
  title?: string;
  agentArgs?: string[];
  // Transformer names to attach to the session chain. Falls back to the
  // daemon's defaultTransformers when absent.
  transformers?: string[];
  resume?: SessionResumeHints;
  // Caller-requested model id for a fresh session/new. One-shot: the daemon
  // issues session/set_model with this value during bootstrapAgent and then
  // forgets it — meta.json carries `currentModel` (response-shaped) instead.
  // Resurrect ignores this field by design.
  model?: string;
  // REQUEST: ask session/new to run this session in an isolated
  // workspace rather than directly in `cwd`. Rides under _meta because
  // the ACP spec's NewSessionRequest carries only cwd and mcpServers, and
  // hydra emits no non-spec fields at the top level.
  //
  // Client-side mode (e.g. `hydra tui --workspace`) expresses itself by
  // setting this on every session/new it issues; the daemon holds no
  // notion of "workspace mode" itself.
  workspace?: WorkspaceRequestMeta;
  // RESPONSE: the workspace a session ended up in, or absent when it is
  // running directly in its cwd. `sourceCwd` is the load-bearing field:
  // a workspace lives OUTSIDE its source tree and shares no path prefix
  // with it, so this recorded edge is the only way to map back.
  workspaceInfo?: WorkspaceInfoMeta;
  // RESPONSE: why isolation was requested but did not happen. Present
  // only on the fail-open path, so a client can say "you asked for a
  // workspace and did not get one" instead of silently pretending.
  workspaceError?: string;
  // Snapshot state delivered on the attach/new response so clients
  // don't need to wait for history replay to know the current model,
  // mode, or command palette.
  currentModel?: string;
  currentMode?: string;
  // Last-known usage (tokens + cost). Delivered on attach so the TUI's
  // sessionbar can show tokens/cost immediately instead of waiting for
  // the next live usage_update.
  currentUsage?: SessionListUsage;
  availableCommands?: HydraAdvertisedCommand[];
  availableModes?: HydraAdvertisedMode[];
  availableModels?: HydraAdvertisedModel[];
  // Epoch-ms when the in-flight agent turn began. Present only when
  // mid-turn at attach response time; lets a fresh client boot with
  // the busy banner already showing the right elapsed time rather
  // than waiting for the next live update.
  turnStartedAt?: number;
  // How many background tasks the agent has armed, and when the oldest of
  // them was armed. Delivered on attach so a client can SEED its "running
  // Xs" clock — and, just as important, clear a stale one: armed state is
  // otherwise push-only, so a client that saw a task armed before the
  // session closed has no way to find out the new incarnation has none.
  // A count of 0 is meaningful and distinct from absent (older daemon).
  armedTasks?: number;
  armedSince?: number;
  // The armed set itself, so a client attaching mid-flight can paint a LIST
  // (names, per-task elapsed) and not just a count. Same entries as the
  // `armed_tasks_updated` notification carries, and the same replace-don't-
  // merge contract: this is a complete set, never a delta.
  //
  // An empty array and an absent field are different and must stay so: empty
  // is "nothing is running", absent is "this daemon is too old to say". A
  // client that conflates them blanks a live panel when talking to an older
  // daemon. Same rule as the `armedTasks: 0` case above.
  armedTaskList?: HydraArmedTask[];
  // Daemon capability groups advertised on the initialize response so
  // capability-aware clients can probe support before calling a method
  // (rather than catching MethodNotFound). Grouped by resource to mirror
  // the hydra-acp/<resource>/<action> method namespaces. Named `prompt`
  // and `agents` — NOT `promptCapabilities`/`agentCapabilities`, which
  // are ACP spec names with different meanings.
  prompt?: HydraPromptCapabilities;
  agents?: HydraAgentCapabilities;
  // Snapshot of the daemon-side prompt queue at attach time. Lets a
  // late-joining client paint queue chips for entries that landed
  // before it attached without waiting for new prompt_queue_added
  // notifications.
  queue?: PromptQueueEntry[];
  runningCommands?: RunningCommandEntry[];
  // Set by `hydra cat --stream` on session/new. The daemon mints a
  // per-session MCP bearer token, opens an in-memory stdin stream
  // (no /tmp file), injects an HTTP MCP descriptor into the agent's
  // mcpServers, and registers the (token → session) pair so the agent
  // can call tail_stdin / read_stdin / wait_for_more against the ring.
  mcpStdin?: boolean;
  // Initial value for the session's interactive tristate. Carried only
  // for the force-visible direction (agent sync / imports): `true` makes
  // an empty-history session show immediately. Honoured only on
  // session/new; the don't-promote direction lives on `ancillary` below.
  interactive?: boolean;
  // `false` on session/new keeps the form-elicitation capability from being
  // offered to this session's agent (a client that cannot answer forms, such
  // as `hydra cat`, sets it so the agent never asks). Persisted with the
  // session; absent means the daemon's `elicitationForms` setting decides.
  elicitationForms?: boolean;
  // Set on a session/prompt by a hydra component acting as an external
  // ACP client (today only `hydra cat`) to mark the turn as ancillary:
  // it does NOT promote an undecided session to interactive. Absent (the
  // default) means a normal human turn that promotes undefined → true.
  ancillary?: boolean;
  // Text on a session/prompt that the agent sees ahead of the prompt but that
  // is not recorded or broadcast.
  agentContext?: string;
  // Present on a session/prompt response, and on the matching turn_complete,
  // when hydra settled the turn from the agent's own autonomous terminal
  // rather than from a session/prompt response the agent never sent. See
  // Session.salvageSupersededTerminal. Purely diagnostic: the turn is over
  // either way, and clients need do nothing with it.
  salvaged?: { reason: string; supersededMessageId: string };
  // Triage/provenance fields. Emitted on every session-describing response
  // (session/list, session/new, session/attach) by buildHydraSessionMeta so
  // an attaching client gets the same view session/list offers. status,
  // busy, awaitingInput, and attachedClients are always present on the wire;
  // the rest are present only when applicable.
  status?: "warm" | "cold";
  busy?: boolean;
  awaitingInput?: boolean;
  priority?: number;
  tags?: string[];
  attachedClients?: number;
  importedFromMachine?: string;
  importedFromUpstreamSessionId?: string;
  parentSessionId?: string;
  forkedFromSessionId?: string;
  forkedFromMessageId?: string;
  side?: SideInfo;
  originatingClient?: { name: string; version?: string };
  // Agent's own initialize-time capability claim, forwarded verbatim.
  agentCapabilities?: unknown;
  // Caller-supplied environment variables to forward into the spawned
  // child agent process for this session. Keys are non-empty strings,
  // values are strings — anything else makes the whole field drop
  // silently (session creation continues without env). An explicit
  // empty map `{}` clears any previously persisted env. Persisted on
  // the session record as `forwardedEnv` and reapplied automatically
  // on respawn / cold-resurrect.
  env?: Record<string, string>;
  // True when the session/attach call that produced this meta is what
  // brought the session from cold → warm. Absent / false on re-attach
  // to an already-warm session. Drives one-shot attach-time UX such
  // as the compaction prompt.
  resurrected?: boolean;
}

// The envelope is read leniently: a field of the wrong shape is dropped and
// the rest survive.
const lax = <T extends z.ZodTypeAny>(schema: T) =>
  schema.optional().catch(undefined);

const str = lax(z.string());
const bool = lax(z.boolean());
const num = lax(z.number());
// Switches that must never turn on by accident.
const onlyTrue = lax(z.literal(true));

// Dropped fields must be absent, not undefined, so that spreading the result
// over other values cannot erase them.
function compact<T extends object>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(([, v]) => v !== undefined),
  ) as T;
}

const fields = <S extends z.ZodRawShape>(shape: S) =>
  z.object(shape).transform(compact);

// Bad items are dropped one at a time rather than voiding the list.
const items = <T extends z.ZodTypeAny>(item: T) =>
  z.array(z.unknown()).transform((raw) =>
    raw.flatMap((entry): z.output<T>[] => {
      const parsed = item.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    }),
  );

const nonEmptyItems = <T extends z.ZodTypeAny>(item: T) =>
  lax(items(item).transform((list) => (list.length > 0 ? list : undefined)));

const named = { name: str, description: str };

// z.lazy: these modules import this one back, so they may not exist yet.
const HydraMetaSchema = fields({
  upstreamSessionId: str,
  agentId: str,
  cwd: str,
  // Asks for isolation; `workspaceInfo` below describes one that exists.
  workspace: lax(
    fields({
      label: str,
      from: str,
      ref: lax(z.string().min(1)),
      required: onlyTrue,
      adopt: onlyTrue,
      provider: str,
    }),
  ),
  // All four required together: readers need `sourceCwd` to name the project
  // that `path` alone cannot.
  workspaceInfo: lax(
    fields({
      path: z.string(),
      sourceCwd: z.string(),
      label: z.string(),
      provider: z.string(),
      snapshot: str,
      vcs: lax(
        z.record(z.unknown()).transform(
          (vcs) =>
            Object.fromEntries(
              Object.entries(vcs).filter(([, v]) => typeof v === "string"),
            ) as Record<string, string>,
        ),
      ),
    }),
  ),
  workspaceError: str,
  clientId: str,
  readonly: bool,
  replayMode: lax(z.enum(["instant", "drip"])),
  dripSpeed: lax(z.number().positive()),
  historyLimit: lax(z.number().finite().nonnegative()),
  toolContent: lax(z.enum(["inline", "references"])),
  detachStatus: lax(z.literal("detached")),
  title: str,
  agentArgs: lax(z.array(z.string())),
  transformers: lax(z.array(z.string())),
  resume: lax(z.lazy(() => SessionResumeHints)),
  model: str,
  currentModel: str,
  currentMode: str,
  currentUsage: lax(z.lazy(() => SessionListUsage)),
  turnStartedAt: lax(z.number().positive()),
  // 0 is how the daemon says "nothing armed", which clears a stale clock.
  armedTasks: lax(z.number().nonnegative()),
  armedSince: lax(z.number().positive()),
  // Stays when empty: empty and absent mean different things.
  armedTaskList: lax(
    items(
      fields({
        label: z.string(),
        since: z.number(),
        taskId: str,
        taskType: str,
        toolCallId: str,
        endUnobservable: onlyTrue,
      }),
    ),
  ),
  availableCommands: nonEmptyItems(fields({ ...named, name: z.string() })),
  prompt: lax(
    fields({
      queueing: bool,
      cancelling: bool,
      updating: bool,
      amending: bool,
      pipelining: bool,
    }),
  ),
  agents: lax(fields({ list: bool, installProgress: bool })),
  mcpStdin: bool,
  interactive: bool,
  elicitationForms: bool,
  ancillary: bool,
  agentContext: str,
  salvaged: lax(
    z.object({ reason: z.string(), supersededMessageId: z.string() }),
  ),
  queue: nonEmptyItems(
    z.object({
      messageId: z.string(),
      originator: fields({ clientId: z.string(), name: str, version: str }),
      prompt: z.array(z.unknown()),
      position: z.number(),
      enqueuedAt: z.number(),
    }),
  ),
  runningCommands: nonEmptyItems(
    z.object({
      messageId: z.string(),
      originator: fields({ clientId: z.string(), name: str, version: str }),
      prompt: z.array(z.unknown()),
      cancellable: z.boolean(),
      startedAt: z.number(),
    }),
  ),
  availableModes: nonEmptyItems(fields({ ...named, id: z.string() })),
  availableModels: nonEmptyItems(fields({ ...named, modelId: z.string() })),
  status: lax(z.enum(["warm", "cold"])),
  busy: bool,
  awaitingInput: bool,
  attachedClients: num,
  resurrected: bool,
  importedFromMachine: str,
  importedFromUpstreamSessionId: str,
  parentSessionId: str,
  forkedFromSessionId: str,
  forkedFromMessageId: str,
  side: lax(z.lazy(() => SideInfoSchema)),
  originatingClient: lax(fields({ name: z.string(), version: str })),
  agentCapabilities: z.unknown(),
  // An explicit empty map is kept: callers use it to clear the persisted env.
  env: lax(z.record(z.string().min(1), z.string())),
});

export function extractHydraMeta(
  meta: Record<string, unknown> | undefined,
): HydraMeta {
  const parsed = HydraMetaSchema.safeParse(meta?.[HYDRA_META_KEY]);
  return parsed.success ? parsed.data : {};
}

// Stamp notification params with the daemon-side wall clock at which the
// entry was recorded, under `_meta["hydra-acp"].recordedAt` (epoch millis).
// Without it a client has no way to date a replayed event and must fall back
// to time-of-receipt, which makes every replayed tool call look like it
// started the instant the client attached. Entry-scoped, not tool-scoped: it
// applies to any session/update kind.
//
// Preserves any existing `_meta` and any sibling hydra-namespaced fields, and
// never overwrites a recordedAt already present (a transformer-injected or
// re-stamped value wins over ours).
// Shared body of the stamp helpers: set one numeric field under
// _meta["hydra-acp"], never overwriting a value already present.
function withHydraNumber(
  params: unknown,
  key: string,
  value: number | undefined,
): unknown {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    !params ||
    typeof params !== "object" ||
    Array.isArray(params)
  ) {
    return params;
  }
  const p = params as Record<string, unknown>;
  const meta =
    p._meta && typeof p._meta === "object" && !Array.isArray(p._meta)
      ? (p._meta as Record<string, unknown>)
      : {};
  const raw = meta[HYDRA_META_KEY];
  const inner =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  if (typeof inner[key] === "number") {
    return params;
  }
  return {
    ...p,
    _meta: { ...meta, [HYDRA_META_KEY]: { ...inner, [key]: value } },
  };
}

// Read side of withHydraNumber. Undefined when the stamp is absent.
function extractHydraNumber(params: unknown, key: string): number | undefined {
  if (!params || typeof params !== "object") {
    return undefined;
  }
  const meta = (params as { _meta?: unknown })._meta;
  if (!meta || typeof meta !== "object") {
    return undefined;
  }
  const inner = (meta as Record<string, unknown>)[HYDRA_META_KEY];
  if (!inner || typeof inner !== "object") {
    return undefined;
  }
  const value = (inner as Record<string, unknown>)[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function withRecordedAt(
  params: unknown,
  recordedAt: number | undefined,
): unknown {
  return withHydraNumber(params, "recordedAt", recordedAt);
}

// Stamp notification params with the frame's sequence number, under
// `_meta["hydra-acp"].seq`. This is the cursor a client sends back as
// `afterSeq` on session/attach to resume exactly where it left off; see
// HistoryEntry.seq for why messageId cannot serve that role. Absent on
// state-kind updates (never recorded, so never resumable) and on daemons
// predating the field — a client seeing no seq falls back to
// afterMessageId.
//
// Never overwrites an existing value, matching withRecordedAt: a replay
// re-stamping a frame must not renumber it.
export function withFrameSeq(params: unknown, seq: number | undefined): unknown {
  return withHydraNumber(params, "seq", seq);
}

// Read side of withFrameSeq. Undefined when the frame carries no cursor
// (state kind, or a daemon predating the field).
export function extractFrameSeq(params: unknown): number | undefined {
  return extractHydraNumber(params, "seq");
}

// Read side of withRecordedAt. Returns undefined when the stamp is absent
// (state-kind update, ephemeral push, or a daemon predating the field), in
// which case callers should fall back to their local clock.
export function extractRecordedAt(params: unknown): number | undefined {
  return extractHydraNumber(params, "recordedAt");
}

export function mergeMeta(
  passthrough: Record<string, unknown> | undefined,
  ours: Record<string, unknown>,
): Record<string, unknown> {
  return { ...(passthrough ?? {}), [HYDRA_META_KEY]: ours };
}
