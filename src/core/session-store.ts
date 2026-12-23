import { SideInfoSchema, type SideInfo } from "../acp/types-side.js";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { customAlphabet } from "nanoid";
import { z } from "zod";
import { paths } from "./paths.js";
import { readJsonSafe, writeJsonAtomic } from "./json-store.js";
import type { AttentionFlag } from "../acp/types-attention.js";
import { AttentionFlagArraySchema } from "../acp/types-attention.js";
import { CompactionState, SessionSynopsis } from "./snapshot.js";

// Mirror the alphabet/length used for session ids (see session.ts). Plain
// alphanumeric, length 16 → ~95 bits — collisions across a personal
// fleet are vanishingly unlikely.
export const HYDRA_ID_ALPHABET =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const generateRawId = customAlphabet(HYDRA_ID_ALPHABET, 16);

export const HYDRA_LINEAGE_PREFIX = "hydra_lineage_";

// Stable identifier set once when a session is first created. Preserved
// through every export/import so re-importing the same session (even
// after multi-hop transfers A→B→C→A) can be detected and either
// rejected or replaced. Distinct from sessionId, which is regenerated
// fresh on every import to avoid collisions in the local namespace.
export function generateLineageId(): string {
  return `${HYDRA_LINEAGE_PREFIX}${generateRawId()}`;
}

// One agent-advertised command. Shape mirrors the
// available_commands_update notification's entries (name + description),
// stored persistently here so attach responses can deliver the merged
// (hydra ∪ agent) command list to clients without depending on history
// replay of a notification that may have aged out.
export const PersistedAgentCommand = z.object({
  name: z.string(),
  description: z.string().optional(),
});
export type PersistedAgentCommand = z.infer<typeof PersistedAgentCommand>;

// One agent-advertised mode. Shape mirrors available_modes_update entries.
export const PersistedAgentMode = z.object({
  id: z.string(),
  name: z.string().optional(),
  description: z.string().optional(),
});
export type PersistedAgentMode = z.infer<typeof PersistedAgentMode>;

// One agent-advertised model. Shape mirrors current_model_update's
// availableModels entries (spec: { modelId, name?, description? }).
export const PersistedAgentModel = z.object({
  modelId: z.string(),
  name: z.string().optional(),
  description: z.string().optional(),
});
export type PersistedAgentModel = z.infer<typeof PersistedAgentModel>;

// Last-known snapshot of a session's usage_update notification. Fields
// mirror the wire shape but flattened (costAmount/costCurrency rather
// than a nested cost object) so partial updates can merge cleanly.
// Every field is optional — agents emit varying subsets, and we want a
// fresh event to update only what it carries while preserving prior
// values for everything else.
export const PersistedUsage = z.object({
  used: z.number().optional(),
  size: z.number().optional(),
  costAmount: z.number().optional(),
  costCurrency: z.string().optional(),
  cumulativeCost: z.number().optional(),
});
export type PersistedUsage = z.infer<typeof PersistedUsage>;

// Identity of the process that issued the session/new request, captured
// from `clientInfo` on its initialize call. Used by list views to filter
// out short-lived ancillary sessions (e.g. `hydra cat`) by default.
export const PersistedOriginatingClient = z.object({
  name: z.string(),
  version: z.string().optional(),
});
export type PersistedOriginatingClient = z.infer<
  typeof PersistedOriginatingClient
>;

