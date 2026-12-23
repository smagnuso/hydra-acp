#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import {
  parseArgs,
  resolveOption,
  validateKnownFlags,
} from "./cli/parse-args.js";
import {
  readSessionInput,
  resolveSessionFlag,
  type ResolvedSession,
} from "./cli/resolve-session.js";
import { writeDebugLine } from "./tui/debug-log.js";
import type { TerminalHostOverride } from "./tui/term-host/index.js";
import {
  holdOnFatal,
  shouldHoldOnFatal,
} from "./tui/term-host/hold-on-fatal.js";
import { runInit } from "./cli/commands/init.js";
import { runAgentMcp, runMcp } from "./cli/commands/mcp.js";
import {
  runDaemonLogs,
  runDaemonRestart,
  runDaemonStart,
  runDaemonStatus,
  runDaemonStop,
} from "./cli/commands/daemon.js";
import { runDaemonListen } from "./cli/commands/daemon-listen.js";
import {
  runSessionsCollect,
  runSessionsExport,
  runSessionsImport,
  runSessionsKill,
  runSessionsSet,
  runSessionsList,
  runSessionsRemove,
  runSessionsShare,
  runSessionsTranscript,
  runSessionsRecall,
  runSessionsUndelete,
  parseSinceToEpochMs,
} from "./cli/commands/sessions.js";
import {
  runWorkspaceApply,
  runWorkspaceClean,
  runWorkspaceList,
  runWorkspaceMerge,
  runWorkspacePrune,
  runWorkspaceRemove,
} from "./cli/commands/workspaces.js";
import { runSessionsInfo } from "./cli/commands/sessions-info.js";
import { parseColumns } from "./cli/session-row.js";
import { resolveDirFilter } from "./cli/session-dir-filter.js";
import { runSessionsDiff } from "./cli/commands/sessions-diff.js";
import { runSessionsChanges } from "./cli/commands/sessions-changes.js";
import {
  runExtensionsAdd,
  runExtensionsList,
  runExtensionsLogs,
  runExtensionsRemove,
  runExtensionsRestart,
  runExtensionsStart,
  runExtensionsStop,
} from "./cli/commands/extensions.js";
import {
  runTransformersAdd,
  runTransformersList,
  runTransformersLogs,
  runTransformersRemove,
  runTransformersRestart,
  runTransformersStart,
  runTransformersStop,
} from "./cli/commands/transformers.js";
import {
  assertKnownAgent,
  runAgentsInstall,
  runAgentsList,
  runAgentsLogs,
  runAgentsRefresh,
  runAgentsSet,
  runAgentsSync,
  runAgentsPin,
  runAgentsAdd,
  runAgentsRemove,
  runAgentsUninstall,
  runRegistryPin,
} from "./cli/commands/agents.js";
import { runAgentAuth } from "./cli/commands/agent-auth.js";
import { runSchedules } from "./cli/commands/schedules.js";
import { splitNameFromLogTailArgs } from "./cli/commands/log-tail.js";
import {
  runAuthList,
  runAuthPasswordSet,
  runAuthRevoke,
} from "./cli/commands/auth.js";
import {
  runRemoteAdd,
  runRemoteList,
  runRemoteRemove,
} from "./cli/commands/remotes.js";
import {
  runSkillsInstall,
  runSkillsList,
  runSkillsUninstall,
} from "./cli/commands/skills.js";
import { runShim } from "./shim/proxy.js";
import { runCat } from "./cli/commands/cat.js";
import {
  runConfigGet,
  runConfigList,
  runConfigPath,
  runConfigSet,
  runConfigUnset,
} from "./cli/commands/config.js";
import { runVersion } from "./cli/commands/version.js";
import { maybeDispatchExternal } from "./cli/external-subcommand.js";
import {
  buildTitleFromArgv,
  setHydraProcessTitle,
} from "./core/process-title.js";
import {
  formatUpdateNoticeLine,
  getPendingUpdate,
} from "./core/update-check.js";

// Set when a code path takes over the process for the long haul (shim
// over piped stdio, or the TUI's alternate screen) so the post-main
// notice doesn't corrupt the JSON-RPC stream or print over the TUI's
// last frame after it exits. The TUI handles its own notice in
// scrollback.
let suppressUpdateNotice = false;

// One-time stderr banner so the user can't miss that they're running
// with the safety gate off. Printed by warnIfDangerouslySkipping at
// each entry point. Once we've printed it the flag stays read-only for
// the rest of the process — we never auto-clear it across re-dispatch.
let dangerousNoticePrinted = false;
function warnIfDangerouslySkipping(
  active: boolean,
  source = "--dangerously-skip-permissions",
): void {
  if (!active || dangerousNoticePrinted) {
    return;
  }
  dangerousNoticePrinted = true;
  process.stderr.write(
    `hydra-acp: ${source} is set - all tool permission requests will be auto-approved.\n`,
  );
}

// --no-dangerously-skip-permissions exists to refuse tui.skipPermissions for
// one run, so pairing it with the positive flag states both halves of a
// contradiction. Rejected rather than resolved, and rejected before the
// banner so the run doesn't announce the gate is off on its way to exiting 2.
function rejectContradictorySkipFlags(
  flags: Record<string, string | boolean>,
): void {
  if (
    flags["dangerously-skip-permissions"] === true &&
    flags["no-dangerously-skip-permissions"] === true
  ) {
    process.stderr.write(
      "hydra-acp: --dangerously-skip-permissions and --no-dangerously-skip-permissions contradict each other; pass one.\n",
    );
    process.exit(2);
  }
}

