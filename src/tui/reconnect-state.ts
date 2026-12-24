// Helpers for state the TUI rebuilds after a daemon reconnect.
//
// Each session/attach mints a fresh clientId on the daemon side. The TUI
// caches that id in `ownClientId` so it can recognize own-originated
// broadcasts (prompt_queue_added, prompt_amended, ...) and bind them to
// local FIFO entries. On a transparent reconnect the daemon mints a NEW
// clientId — if the cache isn't refreshed the FIFO binding silently
// stops working, prompts never echo to scrollback, and (depending on
// subsequent permission/queue races) the prompt area can appear locked.
// See onReconnect in app.ts.

export interface ReattachResponseFields {
  // Echoed by the daemon when it could honor the requested historyPolicy.
  // Falls back to "full" when an after_message cutoff couldn't be found.
  appliedPolicy?: string;
  // The fresh clientId the daemon assigned to this attach. Always present
  // on a healthy daemon, but parsed defensively so a malformed response
  // doesn't wipe the cached id.
  clientId?: string;
  // Epoch-ms of the in-flight turn's start, or undefined if the daemon
  // considers the session idle. Used by onReconnect to reconcile
  // pendingTurns: if the daemon is idle but the TUI still has pendingTurns
  // > 0 (turn_complete was never emitted before the daemon restarted),
  // snap pendingTurns to 0 so the banner clears.
  turnStartedAt?: number;
  // Epoch-ms the oldest armed background task was armed, and how many are
  // armed. Both needed, and neither inferable from the other: a count of 0
  // is how the daemon says "nothing armed" (which must clear a running
  // clock the TUI is still showing), while an absent count means the daemon
  // is too old to say and the prior value must be kept. A reconnect is the
  // main way a client's armed state goes stale — the session it reattaches
  // to may be a NEW Session object whose in-memory armed map starts empty
  // and which never announces that, because the daemon only broadcasts on
  // a mutation.
  armedSince?: number;
  armedTasks?: number;
  // The set itself, for the background gadget. Same absent-versus-empty
  // rule as the count: `[]` clears the panel, absent leaves it alone.
  // Deliberately untyped here: reconnect-state is a shape extractor, and
  // the sidebar conversion lives with the other wire converters in app.ts.
  armedTaskList?: unknown[];
  // Slash commands still running beside the turn. Absent means none.
  runningCommands?: unknown[];
}

// Pull the fields we care about out of a session/attach response result.
// Anything missing or of the wrong type is simply absent in the return
// value — callers decide what to do (typically: keep the prior value).
export function parseReattachResponse(result: unknown): ReattachResponseFields {
  const out: ReattachResponseFields = {};
  if (!result || typeof result !== "object") {
    return out;
  }
  const r = result as Record<string, unknown>;
  if (typeof r.historyPolicy === "string") {
    out.appliedPolicy = r.historyPolicy;
  }
  if (typeof r.clientId === "string" && r.clientId.length > 0) {
    out.clientId = r.clientId;
  }
  const meta = r._meta;
  if (meta && typeof meta === "object") {
    const hydra = (meta as Record<string, unknown>)["hydra-acp"];
    if (hydra && typeof hydra === "object") {
      const h = hydra as Record<string, unknown>;
      const ts = h.turnStartedAt;
      if (typeof ts === "number") {
        out.turnStartedAt = ts;
      }
      if (typeof h.armedSince === "number" && h.armedSince > 0) {
        out.armedSince = h.armedSince;
      }
      // Accepts 0, unlike every other field here: it is the daemon's way of
      // saying nothing is armed.
      if (typeof h.armedTasks === "number" && h.armedTasks >= 0) {
        out.armedTasks = h.armedTasks;
      }
      // Accepts [] for the same reason.
      if (Array.isArray(h.armedTaskList)) {
        out.armedTaskList = h.armedTaskList;
      }
      if (Array.isArray(h.runningCommands)) {
        out.runningCommands = h.runningCommands;
      }
    }
  }
  return out;
}

// True when the drift-reconcile snap inside the turn-complete handler
// should fire. The snap exists for genuine drift (e.g. a daemon restart
// dropped a turn_complete and left pendingTurns stuck above 0). It must
// NOT fire while applying replayed historical turn_completes during an
// attach drain — there pendingTurns being above 0 means the most recent
// prompt_received in history hasn't been paired yet, which is correct
// state, not drift. The other inputs distinguish a real turn boundary
// (no queued prompt, no own prompt awaiting, no in-flight head) from a
// boundary where some local signal already says we're mid-turn.
//
// `amended` is the cancel-half of an amend (M1→M2): the daemon always
// splices a replacement turn behind it, so this is never an idle
// boundary even though every other signal can look idle in the gap
// (the replacement isn't in queueCache yet — its chip paint is deferred
// — turnInFlight is null when amending a turn this TUI didn't start via
// runPrompt, and currentHeadMessageId is cleared just above the call).
// Snapping here would zero pendingTurns and pin the banner to "ready"
// for the whole replacement turn. The eventual non-amended turn_complete
// that ends the chain still triggers the snap, so the safety net holds.
export function shouldDriftSnap(args: {
  pendingTurns: number;
  queueSize: number;
  ownTurnInFlight: boolean;
  hasInFlightHead: boolean;
  replayDraining: boolean;
  amended: boolean;
}): boolean {
  return (
    !args.replayDraining &&
    !args.amended &&
    args.pendingTurns > 0 &&
    args.queueSize === 0 &&
    !args.ownTurnInFlight &&
    !args.hasInFlightHead
  );
}

// Result of reconciling local pendingTurns/banner state against the
// daemon's authoritative turnStartedAt after an attach (initial or
// reconnect). Both directions of disagreement get a fix:
//   - daemon busy, local idle  → bump pendingTurns up, banner busy
//   - daemon idle, local busy  → snap pendingTurns to 0, banner ready
// busySince is populated whenever the result banner is "busy" so the
// elapsed counter can tick from the real turn start rather than from
// attach time.
export interface AttachReconcile {
  pendingTurnsDelta: number;
  banner: "busy" | "ready";
  busySince?: number;
}

// True when a wasNew tool call should anchor a fresh live tools block.
//
// Only a genuine tool_call start may do this. A tool_call_update for an id
// the client has never seen is not a new call, it's the tail of one whose
// own tool_call fell outside the replay window — most often a still-armed
// background exec surviving a reattach. Anchoring on it wedges the block
// open forever: it stamps "started" at the moment this update happened
// rather than the real start, and since the real start already came and
// went, no turn boundary keyed to it will ever arrive to freeze the block.
export function shouldAnchorToolsBlock(args: {
  blockOpen: boolean;
  isStart: boolean;
}): boolean {
  return !args.blockOpen && args.isStart;
}

export function computeAttachReconcile(args: {
  daemonTurnStartedAt: number | undefined;
  pendingTurns: number;
}): AttachReconcile {
  if (args.daemonTurnStartedAt !== undefined) {
    const delta = args.pendingTurns === 0 ? 1 : 0;
    return {
      pendingTurnsDelta: delta,
      banner: "busy",
      busySince: args.daemonTurnStartedAt,
    };
  }
  const delta = args.pendingTurns > 0 ? -args.pendingTurns : 0;
  return { pendingTurnsDelta: delta, banner: "ready" };
}
