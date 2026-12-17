// The TerminalHost interface: the program hydra is running inside.
//
// "Terminal host" rather than "multiplexer" or "terminal" because the set is
// heterogeneous — tmux, zellij and screen are multiplexers, wezterm, kitty
// and iTerm2 are emulators — and no category name is true of all of them. What
// they have in common is a relationship: they own the pane hydra is in, and
// they can be asked to open another one, rename its container, and show
// something about us.
//
// ---------------------------------------------------------------------
// WHAT IS DELIBERATELY NOT BEHIND THIS INTERFACE
//
// OSC 7 (cwd), OSC 9;4 (progress), OSC 1337 user vars, the window title.
// Those work in every terminal with no adapter at all, are already
// implemented elsewhere (terminal-user-var.ts, format.ts,
// writeProgressIndicator), and form the universal baseline this interface
// sits ABOVE. A TerminalHost enriches; it never becomes the only channel.
// ---------------------------------------------------------------------

/**
 * Semantic activity of the session this pane is showing.
 *
 * Note `unknown` is a real, useful value rather than an error case: it's
 * what a pane reports when it isn't presenting a session at all (picker
 * up), which is different from "idle".
 */
export type AgentActivity = "idle" | "working" | "blocked" | "unknown";

/**
 * Who caused a turn.
 *
 *   self   — this pane's own composer.
 *   client — another attached client delivered the prompt (the TUI in
 *            another pane, the Slack bridge, the browser). Also covers a
 *            label-only send from an external program (`sentBy.fromLabel`
 *            with no resolved session, e.g. "jenkins:12847"): something
 *            delivered it and named itself, which is the same question
 *            `name` answers.
 *   peer    — the prompt carried a resolved `sentBy.fromSession`, so another
 *            hydra session was behind it. Strictly a resolved session id;
 *            see PROTOCOL.md "Prompt provenance".
 *   agent   — no prompt at all. The agent resumed itself after a background
 *            task finished; see PROTOCOL.md "Agent-initiated turns".
 *
 * Deliberately only four values. `sentBy` is self-asserted and the protocol's
 * trust posture is explicit that provenance is not identity proof, so finer
 * classification here (human vs automation behind a `client`) would be
 * inventing certainty we don't have. A consumer that wants to guess has
 * `turnLabel`.
 */
export type TurnOrigin = "self" | "client" | "peer" | "agent";

/**
 * Everything a host might want to display about the current session.
 *
 * DECLARATIVE, NOT EVENTS. Core merges the TUI's funnels, derives this,
 * diffs it against what was last sent, and only then calls `report()`.
 * Separate `updateTitle`/`updateStatus` methods would push that diffing
 * onto every adapter — and the banner funnel ticks at 1Hz while a turn
 * runs, so an adapter that forgot to dedupe would hammer its transport
 * once a second forever.
 *
 * SEMANTIC, NOT A WIRE FORMAT. There is deliberately no `tokens` bag here:
 * arbitrary key/values are one host's concept, and putting them in the
 * interface would make every other adapter implement someone else's schema.
 * Each adapter decides how to express these fields — as tokens, as user
 * vars, as a status-line variable, or not at all.
 */
export interface TerminalHostSnapshot {
  state: AgentActivity;
  /**
   * The session the pane is CURRENTLY attached to.
   *
   * Published so external tooling can ask a host "which hydra session is
   * this pane showing right now" — `tmux-hardcopy.sh` and its herdr
   * equivalent both hinge on it. It has to ride the snapshot rather than
   * being read from argv or the environment, because the TUI switches
   * sessions in-process: `hydra tui --session X` keeps X in argv forever
   * while this field follows the switch.
   *
   * Never null in practice — report.ts refuses to flush before it knows
   * the session — but typed like its neighbours so hosts don't have to
   * care about that invariant.
   */
  sessionId: string | null;
  /** Already resolved by core, including the fall back to a cwd label. */
  title: string | null;
  /** The SESSION's cwd (not the pane process's — they diverge on switch). */
  cwd: string | null;
  /** Agent kind, e.g. "claude-code". Never the host's notion of an agent. */
  agent: string | null;
  model: string | null;
  /** Pre-formatted, e.g. "$1.23". Null when there's no cost to show. */
  cost: string | null;
  /** Queued prompt count; null rather than 0 when there's nothing queued. */
  queued: number | null;
  /**
   * Who caused the MOST RECENT turn. Null before this pane has seen one.
   *
   * DESCRIBES THE MOST RECENT TURN, NOT AN IN-FLIGHT ONE, and deliberately
   * survives that turn's end. `state` says whether a turn is running; this
   * says who started the turn `state` is talking about. So the single report
   * that carries `working -> idle` also carries who started the work that
   * just finished, and a consumer deciding whether a completion is worth
   * announcing can decide from that one report. Clearing it on completion
   * would push "remember the previous report" onto every consumer, for no
   * gain: "who started the turn that is no longer running" is still a
   * well-formed fact.
   *
   * PUBLISHED, NOT ACTED ON. Nothing in hydra branches on this — `state` is
   * derived exactly as it was before this field existed, including for
   * `agent`-origin turns, which still report `working`. It exists so a host
   * (or anything reading a host's published state) can tell an
   * agent-initiated completion from one a human is waiting on. Any policy
   * belongs on the consumer's side of the interface.
   *
   * Null also means "adopted a turn already in flight" — after a reconnect
   * the daemon tells us a turn is running but not who started it, and
   * inheriting the previous turn's origin there would be a fabrication.
   */
  turnOrigin: TurnOrigin | null;
  /**
   * Human-readable detail about that turn's origin, or null when there is
   * nothing more specific than the origin word.
   *
   * By origin: the background task that woke the agent (`agent`), the peer
   * session's title (`peer`), the delivering client's name or asserted label
   * (`client`). Never set for `self` — the pane the user is looking at needs
   * no attribution.
   *
   * Free-form and agent/client-authored, so treat it as display text: no
   * consumer should branch on its contents.
   */
  turnLabel: string | null;
}