// An isolated workspace bound to a session. Mirrors the Workspace shape
// in core/workspace/provider.ts, kept as its own zod schema here so the
// persistence layer does not depend on the provider module and so an
// unknown provider's record still round-trips.
export const PersistedWorkspace = z.object({
  /** Absolute path. Equals the record's `cwd` while the binding is live. */
  path: z.string(),
  /** Absolute path of the tree this was derived from. */
  sourceCwd: z.string(),
  label: z.string(),
  /**
   * The label the user actually asked for, when it differs from `label`.
   *
   * They come apart whenever the requested name was taken: a surviving
   * `hydra/<name>` branch from an abandoned or removed workspace holds
   * the name, so provisioning suffixes to `<name>-2`. Without recording
   * the request, a second session asking for the same name cannot find
   * the first — it is looking for `stuff` and the live session is in
   * `stuff-2` — so two sessions that both asked to share one workspace
   * silently get two.
   */
  requestedLabel: z.string().optional(),
  /** Provider kind ("git", "copy", ...). */
  provider: z.string(),
  /** Opaque provider-issued token. Never parse this. */
  snapshot: z.string().optional(),
  /**
   * Handle for this workspace's line of work, when the provider keeps one.
   * Passed back to the provider to say what should be landed.
   *
   * Optional because a provider need not have lines at all: the copy
   * provider has none, so a workspace of that kind carries no handle and
   * landing has to check rather than assume. Not optional for any
   * compatibility reason.
   */
  line: z.string().optional(),
  /** Provider-specific display detail; absent for providers without one. */
  vcs: z.record(z.string(), z.string()).optional(),
  /**
   * True when no uncommitted work was copied in at creation, so the
   * landing anchor is a plain base commit rather than a working-state
   * snapshot.
   *
   * Recorded rather than inferred, for two reasons. Landing reads the
   * anchor ref and cannot tell the two apart from its value: both are
   * commits. And the distinction changes what a failed replay MEANS.
   * With work carried in, an overlap is two edits to the same lines;
   * without it, the source's whole working state is being replayed for
   * the first time, and the message has to say so or the user cannot
   * tell which of their edits are at risk.
   *
   * Set by `start --clean` and by any start over a clean source, since
   * both leave the anchor at the base. `clean` flips it to true on a
   * workspace that started with work carried in, because that verb
   * rewrites the anchor to match.
   */
  clean: z.boolean().optional(),
});
export type PersistedWorkspace = z.infer<typeof PersistedWorkspace>;

// Breadcrumb written to meta.json immediately after a compaction swap
// completes. Allows rollback to the pre-swap upstream session while the
// window is still safe (no new turns since the swap). Cleared on:
// rollback success, any subsequent real agent turn, and any subsequent swap.
export const RollbackBreadcrumb = z.object({
  previousUpstreamSessionId: z.string(),
  previousSummarizedThroughEntry: z.number().int().nonnegative().optional(),
  // The compaction run this breadcrumb was pinned by. A run can swap more
  // than once (history grew under an iteration), and each swap's
  // "previous upstream" is the one the PREVIOUS swap just created, so
  // letting the second swap overwrite the breadcrumb aims rollback at an
  // already-compacted upstream while still calling itself a rollback.
  // Matching runIds is the signal to leave the pin where it is.
  runId: z.string().optional(),
});
export type RollbackBreadcrumb = z.infer<typeof RollbackBreadcrumb>;

// One upstream agent session this hydra session has occupied. A session
// rotates through many of these: every compaction swap, agent swap and
// cold resurrect abandons the current upstream and takes a fresh one.
//
// `rollbackBreadcrumb` above is a single-slot undo pointer that is
// deliberately cleared on the next turn, so it cannot answer "which
// upstream sessions did this session ever use". This list can, and is
// append-only for that reason.
//
// Why it has to be persisted rather than reconstructed: the upstream id
// is the only durable join key back to the agent's own cost ledger, and
// the transcript that would otherwise reveal it (via tool-call ids) gets
// rotated into archives and pruned. Once that happens a long-compacted
// session's early generations become permanently unattributable, and its
// cost silently under-reports.
// Why a generation BEGAN. Stamped on the entry being pushed, not on the
// one being retired, so the reason and the `startedAt` that dates it live
// on the same entry and "compactions" is a plain filter over the list.
// (The retiring entry's endedAt is the same instant, so nothing is lost.)
export const UpstreamGenerationReason = z.enum([
  "compaction",
  "agent-swap",
  "workspace-enter",
  "workspace-leave",
  "rollback",
  "restart",
  "cd",
]);
export type UpstreamGenerationReason = z.infer<typeof UpstreamGenerationReason>;