async function main(): Promise<void> {
  // Quitting a pager early (`hydra session list | less`, then q) closes our
  // stdout; exit quietly like any unix tool instead of an unhandled EPIPE.
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE") {
      process.exit(0);
    }
    throw err;
  });
  // Install our pin-aware undici dispatcher up front so every fetch()
  // — local daemon probes, `hydra extension`, remote attach, etc. —
  // benefits from loopback-bypass and TOFU pin verification without
  // each call site having to opt in.
  const { installGlobalTlsTrust } = await import("./core/tls-trust.js");
  installGlobalTlsTrust();

  // Resolve `.hydra-acp.json` before anything reads config or paths. A
  // `home` key re-roots HYDRA_ACP_HOME here, and paths.ts derives every
  // path from that env var on each call, so this has to land first —
  // including before the shim/launch branch below, which reads the token.
  //
  // Only the CLI does this. The daemon (daemon-entry, and the
  // --foreground branch of `daemon start`) reads loadGlobalConfig so a
  // per-cwd overlay can never configure a process that outlives the cwd.
  {
    const { applyDirectoryConfig, formatDirectoryConfigNotices } = await import(
      "./core/directory-config.js"
    );
    const applied = await applyDirectoryConfig(process.cwd());
    for (const line of formatDirectoryConfigNotices(applied.notices)) {
      process.stderr.write(line + "\n");
    }
  }

  const argv = process.argv.slice(2);

  // Ahead of `launch` and the global flag parser: the words after `mcp add --`
  // belong to the server's command and neither may interpret them.
  if (argv[0] === "mcp") {
    await runMcp(argv.slice(1));
    return;
  }
  if ((argv[0] === "agent" || argv[0] === "agents") && argv[1] === "mcp") {
    await runAgentMcp(argv.slice(2));
    return;
  }

  const launchIdx = argv.indexOf("launch");

  if (launchIdx !== -1) {
    const beforeLaunch = argv.slice(0, launchIdx);
    const afterLaunch = argv.slice(launchIdx + 1);
    const positionalAgentId = afterLaunch[0];
    const agentArgs = afterLaunch.slice(1);

    const { flags } = parseArgs(beforeLaunch);
    rejectUnknownFlags(flags);
    if (flags.reattach === true) {
      process.stderr.write(
        "hydra-acp launch: --reattach is not valid here. Pass --session <id-or-url> to attach to a specific session.\n",
      );
      process.exit(2);
      return;
    }
    const agentId =
      positionalAgentId ?? resolveOption(flags, "agent");
    if (!agentId) {
      process.stderr.write(
        "Usage: hydra-acp launch <agent> [agent-args...]\n",
      );
      process.exit(2);
      return;
    }
    // `launch` is a non-interactive editor-spawned path (it produces a
    // shim that talks JSON-RPC over stdio), so we never prompt for a
    // password — if --session is a hydra:// URL the resolver must
    // hit a cached credential or fail clearly.
    const resolved = await resolveSessionFlagOrExit(
      readSessionInput(flags),
      { allowPrompt: false },
    );
    const name = resolveOption(flags, "name");
    const model = resolveOption(flags, "model");
    suppressUpdateNotice = true;
    const dangerous = flags["dangerously-skip-permissions"] === true;
    rejectContradictorySkipFlags(flags);
    warnIfDangerouslySkipping(dangerous);
    const shimOpts: Parameters<typeof runShim>[0] = {
      agentId,
      agentArgs,
      name,
      model,
      dangerouslySkipPermissions: dangerous,
    };
    if (resolved?.sessionId !== undefined) {
      shimOpts.sessionId = resolved.sessionId;
    }
    if (resolved?.target !== undefined && resolved.fromUrl) {
      shimOpts.target = resolved.target;
    }
    await runShim(shimOpts);
    return;
  }

  // Git-style fallback: if the first positional is unknown to us and a
  // `hydra-acp-<name>` binary exists on PATH, exec it with the remaining
  // argv and exit with its status. Runs before parseArgs/flag validation
  // so the external command's own flags pass through untouched.
  // Suppressed when the caller used the -p / --prompt shorthand without
  // a subcommand — in that case the first non-flag token is the prompt
  // text, not a subcommand candidate, and we don't want to PATH-shop it.
  // maybeDispatchExternal returns false (no match) or never (exec'd).
  if (
    readShortPrompt(argv) === undefined &&
    !argv.some((t) => t === "--prompt" || t.startsWith("--prompt="))
  ) {
    maybeDispatchExternal(argv);
  }

  const { positional, flags } = parseArgs(argv);
  rejectUnknownFlags(flags);

  if (flags.version === true || positional[0] === "--version") {
    process.stdout.write(`hydra-acp ${readVersion()}\n`);
    return;
  }
  if (flags.help === true) {
    printHelp(positional[0]);
    return;
  }

  // `hydra -p "..."` and `hydra --prompt "..."` (no subcommand) are
  // shorthand for `hydra cat -p "..."`. -p slips into positional[]
  // because the global parser doesn't model short flags, so positional[0]
  // ends up as a flag-looking token; we override `subcommand` to "cat" in
  // that case so the dispatch lands in the cat branch and reads -p /
  // --prompt itself. Explicit subcommands ("hydra tui -p ...") still win
  // — the -p is ignored as today.
  const inlinePromptPresent =
    readShortPrompt(argv) !== undefined ||
    typeof flags.prompt === "string";
  const rawSubcommand = positional[0];
  const subcommand =
    rawSubcommand !== undefined && !rawSubcommand.startsWith("-")
      ? rawSubcommand
      : inlinePromptPresent
        ? "cat"
        : rawSubcommand;
  const name = resolveOption(flags, "name");
  const agentIdFromFlag = resolveOption(flags, "agent");
  const model = resolveOption(flags, "model");
  const dangerouslySkipPermissions =
    flags["dangerously-skip-permissions"] === true;
  rejectContradictorySkipFlags(flags);
  warnIfDangerouslySkipping(dangerouslySkipPermissions);
  // `--session <value>` (or HYDRA_ACP_TARGET_SESSION env var) accepts either a
  // bare session id or a hydra:// URL pointing at any daemon. URL
  // resolution may hit a password prompt; that's gated below based on
  // whether the entry point can support interactive prompting. The
  // resolved RemoteTarget (when fromUrl) is threaded into TUI / shim /
  // cat so they talk to the right daemon.
  const sessionInput = readSessionInput(flags);
  const interactive =
    subcommand === "tui" || (subcommand === undefined && process.stdout.isTTY);
  const resolved = await resolveSessionFlagOrExit(sessionInput, {
    allowPrompt: interactive,
  });
  // --session <id> or <url-with-id> + --reattach is contradictory:
  // one names a specific session, the other says "pick whatever's
  // most recent for cwd." Reject up front rather than picking a
  // winner silently. --session <url-no-id> + --reattach is allowed
  // — the URL just picks the daemon, --reattach picks the session
  // on it.
  if (
    resolved !== undefined &&
    resolved.sessionId !== undefined &&
    flags.reattach === true
  ) {
    process.stderr.write(
      "hydra-acp: --session <id> and --reattach are mutually exclusive. Use one or the other.\n",
    );
    process.exit(2);
  }
  const sessionId = resolved?.sessionId;
  const sessionTarget = resolved?.fromUrl ? resolved.target : undefined;

  if (!subcommand) {
    // Auto-dispatch when invoked with no subcommand: TUI when attached to
    // a terminal, shim when stdio is piped (the editor-spawned case).
    // Either path is forced explicitly via `hydra-acp tui` or
    // `hydra-acp shim` if the caller wants to bypass detection.
    if (process.stdout.isTTY) {
      suppressUpdateNotice = true;
      await dispatchTui(flags, {
        sessionId,
        agentId: agentIdFromFlag,
        name,
        model,
        target: sessionTarget,
        dangerouslySkipPermissions,
      });
      return;
    }
    suppressUpdateNotice = true;
    const shimOpts: Parameters<typeof runShim>[0] = {
      name,
      model,
      agentId: agentIdFromFlag,
      dangerouslySkipPermissions,
    };
    if (sessionId !== undefined) {
      shimOpts.sessionId = sessionId;
    }
    if (sessionTarget !== undefined) {
      shimOpts.target = sessionTarget;
    }
    await runShim(shimOpts);
    return;
  }

  switch (subcommand) {
    case "acp":
    case "shim": {
      suppressUpdateNotice = true;
      const shimOpts: Parameters<typeof runShim>[0] = {
        name,
        model,
        agentId: agentIdFromFlag,
        dangerouslySkipPermissions,
      };
      if (sessionId !== undefined) {
        shimOpts.sessionId = sessionId;
      }
      if (sessionTarget !== undefined) {
        shimOpts.target = sessionTarget;
      }
      await runShim(shimOpts);
      return;
    }
    case "cat": {
      // Accept -p as a short alias for --prompt inside the cat verb so
      // the global parser doesn't have to grow short-flag support.
      const promptFromShort = readShortPrompt(argv);
      const longPrompt =
        typeof flags.prompt === "string" ? flags.prompt : undefined;
      const prompt = promptFromShort ?? longPrompt;
      const cwd = resolveOption(flags, "cwd");
      const catOpts: Parameters<typeof runCat>[0] = {
        prompt,
        sessionId,
        name,
        model,
        agentId: agentIdFromFlag,
        detach: flags.detach === true,
        follow: flags.follow === true,
        raw: flags.raw === true,
        noWait: flags["no-wait"] === true,
        noFromNote: flags["no-from-note"] === true,
        dangerouslySkipPermissions,
      };
      if (cwd !== undefined) {
        catOpts.cwd = cwd;
      }
      // resolveOption falls back to HYDRA_ACP_FROM_SESSION, but the
      // daemon exports the agent's own id as HYDRA_ACP_SESSION, so an
      // agent shelling out to cat is stamped correctly without passing
      // anything.
      const fromSession =
        resolveOption(flags, "from-session") ?? process.env.HYDRA_ACP_SESSION;
      if (fromSession !== undefined && fromSession.length > 0) {
        catOpts.fromSession = fromSession;
      }
      const fromLabel = resolveOption(flags, "from-label");
      if (fromLabel !== undefined && fromLabel.length > 0) {
        catOpts.fromLabel = fromLabel;
      }
      const timeoutRaw = resolveOption(flags, "timeout");
      if (timeoutRaw !== undefined) {
        const seconds = Number(timeoutRaw);
        if (!Number.isFinite(seconds) || seconds <= 0) {
          process.stderr.write(
            "hydra-acp: --timeout takes a positive number of seconds\n",
          );
          process.exit(2);
        }
        catOpts.timeoutSeconds = seconds;
      }
      if (sessionTarget !== undefined) {
        catOpts.target = sessionTarget;
      }
      const streamThreshold = parseNumericFlag(flags, "stream-threshold");
      if (streamThreshold !== undefined) {
        catOpts.streamThreshold = streamThreshold;
      }
      const streamBufferBytes = parseNumericFlag(flags, "stream-bytes");
      if (streamBufferBytes !== undefined) {
        catOpts.streamBufferBytes = streamBufferBytes;
      }
      if (agentIdFromFlag !== undefined) {
        await assertKnownAgent(agentIdFromFlag);
      }
      suppressUpdateNotice = true;
      await runCat(catOpts);
      return;
    }
    case "version": {
      suppressUpdateNotice = true;
      await runVersion({ json: flags.json === true });
      return;
    }
    case "init":
      await runInit(flags);
      return;
    case "daemon": {
      const daemonIdx = argv.indexOf("daemon");
      const tail = argv.slice(daemonIdx + 1);
      const sub = tail[0];
      if (sub === undefined || sub === "status") {
        await runDaemonStatus();
        return;
      }
      if (sub === "start") {
        await runDaemonStart(flags);
        return;
      }
      if (sub === "stop") {
        await runDaemonStop();
        return;
      }
      if (sub === "restart") {
        await runDaemonRestart();
        return;
      }
      if (sub === "log" || sub === "logs") {
        await runDaemonLogs(tail.slice(1));
        return;
      }
      if (sub === "listen") {
        await runDaemonListen(positional[2], flags);
        return;
      }
      process.stderr.write(`Unknown daemon subcommand: ${sub}\n`);
      process.exit(2);
      return;
    }
    case "workspace":
    case "workspaces": {
      const sub = positional[1];
      if (sub === undefined || sub === "list") {
        await runWorkspaceList({
          json: flags.json === true,
          inactive: flags.inactive === true,
        });
        return;
      }
      if (sub === "prune") {
        await runWorkspacePrune({ force: flags.force === true });
        return;
      }
      if (sub === "clean") {
        try {
          await runWorkspaceClean({
            ...(positional[2] !== undefined ? { target: positional[2] } : {}),
            deep: flags.deep === true,
          });
        } catch (err) {
          process.stderr.write(`${(err as Error).message}\n`);
          process.exit(1);
        }
        return;
      }
      // merge / apply both land work in the workspace's RECORDED source
      // tree, never in the directory you happen to be standing in. cwd
      // only helps pick which workspace you meant.
      if (sub === "remove" || sub === "rm") {
        try {
          await runWorkspaceRemove({
            ...(positional[2] !== undefined ? { target: positional[2] } : {}),
            force: flags.force === true,
          });
        } catch (err) {
          process.stderr.write(`${(err as Error).message}\n`);
          process.exit(1);
        }
        return;
      }
      if (sub === "merge" || sub === "apply") {
        const target = positional[2];
        try {
          if (sub === "merge") {
            await runWorkspaceMerge({
              ...(target !== undefined ? { target } : {}),
              ...(resolveOption(flags, "message") !== undefined
                ? { message: resolveOption(flags, "message") }
                : {}),
              ...(resolveOption(flags, "into") !== undefined
                ? { into: resolveOption(flags, "into") }
                : {}),
              remove: flags.remove === true,
            });
          } else {
            await runWorkspaceApply({
              ...(target !== undefined ? { target } : {}),
              ...(resolveOption(flags, "into") !== undefined
                ? { into: resolveOption(flags, "into") }
                : {}),
            });
          }
        } catch (err) {
          process.stderr.write(`${(err as Error).message}\n`);
          process.exit(1);
        }
        return;
      }
      process.stderr.write(
        `Unknown workspace subcommand: ${sub}\n` +
          `Usage: hydra workspace [list|prune|merge|apply|clean|remove] [<session>] ` +
          `[--json] [--inactive] [--force] [--deep] [-m <msg>] [--into <path>] [--remove]\n`,
      );
      process.exit(2);
      return;
    }
    case "session":
    case "sessions": {
      const sub = positional[1];
      if (sub === undefined || sub === "list") {
        const columnsRaw = resolveOption(flags, "columns");
        let columns;
        if (columnsRaw !== undefined) {
          try {
            columns = parseColumns(columnsRaw);
          } catch (err) {
            process.stderr.write(`${(err as Error).message}\n`);
            process.exit(2);
            return;
          }
        }
        // Bare `--dir` means "here". No env fallback (cf. --host): an
        // exported HYDRA_ACP_DIR silently hiding sessions would be a trap.
        const dir =
          flags.dir === undefined
            ? undefined
            : resolveDirFilter(
                typeof flags.dir === "string" ? flags.dir : process.cwd(),
              );
        await runSessionsList({
          all: flags.all === true,
          json: flags.json === true,
          host: typeof flags.host === "string" ? flags.host : undefined,
          ...(dir !== undefined ? { dir } : {}),
          includeNonInteractive: flags["include-non-interactive"] === true,
          columns,
        });
        return;
      }
      if (sub === "info") {
        await runSessionsInfo(positional[2], {
          verbose: flags.verbose === true,
          json: flags.json === true,
          diff: flags.diff === true,
          fold: flags.fold === true,
          steps: flags["no-fold"] === true,
          noColor: flags["no-color"] === true,
          noPager: flags["no-pager"] === true,
        });
        return;
      }
      if (sub === "diff") {
        await runSessionsDiff(positional[2], {
          json: flags.json === true,
          noColor: flags["no-color"] === true,
          noPager: flags["no-pager"] === true,
          fold: flags.fold === true,
          steps: flags["no-fold"] === true,
        });
        return;
      }
      if (sub === "changes" || sub === "changed") {
        let changesColumns;
        const changesColumnsRaw = resolveOption(flags, "columns");
        if (changesColumnsRaw !== undefined) {
          try {
            changesColumns = parseColumns(changesColumnsRaw);
          } catch (err) {
            process.stderr.write(`${(err as Error).message}\n`);
            process.exit(2);
            return;
          }
        }
        await runSessionsChanges(positional[2], {
          json: flags.json === true,
          files: flags.files === true,
          ...(typeof flags.host === "string" ? { host: flags.host } : {}),
          ...(changesColumns !== undefined ? { columns: changesColumns } : {}),
        });
        return;
      }
      if (sub === "set") {
        await runSessionsSet(positional[2], positional[3], positional[4]);
        return;
      }
      if (sub === "kill") {
        await runSessionsKill(positional[2]);
        return;
      }
      if (sub === "remove" || sub === "delete") {
        await runSessionsRemove(positional[2]);
        return;
      }
      if (sub === "undelete") {
        await runSessionsUndelete(positional.slice(2), {
          ...(resolveOption(flags, "agent") !== undefined
            ? { agent: resolveOption(flags, "agent") as string }
            : {}),
          ...(resolveOption(flags, "grep") !== undefined
            ? { grep: resolveOption(flags, "grep") as string }
            : {}),
          ...(resolveOption(flags, "since") !== undefined
            ? { since: resolveOption(flags, "since") as string }
            : {}),
          json: flags.json === true,
        });
        return;
      }
      if (sub === "collect") {
        const maxAgeRaw = resolveOption(flags, "max-age-days");
        const limitRaw = resolveOption(flags, "limit");
        const collectOpts: {
          maxAgeDays?: number;
          limit?: number;
          json?: boolean;
          keepUndecided?: boolean;
        } = {
          json: flags.json === true,
          keepUndecided: flags["keep-undecided"] === true,
        };
        if (maxAgeRaw !== undefined) {
          const n = Number(maxAgeRaw);
          if (!Number.isFinite(n) || n < 0) {
            process.stderr.write("--max-age-days must be a non-negative number\n");
            process.exit(2);
            return;
          }
          collectOpts.maxAgeDays = n;
        }
        if (limitRaw !== undefined) {
          const n = Number(limitRaw);
          if (!Number.isFinite(n) || n <= 0) {
            process.stderr.write("--limit must be a positive number\n");
            process.exit(2);
            return;
          }
          collectOpts.limit = n;
        }
        await runSessionsCollect(collectOpts);
        return;
      }
      if (sub === "export") {
        const out = resolveOption(flags, "out");
        const tools = resolveOption(flags, "tools");
        await runSessionsExport(positional[2], out, tools);
        return;
      }
      if (sub === "transcript") {
        const out = resolveOption(flags, "out");
        const includeTools = flags.tools === true;
        const includeThoughts = flags.thoughts === true;
        // A value flag with nothing after it parses as `true`, so an
        // absent-minded `--last --tools` would silently render the whole
        // transcript. Reject anything non-numeric loudly instead.
        const turnFlag = (name: "from" | "to" | "last"): number | undefined => {
          const raw = flags[name];
          if (raw === undefined) {
            return undefined;
          }
          const value = typeof raw === "string" ? Number(raw) : Number.NaN;
          if (!Number.isInteger(value) || value === 0) {
            process.stderr.write(
              `hydra-acp: --${name} takes a non-zero integer turn number (negatives count from the end)\n`,
            );
            process.exit(2);
          }
          return value;
        };
        const transcriptOpts: Parameters<typeof runSessionsTranscript>[2] = {
          includeTools,
          includeThoughts,
        };
        const from = turnFlag("from");
        if (from !== undefined) {
          transcriptOpts.from = from;
        }
        const to = turnFlag("to");
        if (to !== undefined) {
          transcriptOpts.to = to;
        }
        const last = turnFlag("last");
        if (last !== undefined) {
          if (last < 0) {
            process.stderr.write("hydra-acp: --last takes a positive count\n");
            process.exit(2);
          }
          transcriptOpts.last = last;
        }
        const sinceRaw = resolveOption(flags, "since");
        if (sinceRaw !== undefined) {
          const sinceMs = parseSinceToEpochMs(sinceRaw);
          if (sinceMs === undefined) {
            process.stderr.write(
              "hydra-acp: --since takes a duration (45s, 10m, 2h, 3d) or epoch millis\n",
            );
            process.exit(2);
          }
          transcriptOpts.sinceMs = sinceMs;
        }
        await runSessionsTranscript(positional[2], out, transcriptOpts);
        return;
      }
      if (sub === "recall") {
        const limitRaw = resolveOption(flags, "limit");
        const limit = limitRaw === undefined ? undefined : Number(limitRaw);
        if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
          process.stderr.write("hydra-acp: --limit takes a positive integer\n");
          process.exit(2);
        }
        const tool = resolveOption(flags, "tool");
        const kind = resolveOption(flags, "kind");
        const recallPath = resolveOption(flags, "path");
        await runSessionsRecall(positional[2], positional[3], positional.slice(4), {
          json: flags.json === true,
          noTools: flags["no-tools"] === true,
          noOutput: flags["no-output"] === true,
          ...(limit !== undefined ? { limit } : {}),
          ...(tool !== undefined ? { tool } : {}),
          ...(kind !== undefined ? { kind } : {}),
          ...(recallPath !== undefined ? { path: recallPath } : {}),
        });
        return;
      }
      if (sub === "import") {
        const cwd = resolveOption(flags, "cwd");
        await runSessionsImport(positional[2], {
          replace: flags.replace === true,
          info: flags.info === true,
          ...(cwd !== undefined ? { cwd } : {}),
        });
        return;
      }
      if (sub === "share") {
        const host = resolveOption(flags, "host");
        const cwd = resolveOption(flags, "cwd");
        await runSessionsShare(positional[2], {
          ...(host !== undefined ? { host } : {}),
          ...(cwd !== undefined ? { cwd } : {}),
        });
        return;
      }
      process.stderr.write(`Unknown session subcommand: ${sub}\n`);
      process.exit(2);
      return;
    }
    case "extension":
    case "extensions": {
      const extIdx = argv.indexOf(subcommand);
      const tail = argv.slice(extIdx + 1);
      const sub = tail[0];
      const name = tail[1];
      const rest = tail.slice(2);
      if (sub === undefined || sub === "list") {
        await runExtensionsList();
        return;
      }
      if (sub === "add") {
        await runExtensionsAdd(name, rest);
        return;
      }
      if (sub === "remove") {
        await runExtensionsRemove(name);
        return;
      }
      if (sub === "start") {
        await runExtensionsStart(name);
        return;
      }
      if (sub === "stop") {
        await runExtensionsStop(name);
        return;
      }
      if (sub === "restart") {
        await runExtensionsRestart(name);
        return;
      }
      if (sub === "log" || sub === "logs") {
        await runExtensionsLogs(tail.slice(1));
        return;
      }
      process.stderr.write(`Unknown extension subcommand: ${sub}\n`);
      process.exit(2);
      return;
    }
    case "transformer":
    case "transformers": {
      const trIdx = argv.indexOf(subcommand);
      const tail = argv.slice(trIdx + 1);
      const sub = tail[0];
      const name = tail[1];
      const rest = tail.slice(2);
      if (sub === undefined || sub === "list") {
        await runTransformersList();
        return;
      }
      if (sub === "add") {
        await runTransformersAdd(name, rest);
        return;
      }
      if (sub === "remove") {
        await runTransformersRemove(name);
        return;
      }
      if (sub === "start") {
        await runTransformersStart(name);
        return;
      }
      if (sub === "stop") {
        await runTransformersStop(name);
        return;
      }
      if (sub === "restart") {
        await runTransformersRestart(name);
        return;
      }
      if (sub === "log" || sub === "logs") {
        await runTransformersLogs(tail.slice(1));
        return;
      }
      process.stderr.write(`Unknown transformer subcommand: ${sub}\n`);
      process.exit(2);
      return;
    }
    case "agent":
    case "agents": {
      const sub = positional[1];
      if (sub === undefined || sub === "list") {
        await runAgentsList();
        return;
      }
      if (sub === "refresh") {
        await runAgentsRefresh();
        return;
      }
      if (sub === "install") {
        await runAgentsInstall(positional[2]);
        return;
      }
      if (sub === "sync") {
        await runAgentsSync(positional[2]);
        return;
      }
      if (sub === "set") {
        await runAgentsSet(positional[2], positional[3], positional[4]);
        return;
      }
      if (sub === "pin") {
        await runAgentsPin(positional[2], positional[3]);
        return;
      }
      if (sub === "add") {
        // Use the raw argv tail (not stripped positionals) so --command /
        // --args / --env flags reach the parser intact.
        const agIdx = argv.indexOf(subcommand);
        const tail = argv.slice(agIdx + 1); // ["add", <id>, ...flags]
        await runAgentsAdd(tail[1], tail.slice(2));
        return;
      }
      if (sub === "remove") {
        await runAgentsRemove(positional[2]);
        return;
      }
      if (sub === "uninstall") {
        await runAgentsUninstall(positional[2]);
        return;
      }
      if (sub === "log" || sub === "logs") {
        const agIdx = argv.indexOf(subcommand);
        const tail = argv.slice(agIdx + 2);
        const { name, rest } = splitNameFromLogTailArgs(tail);
        await runAgentsLogs(name, rest);
        return;
      }
      if (sub === "auth") {
        await runAgentAuth(positional[2], flags);
        return;
      }
      process.stderr.write(`Unknown agent subcommand: ${sub}\n`);
      process.exit(2);
      return;
    }
    case "registry": {
      const sub = positional[1];
      if (sub === "refresh") {
        await runAgentsRefresh();
        return;
      }
      if (sub === "pin") {
        await runRegistryPin(true);
        return;
      }
      if (sub === "unpin") {
        await runRegistryPin(false);
        return;
      }
      process.stderr.write(`Unknown registry subcommand: ${sub}\n`);
      process.exit(2);
      return;
    }
    case "auth": {
      const sub = positional[1];
      if (sub === "password") {
        const action = positional[2];
        if (action === undefined || action === "set") {
          await runAuthPasswordSet(flags);
          return;
        }
        process.stderr.write(`Unknown auth password action: ${action}\n`);
        process.exit(2);
        return;
      }
      if (sub === undefined || sub === "list") {
        await runAuthList();
        return;
      }
      if (sub === "revoke") {
        await runAuthRevoke(positional[2]);
        return;
      }
      process.stderr.write(`Unknown auth subcommand: ${sub}\n`);
      process.exit(2);
      return;
    }
    case "remote":
    case "remotes": {
      const sub = positional[1];
      if (sub === "add") {
        await runRemoteAdd(positional[2], positional[3], flags);
        return;
      }
      if (sub === undefined || sub === "list") {
        await runRemoteList();
        return;
      }
      if (sub === "remove" || sub === "rm") {
        await runRemoteRemove(positional[2]);
        return;
      }
      process.stderr.write(`Unknown remote subcommand: ${sub}\n`);
      process.exit(2);
      return;
    }
    case "skill":
    case "skills": {
      const sub = positional[1];
      const skillOpts = {
        dir: typeof flags.dir === "string" ? flags.dir : undefined,
        force: flags.force === true,
      };
      if (sub === undefined || sub === "list") {
        await runSkillsList(skillOpts);
        return;
      }
      if (sub === "install") {
        await runSkillsInstall(positional.slice(2), skillOpts);
        return;
      }
      if (sub === "uninstall" || sub === "remove" || sub === "rm") {
        await runSkillsUninstall(positional.slice(2), skillOpts);
        return;
      }
      process.stderr.write(`Unknown skill subcommand: ${sub}\n`);
      process.exit(2);
      return;
    }
    case "schedule":
    case "schedules":
      await runSchedules(positional, flags);
      return;
    case "config": {
      const sub = positional[1];
      if (sub === undefined || sub === "list") {
        await runConfigList(positional[2]);
        return;
      }
      if (sub === "get") {
        await runConfigGet(positional[2]);
        return;
      }
      if (sub === "set") {
        await runConfigSet(positional[2], positional[3]);
        return;
      }
      if (sub === "unset") {
        await runConfigUnset(positional[2]);
        return;
      }
      if (sub === "path") {
        runConfigPath();
        return;
      }
      process.stderr.write(`Unknown config subcommand: ${sub}\n`);
      process.exit(2);
      return;
    }
    case "tui":
      suppressUpdateNotice = true;
      await dispatchTui(flags, {
        sessionId,
        agentId: agentIdFromFlag,
        name,
        model,
        target: sessionTarget,
        dangerouslySkipPermissions,
      });
      return;
    default:
      process.stderr.write(`Unknown command: ${subcommand}\n`);
      printHelp();
      process.exit(2);
  }
}

