// Advertise the currently-attached hydra session id to external
// tooling, on the channels that work with NO terminal host at all.
//
// Host-specific publishing lives in the hosts: TmuxHost owns the
// `@hydra_session` pane option and HerdrHost owns the `session`
// metadata token, both driven from TerminalHostSnapshot.sessionId so
// they follow an in-process session switch. What's left here is the
// two channels that have to work in a plain xterm over ssh, where
// there is no host to own them:
//
//  1. A per-TTY sticky file at ~/.hydra-acp/tty/<tty-basename>
//     containing the session id. Set on TUI attach; NEVER cleared on
//     exit. Used by `hydra --reattach` to prefer "the last session
//     that lived on this terminal" over "the most-recent session for
//     this cwd". Works on any terminal — WezTerm, iTerm2, Kitty,
//     Alacritty, Ghostty, plain xterm, in or out of tmux/screen —
//     because it only depends on stdin pointing at a real TTY.
//
//  2. OSC 1337 SetUserVar bytes on stdout, in case a terminal picks
//     them up natively (iTerm2, Kitty). Nothing in hydra depends on
//     this path — it's decoration, and worth knowing that herdr in
//     particular drops it: the libghostty-vt OSC 1337 parser lists
//     SetUserVar as unimplemented and invalidates the sequence.
//
// The file write is best-effort — if we can't resolve the controlling
// TTY or writing fails, we just skip the sticky part. Neither channel
// is required to be reliable enough to block session attach.
//
// Files accumulate one per pty basename that ever hosted hydra on
// this host; they're small and rarely churn. If cleanup ever
// matters, add a periodic sweep that unlinks entries older than N
// days — out of scope here.

import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { paths } from "../core/paths.js";
import { fileUriForCwd } from "./format.js";

const OSC = "\x1b]";
const BEL = "\x07";
const ST = "\x1b\\";

function writeOSC(name: string, value: string): void {
  const encoded = Buffer.from(value, "utf8").toString("base64");
  process.stdout.write(`${OSC}1337;SetUserVar=${name}=${encoded}${BEL}`);
}

// Resolve the controlling TTY's basename (e.g. "pts0", "ttys004").
// Tried in order:
//   - readlink /proc/self/fd/0 (Linux)
//   - readlink /dev/fd/0 (BSD / macOS)
//   - spawnSync("tty") with inherited stdin (works everywhere with a
//     real TTY; the only path that succeeds on macOS)
// Returns null when stdin isn't a TTY or every strategy fails.
function resolveTtyBasename(): string | null {
  if (!process.stdin.isTTY) {
    return null;
  }
  const tryReadlink = (p: string): string | null => {
    try {
      const target = fs.readlinkSync(p);
      if (target.startsWith("/dev/") && target !== "/dev/tty") {
        return path.basename(target);
      }
      return null;
    } catch {
      return null;
    }
  };
  const linked = tryReadlink("/proc/self/fd/0") ?? tryReadlink("/dev/fd/0");
  if (linked) {
    return linked;
  }
  // stdin must be inherited: tty(1) reports on its own stdin, and
  // spawnSync's default is a pipe, which always yields "not a tty".
  // This is the only strategy that works on macOS, where /dev/fd/0 is
  // a device node rather than a symlink (readlink fails with EINVAL).
  try {
    const r = spawnSync("tty", [], {
      encoding: "utf8",
      stdio: ["inherit", "pipe", "ignore"],
      timeout: 500,
    });
    if (r.status !== 0) {
      return null;
    }
    const line = r.stdout.trim();
    if (!line.startsWith("/dev/") || line === "/dev/tty") {
      return null;
    }
    return path.basename(line);
  } catch {
    return null;
  }
}

let cachedTtyBasename: string | null | undefined = undefined;
function ttyBasename(): string | null {
  if (cachedTtyBasename === undefined) {
    cachedTtyBasename = resolveTtyBasename();
  }
  return cachedTtyBasename;
}

// File format: `<hydra-pid>:<parent-pid>:<session-id>\n`. Keys by pty
// basename so the total file count is bounded by unique ptys the
// machine has ever handed out (no GC needed). The parent-pid field
// lets --reattach detect "same shell instance" (staleness after a
// tab close/reopen even if the pty basename gets reused). The
// hydra-pid field lets any consumer walking the dir cheaply tell
// live-attached TUIs from stale entries via `kill(pid, 0)` — used
// for potential features like `hydra ttys` listing.
function writeTtyStickyFile(sessionId: string): void {
  const base = ttyBasename();
  if (!base) {
    return;
  }
  try {
    fs.mkdirSync(paths.ttySessionDir(), { recursive: true });
    const line = `${process.pid}:${process.ppid}:${sessionId}\n`;
    fs.writeFileSync(paths.ttySessionFile(base), line, { mode: 0o600 });
  } catch {
    // Best-effort; --reattach falls back to cwd-based selection.
  }
}

interface StickyRecord {
  hydraPid: number;
  parentPid: number;
  sessionId: string;
}