export const UpstreamGeneration = z.object({
  upstreamSessionId: z.string(),
  agentId: z.string(),
  // Absent on every entry written before this field existed, and on the
  // seeded back-fill entry. Consumers must treat an absent reason as
  // UNKNOWN rather than as any particular cause: counting unknowns as
  // compactions inflates the count with workspace moves and agent swaps,
  // and excluding them reports "never compacted" for a session that
  // demonstrably was. Report a count over unknowns as a lower bound —
  // same discipline as `inferred` below.
  reason: UpstreamGenerationReason.optional(),
  // Present on compaction rotations: which run produced this swap. Two
  // entries sharing a runId are two swaps of ONE `/hydra compact`, and
  // must be reported as one compaction: counting swaps tells a user who
  // compacted once that they compacted twice.
  runId: z.string().optional(),
  // Absent only on a back-filled entry seeded from a pre-existing record
  // on its first rotation after upgrade: that upstream's real start time
  // was never recorded, and guessing it (e.g. from the session's
  // createdAt) would be wrong for any session that had already rotated.
  // Consumers doing time-window attribution must refuse an entry with no
  // startedAt rather than assume a bound.
  startedAt: z.string().optional(),
  // Absent on the entry that is currently live. Set when rotated away.
  endedAt: z.string().optional(),
  // Spend on this generation, stamped when it is rotated away. This is the
  // durable record: history.jsonl and its archives are a ring buffer
  // (history-store compact()), so a long-lived session's early
  // usage_update rows are eventually discarded and that generation's cost
  // becomes unrecoverable from the transcript. Absent on the live entry
  // (still accruing) and on generations retired before this field existed.
  cost: z.number().nonnegative().optional(),
  // The session's lifetime spend at the instant this generation began.
  // `cost` above is derived from it: lifetimeAtClose - lifetimeCostAtStart.
  //
  // Needed because no per-generation spend figure exists to capture.
  // `currentUsage.costAmount` looks like one and isn't: it tracks the
  // agent PROCESS, and a generation outlives many of them. Every cold
  // resurrect (daemon restart, and the 1h idle timeout, which fires all
  // day on a session nobody is typing into) spawns a process whose
  // ledger restarts at $0, and reconcileCostLedger re-bases costAmount
  // mid-generation. Stamping it at rotation therefore recorded only the
  // spend since the LAST resurrect — measured at $106 stamped against
  // $543 actually spent on the session that surfaced this.
  //
  // The lifetime total is the one quantity that survives all of that:
  // conserved across every re-base, monotonic, and already persisted.
  // Differencing it is indifferent to how many processes a generation
  // burned through.
  //
  // Absent on generations opened before this field existed, whose `cost`
  // keeps its old (under-counted) meaning; there is no way to recover
  // the figure after the fact, so they are left as they are.
  lifetimeCostAtStart: z.number().nonnegative().optional(),
  // Context-window occupancy at the two ends of this generation's life,
  // in tokens. Each generation is a SEPARATE upstream session with its
  // own window, so these do not form a running total across the chain:
  // a compaction's whole purpose is that usedAtStart is far below the
  // previous generation's usedAtEnd. Read a pair as one sawtooth tooth,
  // never as a ladder step.
  //
  // Recorded because nothing else keeps them. `currentUsage` holds a
  // single snapshot of the LIVE generation and is overwritten at every
  // rotation, and the usage_update rows in history.jsonl age out of the
  // ring buffer — so without these, whether a compaction actually
  // reduced anything is unrecoverable an hour later.
  //
  // usedAtStart: occupancy once the generation is seeded and ready for
  // its first real turn (the synopsis seed for a compaction). Absent
  // when the opening figure was never observed — a rollback or restart
  // resumes an upstream whose context the agent has not yet reported,
  // and 0 there would read as "empty" when the session is anything but.
  usedAtStart: z.number().nonnegative().optional(),
  // usedAtEnd: last occupancy observed before rotating away. Absent on
  // the live entry (still accruing) and on any generation closed by a
  // daemon restart rather than a rotation, which banks nothing.
  usedAtEnd: z.number().nonnegative().optional(),
  // True when this entry was reconstructed after the fact rather than
  // recorded at rotation time (e.g. by matching externalized tool blobs
  // against the agent's own ledger). Reconstruction cannot certify
  // completeness, so a chain containing inferred entries is a lower
  // bound: treat its cost as ">=", never "=".
  inferred: z.boolean().optional(),
});
export type UpstreamGeneration = z.infer<typeof UpstreamGeneration>;

