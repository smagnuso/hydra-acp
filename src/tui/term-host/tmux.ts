// tmux as a TerminalHost.
//
// Everything tmux-specific lives here. The interesting difference from the
// herdr adapter isn't the feature set, it's the shape of the transport:
// herdr is a long-lived unix socket speaking JSON-RPC, tmux is a subprocess
// per call. Core doesn't know or care, which is the point.
//
// ---------------------------------------------------------------------
// FOUR TMUX BEHAVIOURS THAT DRIVE THIS FILE
//
// 1. WINDOW COMMANDS REJECT A PANE TARGET. `new-window -t %3` fails outright
//    with "can't specify pane here" — the target must be a session (or a
//    window). So we resolve our pane's session id once and target that.
//    Targeting *something* explicitly is not optional: with no -t, tmux acts
//    on the client's current window, so a background hydra would create
//    windows in, and rename, whatever the user happens to be looking at.
//    That is the wrong-pane bug class this whole area already produced once.
//
// 2. `automatic-rename` IS A FACT, NOT A GUESS. tmux tracks per window
//    whether the name is one it generated (after the running command, e.g.
//    "zsh", "node") or one someone set. So this adapter can answer the
//    ownership question authoritatively via TabLabelView.auto instead of
//    pattern-matching the string the way herdr must.
//
//    The corollary matters too: `rename-window` CLEARS automatic-rename for
//    that window, permanently. So our first rename takes the window out of
//    tmux's naming entirely — see the note on restore below.
//
// 3. ARGV IS PRESERVED VERBATIM. Given multiple arguments tmux execs them
//    directly rather than re-parsing through a shell — verified with an
//    argument containing `$(...)`, backticks and quotes, which arrived at
//    the child byte-identical. So, as with herdr, nothing needs escaping and
//    a prompt can be passed as a plain argv element.
//
// 4. COMMANDS CHAIN IN ONE INVOCATION. A literal ";" argument separates
//    commands, so a whole report is one spawn rather than one per key.
//    Without this, `report` would fork seven processes per change.
// ---------------------------------------------------------------------
//
// NOT IMPLEMENTED YET, DELIBERATELY
//
// Restore-on-exit is wrong for tmux and is knowingly left wrong for now.
// Core's restore calls writeLabel(original), which puts the old text back
// but leaves automatic-rename off, so the window freezes at that name
// instead of resuming tracking the running command. The correct action is
// `set-window-option automatic-rename on`, which the interface has no way to
// express. That needs an optional restoreLabel() on TerminalHost; until then
// a tmux window that hydra renamed stays manually named after hydra exits.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  OpenTabResult,
  OpenTabSpec,
  TabLabelView,
  TerminalHost,
  TerminalHostCandidate,
  TerminalHostSnapshot,
} from "./types.js";

const run = promisify(execFile);

const COMMAND_TIMEOUT_MS = 2_000;

/**
 * Env vars tmux uses to name a pane.
 *
 * TMUX itself is deliberately absent: it carries the server socket path, so
 * it's the "how do I reach the server" half and stays valid for as long as
 * the server runs. TMUX_PANE is the pane identity and must not outlive it.
 */
export const TMUX_PANE_SCOPED_ENV = ["TMUX_PANE"] as const;

/**
 * The complete token set this adapter owns, as tmux user options.
 *
 * Every report writes all of them — setting the ones with values and
 * unsetting the rest — so a session switch can't leave the previous
 * session's model or cost showing. Same discipline as the herdr token map,
 * for the same reason.
 *
 * These render NOWHERE by default. tmux has no sidebar; the user opts in by
 * referencing them in their own format strings, e.g.
 *
 *   set -g window-status-format '#I:#W#{?#{==:#{@hydra_state},blocked},!,}'
 *
 * which marks the windows whose sessions are waiting on you. Values are
 * therefore semantic words rather than glyphs: tmux format strings can
 * branch on them, so the user picks the icon and the colour. Shipping `⚠`
 * from here would bake in a font assumption they couldn't undo.
 */