interface TuiBaseOpts {
  sessionId?: string | undefined;
  agentId?: string | undefined;
  name?: string | undefined;
  model?: string | undefined;
  target?: ResolvedSession["target"] | undefined;
  dangerouslySkipPermissions?: boolean | undefined;
}

async function dispatchTui(
  flags: Record<string, string | boolean>,
  base: TuiBaseOpts,
): Promise<void> {
  const cwd = resolveOption(flags, "cwd");
  // --reattach picks the most-recent session for cwd. --new forces a
  // fresh session. --readonly opens an existing session as a
  // transcript viewer — requires a session id either via --session
  // or via the picker's `v` keystroke.
  const resume = flags.reattach === true;
  const forceNew = flags.new === true;
  const readonly = flags.readonly === true;
  const launcherFlag = flags["terminal-host-launcher"] === true;
  const launcherOffFlag = flags["no-terminal-host-launcher"] === true;
  if (launcherFlag && launcherOffFlag) {
    process.stderr.write(
      "hydra-acp: --terminal-host-launcher and --no-terminal-host-launcher contradict each other; pass one.\n",
    );
    process.exit(2);
  }
  // --terminal-host (or HYDRA_ACP_TERMINAL_HOST behind it, via
  // resolveOption): forces or disables the term-host adapter for this run,
  // overriding tui.terminalHost. Validated here, before the TUI takes the
  // terminal, same posture as the launcher-mode checks above.
  const terminalHostRaw = resolveOption(flags, "terminal-host");
  let terminalHostOverride: TerminalHostOverride | undefined;
  if (terminalHostRaw !== undefined) {
    const { parseTerminalHostOverride, terminalHostOverrideKeywords } =
      await import("./tui/term-host/index.js");
    const parsed = parseTerminalHostOverride(terminalHostRaw);
    if (parsed === undefined) {
      process.stderr.write(
        `hydra-acp: --terminal-host must be one of ${terminalHostOverrideKeywords().join(", ")} (got ${JSON.stringify(terminalHostRaw)}).\n`,
      );
      process.exit(2);
    }
    terminalHostOverride = parsed;
  }
  if (readonly && base.sessionId === undefined) {
    process.stderr.write(
      "hydra-acp: --readonly requires a session id. Pass --session <id-or-url> --readonly, or open the picker and press `v` on a session.\n",
    );
    process.exit(2);
  }
  // Validate an explicit --agent against the registry before the TUI
  // takes over the terminal, so a typo'd id fails at the shell rather
  // than mid-session at session/new.
  if (base.agentId !== undefined) {
    await assertKnownAgent(base.agentId);
  }
  // Rewrite argv0 so `ps`/`top` show the full command (TUI vs which
  // session etc.) while `killall hydra` still finds every interactive
  // hydra process without also killing the daemon. The daemon sets
  // its own kernel comm name to "hydra-acp-daemon" in runDaemonStart;
  // setHydraProcessTitle keeps interactive procs anchored at "hydra".
  setHydraProcessTitle(buildTitleFromArgv(process.argv.slice(2)));
  // --prompt seeds the first turn. Two behaviours, both useful and both
  // already implemented downstream by initialPrompt: with --new it fires
  // immediately once the fresh session attaches; without one it pre-fills
  // the picker's composer so the user can edit before sending.
  //
  // Rejected outright alongside --session rather than silently ignored:
  // app.ts guards initialPrompt on `sessionId === "__new__"`, so on an
  // attach it would vanish with no diagnostic.
  const initialPrompt = resolveOption(flags, "prompt");
  if (initialPrompt !== undefined && base.sessionId !== undefined) {
    process.stderr.write(
      "hydra-acp: --prompt applies to a new session; it can't be combined with --session. Use `hydra cat --session <id> -p <prompt>` to prompt an existing session.\n",
    );
    process.exit(2);
  }
  let terminalHostLauncher = false;
  // Launcher mode is meaningless with nowhere to launch, and failing here
  // is deliberate rather than degrading to a normal TUI. The flag is a
  // statement of intent — a pane that silently ignored it would behave
  // exactly like the confusion the mode exists to remove, and would do so
  // invisibly. Checked before the TUI takes the terminal so the message is
  // readable.
  if (launcherFlag) {
    const { launcherModeUnavailable } = await import(
      "./tui/term-host/open.js"
    );
    const why = launcherModeUnavailable(process.env);
    if (why) {
      process.stderr.write(`hydra-acp: --terminal-host-launcher ${why}\n`);
      process.exit(2);
    }
    terminalHostLauncher = true;
  } else if (!launcherOffFlag) {
    // tui.launcherModeWhenHosted: the same probe, the opposite response.
    // Ambient config applies to panes that can't honour it, so an
    // unsupported one just doesn't get the mode. Probed before the config
    // is read because the probe is a pure env check and the config is a
    // file, and a bare terminal can't end up in launcher mode either way.
    const { launcherModeUnavailable } = await import(
      "./tui/term-host/open.js"
    );
    if (launcherModeUnavailable(process.env) === null) {
      const { loadConfig } = await import("./core/config.js");
      terminalHostLauncher = (await loadConfig()).tui.launcherModeWhenHosted;
    }
  }
  // tui.skipPermissions is the standing default for
  // --dangerously-skip-permissions. Read only when the flag didn't already
  // arm it and the run didn't explicitly refuse it, so the config file is
  // untouched on the common paths. The banner names the config key rather
  // than the flag, since that's what the user has to edit to turn it off.
  let dangerouslySkipPermissions = base.dangerouslySkipPermissions === true;
  if (
    !dangerouslySkipPermissions &&
    flags["no-dangerously-skip-permissions"] !== true
  ) {
    const { loadConfig } = await import("./core/config.js");
    if ((await loadConfig()).tui.skipPermissions) {
      dangerouslySkipPermissions = true;
      warnIfDangerouslySkipping(true, "tui.skipPermissions");
    }
  }
  const { runTui } = await import("./tui/index.js");
  const tuiOpts: Parameters<typeof runTui>[0] = {
    resume,
    forceNew,
    readonly,
    // Applies to sessions this TUI creates. Attaching to an existing
    // session never changes that session's isolation.
    workspace: flags.workspace === true,
  };
  if (terminalHostLauncher) {
    tuiOpts.terminalHostLauncher = true;
  }
  if (launcherOffFlag) {
    tuiOpts.terminalHostLauncherOptOut = true;
  }
  if (terminalHostOverride !== undefined) {
    tuiOpts.terminalHostOverride = terminalHostOverride;
  }
  if (base.sessionId !== undefined) {
    tuiOpts.sessionId = base.sessionId;
  }
  if (base.agentId !== undefined) {
    tuiOpts.agentId = base.agentId;
    // base.agentId is already resolveOption(flags, "agent") — flag, else
    // HYDRA_ACP_AGENT env — so this one assignment covers both of the
    // top two precedence tiers. See TuiOptions.explicitAgentId.
    tuiOpts.explicitAgentId = base.agentId;
  }
  if (cwd !== undefined) {
    tuiOpts.cwd = cwd;
  }
  if (base.name !== undefined) {
    tuiOpts.name = base.name;
  }
  if (base.model !== undefined) {
    tuiOpts.model = base.model;
  }
  if (initialPrompt !== undefined) {
    tuiOpts.initialPrompt = initialPrompt;
  }
  if (base.target !== undefined) {
    tuiOpts.target = base.target;
  }
  if (dangerouslySkipPermissions) {
    tuiOpts.dangerouslySkipPermissions = true;
  }
  // Debug: replay the attached session's recorded history at its
  // original per-chunk granularity/timing instead of the coalesced
  // instant replay. Requires a concrete session id. --drip-speed scales
  // the original timing (>1 = faster). Used to reproduce streaming
  // render behavior (e.g. flicker) deterministically.
  if (flags.drip === true) {
    if (base.sessionId === undefined) {
      process.stderr.write(
        "hydra-acp: --drip requires a session id. Pass --session <id-or-url> --drip.\n",
      );
      process.exit(2);
    }
    tuiOpts.drip = true;
    const dripSpeed = parseNumericFlag(flags, "drip-speed");
    if (dripSpeed !== undefined && dripSpeed > 0) {
      tuiOpts.dripSpeed = dripSpeed;
    }
  }
  // Internal-only, emitted by term-host/open.ts buildArgs when a
  // launcher-mode tab relaunches to satisfy a find-picker attach — see
  // TuiOptions.jumpToRecordedAt.
  const jumpToRecordedAt = parseNumericFlag(flags, "jump-to-recorded-at");
  if (jumpToRecordedAt !== undefined) {
    tuiOpts.jumpToRecordedAt = jumpToRecordedAt;
  }
  await runTui(tuiOpts);
}