export const SessionRecord = z.object({
  version: z.literal(1),
  sessionId: z.string(),
  // Optional for back-compat with records written before this field
  // existed; mergeForPersistence generates one on next write so any
  // touched session converges to having a lineageId. A record that
  // never gets written again (truly cold and untouched) just won't
  // participate in lineage-based dedup, which is correct — it was
  // never exported, so no incoming bundle can claim its lineage.
  lineageId: z.string().optional(),
  upstreamSessionId: z.string(),
  // When non-empty, marks a session that was created by import and is
  // waiting for its first attach to bootstrap a fresh upstream agent
  // and replay the imported history as a takeover transcript. The
  // origin's local id at export time, kept for debuggability and as a
  // breadcrumb in `sessions list` (informational, not used for routing).
  importedFromSessionId: z.string().optional(),
  // Origin's agent-side session id at export time. Carried as a
  // breadcrumb and as the handle a future "connect back to origin"
  // feature would dial. Absent when the origin record had no upstream
  // bound (re-export of an imported, not-yet-attached session).
  importedFromUpstreamSessionId: z.string().optional(),
  // Hostname of the machine that exported the bundle we imported
  // (i.e. the most recent hop, not necessarily the true multi-hop
  // origin). Surfaced in the picker so imported rows don't look like
  // they materialized from nowhere.
  importedFromMachine: z.string().optional(),
  agentId: z.string(),
  cwd: z.string(),
  title: z.string().optional(),
  // Structured digest of the conversation, produced by the agent in the
  // same `runInternalPrompt` turn that regenerates the title. Persisted
  // here so picker / list_recent / archive bundles surface it without
  // re-asking the agent. Regenerated on idle-close, daemon shutdown,
  // picker T, and /hydra title with no arg — every regen caller checks
  // `summarizedThroughEntry` first and no-ops if history hasn't grown.
  synopsis: SessionSynopsis.optional(),
  // Persistent state for an in-flight async compaction job. Present from
  // the moment compaction is scheduled until the swap completes or is
  // abandoned. S2-S4 read this field; nothing else should invent state.
  compactionState: CompactionState.optional(),
  // Set after a compaction swap so the user can roll back within the
  // safe window (no new turns). Cleared on first post-swap agent turn,
  // on successful rollback, and when a subsequent swap supersedes it.
  rollbackBreadcrumb: RollbackBreadcrumb.optional(),
  // Append-only, oldest first. Optional for back-compat: records written
  // before this field existed have no lineage to recover, and the first
  // rotation after upgrade seeds it with the then-current upstream.
  //
  // These are INTERVALS, not a set: a rollback re-enters an upstream the
  // session already occupied, so the same upstreamSessionId can appear
  // more than once (A -> B -> A). Joining these against a per-upstream
  // cost ledger without deduping double-charges every rolled-back
  // upstream — use distinctUpstreamSessionIds() from usage-collapse.ts.
  upstreamGenerations: z.array(UpstreamGeneration).optional(),
  // history.length at the last successful snapshot regen. Idempotency
  // guard: if current history length <= this value, regen is a no-op.
  summarizedThroughEntry: z.number().int().nonnegative().optional(),
  agentArgs: z.array(z.string()).optional(),
  // Snapshot of "what is currently true about this session" carried in
  // meta.json so a late-attaching or cold-resurrected client can be
  // told via the attach response _meta without depending on history
  // replay of a snapshot-shaped notification.
  currentModel: z.string().optional(),
  currentMode: z.string().optional(),
  currentUsage: PersistedUsage.optional(),
  agentCommands: z.array(PersistedAgentCommand).optional(),
  agentModes: z.array(PersistedAgentMode).optional(),
  agentModels: z.array(PersistedAgentModel).optional(),
  // Current value of every agent-defined config option that isn't
  // model/mode (e.g. "effort"), keyed by configId. Those two have
  // dedicated fields above with restore-on-resurrect logic in
  // session-manager.ts; this is the generic equivalent for everything
  // else the agent advertises via config_option_update.
  configOptionValues: z.record(z.string(), z.string()).optional(),
  // One-shot flag set when `hydra agent sync` mints a row from an
  // agent-side session/list entry: signals that the first resurrect
  // should *keep* the agent's session/load replay (instead of draining
  // it) so the local history.jsonl gets populated from the agent's
  // memory. Cleared after that first resurrect completes.
  pendingHistorySync: z.boolean().optional(),
  // Breadcrumb set by `/hydra agent <id>` while the swap is in flight.
  // Names the target agent. The synthesis artifact lives on `synopsis`
  // and is generated in the target's idiom so resume-after-restart can
  // dispatch the swap immediately when history hasn't grown. Cleared
  // when the cross-agent swap completes (or the user re-targets).
  pendingAgentSwap: z.string().optional(),
  // Set when this session was spawned as a child by a transformer via
  // hydra-acp/child_session/spawn. Points to the spawning session's id.
  parentSessionId: z.string().optional(),
  // Set when this session was created by hydra-acp/session/fork.
  // forkedFromSessionId points to the local source session; forkedFromMessageId
  // is the resolved forkAt — the messageId of the turn_complete the slice
  // ended at. Kept so future UI can show "branched from turn N of session X".
  forkedFromSessionId: z.string().optional(),
  forkedFromMessageId: z.string().optional(),
  // The source's cwd, set only when the fork landed somewhere else (a
  // derived workspace, or an explicit cwd). Its copied context names paths
  // there, so the fork's first prompt tells the agent it moved.
  forkedFromCwd: z.string().optional(),
  side: SideInfoSchema.optional(),
  // When set, this fork session's background synopsis generation is in
  // progress ("running") or terminated abnormally ("failed"). Absent means
  // either not a synthesis fork, or synopsis already landed (check `synopsis`
  // field). Cleared (field removed) on successful completion so list
  // endpoints treat "absent" as the normal/quiet state.
  forkSynthesisState: z.enum(["running", "failed"]).optional(),
  // clientInfo from the process that issued session/new. Display only
  // since the `interactive` flag below; kept on the record for log
  // attribution and as the legacy hint inside effectiveInteractive
  // (pre-flag cat sessions can be recognised from this field).
  originatingClient: PersistedOriginatingClient.optional(),
  // The schedule run that created this session, kept after the schedule or its
  // run history is gone.
  scheduledBy: z.object({ scheduleId: z.string(), runId: z.string() }).optional(),
  // Tristate: true once the session has had a real turn, false when
  // explicitly created as ancillary (e.g. `hydra cat`), undefined for
  // pre-flag records / freshly-created sessions that haven't decided
  // yet. effectiveInteractive() in session-manager.ts is the single
  // resolver — every filter site goes through it.
  interactive: z.boolean().optional(),
  // User-set sort weight. Non-negative integer; 0 (or absent) is the
  // default "normal" priority, any positive value floats the session to
  // the top of the picker regardless of live/cold status. Higher values
  // win ties between two prioritised rows. Toggled from the picker with
  // `*`; no agent involvement, no broadcast — picker auto-refresh picks
  // it up on the next tick.
  priority: z.number().int().nonnegative().optional(),
  // User-set free-form labels, normalized by core/tags.ts. User-only: no
  // agent-facing way to set them. Absent = no tags.
  tags: z.array(z.string()).optional(),
  // Epoch ms when the last agent turn ended, and when a person last
  // looked at the session (set by clients through PATCH). The session is
  // unread while lastTurnEndedAt > readAt; an absent readAt reads as
  // read and is pinned when the next turn ends. Neither moves updatedAt.
  lastTurnEndedAt: z.number().int().nonnegative().optional(),
  readAt: z.number().int().nonnegative().optional(),
  // Caller-supplied environment variables to forward into the child
  // agent process on every spawn for this session (brand-new agent,
  // cold-resurrect, and respawn paths). Overwritten in full when a
  // session/new or session/attach arrives with a fresh
  // _meta["hydra-acp"].env map. Stored here so resurrect after a
  // daemon restart restores the same spawn-env.
  forwardedEnv: z.record(z.string(), z.string()).optional(),
  elicitationForms: z.boolean().optional(),
  // Set when this session runs in an isolated workspace rather than
  // directly in the directory the caller named. `cwd` above is then the
  // WORKSPACE path (the session's real working directory, which is what
  // the ACP field means and what the agent is actually spawned in), and
  // `workspace.sourceCwd` is the tree it was derived from.
  //
  // sourceCwd is not decoration. A workspace lives outside its source
  // tree, so the two share no path prefix and NOTHING may relate them by
  // prefix matching. This recorded edge is the only link, and both
  // session-list cwd filtering and per-directory cost attribution depend
  // on it. `snapshot` is provider-issued and OPAQUE: never parsed, never
  // assumed to be a sha. `vcs` is provider-specific display detail that
  // readers must tolerate being absent (a copy-provider workspace has no
  // branch).
  //
  // Persisted so a cold resurrect after a daemon restart puts the agent
  // back in the same workspace instead of silently falling back to the
  // source tree, which would leak edits into the user's checkout.
  workspace: PersistedWorkspace.optional(),
  // Per-session attention flags persisted to meta.json so cold-resurrected
  // sessions surface the correct awaitingInput state without depending on
  // history replay. Reconciled from disk on every load.
  attentionFlags: AttentionFlagArraySchema.default([]).optional(),
  // Per-extension persistent key-value bucket. Each top-level key is an
  // extension name (`processIdentity.name`); each nested map holds
  // arbitrary JSON keyed by that extension's own naming. Extensions can
  // ONLY read/write their own top-level bucket — the daemon enforces
  // this via bearer-derived namespacing in the REST/WS handlers, so
  // extensions physically can't touch each other's data.
  //
  // Lifecycle: preserved across cold/warm cycles and daemon restarts
  // (it's just a SessionRecord field). Reset to {} on user-visible
  // session forks (parent's state is bound to parent's identity;
  // silent inheritance has burned every system that tried it).
  // Preserved across compaction swap (same hydra sessionId, different
  // upstream — the identity that matters is the hydra one).
  //
  // Size cap: enforced at write time (see session-manager.ts). Rejects
  // writes that would push a single extension's bucket past the cap,
  // returned as an actionable error to the extension.
  extensionState: z.record(z.string(), z.record(z.string(), z.unknown())).default({}).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SessionRecord = z.infer<typeof SessionRecord>;

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

function assertSafeId(id: string): void {
  if (!SESSION_ID_PATTERN.test(id)) {
    throw new Error(`unsafe session id: ${id}`);
  }
}

// One row of the change index: the record file's mtime, or the moment
// the record was deleted. `deleted` rows stay in the index so a client
// polling with `since=` learns about the removal.
interface IndexEntry {
  mtimeMs: number;
  deleted: boolean;
}

export interface ChangedSince {
  records: SessionRecord[];
  removed: string[];
  cursor: number;
}

// File mtimes come from a coarser clock than Date.now() and can trail it.
const MTIME_LAG_MS = 20;

export class SessionStore {
  // id -> IndexEntry, seeded lazily from a readdir + stat on first use and
  // kept current by write()/delete()/touch(). Lets `since=` listings skip
  // reading every meta.json: only rows with mtime >= since are read.
  private index: Map<string, IndexEntry> | undefined;
  private indexSeed: Promise<void> | undefined;
  private readonly startedMs = Date.now() - MTIME_LAG_MS;

  async write(record: Omit<SessionRecord, "version">): Promise<void> {
    assertSafeId(record.sessionId);
    const full: SessionRecord = { version: 1, ...record };
    await writeJsonAtomic(paths.sessionFile(record.sessionId), full, {
      mode: 0o600,
    });
    await this.reindex(record.sessionId);
  }

  // Advance a record's mtime without rewriting it. Used when a session
  // cools down: nothing in the record changes, but its list entry does
  // (warm -> cold), and a `since=` client only sees rows whose mtime moved.
  async touch(sessionId: string): Promise<void> {
    if (!SESSION_ID_PATTERN.test(sessionId)) {
      return;
    }
    const now = new Date();
    try {
      await fs.utimes(paths.sessionFile(sessionId), now, now);
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code !== "ENOENT") {
        throw err;
      }
      return;
    }
    await this.reindex(sessionId);
  }

  // Record a deletion that happened before this index existed (seeded
  // from tombstones at daemon startup). Never overrides a live row.
  async markDeleted(sessionId: string, atMs: number): Promise<void> {
    await this.ensureIndex();
    const current = this.index!.get(sessionId);
    if (current && !current.deleted) {
      return;
    }
    if (current && current.mtimeMs >= atMs) {
      return;
    }
    this.index!.set(sessionId, { mtimeMs: atMs, deleted: true });
  }

  // Newest mtime the index knows about, never older than this store. A client that passes this back as
  // `since` gets every row that changed after the listing it was issued
  // with; a row stamped exactly at the cursor is re-sent, so callers merge
  // idempotently rather than treating a re-sent row as a change.
  async cursor(): Promise<number> {
    await this.ensureIndex();
    let max = this.startedMs;
    for (const entry of this.index!.values()) {
      if (entry.mtimeMs > max) {
        max = entry.mtimeMs;
      }
    }
    return max;
  }

  async listChangedSince(sinceMs: number): Promise<ChangedSince> {
    const cursor = await this.cursor();
    // An older cursor is from a previous run, whose warm rows may have gone
    // cold without their records moving.
    const from = sinceMs < this.startedMs ? 0 : sinceMs;
    const changed: string[] = [];
    const removed: string[] = [];
    for (const [id, entry] of this.index!) {
      if (entry.mtimeMs < from) {
        continue;
      }
      if (entry.deleted) {
        removed.push(id);
      } else {
        changed.push(id);
      }
    }
    const settled = await Promise.all(
      changed.map((id) => this.read(id).catch(() => undefined)),
    );
    const records: SessionRecord[] = [];
    for (const record of settled) {
      if (record) {
        records.push(record);
      }
    }
    return { records, removed, cursor };
  }

  async ensureIndex(): Promise<void> {
    if (this.index) {
      return;
    }
    if (!this.indexSeed) {
      this.indexSeed = this.seedIndex();
    }
    await this.indexSeed;
  }

  private async seedIndex(): Promise<void> {
    const index = new Map<string, IndexEntry>();
    let entries: string[] = [];
    try {
      entries = await fs.readdir(paths.sessionsDir());
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code !== "ENOENT") {
        throw err;
      }
    }
    await Promise.all(
      entries.map(async (id) => {
        if (!SESSION_ID_PATTERN.test(id)) {
          return;
        }
        try {
          const st = await fs.stat(paths.sessionFile(id));
          index.set(id, { mtimeMs: st.mtimeMs, deleted: false });
        } catch {
          // No meta.json (transcript-only dir, or racing a delete).
        }
      }),
    );
    this.index = index;
  }

  // Refresh one row from disk. A no-op until something has asked for the
  // index; while the seed is in flight, wait for it so a write that raced
  // the seed's stat still lands with its final mtime.
  private async reindex(sessionId: string): Promise<void> {
    if (!this.indexSeed) {
      return;
    }
    await this.indexSeed;
    try {
      const st = await fs.stat(paths.sessionFile(sessionId));
      this.index!.set(sessionId, { mtimeMs: st.mtimeMs, deleted: false });
    } catch {
      // Deleted between write and stat; delete() records that.
    }
  }

  async read(sessionId: string): Promise<SessionRecord | undefined> {
    if (!SESSION_ID_PATTERN.test(sessionId)) {
      return undefined;
    }
    const parsed = await readJsonSafe(paths.sessionFile(sessionId));
    if (parsed === undefined) {
      return undefined;
    }
    try {
      return SessionRecord.parse(parsed);
    } catch {
      return undefined;
    }
  }

  async delete(sessionId: string): Promise<void> {
    if (!SESSION_ID_PATTERN.test(sessionId)) {
      return;
    }
    if (this.indexSeed) {
      await this.indexSeed;
      this.index!.set(sessionId, { mtimeMs: Date.now(), deleted: true });
    }
    try {
      await fs.unlink(paths.sessionFile(sessionId));
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code !== "ENOENT") {
        throw err;
      }
    }
    // Best-effort cleanup: if no other tenant (transcript, etc.) is
    // left in the session dir, drop it. Both this and
    // TranscriptStore.delete attempt this; whichever runs last (after
    // both files are gone) is the one that succeeds.
    try {
      await fs.rmdir(paths.sessionDir(sessionId));
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code !== "ENOENT" && e.code !== "ENOTEMPTY") {
        throw err;
      }
    }
  }

  // Find a persisted session by lineageId. Used by SessionManager.import
  // to detect bundles that have already been imported (lineageId match)
  // so we can either error out or, with replace:true, overwrite.
  // Returns undefined if no record has that lineageId. Records that
  // pre-date the lineageId field simply don't match — which is
  // correct: they were never exported, so no incoming bundle can
  // legitimately claim their lineage.
  async findByLineageId(lineageId: string): Promise<SessionRecord | undefined> {
    if (lineageId.length === 0) {
      return undefined;
    }
    const all = await this.list().catch(() => []);
    for (const record of all) {
      if (record.lineageId === lineageId) {
        return record;
      }
    }
    return undefined;
  }

  async list(): Promise<SessionRecord[]> {
    let entries: string[];
    try {
      entries = await fs.readdir(paths.sessionsDir());
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code === "ENOENT") {
        return [];
      }
      throw err;
    }
    // Read all per-session meta.json files in parallel. The previous
    // serial loop was O(N) sequential fs ops; on long-lived installs
    // (1000+ sessions) that added ~100ms per list() call and got
    // hammered by the extension pollers. Parallel reads keep the same
    // ordering semantics (the caller doesn't depend on directory order)
    // and let the kernel coalesce dirent stats.
    const settled = await Promise.all(
      entries.map((entry) =>
        // Each session is a directory under sessions/; non-conforming
        // names get filtered by assertSafeId via read().
        this.read(entry).catch(() => undefined),
      ),
    );
    const records: SessionRecord[] = [];
    for (const record of settled) {
      if (record) {
        records.push(record);
      }
    }
    return records;
  }
}