function parseStickyLine(raw: string): StickyRecord | null {
  const line = raw.trim();
  if (line.length === 0) {
    return null;
  }
  // Legacy shape (before the pid fields) was just the bare session
  // id. Detect it by the absence of colons and treat as no-parent-pid
  // (staleness check is skipped — worst case is one wrong-reattach
  // during migration).
  if (!line.includes(":")) {
    return { hydraPid: 0, parentPid: 0, sessionId: line };
  }
  const parts = line.split(":");
  if (parts.length < 3) {
    return null;
  }
  const hydraPid = Number.parseInt(parts[0]!, 10);
  const parentPid = Number.parseInt(parts[1]!, 10);
  const sessionId = parts.slice(2).join(":");
  if (!Number.isFinite(hydraPid) || !Number.isFinite(parentPid) || sessionId.length === 0) {
    return null;
  }
  return { hydraPid, parentPid, sessionId };
}

function readStickyRecord(): StickyRecord | null {
  const base = ttyBasename();
  if (!base) {
    return null;
  }
  try {
    const raw = fs.readFileSync(paths.ttySessionFile(base), "utf8");
    return parseStickyLine(raw);
  } catch {
    return null;
  }
}

// Returns the session id from the sticky file if the recorded
// parent-pid still matches the caller's parent — i.e. the same shell
// instance that originally wrote the file is now running the
// --reattach. Legacy files (no pid fields) are trusted as a
// migration convenience.
function readTtyStickyFile(): string | null {
  const rec = readStickyRecord();
  if (!rec) {
    return null;
  }
  if (rec.parentPid > 0 && rec.parentPid !== process.ppid) {
    return null;
  }
  return rec.sessionId;
}

// Enumerate every recorded (pty-basename, session-id, is-live) tuple
// so consumers (e.g. `hydra ttys`) can render "which TUIs are
// currently attached" without touching the daemon. `alive` is true
// when the recorded hydra pid still exists (checked via kill(pid,
// 0)); it doesn't verify that the pid is *hydra* specifically, only
// that the process is still around — good enough for a status
// display where the alternative is "definitely dead". Legacy files
// without a pid always return alive=false.
export interface LiveTtyEntry {
  ttyBasename: string;
  sessionId: string;
  hydraPid: number;
  parentPid: number;
  alive: boolean;
}

export function listLiveHydraTtys(): LiveTtyEntry[] {
  const dir = paths.ttySessionDir();
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: LiveTtyEntry[] = [];
  for (const name of names) {
    let raw: string;
    try {
      raw = fs.readFileSync(path.join(dir, name), "utf8");
    } catch {
      continue;
    }
    const rec = parseStickyLine(raw);
    if (!rec) {
      continue;
    }
    let alive = false;
    if (rec.hydraPid > 0) {
      try {
        process.kill(rec.hydraPid, 0);
        alive = true;
      } catch {
        alive = false;
      }
    }
    out.push({
      ttyBasename: name,
      sessionId: rec.sessionId,
      hydraPid: rec.hydraPid,
      parentPid: rec.parentPid,
      alive,
    });
  }
  return out;
}

// Report a working directory to the host terminal via OSC 7.
//
// Deliberately unconditional, like the OSC 2 window title: OSC 7 is a
// general convention consumed by VTE, kitty, WezTerm, Ghostty, iTerm2 and
// tmux among others, and ignored harmlessly elsewhere.
//
// This matters because a host multiplexer can otherwise only observe the
// cwd of the *hydra process* — wherever `hydra` was launched, which never
// changes when the user switches sessions. The session's directory lives
// in the daemon, so the only way the host can know it is for us to say so.
//
// Hosts typically use it for more than display: the pane's reported cwd, the
// directory a new split inherits, and the directory a restored pane opens
// in. So this is worth keeping accurate, not just tidy.
//
// Emitted with an empty host (`file:///path`) rather than a real hostname:
// it means "local", which is true, and it has the widest acceptance — some
// consumers reject any host that isn't empty or "localhost".
// Guarded on stdout being a TTY. Writing terminal escapes to a pipe is
// meaningless, and it is actively harmful under a test runner: vitest pipes
// stdout, but that pipe is still inside a real terminal session, so an
// unguarded write reports the *test's* directory to the host. Hosts that
// validate the path (absolute, and an existing directory) mask most of it,
// but a spec using a real temp dir would silently repoint the developer's
// own pane — and a host may persist that cwd.
// `remote` marks a directory on another machine (a `hydra remote` session):
// it is still reported, but without iTerm2's this-machine token, so iTerm2
// never starts a new split in it.
export function publishReportedCwd(
  cwd: string,
  opts: { remote?: boolean; bootSessionUuid?: () => string | null } = {},
): void {
  // path.isAbsolute, not a leading "/": the guard means "absolute", and
  // spelling it the POSIX way silently disabled OSC 7 cwd reporting
  // entirely on Windows, where every absolute path starts with a drive
  // letter.
  const absolute =
    process.platform === "win32" ? path.win32.isAbsolute(cwd) : path.isAbsolute(cwd);
  if (!absolute || !process.stdout.isTTY) {
    return;
  }
  const token = opts.remote
    ? null
    : itermMachineIdToken(process.env, process.platform, opts.bootSessionUuid);
  const query = token ? `?machineID=${token}` : "";
  process.stdout.write(`${OSC}7;${fileUriForCwd(cwd)}${query}${ST}`);
  if (conemuCwdReportingHost(process.env, process.platform) && isSafeConemuPath(cwd)) {
    process.stdout.write(`${OSC}9;9;"${cwd}"${ST}`);
  }
}