const TOKEN_KEYS = [
  "@hydra_state",
  "@hydra_title",
  "@hydra_cwd",
  "@hydra_agent",
  "@hydra_model",
  "@hydra_cost",
  "@hydra_queue",
  // Who caused the most recent turn, and a detail string for it. Semantic
  // words for the same reason as @hydra_state, and useful for the same kind
  // of format-string branch — e.g. flag only the windows whose agent stopped
  // on work a human asked for:
  //
  //   #{?#{&&:#{==:#{@hydra_state},idle},#{!=:#{@hydra_turn_origin},agent}},*,}
  "@hydra_turn_origin",
  "@hydra_turn_label",
  // Unlike its neighbours this one is not for display: `tmux-hardcopy.sh`
  // reads it to decide whether the pane is showing a hydra session, and
  // which. It lives here rather than in terminal-user-var.ts — which used
  // to set it with its own detached `tmux set-option` — so that setting and
  // unsetting share this class's pane target, timeout, and teardown path.
  "@hydra_session",
] as const;

function detect(env: NodeJS.ProcessEnv): boolean {
  return !!env.TMUX && !!env.TMUX_PANE;
}

/**
 * The server socket, from the first comma-separated field of $TMUX
 * (`socket_path,server_pid,session_id`).
 *
 * Passed explicitly as -S rather than relying on tmux reading $TMUX itself,
 * so we keep talking to the right server even if something rewrites the
 * variable — and so the adapter still works from a process whose env has
 * been through the pane-scoped scrub.
 */
function socketPath(env: NodeJS.ProcessEnv): string | null {
  const first = env.TMUX?.split(",")[0];
  return first && first.length > 0 ? first : null;
}

class TmuxHost implements TerminalHost {
  readonly id = "tmux";

  readonly caps = {
    openTab: true,
    // The first host that can actually do this. herdr forced the capability
    // to exist and then had to decline it.
    split: true,
    label: true,
    report: true,
    // `list-panes -a` can format an arbitrary pane option, so the
    // @hydra_session we already publish is readable back in one spawn.
    reveal: true,
    // tmux forwards focus reports on window and pane switches, so the TUI's
    // own DECSET 1004 tracking already answers this.
    focus: false,
  };

  private readonly socket: string;
  private readonly pane: string;

  // Resolved lazily and cached: create() is synchronous and this needs a
  // subprocess. A pane cannot move between sessions in tmux without being
  // broken out into a new one (which restarts nothing but does change the
  // id), so caching is safe.
  private session: string | null = null;

  // Last token set written, so an unchanged report costs no spawn. Core
  // already dedupes whole snapshots; this only catches the case where two
  // different snapshots produce identical tokens.
  private sentTokens: string | null = null;

  constructor(socket: string, pane: string) {
    this.socket = socket;
    this.pane = pane;
  }

  /** Run one tmux invocation. Rejects on non-zero exit. */
  private async tmux(...args: string[]): Promise<string> {
    const { stdout } = await run("tmux", ["-S", this.socket, ...args], {
      timeout: COMMAND_TIMEOUT_MS,
      // A pane title or prompt is arbitrary user text and tmux will happily
      // echo it back; cap the buffer rather than trusting it to be small.
      maxBuffer: 1024 * 1024,
    });
    return stdout;
  }

  private async sessionId(): Promise<string> {
    if (this.session === null) {
      this.session = (
        await this.tmux("display-message", "-p", "-t", this.pane, "-F", "#{session_id}")
      ).trim();
    }
    return this.session;
  }

  private tokenValues(snap: TerminalHostSnapshot): Record<string, string | null> {
    return {
      "@hydra_state": snap.state,
      "@hydra_title": snap.title,
      "@hydra_cwd": snap.cwd,
      "@hydra_agent": snap.agent,
      "@hydra_model": snap.model,
      "@hydra_cost": snap.cost,
      "@hydra_queue": snap.queued !== null && snap.queued > 0 ? String(snap.queued) : null,
      "@hydra_turn_origin": snap.turnOrigin,
      "@hydra_turn_label": snap.turnLabel,
      // snap.sessionId is the HYDRA session; this.sessionId() above is the
      // tmux one. Unrelated despite the name.
      "@hydra_session": snap.sessionId,
    };
  }