/**
 * What a host can actually do.
 *
 * Explicit rather than inferred from which optional methods exist, because
 * some capabilities are runtime facts a method's presence can't express:
 * kitty has `set-tab-title`, but only when the user enabled
 * `allow_remote_control`. An adapter needs to be able to say "I have the
 * method and it won't work here".
 *
 * Callers must treat an absent capability as FEATURE ABSENT, not as
 * "degrade gracefully". For anything that overwrites user-visible state
 * this is load-bearing: zellij can't read a tab label back, so the
 * ownership guard can't run, and a best-effort write there would silently
 * stomp the user's own tab name.
 */
export interface TerminalHostCapabilities {
  /** Can launch a command in a new tab/window. Gates the picker's ^t. */
  openTab: boolean;
  /**
   * Can launch beside the current pane.
   *
   * Separate from openTab because it isn't a parameter, it's a different
   * ability. Some hosts can only build a tab wholesale, so "put a pane
   * beside this one" would mean rebuilding the current tab and killing the
   * pane you're sitting in; others split natively. A
   * `where: "tab" | "split"` argument would hide that behind a silent
   * downgrade.
   */
  split: boolean;
  /** Can BOTH read and write the tab label. Read-only or write-only is false. */
  label: boolean;
  /** Can report session status (state/title/tokens/…) at all. */
  report: boolean;
  /**
   * Can find the pane already showing a given session and jump to it.
   *
   * Distinct from openTab rather than folded into it, because the two
   * differ in what they promise about the result: openTab always produces
   * a NEW view, reveal produces the EXISTING one or nothing. A host that
   * could only do the former would, asked to reveal, quietly hand back a
   * second pane on the same session — the exact duplicate this exists to
   * prevent.
   *
   * Requires the host to answer a reverse lookup over what hydra has
   * already published to it, so it is only true where reporting a session
   * id round-trips: herdr's `session` token, tmux's `@hydra_session`.
   */
  reveal: boolean;
  /**
   * Can say whether this pane is the one in view, and announce changes.
   *
   * For hosts that do not forward terminal focus reports (DECSET 1004) to
   * the program in a pane. tmux does forward them, so it needs no answer
   * here; herdr does not, so a pane there never hears that its tab was
   * switched away. Optional: absent is the same as false.
   */
  focus?: boolean;
}

/** A command to launch, fully assembled by core. */
export interface OpenTabSpec {
  /** Tab/window label to give the new container. */
  label: string;
  /** argv, launched directly — no shell, so nothing needs escaping. */
  argv: string[];
  /** Working directory, or undefined to inherit. Always absolute if set. */
  cwd?: string | undefined;
  /**
   * Extra environment for the new pane.
   *
   * Core uses this to hand the child its tab-label ownership marker, so
   * that policy stays in core rather than being re-derived per adapter.
   */
  env?: Record<string, string> | undefined;
}

export interface OpenTabResult {
  ok: boolean;
  /** Present when ok is false; shown to the user, so keep it readable. */
  error?: string;
}

/** What core needs to know about a tab before it may rename it. */
export interface TabLabelView {
  label: string;
  /**
   * Whether the host generated this label rather than a human choosing it,
   * when the host can answer authoritatively.
   *
   * Preferred over isAutoLabel when present. Some hosts track this as a fact
   * rather than a naming convention — tmux has a per-window
   * `automatic-rename` flag, so it can simply say, where herdr can only
   * infer from the string. Omitted means "I don't know, use isAutoLabel".
   */
  auto?: boolean;
  /**
   * Panes in this tab. Core refuses to rename a split tab: no single
   * pane's session has a claim on the whole tab's name, and a second
   * hydra in the other pane would fight over it.
   */
  paneCount: number;
}

/**
 * One terminal host adapter.
 *
 * Every method may reject or throw; callers wrap each call in try/catch
 * plus a timeout and never await one in a render path. That discipline
 * lives with the CALLER on purpose — an adapter can be a user-supplied
 * module loaded into the TUI process, sharing it with the alt-screen
 * render loop and the raw stdin handler, so "the adapter is well behaved"
 * is not a safe assumption to build on.
 */
export interface TerminalHost {
  /** Stable id, used in logs and as the config/override key. */
  readonly id: string;
  readonly caps: TerminalHostCapabilities;