export function recordFromMemorySession(args: {
  sessionId: string;
  lineageId?: string;
  upstreamSessionId: string;
  importedFromSessionId?: string;
  importedFromUpstreamSessionId?: string;
  importedFromMachine?: string;
  agentId: string;
  cwd: string;
  title?: string;
  synopsis?: SessionSynopsis;
  summarizedThroughEntry?: number;
  agentArgs?: string[];
  currentModel?: string;
  currentMode?: string;
  currentUsage?: PersistedUsage;
  agentCommands?: PersistedAgentCommand[];
  agentModes?: PersistedAgentMode[];
  agentModels?: PersistedAgentModel[];
  configOptionValues?: Record<string, string>;
  pendingHistorySync?: boolean;
  pendingAgentSwap?: string;
  parentSessionId?: string;
  forkedFromSessionId?: string;
  forkedFromMessageId?: string;
  forkedFromCwd?: string;
  side?: SideInfo;
  forkSynthesisState?: "running" | "failed";
  originatingClient?: PersistedOriginatingClient;
  scheduledBy?: { scheduleId: string; runId: string };
  interactive?: boolean;
  priority?: number;
  tags?: string[];
  lastTurnEndedAt?: number;
  readAt?: number;
  forwardedEnv?: Record<string, string>;
  elicitationForms?: boolean;
  workspace?: PersistedWorkspace;
  compactionState?: CompactionState;
  rollbackBreadcrumb?: RollbackBreadcrumb;
  upstreamGenerations?: UpstreamGeneration[];
  attentionFlags?: AttentionFlag[];
  extensionState?: Record<string, Record<string, unknown>>;
  createdAt?: string;
  updatedAt?: string;
}): Omit<SessionRecord, "version"> {
  const now = new Date().toISOString();
  const createdAt = args.createdAt ?? now;
  // Seed the first generation at creation so the chain is complete and
  // timestamped from the start. Without this, a session's original
  // upstream only gets back-filled on its first rotation, and by then
  // its start time is no longer knowable — leaving every session's
  // earliest generation unbounded for time-window attribution.
  //
  // An import-pending record carries upstreamSessionId="" as a sentinel
  // (no upstream exists yet); it gets its first entry when the first
  // attach bootstraps a real agent session.
  // The seeded entry gets an opening spend figure only when the record
  // demonstrably has not spent anything yet, which is true at creation
  // and false for a legacy record being back-filled on its first write.
  // For the legacy case both available answers are wrong — 0 bills the
  // whole session to this one generation, the current total bills it
  // nothing — so it abstains and that generation keeps the old
  // last-agent-process figure. New sessions get an exact chain.
  const lifetimeSoFar =
    (args.currentUsage?.cumulativeCost ?? 0) + (args.currentUsage?.costAmount ?? 0);
  const upstreamGenerations =
    args.upstreamGenerations ??
    (args.upstreamSessionId
      ? [
          {
            upstreamSessionId: args.upstreamSessionId,
            agentId: args.agentId,
            startedAt: createdAt,
            ...(lifetimeSoFar === 0 ? { lifetimeCostAtStart: 0 } : {}),
          },
        ]
      : []);
  return {
    sessionId: args.sessionId,
    lineageId: args.lineageId,
    upstreamSessionId: args.upstreamSessionId,
    importedFromSessionId: args.importedFromSessionId,
    importedFromUpstreamSessionId: args.importedFromUpstreamSessionId,
    importedFromMachine: args.importedFromMachine,
    agentId: args.agentId,
    cwd: args.cwd,
    title: args.title,
    synopsis: args.synopsis,
    summarizedThroughEntry: args.summarizedThroughEntry,
    compactionState: args.compactionState,
    rollbackBreadcrumb: args.rollbackBreadcrumb,
    upstreamGenerations,
    agentArgs: args.agentArgs,
    currentModel: args.currentModel,
    currentMode: args.currentMode,
    currentUsage: args.currentUsage,
    agentCommands: args.agentCommands,
    agentModes: args.agentModes,
    agentModels: args.agentModels,
    configOptionValues: args.configOptionValues,
    pendingHistorySync: args.pendingHistorySync,
    pendingAgentSwap: args.pendingAgentSwap,
    parentSessionId: args.parentSessionId,
    forkedFromSessionId: args.forkedFromSessionId,
    forkedFromMessageId: args.forkedFromMessageId,
    forkedFromCwd: args.forkedFromCwd,
    side: args.side,
    forkSynthesisState: args.forkSynthesisState,
    originatingClient: args.originatingClient,
    scheduledBy: args.scheduledBy,
    interactive: args.interactive,
    priority: args.priority,
    tags: args.tags,
    lastTurnEndedAt: args.lastTurnEndedAt,
    readAt: args.readAt,
    forwardedEnv: args.forwardedEnv,
    elicitationForms: args.elicitationForms,
    workspace: args.workspace,
      attentionFlags: args.attentionFlags ?? [],
    extensionState: args.extensionState ?? {},
    createdAt,
    updatedAt: args.updatedAt ?? now,
  };
}

void path;