  /** The set-option chain for one token set, `;`-separated. */
  private tokenArgs(values: Record<string, string | null>): string[] {
    const args: string[] = [];
    for (const name of TOKEN_KEYS) {
      if (args.length > 0) {
        args.push(";");
      }
      const value = values[name] ?? null;
      args.push("set-option", "-p", "-t", this.pane);
      if (value === null || value === "") {
        // -u unsets, which is how a key is cleared. Omitting it instead
        // would leave the previous session's value in place.
        args.push("-u", name);
      } else {
        args.push(name, value);
      }
    }
    return args;
  }

  async report(snap: TerminalHostSnapshot): Promise<void> {
    const values = this.tokenValues(snap);
    const key = JSON.stringify(values);
    if (this.sentTokens === key) {
      return;
    }
    // One invocation for the whole set: `;` as its own argument separates
    // tmux commands. Seven spawns per report would be absurd at the banner
    // funnel's 1Hz.
    this.sentTokens = key;
    try {
      await this.tmux(...this.tokenArgs(values));
    } catch (err) {
      this.sentTokens = null;
      throw err;
    }
  }

  async writeLabelWithReport(
    label: string,
    snap: TerminalHostSnapshot,
  ): Promise<boolean> {
    const values = this.tokenValues(snap);
    // One invocation, so tmux redraws the tab bar once with both applied.
    this.sentTokens = JSON.stringify(values);
    try {
      await this.tmux(
        "rename-window",
        "-t",
        this.pane,
        label,
        ";",
        ...this.tokenArgs(values),
      );
      return true;
    } catch {
      this.sentTokens = null;
      return false;
    }
  }

  async release(): Promise<void> {
    if (this.sentTokens === null) {
      return;
    }
    this.sentTokens = null;
    const args: string[] = [];
    for (const name of TOKEN_KEYS) {
      if (args.length > 0) {
        args.push(";");
      }
      args.push("set-option", "-p", "-t", this.pane, "-u", name);
    }
    await this.tmux(...args);
  }

  /**
   * Find the pane whose @hydra_session is `sessionId` and go there.
   *
   * `-a` is what makes this whole-server rather than current-window, so a
   * session parked in another tmux session is still found — which is the
   * case that matters, since not finding it means opening a duplicate.
   *
   * Tab-separated because every field here is either a tmux id or a hydra
   * session id, none of which can contain a tab, while a space-separated
   * format would be ambiguous the day one of them can.
   *
   * A tmux too old to interpolate a user option in a format string yields
   * empty values rather than an error, so this degrades to "no match" and
   * the caller opens a tab — today's behaviour, which is the right thing to
   * fall back to.
   */
  async revealSession(sessionId: string): Promise<boolean> {
    if (!sessionId) {
      return false;
    }
    let out: string;
    try {
      out = await this.tmux(
        "list-panes",
        "-a",
        "-F",
        "#{pane_id}\t#{session_id}\t#{window_id}\t#{@hydra_session}",
      );
    } catch {
      return false;
    }
    const matches = out
      .split("\n")
      .map((line) => line.split("\t"))
      .filter((f) => f.length >= 4 && f[3] === sessionId);
    if (matches.length === 0) {
      return false;
    }
    // Prefer this pane, then anything in our own tmux session, then a
    // stable pick — same nearest-first rule as the herdr adapter.
    let ourSession: string | null = null;
    try {
      ourSession = await this.sessionId();
    } catch {
      ourSession = null;
    }
    const rank = (f: string[]): number => {
      if (f[0] === this.pane) {
        return 0;
      }
      if (ourSession && f[1] === ourSession) {
        return 1;
      }
      return 2;
    };
    const target = [...matches].sort(
      (a, b) => rank(a) - rank(b) || (a[0] as string).localeCompare(b[0] as string),
    )[0] as string[];
    const [paneId, sessId, windowId] = target as [string, string, string];
    // switch-client only when we'd otherwise be selecting a window the
    // client isn't looking at. Chained in one invocation; select-window
    // targets the window id directly so it doesn't depend on the client
    // having switched yet.
    const args: string[] = [];
    if (ourSession && sessId !== ourSession) {
      args.push("switch-client", "-t", sessId, ";");
    }
    args.push("select-window", "-t", windowId, ";", "select-pane", "-t", paneId);
    try {
      await this.tmux(...args);
    } catch {
      return false;
    }
    return true;
  }