// Pull a `-p <text>` (or `-p<text>`) value out of argv. Returns the
// first occurrence's value, or undefined if -p wasn't passed. Walked
// once in main() for the `cat` verb so we don't have to grow the
// parser's short-flag surface (which today is long-only).
function parseNumericFlag(
  flags: Record<string, unknown>,
  name: string,
): number | undefined {
  const raw = flags[name];
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw;
  }
  if (typeof raw === "string") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return undefined;
}

function rejectUnknownFlags(
  flags: Record<string, string | boolean>,
): void {
  const unknown = validateKnownFlags(flags);
  if (unknown === undefined) {
    return;
  }
  process.stderr.write(`hydra-acp: unknown flag: --${unknown}\n\n`);
  printHelp();
  process.exit(2);
}

function readShortPrompt(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === undefined) {
      continue;
    }
    if (tok === "-p") {
      return argv[i + 1];
    }
    if (tok.startsWith("-p") && !tok.startsWith("--")) {
      return tok.slice(2);
    }
  }
  return undefined;
}

// Thin wrapper around resolveSessionFlag that prints the error message
// to stderr and exits 2 on parse / lookup failure, rather than letting
// the stack trace surface to the user. Returns the resolved value (or
// undefined when no --session was supplied) so the caller can branch
// on it directly. `allowPrompt` mirrors the inner option — pass true
// for the TUI path, false for shim / cat.
async function resolveSessionFlagOrExit(
  input: string | undefined,
  opts: { allowPrompt: boolean },
): Promise<ResolvedSession | undefined> {
  try {
    return await resolveSessionFlag(input, opts);
  } catch (err) {
    writeDebugLine({
      src: "cli-fatal",
      stack: err instanceof Error ? (err.stack ?? err.message) : String(err),
    });
    process.stderr.write(`${(err as Error).message}\n`);
    await holdPaneIfHosted();
    process.exit(1);
  }
}