  /** Push the current snapshot. Called only when something changed. */
  report(snapshot: TerminalHostSnapshot): Promise<void>;

  /**
   * Withdraw everything published about the session.
   *
   * Not cosmetic: a host that shows agent state has no way to notice this
   * pane's hydra is gone, so anything left behind stays until the pane
   * dies. Awaited by core on exit; fire-and-forget on suspend.
   *
   * CALLED MORE THAN ONCE PER PROCESS. Two situations, not one:
   *
   *   - TUI exit, the obvious one.
   *   - Whenever the picker opens. A pane showing a picker is not showing
   *     a session, so it stops being an agent until one is chosen. Expect
   *     release/report cycles at user speed, and keep this cheap enough
   *     to run on every picker toggle.
   *
   * Withdraw EVERYTHING, not just liveness state. Anything a host
   * publishes that an external consumer might act on has to go: herdr's
   * `release_agent` drops the agent label but deliberately leaves tokens
   * and title in place, so HerdrHost nulls its whole token map first.
   * A session id left behind sends tooling off to the wrong session.
   *
   * A host cannot currently tell the two cases apart, because nothing has
   * needed to: core owns the only asymmetry, restoring the tab label on
   * exit but parking it on "hydra" while the picker is up. A host that
   * needs the distinction — one holding a resource too expensive to give
   * up for a picker toggle, say — is the point at which this should grow
   * a reason argument.
   */
  release(): Promise<void>;

  /** Launch argv in a new tab. Required when caps.openTab. */
  openTab?(spec: OpenTabSpec): Promise<OpenTabResult>;

  /** Launch argv beside this pane. Required when caps.split. */
  splitTab?(spec: OpenTabSpec): Promise<OpenTabResult>;

  /**
   * Focus the pane already showing `sessionId`. Required when caps.reveal.
   *
   * Returns whether it found one, so the caller can fall back to opening a
   * tab. Resolving false is an ordinary answer, not a failure.
   *
   * ONE METHOD RATHER THAN find + focus. Splitting it would leak a
   * host-shaped pane reference into this interface, and would open a window
   * between the two calls in which the pane can close or switch sessions —
   * both hosts can decide and act within a single operation, so neither cost
   * buys anything.
   *
   * A pane counts only while it is CURRENTLY attached to that session. The
   * lookup runs against live published state (herdr's token map, tmux's pane
   * options), which the TUI withdraws on switch and on exit, so a pane whose
   * hydra has moved on or died is correctly invisible here. Anything cached
   * or written once at launch would send the user to the wrong pane, which
   * is worse than opening a redundant one.
   *
   * May match THIS pane, in which case the host should still report true:
   * "already looking at it" is a successful reveal, and the alternative —
   * excluding self — would make the caller open a duplicate tab on the
   * session it is already showing.
   *
   * When several panes show the same session (multi-client attach is
   * normal), pick deterministically and prefer the nearest: same tab, then
   * same workspace/window, then a stable tiebreak. An arbitrary choice would
   * send the user somewhere different each press.
   */
  revealSession?(sessionId: string): Promise<boolean>;

  /**
   * Whether this pane is the one in view right now. Required when
   * caps.focus. Null when the host cannot tell.
   *
   * Says nothing about the terminal window itself: a host can count its
   * active pane as focused while the whole window is in the background.
   */
  isFocused?(): Promise<boolean | null>;

  /**
   * Calls `listener` whenever this pane gains or loses the host's focus,
   * until the returned function is called. Required when caps.focus.
   */
  onFocusChange?(listener: (focused: boolean) => void): () => void;

  /** Read this pane's tab label. Required when caps.label. */
  readLabel?(): Promise<TabLabelView | null>;

  /** Set this pane's tab label. Required when caps.label. */
  writeLabel?(label: string): Promise<boolean>;

  /**
   * Set the tab label and publish `snapshot` in one operation, so a tab bar
   * that renders both never shows one ahead of the other. Optional: without
   * it the label and the report go out separately.
   */
  writeLabelWithReport?(label: string, snapshot: TerminalHostSnapshot): Promise<boolean>;

  /**
   * Whether `label` is one this host generated rather than one a human
   * chose. Per-adapter because the conventions differ sharply: some number
   * their tabs, tmux names them after the running command ("zsh", "node"),
   * zellij uses "Tab #1". Required when caps.label.
   *
   * Only consulted when readLabel() did not return an authoritative `auto`.
   * Answer conservatively (false) when unsure: the cost of a false negative
   * is a tab that doesn't follow the title, the cost of a false positive is
   * stomping a name the user chose.
   */
  isAutoLabel?(label: string): boolean;
}

/**
 * A detectable adapter.
 *
 * `detect` is separate from `create` so probing costs nothing and never
 * instantiates a transport for a host we aren't in.
 */
export interface TerminalHostCandidate {
  id: string;
  /** Env vars this host uses to name a pane — see core/scrub-env.ts. */
  paneScopedEnv: readonly string[];
  detect(env: NodeJS.ProcessEnv): boolean;
  create(): TerminalHost;
}