  async openTab(spec: OpenTabSpec): Promise<OpenTabResult> {
    let target: string;
    try {
      target = await this.sessionId();
    } catch (err) {
      return { ok: false, error: tmuxError(err) };
    }
    // -n names the window, which also takes it out of automatic-rename —
    // correct here, since a window we created for a session is ours.
    const args = ["new-window", "-t", target, "-n", spec.label];
    return this.spawnWindow(args, spec);
  }

  async splitTab(spec: OpenTabSpec): Promise<OpenTabResult> {
    // -h splits left/right, which is the right default for a session view:
    // transcripts are tall and narrow-ish, and a top/bottom split halves the
    // lines of scrollback both panes can show.
    //
    // No -n: panes have no name in the window-name sense, and the label
    // belongs to the window, which we are explicitly NOT renaming here. That
    // falls out correctly anyway — the window now has two panes, so the
    // label guard in label-sync refuses to rename it, which is what we want
    // when two sessions share a window.
    return this.spawnWindow(["split-window", "-h", "-t", this.pane], spec);
  }

  private async spawnWindow(
    head: string[],
    spec: OpenTabSpec,
  ): Promise<OpenTabResult> {
    const args = [...head];
    // tmux ACCEPTS a relative cwd (unlike herdr, which rejects the call), and
    // resolves it against a directory we can't predict from here. Dropping it
    // is better than silently landing somewhere surprising.
    if (spec.cwd && spec.cwd.startsWith("/")) {
      args.push("-c", spec.cwd);
    }
    for (const [name, value] of Object.entries(spec.env ?? {})) {
      args.push("-e", `${name}=${value}`);
    }
    // Everything after this is argv, passed through verbatim.
    args.push(...spec.argv);
    try {
      await this.tmux(...args);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: tmuxError(err) };
    }
  }

  async readLabel(): Promise<TabLabelView | null> {
    let out: string;
    try {
      out = await this.tmux(
        "display-message",
        "-p",
        "-t",
        this.pane,
        "-F",
        "#{window_name}\t#{window_panes}\t#{?automatic-rename,1,0}",
      );
    } catch {
      return null;
    }
    // Only the first line: a window name can't contain a newline, but being
    // strict here costs nothing and a malformed read must not become a
    // confident answer.
    const [name, panes, auto] = (out.split("\n")[0] ?? "").split("\t");
    const paneCount = Number.parseInt(panes ?? "", 10);
    if (name === undefined || !Number.isFinite(paneCount)) {
      return null;
    }
    return { label: name, paneCount, auto: auto === "1" };
  }

  async writeLabel(label: string): Promise<boolean> {
    try {
      await this.tmux("rename-window", "-t", this.pane, label);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Fallback only — readLabel answers this authoritatively via
   * `automatic-rename`, so this is reached only if that read somehow lost
   * the flag.
   *
   * Conservative on purpose. tmux's generated names are just the running
   * command ("zsh", "node", "hydra"), which are indistinguishable from names
   * a person might type, so any string heuristic here would eventually
   * overwrite someone's deliberate choice.
   */
  isAutoLabel(): boolean {
    return false;
  }
}

/** tmux reports failures on stderr with a non-zero exit. */
function tmuxError(err: unknown): string {
  const e = err as { stderr?: string; message?: string };
  const stderr = e.stderr?.trim();
  return stderr && stderr.length > 0 ? stderr : (e.message ?? "tmux failed");
}

export const tmuxCandidate: TerminalHostCandidate = {
  id: "tmux",
  paneScopedEnv: TMUX_PANE_SCOPED_ENV,
  detect,
  create: () => {
    const socket = socketPath(process.env);
    const pane = process.env.TMUX_PANE;
    if (!socket || !pane) {
      throw new Error("tmux environment incomplete");
    }
    return new TmuxHost(socket, pane);
  },
};