async function holdPaneIfHosted(): Promise<void> {
  if (shouldHoldOnFatal(process.env, process.stdin, process.stderr)) {
    await holdOnFatal(process.stdin, (text) => process.stderr.write(text));
  }
}

function readVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(
      readFileSync(resolve(here, "../package.json"), "utf8"),
    ) as { version?: string };
    return pkg.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

// A help line is one of:
//   - a plain string: always shown.
//   - [subs, text]: shown only when no filter is set or `subcommand` is in subs.
//   - { globalOnly: text }: shown only when no filter is set (e.g. cross-cutting
//     footers like the env-var legend that don't belong in a subcommand-scoped
//     view).
// Continuation lines for a multi-line entry share the same tag so they
// appear/disappear as a unit.
type HelpLine =
  | string
  | readonly [readonly string[], string]
  | { readonly globalOnly: string };

const TUI = ["tui"] as const;
const SHIM = ["shim", "acp"] as const;
const CAT = ["cat"] as const;
const LAUNCH = ["launch"] as const;
const INIT = ["init"] as const;
const DAEMON = ["daemon"] as const;
const VERSION = ["version"] as const;
const SESSION = ["session", "sessions"] as const;
const EXT = ["extension", "extensions"] as const;
const TR = ["transformer", "transformers"] as const;
const AGENT = ["agent", "agents"] as const;
const REGISTRY = ["registry"] as const;
const CONFIG = ["config"] as const;
const MCP = ["mcp"] as const;
const AUTH = ["auth"] as const;
const REMOTE = ["remote", "remotes"] as const;
const SKILL = ["skill", "skills"] as const;

