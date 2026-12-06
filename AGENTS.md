# AGENTS.md

Brief for AI agents working in this repo.

## What this is

`hydra-acp` — the daemon, CLI, and TUI at the center of the Hydra ecosystem.
It's a multi-client session manager for the [Agent Client Protocol
(ACP)](https://agentclientprotocol.com/): one daemon spawns and owns the real
ACP agent processes (Claude Code, Codex, Gemini, …); many clients (editor
shims, TUI, browser, Slack bridge) attach over WSS and see the same live
session.

This repo is the hub. All the sibling `hydra-acp-*` repos are either
**extensions** (clients that attach over WSS) or **transformers** (middleware
that intercept the daemon's message pipeline). They depend on the surfaces
defined here; changes to those surfaces belong in this repo.

## Sibling repos

Before changing a surface they use (REST, `/acp` methods, transformer plumbing,
permission flow), check the ones that depend on it. They may or may not be
checked out locally; fetch from GitHub if you need to read one.

| Repo | Kind | What it is |
| --- | --- | --- |
| [hydra-acp-slack](https://github.com/smagnuso/hydra-acp-slack) | extension | Slack thread bridge, one thread per session |
| [hydra-acp-browser](https://github.com/smagnuso/hydra-acp-browser) | extension | Local web UI: sessions, transcript, composer, permission widgets |
| [hydra-acp-notifier](https://github.com/smagnuso/hydra-acp-notifier) | extension | Desktop notifications on session events |
| [hydra-acp-approver](https://github.com/smagnuso/hydra-acp-approver) | extension | Headless permission auto-responder; relies on abstention semantics |
| [hydra-acp-archiver](https://github.com/smagnuso/hydra-acp-archiver) | extension | Cross-machine session sync (Drive, filesystem) |
| [hydra-ahp](https://github.com/smagnuso/hydra-ahp) | extension | Serves sessions over AHP into VS Code's agent UI |
| [hydra-acp-planner](https://github.com/smagnuso/hydra-acp-planner) | transformer | Multi-agent task-DAG orchestrator (`/hydra planner`) |
| [hydra-acp-budgeter](https://github.com/smagnuso/hydra-acp-budgeter) | transformer | Cost budgets; warns on soft limit, rejects prompts on hard limit |
| [hydra-acp-transformer](https://github.com/smagnuso/hydra-acp-transformer) | transformer | SDK plus `.config.js` hooks for custom transformers |

## Source of truth for the wire protocol

`PROTOCOL.md` is authoritative for:

- REST management API at `/v1/*`
- ACP WebSocket at `/acp` (standard ACP + hydra-specific extensions:
  `session/attach`, `session/detach`, prompt queue, stdin streaming,
  attention flags, MCP-tool/command registration, transformer plumbing)
- Agent-facing MCP at `/mcp/*`

Read `PROTOCOL.md` before changing anything in `src/daemon/` or `src/acp/`.
If you extend the protocol, update `PROTOCOL.md` in the same change.

## Layout

- `src/cli.ts`, `src/cli/` — CLI verb dispatch (`daemon`, `session`,
  `extension`, `transformer`, `agent`, `auth`, `init`, …)
- `src/daemon/` — the daemon itself: HTTP/WS server, session manager,
  broadcast, extension/transformer lifecycle
- `src/acp/` — ACP JSON-RPC wire types and framing
- `src/shim/` — the stdio-to-WSS shim (`hydra-acp shim`, `hydra-acp launch`)
- `src/tui/` — the interactive terminal UI
- `src/core/` — shared plumbing (config, paths, token store, registry cache)
- `examples/` — reference implementations of extensions and transformers
  (`client-observe.mjs`, `transformer-observe.mjs`, `transformer-edit.mjs`,
  `transformer-lifecycle.mjs`) — keep these working; sibling repos read them

## Build & test

```
pnpm install
pnpm build        # tsup → dist/
pnpm typecheck
pnpm test         # vitest
pnpm dev          # watch
```

Ships two bins: `hydra-acp` and `hydra` (both dispatch to `dist/cli.js`).

## Seeing the TUI

Agents changing `src/tui/` are otherwise blind to the result.
`scripts/tui-capture.mjs` renders a terminal program headlessly and turns the
screen into an SVG, so you can look at what you changed instead of guessing.

```
# spawn, drive to a state, capture — no human in the loop
node scripts/tui-capture.mjs --cols 100 --rows 30 --keys 'C-p' \
  --out /tmp/shot.svg -- hydra-acp tui --session <id> --readonly

# or grab a pane a human is already driving
node scripts/tui-capture.mjs --list-panes
node scripts/tui-capture.mjs --pane <target> --ansi /tmp/raw.ansi --out /tmp/shot.svg
```

To actually *see* it, rasterize and read the PNG — an SVG on disk tells you
nothing:

```
google-chrome --headless --disable-gpu --screenshot=/tmp/shot.png \
  --window-size=900,520 /tmp/shot.svg
```

`--ansi` writes the raw capture alongside, which is what to grep when you want
to assert on content rather than eyeball it. `--from <file>` re-renders an
existing capture without re-running anything. `--record` samples over time into
one animated SVG.

Before trusting a capture:

- **tmux withholds truecolor** unless `default-terminal` is off `screen*` with
  the RGB terminal-feature set. `theme/capability.ts` does this deliberately,
  reading a changed TERM as the signal that passthrough was configured on
  purpose, so an unconfigured tmux yields a faithful capture of a 256-colour
  downgrade rather than of the real theme.
- `--record` is a flipbook, not a recording. It polls, so anything between two
  samples is never seen, and each distinct frame is a full copy (~3.6 KB per
  second per fps on a busy screen). 6-10 fps is the useful range.
- A terminal outside tmux cannot be captured at all. A pty has no screen
  buffer; the grid lives in the emulator's memory.

## Conventions

- TypeScript, ESM, tsup for bundling, vitest for tests.
- The daemon runs long-lived; be careful with unhandled rejections and
  event-listener leaks. Every WS attach must have a matching detach path.
- REST and WSS both require the bearer token from `~/.hydra-acp/auth-token`;
  don't add anonymous endpoints.
- Extensions and transformers get **per-process scoped tokens** — treat both
  as trusted compute, but note that transformer-kind tokens unlock methods
  that extension-kind tokens must not reach (`MethodNotFound` otherwise).
- Config in `~/.hydra-acp/config.json` is safe to version-control; the token
  is not and lives in a separate 0600 file.
- Cross-repo changes: if you break an extension or transformer, update the
  matching sibling repo in the same PR sweep.

## Gotchas

- `session/attach` broadcast: every event goes to every attached client;
  permission requests race (first response wins). Don't accidentally reply
  twice.
- Session idle timeout closes quiet sessions after 1h by default —
  observer-shaped extension traffic (attach/detach, snapshot pings) doesn't
  count as activity. Test extension behavior across a timeout cycle.
- The WSS endpoint only implements the WebSocket profile of the transport
  RFD, not Streamable HTTP. Don't add HTTP-transport methods without
  revisiting the RFD status.
- `session/load` (resurrection) synthesizes a takeover transcript for the
  new agent — the original agent's internal tool-chain state is lost. Any
  feature that assumes continuity of internal state will misbehave here.
- **Permission-race abstention semantics**: a client returning
  `-32601 MethodNotFound` on a broadcast permission request is treated as
  *abstention*, not a vote (`daemon/session.ts`). Any client that sends a
  real error code will settle the race and poison the vote. If you touch
  approver/browser/notifier response paths, respect this.
- **Queue-store persists prompts before invocation** (`queue-store.ts`
  spec at top of file). A crash mid-turn *loses* the prompt; the tradeoff
  is deliberate — inverting to log-then-run would double-fire on crash.
- **Per-process token identity gates transformer-only methods**
  (`acp-ws.ts` transformer method registration). The `ProcessTokenRegistry`
  is what makes extension-vs-transformer kind gating real; without it,
  everything resolves to the service token and gating silently disappears.
  Tests that skip the registry will pass but the production behavior is
  different.
- **Attach has three modes, not two**: warm-attach, cold-resurrect, and a
  read-only viewer path that returns an entry with no live `Session`
  object. Detach paths must tolerate `session?.detach(...)` being
  undefined.
- **`route: "queue"` chain skip is by transformer *name***. If you split
  one transformer into two names, the second one will still re-intercept
  the first's emits.
- **The daemon owns session records; nothing else may write one.**
  Mutating a session means `PATCH /v1/sessions/:id` (title, priority,
  `workspace: null`, …) dispatched to a `SessionManager` method that
  handles warm and cold uniformly — see `setPriority` /
  `clearWorkspaceBinding`. A direct `meta.json` write is wrong even when
  the daemon looks idle, for two independent reasons: a live session
  holds the record in memory and rewrites it, so the edit is silently
  reverted; and `mutateRecord` serializes through `enqueueMetaWrite`, a
  queue an outside writer cannot join, so even a cold-session write can
  interleave with a rotation. Probing "is it live first?" is not a fix,
  because the answer can change between the probe and the write.
  `src/cli/commands/workspaces.ts` reads records straight off disk on
  purpose (diagnosis has to work with the daemon down); that asymmetry is
  deliberate. Read locally, write through the daemon.
- **`usage_update` is broadcast but never recorded.** `STATE_UPDATE_KINDS`
  (`core/session.ts`) filters it out of `recordAndBroadcast`, and the daemon
  writes its own snapshot at each turn boundary instead. So a signal that
  rides `usage_update` reaches attached clients but is **invisible in
  `history.jsonl`**. Do not conclude a wire field is absent because history
  lacks it — attach a WS observer instead (`examples/client-observe.mjs`).
  This is a live trap: the same reasoning produced a confidently wrong
  conclusion mid-investigation, because the only `usage_update` rows on disk
  are hydra's own and they carry no agent `_meta`.
- **The agent-initiated turn boundary is `_meta["_claude/origin"]`, and it
  is authoritative.** claude-acp stamps every SDK `result` it forwards with
  the lane that produced it. A `kind` in {`task-notification`, `peer`,
  `coordinator`, `observer`, `observer-activity`} means the model finished
  something it started on its own, and ends the turn. `kind: "human"` rides
  the same carrier for the user's own turns and must **never** be read as
  one, or every agent-initiated turn closes the instant any user turn ends.
  Mirrors `AUTONOMOUS_RESULT_ORIGINS` upstream; unknown kinds fall to the
  user lane, matching that adapter's fail-open default. There is deliberately
  no timer fallback — see `autonomousTurnTerminal`.
- **`Session.cancel()` must close an open `unsolicitedTurn`.** An
  agent-initiated turn has no `session/prompt` to settle, so nothing
  downstream will ever close it: the agent interrupts its query but owes no
  response, and no `turn_complete` is due. Without that explicit close, `^C`
  is a **guaranteed no-op for every turn the agent starts by itself** —
  measured as the agent publishing its terminal at T+2s, a cancel at T+5s
  doing nothing, and the turn surviving to T+92s. The TUI cannot compensate:
  its escalation ladder lives inside `turnInFlight`, which is null for any
  turn this client did not originate.
- **Never clear armed background tasks on a timer or TTL.** Long-lived tasks
  (servers, watchers, long builds) are legitimate and run for hours; any
  timeout expires them while they are alive, so the badge lies in the other
  direction and the user loses track of real work. This is a hard
  requirement, not a tradeoff to revisit. Entries whose end the agent never
  reports (opencode backgrounded shells, `endUnobservable`) may only be
  cleared by an observed signal: the agent waking by itself
  (`noteUpstreamUpdatedAt`), a `TaskStop`, a resumption discharge, or an
  agent switch. A stuck badge from a job that died silently is the known
  cost; fix it with a better signal, never a clock.
- **UI glyphs must be single-cell and present in the standard console
  fonts.** Emoji are two cells wide, ignore the theme and `NO_COLOR`, and
  render as boxes or with the wrong width in the classic Windows console.
  Many symbols that look ordinary (`⚠ ⟳ ✓ ✗ ❯ ⏸ ⌃ ⏎`) are also missing from
  Consolas and Cascadia Mono, so Windows falls back to a different font with
  different metrics. Stick to ASCII plus the WGL4 set: box drawing,
  `● ○ • ◦ ▲ ► ◄ ■ █ » ↑ √ ×`. Anything width-sensitive, such as padding by
  `.length`, undercounts a wide glyph. `__tests__/no-wide-emoji.test.ts`
  fails on emoji-presentation characters in source, but it cannot catch a
  non-emoji symbol a font lacks, so check a new symbol in the classic
  console as well as Windows Terminal before relying on it. Agent and user
  text is shown as written and is not covered.
- **Treat every path as possibly Windows-shaped, whatever host this runs on.**
  A cwd, a tool-call path or a session field can arrive as `C:\x`, `C:/x`, a
  mix, or UNC from a daemon on Windows, even when this code runs on Linux, and
  the reverse. Never split, prefix-match or find the last separator with a
  hard-coded `/` on a filesystem path (`split("/")`, `startsWith(dir + "/")`,
  `lastIndexOf("/")`). Use `path.relative`, `isAbsolute` and `basename`, or in
  browser code a helper that accepts both separators. URLs and ids are not
  paths. Here that means `core/paths.ts` (`pathKey`, `isPathInside`,
  `samePath`, `nativeCwd`) and `core/pathsep.ts`; compare through a key and
  never store the key.
- **Containment is `path.relative` plus a first-segment test, never a string
  prefix.** The result must not be absolute and its first segment must not be
  `..` (a bare `startsWith("..")` wrongly rejects a file named `..foo`). Keep
  the `realpath` step so symlinks and junctions are resolved first.
- **Windows shows full paths, never `~`** (`shortenHomePath` is a no-op there):
  `~` is only expanded by PowerShell, and these strings get copied into other
  tools. Expand `~`, `~/` and `~\` on input only. `nativeCwd` leaves a
  drive-less rooted path (`/w`) alone, because resolving it would pin it to
  whichever drive the process is on.
- **Spawning on Windows.** npm-installed bins are `.cmd` shims that
  `spawn` cannot find: go through `resolveSpawnTarget` (`core/windows-command.ts`)
  and handle the throw from `quoteForCmd`, which refuses `"`, `%` and newlines
  rather than emitting something cmd.exe would reinterpret. Never use
  `detached: true` there; it makes Windows use `DETACHED_PROCESS`, which defeats
  `windowsHide` and flashes a console. Open URLs with
  `rundll32 url.dll,FileProtocolHandler <url>`, never `cmd /c start`, which cuts
  the URL at the first `&`. Never interpolate agent or user text into a shell
  command line; pass it through the environment or as separate arguments.
  A supervised child launched through a `.cmd` shim is a cmd.exe wrapper, so end
  it with `terminateChild` / `terminatePid` (`core/process-tree.ts`, `taskkill /T`),
  never a bare `child.kill()` or `process.kill(pid)`: those end only the wrapper
  and orphan the real process, which a restart then duplicates.
  Copies of `windows-command.ts` live in the slack, archiver, ahp and browser
  repos with no shared package between them, so keep them in step with this one.
- **Files and signals on Windows.** Write-then-rename can fail with EPERM or
  EBUSY when another process (a reader, antivirus, an indexer) has the target
  open, so retry briefly. `chmod 0o600` does nothing, so do not promise it.
  `SIGHUP` cannot be sent and `SIGTERM` is a hard kill, so reload from a file
  watcher and put nothing that must run into a shutdown handler.
- **Test the Windows branch without Windows.** Inject `platform` and the path
  module (`path.win32`), or use `onPlatform` and `pinPlatform` from
  `core/platform-stub.ts`, rather than relying on the CI runner. Never write a
  fixture that assumes `/`. The Windows CI runner has real tools on `PATH`
  (Git for Windows ships `vim.EXE`), so a test that expects a command to be
  missing will fail there.

- **Abstain by throwing `-32601`, never by returning an error-shaped
  result.** A client that cannot handle an agent-to-client request
  (`session/request_permission`, `elicitation/create`) must reject with
  `MethodNotFound`. A catch-all handler that answers with `{ error: ... }` as
  a *result* looks like a real answer to the daemon. The elicitation path
  treats a result with no string `action` as abstention for this reason, but
  permissions do not, so do not lean on it.
- **An agent's own pending requests survive a client dropping, and end with
  its turn.** A permission prompt or a form that was sent to a client which
  then disconnected (a reload, a closed tab) stays pending and is redelivered
  to whoever attaches next (`replayPendingPermissions`); only every asked
  client abstaining settles it. It is ended explicitly on a turn cancel, an
  agent swap or loss, and a session close (`cancelPendingAgentRequests`). A new
  kind of pending request needs a hook in all three, or an abandoned one
  leaves the session stuck on "blocked" and never idle-closes. A prompt raised
  through `hydra-acp/session/request_permission` is a transformer's, not the
  agent's, and is deliberately not ended by a turn cancel.
- **A per-session option must be threaded through every spawn path.**
  `elicitationForms` (and `forwardedEnv` before it) is read when an agent
  process starts, so it has to reach create, cold resurrect, agent switch,
  `/hydra restart`, compaction swap and the persisted record
  (`SessionRecord`, `mergeForPersistence`, `loadFromDisk`). Miss one and the
  option is silently dropped on the next respawn. Tests: `elicitation-capability.test.ts`.

## Updating this file

If you discover a durable, non-obvious invariant while working here — the
kind of thing you wish had been in this file when you started — flag it
in your final turn summary so the human can decide whether to add it. Do
not silently edit AGENTS.md mid-task. Prefer additions to `## Gotchas`
over reworking existing sections; never delete a gotcha without checking
that the underlying invariant is actually gone.