// iTerm2 (3.7+) shows a plain OSC 7 as the session path but will not let a
// new split or tab start there: it only trusts a reported directory as local
// when the URL carries `?machineID=1:<hmac>`, the token its own shell
// integration sends. Without it, iTerm2 polls the real cwd of the foreground
// process -- for hydra, the launch directory, never the session's. The value
// is HMAC-SHA256(key "iterm2-osc7-machine-id", kern.bootsessionuuid) as
// lowercase hex (see iTerm2's iTermMachineIdentity.swift). The key is public;
// the token only says "same running kernel", it is not a secret.
//
// Gated on TERM_PROGRAM=iTerm.app on darwin. Inside tmux TERM_PROGRAM is
// "tmux", which matters: tmux stores the OSC 7 string verbatim as
// pane_path, so a query there would corrupt it. Other OSC 7 consumers never
// see the query at all. Skipped over ssh, where TERM_PROGRAM can be
// forwarded but this kernel is not the terminal's. Returns null when the
// identity can't be computed, which degrades to the plain report.
export function itermMachineIdToken(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  bootSessionUuid: () => string | null = readBootSessionUuid,
): string | null {
  if (platform !== "darwin" || env["TERM_PROGRAM"] !== "iTerm.app") {
    return null;
  }
  if (env["SSH_CONNECTION"] || env["SSH_TTY"]) {
    return null;
  }
  const uuid = bootSessionUuid();
  if (!uuid) {
    return null;
  }
  return `1:${createHmac("sha256", "iterm2-osc7-machine-id").update(uuid).digest("hex")}`;
}

// Fixed for the life of the process, so look it up once. undefined means
// "not looked up yet"; null means the lookup failed.
let cachedBootSessionUuid: string | null | undefined;

function readBootSessionUuid(): string | null {
  if (cachedBootSessionUuid !== undefined) {
    return cachedBootSessionUuid;
  }
  cachedBootSessionUuid = null;
  try {
    const r = spawnSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      // Runs on the render path the first time; a stuck sysctl must not
      // freeze the UI for long. Timing out just drops the token.
      timeout: 250,
    });
    const out = r.status === 0 ? r.stdout.trim() : "";
    if (out) {
      cachedBootSessionUuid = out;
    }
  } catch {
    // Leave null: report without the token.
  }
  return cachedBootSessionUuid;
}

// Windows Terminal ignores OSC 7 entirely and takes the pane's directory
// from the ConEmu spelling, OSC 9;9. That is what "duplicate tab" and "split
// pane" start in. Verified against Terminal 1.25: OSC 7 left a duplicated tab
// in its launch directory, OSC 9;9 moved it. Gated on the hosts that speak it
// because OSC 9 is a desktop-notification code elsewhere (iTerm2 would show
// `9;"C:\..."` as the notification text).
export function conemuCwdReportingHost(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): boolean {
  if (platform !== "win32") {
    return false;
  }
  return (
    (env["WT_SESSION"] !== undefined && env["WT_SESSION"] !== "") ||
    (env["ConEmuPID"] !== undefined && env["ConEmuPID"] !== "")
  );
}

// The path rides inside double quotes in an OSC payload, so a quote or any
// control character would end the sequence or the quoting early.
function isSafeConemuPath(p: string): boolean {
  return !/["\x00-\x1f\x7f]/.test(p);
}

// Point the host back at this process's real directory on the way out, so a
// pane left at a shell prompt doesn't keep advertising the last session's
// cwd. Shells that emit OSC 7 themselves correct this at the next prompt,
// but plenty don't.
export function restoreReportedCwd(): void {
  let cwd: string;
  try {
    cwd = process.cwd();
  } catch {
    // The cwd can be gone (deleted out from under us) — nothing to report.
    return;
  }
  publishReportedCwd(cwd);
}

export function publishActiveHydraSession(sessionId: string): void {
  writeOSC("hydra_session", sessionId);
  writeTtyStickyFile(sessionId);
}

export function clearActiveHydraSession(): void {
  writeOSC("hydra_session", "");
  // Deliberately does NOT delete the per-TTY sticky file — that file
  // is the sticky "last session on this terminal" pointer that
  // `hydra --reattach` reads.
}

// Read the sticky pointer for the current controlling TTY. Called
// from the --reattach path before the TUI takes over the terminal.
export function readStickyHydraSession(): string | null {
  return readTtyStickyFile();
}

// Reset the memoized TTY resolution — test-only so specs can control
// what stdin looks like across cases without process restart.
export function __resetTtyCacheForTests(): void {
  cachedTtyBasename = undefined;
}