function printHelp(subcommand?: string): void {
  const lines: readonly HelpLine[] = [
    "hydra-acp — multi-client ACP session daemon",
    "",
    "Usage:",
    { globalOnly: "  hydra-acp [--session <id-or-url>] [--reattach] [opts]" },
    { globalOnly: "                                     Auto: TUI when stdout is a TTY, shim otherwise (the editor-spawned case)." },
    { globalOnly: "                                     With -p / --prompt and no subcommand, auto-dispatch to cat." },
    [TUI, "  hydra-acp tui   [same flags]       Force TUI explicitly."],
    [SHIM, "  hydra-acp acp   [same flags]       Force shim explicitly (non-interactive; password prompts not allowed)."],
    [SHIM, "  hydra-acp shim  [same flags]       Alias for `acp` (kept for backward compatibility)."],
    [CAT, "  hydra-acp cat [-p <prompt>] [--session <id-or-url>] [--detach] [--raw] [--no-wait] [--timeout <s>] [--no-from-note] [--agent <id>] [--model <id>] [--name <label>]"],
    [CAT, "                                     Pipe-friendly headless mode. Reads stdin and sends it"],
    [CAT, "                                     as a prompt to a fresh session, streams the agent's"],
    [CAT, "                                     response to stdout, exits when stdin closes. A bounded"],
    [CAT, "                                     input (e.g. `cat file.log | hydra cat -p \"...\"`) goes in"],
    [CAT, "                                     as one turn; a streaming input (e.g. `tail -f`) is"],
    [CAT, "                                     chunked by the natural pauses in the writer. -p is an"],
    [CAT, "                                     optional standing instruction prepended to every chunk;"],
    [CAT, "                                     if stdin already contains the question, -p is not needed."],
    [CAT, "                                     By default, agent markdown is post-processed: ANSI-styled"],
    [CAT, "                                     on a TTY, stripped to plain text on a pipe, tables laid"],
    [CAT, "                                     out in both modes. Tool calls / thoughts split paragraphs"],
    [CAT, "                                     but otherwise stay hidden. --raw bypasses the renderer"],
    [CAT, "                                     and emits chunks immediately, the way cat used to behave."],
    [CAT, "                                     With --session, attach to an existing session instead"],
    [CAT, "                                     of creating a new one; -p alone is then a one-shot turn"],
    [CAT, "                                     against it. With --detach, the session survives in the"],
    [CAT, "                                     daemon for slack/browser/notifier extensions."],
    [CAT, "                                     --no-wait returns once the prompt is queued instead of"],
    [CAT, "                                     blocking for the receiving agent's whole turn (nothing is"],
    [CAT, "                                     streamed to stdout in that mode); --timeout <s> caps the"],
    [CAT, "                                     wait without cancelling the turn, exiting non-zero."],
    [CAT, "                                     --from-session <id> and --from-label <text> stamp"],
    [CAT, "                                     provenance onto the prompt so the receiver can tell it"],
    [CAT, "                                     came from another session or a machine; --from-session"],
    [CAT, "                                     defaults to HYDRA_ACP_SESSION. With --session, either of"],
    [CAT, "                                     those also prepends a short note to the first prompt"],
    [CAT, "                                     telling the receiving agent the turn came from a peer"],
    [CAT, "                                     rather than its user, and is not authorization;"],
    [CAT, "                                     --no-from-note suppresses it. The daemon bounds"],
    [CAT, "                                     session-to-session chains: a blocking send whose target"],
    [CAT, "                                     already waits on the sender is refused as a deadlock, and"],
    [CAT, "                                     a chain deeper than 3 hops is refused as a loop."],
    [LAUNCH, "  hydra-acp launch <agent> [agent-args...]"],
    [LAUNCH, "                                     Shim mode, force daemon to spawn <agent>"],
    [LAUNCH, "                                     from the registry. Args after <agent>"],
    [LAUNCH, "                                     are forwarded to the agent's command."],
    "",
    ...(((): readonly HelpLine[] => {
      const ENTRY = ["tui", "shim", "acp", "cat", "launch"] as const;
      return [
        [ENTRY, "Session selection (any entry point):"],
        [ENTRY, "  --session <id>                     Attach to a local session by id."],
        [ENTRY, "  --session hydra://host[:port]/id   Attach to a session on another daemon (loopback uses the local service"],
        [ENTRY, "                                     token; remote hosts use the cached credential from ~/.hydra-acp/remotes.json,"],
        [ENTRY, "                                     falling back to a password prompt — but only on the TUI path)."],
        [ENTRY, "  --session hydra://host/            URL with no id: picker (TUI) or fresh session (shim/cat)."],
        [ENTRY, "  --reattach                         Pick the most-recent session for the current cwd."],
        [ENTRY, "  --new                              Force a fresh session."],
        [ENTRY, "  --readonly                         Open a session as a transcript viewer (requires --session)."],
        [ENTRY, "  --terminal-host-launcher           TUI: picking a session shows it in ITS OWN herdr/tmux tab (revealing an"],
        [ENTRY, "                                     existing one, else opening a tab) instead of re-pointing this pane. For"],
        [ENTRY, "                                     layouts where each tab IS a session. Inherited by tabs this pane opens."],
        [ENTRY, "                                     Set tui.launcherModeWhenHosted to get this in every hosted pane."],
        [ENTRY, "  --no-terminal-host-launcher        Turn that off for one run, overriding tui.launcherModeWhenHosted."],
        [ENTRY, "  --terminal-host <value>            TUI: force which term-host adapter integrates with this pane, overriding"],
        [ENTRY, "                                     tui.terminalHost. true/auto autodetects (the default); false disables"],
        [ENTRY, "                                     terminal-host integration entirely; paseo/herdr/tmux forces that one,"],
        [ENTRY, "                                     bypassing detection. HYDRA_ACP_TERMINAL_HOST is the env equivalent (flag wins)."],
        [ENTRY, "  --dangerously-skip-permissions     Auto-approve every tool permission request (tui / shim / launch / cat)."],
        [ENTRY, "                                     Set tui.skipPermissions to get this on every TUI run."],
        [ENTRY, "  --no-dangerously-skip-permissions  Turn that off for one run, overriding tui.skipPermissions."],
        [ENTRY, "  HYDRA_ACP_TARGET_SESSION           Env var equivalent of --session (flag wins)."],
        [ENTRY, "  HYDRA_ACP_SESSION                  Set by the daemon inside each agent to that agent's own"],
        [ENTRY, "                                     session id. Read by cat as the default --from-session."],
      ];
    })()),
    [INIT, "  hydra-acp init [--rotate-token]    Initialize ~/.hydra-acp/config.json"],
    [DAEMON, "  hydra-acp daemon [status]          Show daemon pid/version (default when no subcommand)"],
    [DAEMON, "  hydra-acp daemon start [--foreground]   Start daemon (detached by default; --foreground to attach)"],
    [DAEMON, "  hydra-acp daemon stop|restart"],
    [DAEMON, "  hydra-acp daemon log [-f] [-n N]   Tail or follow the daemon log"],
    [DAEMON, "  hydra-acp daemon listen [local|tailnet|all] [--public-host <name>] [--yes] [--no-restart]"],
    [DAEMON, "                                     Where the daemon accepts remote clients; sets up the cert. No scope shows status."],
    [VERSION, "  hydra-acp version [--json]         Print CLI, daemon, and extension/transformer versions"],
    [SESSION, "  hydra-acp session [list] [--all] [--json] [--host=<host>] [--dir[=<path>]] [--include-non-interactive] [--columns=<list>]"],
    [SESSION, "                                     List sessions (live + 20 most-recent cold; --all lifts the cold cap AND surfaces non-interactive sessions; --json emits JSON for scripts)."],
    [SESSION, "                                     --host filters by origin: 'local' (default) shows only sessions created here, 'all' shows everything, or pass a name to show sessions live on the `hydra remote` registered under that name and/or passive imports from a machine of that name."],
    [SESSION, "                                     --dir scopes the listing to a directory and everything under it (bare --dir means the current directory; ~ and relative paths accepted). Isolated sessions match on their source tree as well as their workspace."],
    [SESSION, "                                     --include-non-interactive surfaces ancillary (e.g. `hydra cat`) or never-prompted sessions while keeping the cold cap (a narrower --all)."],
    [SESSION, "                                     --columns picks which columns show and their order, e.g. --columns=session,state,title,cost (valid: session,upstream,host,state,agent,model,age,cwd,title,cost). UPSTREAM/HOST/MODEL hidden by default; COST is the trailing column; overrides config.tui.sessionColumns."],
    [SESSION, "  hydra-acp session info <id> [--verbose] [--json] [--diff] [--fold] [--no-fold] [--no-color] [--no-pager]"],
    [SESSION, "                                     Aggregate one session: turn count, tool histogram, files touched, cost/duration, synopsis. --diff appends the session diff under the summary and pages the whole thing on a TTY (inherits --fold)."],
    [SESSION, "  hydra-acp session changes [<path>] [--files] [--json] [--host=<host>] [--columns=<list>]"],
    [SESSION, "                                     Which sessions changed files under <path> (default: the current directory). A path that exists on disk is resolved; anything else is matched as a run of whole path segments, so `changes app.ts` finds it wherever it lives."],
    [SESSION, "                                     --files expands each row to its complete file list with per-file edit counts (the row itself samples up to 5). Unlike `list`, imported and non-interactive sessions are included by default and there is no cold cap — narrow with --host."],
    [SESSION, "                                     Blind spots: deletes and shell-driven edits (sed -i, git checkout, mv) carry no edit payload, so they never appear. Same `edit:` search available in the TUI picker's ^F."],
    [SESSION, "  hydra-acp session diff <id> [--json] [--no-color] [--no-pager] [--fold] [--no-fold]"],
    [SESSION, "                                     Print a git-diff-shaped view of every file the session edited, reconstructed from history (no git). Pages through $HYDRA_ACP_PAGER / $PAGER / less on a TTY (LESS=FRX default); --no-pager bypasses. --fold collapses sequential hunks that rewrite the same region into one net-effect hunk. Edits an agent records as whole files (opencode) are always composed into one diff per file; --no-fold shows each recorded step."],
    [SESSION, "  hydra-acp session set <id> interactive true"],
    [SESSION, "                                     Surface a hidden session (e.g. a quiet scheduled run that found something) in the default listing."],
    [SESSION, "  hydra-acp session kill <id>        Demote a warm session to cold (keeps the on-disk record)"],
    [SESSION, "  hydra-acp session delete <id>      Delete a session entirely (live or cold). Reverse with `session undelete`."],
    [SESSION, "  hydra-acp session collect [--max-age-days <n>] [--limit <n>] [--keep-undecided] [--json]"],
    [SESSION, "                                     Delete cold sessions that were never promoted to a real conversation — `hydra cat` one-shots (interactive=false) AND editor-spawned panels that never had a turn (interactive=undefined). With no --max-age-days, collects every matching cold row regardless of age (you typed `collect`, so collect it all). Pass --max-age-days N to scope to anything older than N days; 0 is the same as omitting it. --keep-undecided narrows to only explicit interactive=false rows (matches what the background timer does). --limit caps deletions per call (default 1000); re-run to drain a larger backlog. The daemon also runs this on a timer using config.daemon.sessionGcMaxAgeDays (with the conservative explicit-only policy) — this is the manual trigger."],
    [SESSION, "  hydra-acp session undelete [<id>...] [--agent <a>] [--grep <s>] [--since <7d|iso>] [--json]"],
    [SESSION, "                                     With no ids, list deleted sessions (tombstones). With ids (the old hydra session id or the upstream id), restore them: the tombstone is dropped and the agent is re-synced so the row comes back under a new id. Only works while the agent still remembers the session; one that it no longer lists stays deleted. A hydra id with several tombstones is ambiguous, so pass an upstream id."],
    [SESSION, "  hydra-acp session export <id> [--out <file>|.]"],
    [SESSION, "                                     Write a session bundle to <file>, to a default-named file when --out=., or to stdout"],
    [SESSION, "  hydra-acp session recall <id> search <query>|range <from> <to>|tool-calls [--tool <n>] [--kind <k>] [--path <p>] [--limit <n>] [--no-tools] [--no-output] [--json]"],
    [SESSION, "                                     Search or page back through a session's full history, archives included: the CLI form of the recall MCP tools, for agents without MCP and for federated agents. Entry numbers from search/tool-calls feed range (max 50 entries). Not gated on compaction."],
    [SESSION, "  hydra-acp session transcript <id>|<file> [--out <file>|.] [--tools] [--thoughts] [--last <n>] [--from <n>] [--to <n>] [--since <dur>]"],
    [SESSION, "                                     Render a session as a markdown transcript. Accepts a session id (renders via the daemon) or a local .hydra bundle file (rendered in-process). Writes to <file>, to a default-named file when --out=., or to stdout. --tools adds the tool-call list, --thoughts adds the agent's reasoning stream (both off by default)."],
    [SESSION, "                                     Windowing: a turn starts at each user prompt. --last <n> renders the final n turns; --from/--to take 1-indexed turn numbers where negatives count from the end (--from -5 is the last five, --from 3 --to 7 a middle slice); --since takes a duration (45s, 10m, 2h, 3d) and keeps turns with activity in it. A windowed render says which turns it covers so a slice can't be mistaken for a short session."],
    [SESSION, "  hydra-acp session import <file>|- [--replace] [--cwd <path>] [--info]"],
    [SESSION, "                                     Import a bundle from <file> or stdin (-); --replace overwrites a lineage match (kills it if live); --cwd overrides the bundle's recorded working directory; --info prints the bundle's meta without importing"],
    [SESSION, "  hydra-acp session share [<id>] [--host <name>] [--cwd <path>]"],
    [SESSION, "                                     Print a hydra:// URL the recipient can paste into `--session`. With no id, picks the most-recent session for cwd. Host precedence: --host > config.daemon.publicHost > config.daemon.host > 127.0.0.1 (with a stderr warning that the URL is loopback-only)."],
    [EXT, "  hydra-acp extension list                    List configured extensions and live state"],
    [EXT, "  hydra-acp extension add <name> [opts]       Add an extension to config"],
    [EXT, "  hydra-acp extension remove <name>           Remove an extension from config"],
    [EXT, "  hydra-acp extension start|stop|restart <n>|all   Lifecycle on one or all"],
    [EXT, "  hydra-acp extension log <name> [-f] [-n N]       Tail or follow an extension's log"],
    [TR, "  hydra-acp transformer list                  List configured transformers and live state"],
    [TR, "  hydra-acp transformer add <name> [opts]     Add a transformer to config (--command, --args, --env, --disabled)"],
    [TR, "  hydra-acp transformer remove <name>         Remove a transformer from config"],
    [TR, "  hydra-acp transformer start|stop|restart <n>|all  Lifecycle on one or all"],
    [TR, "  hydra-acp transformer log <name> [-f] [-n N]      Tail or follow a transformer's log"],
    [AGENT, "  hydra-acp agent [list]                      List agents in the cached registry"],
    [AGENT, "  hydra-acp agent refresh                     Force a registry re-fetch"],
    [AGENT, "  hydra-acp agent install <id>                Pre-install <id> from the registry (else lazy on first session)"],
    [AGENT, "  hydra-acp agent set [<id>] [<configId> <value>]  With no args, report the daemon's current default agent and its default model. With <id>, set <id> as the default agent (config.defaultAgent). With <id> <configId> <value>, set a per-agent session default (config.sessionDefaults[<id>][<configId>]) — e.g. `agent set claude-acp model claude-opus-4-7`, `agent set claude-acp mode plan`, `agent set claude-acp effort high`."],
    [AGENT, "  hydra-acp agent pin <id> [packageSpec]      Pin a registry agent to a specific npm version (e.g. opencode-ai@0.5.12). Omit packageSpec to clear. Sidesteps a broken upstream publish."],
    [AGENT, "  hydra-acp agent add <id> [--extends BASE] [--command CMD] [--args A,B,C] [--env K=V]...  Define a local agent. Without --extends it bypasses the registry and --command defaults to <id> (resolved off PATH). With --extends it derives from BASE: env merges, args replace, and per-agent config keyed by BASE's id (sessionDefaults, agentOverrides) is inherited. A --command replaces BASE's distribution outright."],
    [AGENT, "  hydra-acp agent mcp add|list|remove <id> ...  MCP servers for one agent; same as `mcp ... --agent <id>`"],
    [AGENT, "  hydra-acp agent remove <id>                 Remove a local agent (config only; leaves the on-disk install cache)"],
    [AGENT, "  hydra-acp agent uninstall <id>              Delete <id>'s cached install (~/.hydra-acp/agents/<platform>/<id>/) so the next session re-downloads"],
    [REGISTRY, "  hydra-acp registry pin | unpin              Freeze the daemon on its cached registry (pin) so a bad push isn't picked up, or resume normal TTL fetching (unpin). `agent refresh` still forces a fetch."],
    [AGENT, "  hydra-acp agent sync <id>                   Spawn <id> just long enough to ACP session/list it, then persist any sessions it remembers (across every cwd) as cold rows in `session list`"],
    [AGENT, "  hydra-acp agent log <id> [-f] [-n N]         Tail or follow an agent's spawn/stderr log"],
    [AGENT, "  hydra-acp agent auth <id>                      Run the auth flow for <id>"],
    [SKILL, "  hydra-acp schedule [list|add|show|runs|run|enable|disable|cancel|rm]  Send prompts later or on a repeat"],
    [SKILL, "  hydra-acp skill [list]                      Show the bundled agent skills and whether they're installed"],
    [SKILL, "  hydra-acp skill install [<name>...] [--dir <path>] [--force]  Symlink bundled skills into ~/.agents/skills, plus ~/.claude/skills if ~/.claude exists (or just into <path>)"],
    [SKILL, "  hydra-acp skill uninstall [<name>...] [--dir <path>] [--force]  Remove those links"],
    [MCP, "  hydra-acp mcp add <name> <url> [--header K=V]... [--sse] [--agent <id>]  Give every agent (or one) an HTTP MCP server"],
    [MCP, "  hydra-acp mcp add <name> [--env K=V]... -- <cmd> [args...]  Same, for a stdio MCP server"],
    [MCP, "  hydra-acp mcp list [--agent <id>]           List configured MCP servers"],
    [MCP, "  hydra-acp mcp remove <name> [--agent <id>]  Remove a configured MCP server"],
    [CONFIG, "  hydra-acp config [list] [<dotted.key>]      Print effective config (or one subtree) as JSON"],
    [CONFIG, "  hydra-acp config get <dotted.key>           Print a single effective value (e.g. `tui.openFileCommand`)"],
    [CONFIG, "  hydra-acp config set <dotted.key> <value>   Persist a value; <value> is parsed as JSON when possible, else stored as a string. Validated against the schema before write."],
    [CONFIG, "  hydra-acp config unset <dotted.key>         Remove a key from config.json (reverts to schema default)"],
    [CONFIG, "  hydra-acp config path                       Print the config file path"],
    [AUTH, "  hydra-acp auth password [--force]           Set the daemon's master password"],
    [AUTH, "  hydra-acp auth [list]                       List active session tokens"],
    [AUTH, "  hydra-acp auth revoke <id>                  Revoke a session token"],
    [REMOTE, "  hydra-acp remote add [<name>] <host[:port]> [--label <text>]  Federate with a peer daemon under a local name, by default its machine name (prompts for its password; matches `git remote add`)"],
    [REMOTE, "  hydra-acp remote [list]                     List federated peer daemons with status, hydra version and OS"],
    [REMOTE, "  hydra-acp remote remove <name>              Un-federate a peer daemon and revoke its token"],
    [TUI, "  hydra-acp tui [--session <id-or-url>] [--reattach] [--new] [--readonly] [--agent <id>] [--model <id>] [--cwd <path>] [--name <label>] [--prompt <text>]"],
    [TUI, "                                     --prompt seeds a new session's first turn (fires immediately with --new,"],
    [TUI, "                                     otherwise pre-fills the picker's composer). Not valid with --session."],
    [TUI, "                                     Interactive terminal UI. Smart default (no flags): shows a picker when sessions exist, else new."],
    { globalOnly: "  hydra-acp --version                Print version" },
    { globalOnly: "  hydra-acp --help                   Show this help" },
    { globalOnly: "" },
    { globalOnly: "External subcommands:" },
    { globalOnly: "  Any `hydra-acp <name>` whose <name> is not built-in is exec'd as" },
    { globalOnly: "  `hydra-acp-<name>` from PATH (git-style), or `hydra-<name>` when an" },
    { globalOnly: "  extension of that name is registered. Ecosystem packages like" },
    { globalOnly: "  @hydra-acp/planner expose themselves through this mechanism." },
    { globalOnly: "" },
    { globalOnly: "Config knob flags accept env-var equivalents (flag wins):" },
    { globalOnly: "  --agent                 HYDRA_ACP_AGENT" },
    { globalOnly: "  --model                 HYDRA_ACP_MODEL    (one-shot at session/new; ignored on --session resume)" },
    { globalOnly: "  --session               HYDRA_ACP_TARGET_SESSION  (session id or hydra:// URL)" },
    { globalOnly: "  --name                  HYDRA_ACP_NAME" },
    "",
  ];
  const out: string[] = [];
  for (const line of lines) {
    if (typeof line === "string") {
      out.push(line);
      continue;
    }
    if ("globalOnly" in line) {
      if (subcommand === undefined) {
        out.push(line.globalOnly);
      }
      continue;
    }
    const [subs, text] = line;
    if (subcommand === undefined || subs.includes(subcommand)) {
      out.push(text);
    }
  }
  process.stdout.write(out.join("\n") + "\n");
}

