// External directory sources for the cwd prompt: a user-configured
// command that prints candidate directories, one per line, for a typed
// query. The command is an argv (never a shell string); the query is
// substituted as separate arguments.

import { spawn as nodeSpawn } from "node:child_process";
import * as path from "node:path";
import { expandHome } from "./config.js";
import { isPathSeparator, nativeSeparator } from "./pathsep.js";
import { terminateChild } from "./process-tree.js";
import { resolveSpawnTarget } from "./windows-command.js";

export interface CwdSourceConfig {
  name: string;
  command: string | string[];
}

export const MAX_SOURCE_RESULTS = 200;
export const SOURCE_TIMEOUT_MS = 5000;
const MAX_OUTPUT_BYTES = 1 << 20;

// "{query}" expands to the typed words as separate arguments (none when
// the query is empty); "{text}" expands to the whole query as one
// argument. Any other element, including one that merely contains a
// placeholder, passes through untouched.
// A string command is split on whitespace (no quoting, no shell). A leading
// ~ or $HOME in a template element is expanded; the typed query never is.
export function sourceTemplate(command: string | readonly string[]): string[] {
  const parts =
    typeof command === "string"
      ? command.trim().split(/\s+/).filter((p) => p.length > 0)
      : [...command];
  return parts.map((el) =>
    el === "{query}" || el === "{text}" ? el : expandHome(el),
  );
}

export function buildSourceArgs(
  command: readonly string[],
  query: string,
): string[] {
  const words = query.split(/\s+/).filter((w) => w.length > 0);
  const text = query.trim();
  const out: string[] = [];
  for (const el of command) {
    if (el === "{query}") {
      out.push(...words);
    } else if (el === "{text}") {
      out.push(text);
    } else {
      out.push(el);
    }
  }
  return out;
}

// Follow the path's own style, so a Windows-shaped line from a source gets
// a backslash even when this runs on Linux.
function separatorWithin(body: string): string {
  if (body.includes("/")) {
    return "/";
  }
  return body.includes("\\") ? "\\" : nativeSeparator();
}

function isDirectoryText(s: string): boolean {
  return (
    s === "~" ||
    s.startsWith("~/") ||
    s.startsWith("~\\") ||
    path.posix.isAbsolute(s) ||
    path.win32.isAbsolute(s)
  );
}

// Turns raw stdout into display-ready directories: blank and relative
// lines dropped, one trailing separator, duplicates removed, capped.
export function parseSourceOutput(
  stdout: string,
  limit = MAX_SOURCE_RESULTS,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of stdout.split("\n")) {
    const line = raw.replace(/\r$/, "").trim();
    if (line.length === 0 || !isDirectoryText(line)) {
      continue;
    }
    let end = line.length;
    while (end > 1 && isPathSeparator(line[end - 1])) {
      end--;
    }
    const body = line.slice(0, end);
    const dir = isPathSeparator(body[body.length - 1])
      ? body
      : body + separatorWithin(body);
    if (seen.has(dir)) {
      continue;
    }
    seen.add(dir);
    out.push(dir);
    if (out.length >= limit) {
      break;
    }
  }
  return out;
}

export interface SourceChild {
  pid?: number;
  stdout: {
    on(event: "data", cb: (chunk: Buffer | string) => void): unknown;
  } | null;
  on(event: "error", cb: (err: Error) => void): unknown;
  on(event: "close", cb: (code: number | null) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

export type SourceSpawn = (
  command: string,
  args: string[],
  opts: { shell: boolean },
) => SourceChild;

export interface RunDeps {
  spawn?: SourceSpawn;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

const defaultSpawn: SourceSpawn = (command, args, opts) =>
  nodeSpawn(command, args, {
    shell: opts.shell,
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });

// Resolves with whatever directories the command printed. A missing
// binary, a timeout or a non-zero exit never rejects: a source that
// cannot answer simply has no candidates (partial output is kept).
export function runCwdSource(
  source: CwdSourceConfig,
  query: string,
  deps: RunDeps = {},
): Promise<string[]> {
  const spawn = deps.spawn ?? defaultSpawn;
  const [exe, ...rest] = sourceTemplate(source.command);
  if (exe === undefined) {
    return Promise.resolve([]);
  }
  const args = buildSourceArgs(rest, query);
  let target;
  try {
    target = resolveSpawnTarget(exe, args, {
      platform: deps.platform,
      env: deps.env,
    });
  } catch {
    return Promise.resolve([]);
  }
  return new Promise<string[]>((resolve) => {
    let settled = false;
    let buf = "";
    let child: SourceChild;
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(parseSourceOutput(buf));
    };
    const stop = (): void => {
      try {
        terminateChild(child, "SIGTERM", { platform: deps.platform });
      } catch {
        // already gone
      }
      finish();
    };
    const timer = setTimeout(stop, deps.timeoutMs ?? SOURCE_TIMEOUT_MS);
    try {
      child = spawn(target.command, target.args, { shell: target.shell });
    } catch {
      finish();
      return;
    }
    child.stdout?.on("data", (chunk) => {
      buf += chunk.toString();
      if (buf.length > MAX_OUTPUT_BYTES) {
        stop();
      }
    });
    child.on("error", finish);
    child.on("close", finish);
  });
}
