export interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
}

// Flags known to never carry a value. Listing them lets the parser
// treat `--info file.hydra` and `file.hydra --info` the same way; without
// this set, the next non-`--` token would be eaten as the flag's value.
// Value-taking flags (--session, --agent, --model, --host, ...) are
// omitted so the parser slurps the next token as their value.
const KNOWN_BOOLEAN_FLAGS = new Set([
  "all",
  "ancillary",
  "reuse",
  "dangerously-skip-permissions",
  "detach",
  "diff",
  "disabled",
  "drip",
  // `session changes --files`: expand each row to its full file list.
  "files",
  "fold",
  "follow",
  "force",
  "foreground",
  "help",
  "include-cat",
  "info",
  "inactive",
  "json",
  "new",
  "no-color",
  "no-dangerously-skip-permissions",
  "no-fold",
  "no-from-note",
  "no-pager",
  // `daemon listen`: write config without restarting a running daemon.
  "no-restart",
  "no-terminal-host-launcher",
  "no-wait",
  "tools",
  "raw",
  "reattach",
  "readonly",
  "remove",
  "replace",
  "rotate-token",
  "terminal-host-launcher",
  "verbose",
  "version",
  // Mode switch: sessions this client CREATES run in isolated
  // workspaces. Boolean rather than taking a name, because it governs
  // every session the client creates rather than naming one of them.
  "workspace",
  "yes",
]);

// Flags that take a value. Together with KNOWN_BOOLEAN_FLAGS this is the
// full set of `--name` tokens the top-level CLI accepts. Includes flags
// consumed by downstream parsers (extension/transformer add, log tail) —
// the top-level parseArgs still sees them in its flags map and we don't
// want validateKnownFlags to reject them.
const KNOWN_VALUE_FLAGS = new Set([
  "after-runs",
  "agent",
  "args",
  "at",
  "columns",
  "command",
  "cron",
  "cwd",
  "daily",
  "in",
  "until",
  "timeout",
  "title",
  "tz",
  "weekdays",
  // `session list --dir <path>`: scope the listing to a directory
  // subtree. Distinct from --cwd, which SETS a session's directory.
  "dir",
  "drip-speed",
  "env",
  // `hydra agent add <id> --extends <base>`: derive from another agent
  // instead of defining a distribution from scratch.
  "extends",
  "from",
  "from-label",
  "from-session",
  "host",
  // Internal-only: the argv a launcher-mode tab relaunches with when a
  // find-picker attach targets it (term-host/open.ts buildArgs). No
  // reason for a human to type this directly.
  "jump-to-recorded-at",
  "last",
  // `hydra workspace merge -m/--message` (commit subject) and
  // `--into <path>` (explicit destination override, so landing work
  // somewhere other than the recorded source tree is always something
  // you typed rather than something inferred).
  "message",
  "into",
  "model",
  "name",
  "out",
  "prompt",
  // `daemon listen`: the name advertised in share URLs and remote-add hints.
  "public-host",
  "session",
  "since",
  "stream-bytes",
  "stream-threshold",
  "tail",
  // `hydra tui --terminal-host <id>`: force the term-host adapter (paseo,
  // herdr, tmux), or true/false/auto. Overrides tui.terminalHost for one
  // run; HYDRA_ACP_TERMINAL_HOST behind it via resolveOption.
  "terminal-host",
  "timeout",
  "to",
]);

export function validateKnownFlags(
  flags: Record<string, string | boolean>,
): string | undefined {
  for (const key of Object.keys(flags)) {
    if (!KNOWN_BOOLEAN_FLAGS.has(key) && !KNOWN_VALUE_FLAGS.has(key)) {
      return key;
    }
  }
  return undefined;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  let i = 0;
  while (i < argv.length) {
    const token = argv[i];
    if (token === undefined) {
      break;
    }
    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      if (eqIdx !== -1) {
        const key = token.slice(2, eqIdx);
        flags[key] = token.slice(eqIdx + 1);
        i += 1;
        continue;
      }
      const key = token.slice(2);
      if (KNOWN_BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
        i += 1;
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i += 2;
        continue;
      }
      flags[key] = true;
      i += 1;
      continue;
    }
    positional.push(token);
    i += 1;
  }
  return { positional, flags };
}

export function flagString(
  flags: Record<string, string | boolean>,
  key: string,
): string | undefined {
  const v = flags[key];
  if (typeof v === "string") {
    return v;
  }
  return undefined;
}

export function flagBool(
  flags: Record<string, string | boolean>,
  key: string,
): boolean {
  return flags[key] === true || flags[key] === "true";
}

const ENV_PREFIX = "HYDRA_ACP_";

export function envKeyForFlag(flagKey: string): string {
  return ENV_PREFIX + flagKey.toUpperCase().replace(/-/g, "_");
}

export function resolveOption(
  flags: Record<string, string | boolean>,
  key: string,
): string | undefined {
  const fromFlag = flagString(flags, key);
  if (fromFlag !== undefined) {
    return fromFlag;
  }
  return process.env[envKeyForFlag(key)];
}