async function maybePrintUpdateNotice(): Promise<void> {
  if (suppressUpdateNotice) {
    return;
  }
  try {
    const info = await getPendingUpdate();
    if (info) {
      process.stderr.write(`↑ ${formatUpdateNoticeLine(info)}\n`);
    }
  } catch {
    // Update check is best-effort; never let it disrupt the exit code.
  }
}

main()
  .then(maybePrintUpdateNotice)
  .catch(async (err) => {
    // Caught here, this never reaches the uncaughtException handler, and
    // the stderr line below is wiped by the TUI's alt-screen reset — so
    // log the full stack to tui.log too, or a fatal in the pre-screen
    // flow (picker, new-session agent prompt) leaves only an exit code.
    // undici's `TypeError: fetch failed` stashes the real reason
    // (ECONNREFUSED, socket hang up, ENOTFOUND, etc.) in `err.cause`,
    // and its own stack is just the message; walk the cause chain so
    // the operator sees what actually broke.
    writeDebugLine({
      src: "cli-fatal",
      stack: err instanceof Error ? (err.stack ?? err.message) : String(err),
      cause: describeCause((err as { cause?: unknown }).cause),
    });
    const causeSummary = formatCauseSummary(
      (err as { cause?: unknown }).cause,
    );
    const suffix = causeSummary ? ` (${causeSummary})` : "";
    process.stderr.write(`hydra-acp: ${(err as Error).message}${suffix}\n`);
    await maybePrintUpdateNotice();
    await holdPaneIfHosted();
    process.exit(1);
  });

function describeCause(cause: unknown): unknown {
  if (cause === undefined || cause === null) {
    return undefined;
  }
  if (cause instanceof Error) {
    const c = cause as NodeJS.ErrnoException & {
      address?: string;
      port?: number;
      cause?: unknown;
    };
    return {
      message: c.message,
      code: c.code,
      errno: c.errno,
      syscall: c.syscall,
      address: c.address,
      port: c.port,
      stack: c.stack,
      cause: describeCause(c.cause),
    };
  }
  return String(cause);
}

function formatCauseSummary(cause: unknown): string {
  if (!(cause instanceof Error)) {
    return "";
  }
  const c = cause as NodeJS.ErrnoException & {
    address?: string;
    port?: number;
  };
  const parts: string[] = [];
  if (c.code) {
    parts.push(c.code);
  }
  if (c.address !== undefined || c.port !== undefined) {
    parts.push(`${c.address ?? ""}:${c.port ?? ""}`);
  }
  if (c.message && parts.length === 0) {
    parts.push(c.message);
  }
  return parts.join(" ");
}
