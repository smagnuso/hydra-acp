import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { DEFAULT_DAEMON_PORT, loadConfig } from "../../core/config.js";
import { shortenHomePath } from "../../core/paths.js";
import { loadServiceToken } from "../../core/service-token.js";
import {
  daemonFetch,
  formatRelative,
  httpBase,
  localDaemonBaseUrl,
} from "./_shared.js";
import { resolveLocalTarget } from "../../core/remote-target.js";
import { formatHydraUrl, isLoopbackHost } from "../../core/remote-url.js";
import { stripHydraSessionPrefix } from "../../core/session.js";
import { listSessions, pickMostRecent } from "../../tui/discovery.js";
import { decodeBundle, type Bundle } from "../../core/bundle.js";
import { collapseUsage } from "../../core/usage-collapse.js";
import { bundleToMarkdown } from "../../core/transcript.js";
import {
  HEADER,
  ALL_COLUMNS,
  DEFAULT_COLUMNS,
  computeWidths,
  formatRow,
  toRow,
  type ColumnKey,
  type FormatOptions,
  type SessionSummary,
} from "../session-row.js";
import { sessionMatchesDir } from "../session-dir-filter.js";
import { matchesHostFilter } from "../session-host-filter.js";

export async function runSessionsList(
  opts: {
    all?: boolean;
    json?: boolean;
    host?: string;
    // Already resolved to an absolute path by the caller.
    dir?: string;
    includeNonInteractive?: boolean;
    // Explicit column set/order from --columns. Overrides
    // config.tui.sessionColumns. Already parsed/validated by the caller.
    columns?: ColumnKey[];
  } = {},
): Promise<void> {
  const config = await loadConfig();
  // `--all` means "show everything in scope" — it lifts the cold-recency
  // cap (below) AND drops the non-interactive filter. `--include-non-
  // interactive` stays as the narrower knob (surface ancillary rows but
  // still respect the cold cap).
  const qs =
    opts.includeNonInteractive || opts.all
      ? "?includeNonInteractive=true"
      : "";
  const res = await daemonFetch(`/v1/sessions${qs}`, { expectStatus: 200 });
  const body = res.body as {
    sessions: Array<{
      sessionId: string;
      upstreamSessionId?: string;
      cwd: string;
      // Isolated sessions: `cwd` above is the workspace, so the CWD cell
      // renders sourceCwd from here instead. workspaceError is live-only
      // and marks the fail-open case.
      workspace?: { sourceCwd: string; label: string };
      workspaceError?: string;
      agentId?: string;
      currentModel?: string;
      currentUsage?: {
        used?: number;
        size?: number;
        costAmount?: number;
        costCurrency?: string;
      };
      title?: string;
      attachedClients: number;
      updatedAt: string;
      status?: "warm" | "cold";
      importedFromMachine?: string;
      // Set on entries merged in from a live `hydra remote` (see
      // ForeignSessionCache in daemon/routes/session-forward.ts).
      // Distinct from importedFromMachine, which marks a cold
      // bundle-imported mirror instead.
      remote?: string;
      originatingClient?: { name: string; version?: string };
      compactionState?: unknown;
    }>;
  };
  // The daemon already applied the interactive filter unless we asked
  // for `?includeNonInteractive=true` above. No client-side cat-name
  // check needed; the tristate handles cat AND any future ancillary
  // tool that tags itself non-interactive on session/new.
  const sessionsAfterInteractiveFilter = body.sessions;
  // Host filter:
  //   "local" — sessions created here OR imported and bound to a local
  //             agent (upstreamSessionId set). The "I'm working on this
  //             here" bucket. Federated (remote-set) sessions never land
  //             here.
  //   "all"   — every session, no filter.
  //   <host>  — sessions live on the `hydra remote` registered under
  //             <host>, OR passive mirrors imported from a machine named
  //             <host> that haven't been attached locally yet. Once you
  //             attach an import, it graduates to "local" and stops
  //             appearing here; a federated session never graduates out
  //             (there's no local copy to bind).
  // Default is "local". Applied before --json so scripts see the same
  // view as humans. See session-host-filter.ts for the exact rules.
  const host = opts.host ?? "local";
  const hostFiltered = sessionsAfterInteractiveFilter.filter((s) =>
    matchesHostFilter(s, host),
  );
  // Directory scope, applied after the host filter and before --json so
  // scripts and the table agree. Subtree match on either recorded path.
  const dirFiltered = opts.dir === undefined
    ? hostFiltered
    : hostFiltered.filter((s) => sessionMatchesDir(s, opts.dir as string));
  // --json bypasses the table renderer and the cold-cap truncation:
  // a script wants the full list verbatim, not a TTY-trimmed view.
  // The host filter still applies — scripts read the same world view
  // as the table does, so `--json --host=all` is the way to get raw.
  if (opts.json) {
    process.stdout.write(JSON.stringify(dirFiltered, null, 2) + "\n");
    return;
  }
  if (dirFiltered.length === 0) {
    if (opts.dir !== undefined) {
      const elsewhere = hostFiltered.length;
      process.stdout.write(
        `No sessions in ${opts.dir}.` +
          (elsewhere > 0
            ? ` ${elsewhere} session${elsewhere === 1 ? "" : "s"} elsewhere — drop --dir to see them.`
            : "") +
          "\n",
      );
      return;
    }
    if (host === "local" && body.sessions.length > 0) {
      process.stdout.write(
        "No local sessions. Use --host=all to include imported sessions.\n",
      );
      return;
    }
    if (host !== "local" && host !== "all") {
      process.stdout.write(`No sessions from ${host}.\n`);
      return;
    }
    process.stdout.write("No active sessions.\n");
    return;
  }
  const sorted = dirFiltered.slice().sort((a, b) => {
    const warmDiff = (b.status === "warm" ? 1 : 0) - (a.status === "warm" ? 1 : 0);
    if (warmDiff !== 0) {
      return warmDiff;
    }
    return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
  });
  // Always keep every warm session; cap cold at sessionListColdLimit (most
  // recent first) unless --all is passed. Sort is live-first then
  // recency, so cold entries are already contiguous at the tail.
  let visible = sorted;
  let truncated = 0;
  if (!opts.all) {
    const liveCount = sorted.filter((s) => s.status !== "cold").length;
    const limit = config.sessionListColdLimit;
    const coldSlice = sorted.slice(liveCount, liveCount + limit);
    const hiddenCold = sorted.length - liveCount - coldSlice.length;
    visible = [...sorted.slice(0, liveCount), ...coldSlice];
    truncated = hiddenCold;
  }
  const now = Date.now();
  const rows = visible.map((s) => toRow(s, now));
  // Column precedence: --columns flag > config.tui.sessionColumns >
  // built-in default (UPSTREAM hidden). Order is honored as given.
  const formatOpts: FormatOptions = {
    columns: opts.columns ?? config.tui.sessionColumns ?? DEFAULT_COLUMNS,
    cwdMaxWidth: config.tui.cwdColumnMaxWidth,
  };
  const widths = computeWidths(rows, formatOpts);
  // Truncate to terminal width only when stdout is a TTY — piping to a
  // file or grep should preserve the full row.
  const maxWidth = process.stdout.isTTY ? process.stdout.columns : undefined;
  process.stdout.write(formatRow(HEADER, widths, maxWidth, formatOpts) + "\n");
  for (const r of rows) {
    process.stdout.write(formatRow(r, widths, maxWidth, formatOpts) + "\n");
  }
  if (truncated > 0) {
    process.stdout.write(
      `\n... ${truncated} more cold session${truncated === 1 ? "" : "s"} hidden. Use --all to show.\n`,
    );
  }
}

export async function runSessionsKill(id: string | undefined): Promise<void> {
  if (!id) {
    process.stderr.write("Usage: hydra-acp sessions kill <session-id>\n");
    process.exit(2);
  }
  const res = await daemonFetch(`/v1/sessions/${id}/kill`, { method: "POST" });
  if (!res.ok && res.status !== 204) {
    process.stderr.write(`Daemon returned HTTP ${res.status}\n`);
    process.exit(1);
  }
  process.stdout.write(`Killed ${id}\n`);
}

export async function runSessionsSet(
  id: string | undefined,
  field: string | undefined,
  value: string | undefined,
): Promise<void> {
  if (!id || field !== "interactive" || value !== "true") {
    process.stderr.write(
      "Usage: hydra-acp session set <session-id> interactive true\n",
    );
    process.exit(2);
  }
  const res = await daemonFetch(`/v1/sessions/${id}`, {
    method: "PATCH",
    body: { interactive: true },
  });
  if (!res.ok && res.status !== 204) {
    process.stderr.write(`Daemon returned HTTP ${res.status}\n`);
    process.exit(1);
  }
  process.stdout.write(`Marked ${id} interactive\n`);
}

export async function runSessionsRemove(id: string | undefined): Promise<void> {
  if (!id) {
    process.stderr.write("Usage: hydra-acp session delete <session-id>\n");
    process.exit(2);
  }
  const res = await daemonFetch(`/v1/sessions/${id}`, { method: "DELETE" });
  if (!res.ok && res.status !== 204) {
    process.stderr.write(`Daemon returned HTTP ${res.status}\n`);
    process.exit(1);
  }
  process.stdout.write(`Removed ${id}\n`);
}

// `hydra sessions collect` — manual trigger for the GC that the daemon
// otherwise runs on a timer. Useful right after install on a long-lived
// data dir, or any time you want to reclaim disk now rather than wait
// for the next scheduled sweep. Same selection rules as the background
// timer (only cold, only effectiveInteractive === false) — interactive
// sessions are never touched.
export async function runSessionsCollect(opts: {
  maxAgeDays?: number;
  limit?: number;
  json?: boolean;
  // When true, keep `interactive === undefined` rows (editor-spawned
  // sessions that never sent a turn) and only collect explicit
  // `interactive === false` rows. Default is to collect both — the
  // user typed `collect`, so collect every row that was never
  // promoted to a real conversation.
  keepUndecided?: boolean;
}): Promise<void> {
  // Default to 0 (collect everything that matches the interactivity
  // filter, regardless of age) when --max-age-days isn't passed. The
  // CLI is interactive — the user typed `sessions collect` because they
  // want the backlog gone now, not "what the background timer would
  // sweep on its next tick." Pass `--max-age-days N` to scope to
  // anything older than N days (matching the background timer's
  // behavior); the background sweep continues to read
  // config.daemon.sessionGcMaxAgeDays.
  const maxAgeDays = opts.maxAgeDays !== undefined ? opts.maxAgeDays : 0;
  const body: Record<string, number | string> = { maxAgeDays };
  if (opts.limit !== undefined) {
    body.limit = opts.limit;
  }
  body.selection = opts.keepUndecided ? "explicit" : "unpromoted";
  const res = await daemonFetch("/v1/sessions/collect", {
    method: "POST",
    body,
    expectStatus: 200,
  });
  const result = res.body as {
    considered: number;
    deleted: number;
    failed: number;
    deferred: number;
    oldestLastUsedMs?: number;
  };
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  const label = opts.keepUndecided
    ? "non-interactive"
    : "unpromoted (cat one-shots + editor ghosts)";
  if (result.considered === 0) {
    const cutoff = maxAgeDays > 0 ? ` older than ${maxAgeDays}d` : "";
    process.stdout.write(`No ${label} sessions${cutoff} found.\n`);
    return;
  }
  const ageNote =
    result.oldestLastUsedMs !== undefined
      ? ` (oldest: ${formatRelative(result.oldestLastUsedMs)})`
      : "";
  process.stdout.write(
    `Collected ${result.deleted} of ${result.considered} ${label} session(s)${ageNote}.\n`,
  );
  if (result.failed > 0) {
    process.stdout.write(`  ${result.failed} failed (see daemon log).\n`);
  }
  if (result.deferred > 0) {
    process.stdout.write(
      `  ${result.deferred} deferred — re-run \`hydra sessions collect\` to drain.\n`,
    );
  }
}

const CWD_MAX = 40;

// ~-relative, and cut from the left so the leaf directory stays visible.
function shortenCwd(cwd: string): string {
  const rel = shortenHomePath(cwd);
  return rel.length > CWD_MAX ? `…${rel.slice(rel.length - (CWD_MAX - 1))}` : rel;
}

// `hydra session undelete` — with no ids, list deleted-session tombstones;
// with ids (hydra session id or upstream id), restore them.
export async function runSessionsUndelete(
  ids: string[],
  opts: { agent?: string; grep?: string; since?: string; json?: boolean },
): Promise<void> {
  if (ids.length > 0) {
    const res = await daemonFetch("/v1/sessions/undelete", {
      method: "POST",
      body: { ids },
      expectStatus: 200,
    });
    const result = res.body as {
      restored: Array<{ id: string; sessionId: string; upstreamSessionId: string }>;
      failed: Array<{ id: string; reason: string; candidates?: string[] }>;
    };
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      for (const r of result.restored) {
        process.stdout.write(`Restored ${r.id} as ${stripHydraSessionPrefix(r.sessionId)}\n`);
      }
      for (const f of result.failed) {
        process.stderr.write(`Could not restore ${f.id}: ${f.reason}\n`);
        for (const c of f.candidates ?? []) {
          process.stderr.write(`  ${c}\n`);
        }
      }
    }
    if (result.failed.length > 0) {
      process.exit(1);
    }
    return;
  }

  const params = new URLSearchParams();
  if (opts.agent !== undefined) {
    params.set("agent", opts.agent);
  }
  if (opts.grep !== undefined) {
    params.set("grep", opts.grep);
  }
  if (opts.since !== undefined) {
    const ms =
      parseSinceToEpochMs(opts.since) ?? Date.parse(opts.since);
    if (!Number.isFinite(ms)) {
      process.stderr.write("--since must be a duration (7d, 2h) or an ISO timestamp\n");
      process.exit(2);
      return;
    }
    params.set("since", new Date(ms).toISOString());
  }
  const qs = params.toString();
  const res = await daemonFetch(`/v1/sessions/tombstones${qs ? `?${qs}` : ""}`, {
    expectStatus: 200,
  });
  const { tombstones } = res.body as {
    tombstones: Array<{
      agentId: string;
      upstreamSessionId: string;
      sessionId?: string;
      deletedAt: string;
      reason?: string;
      cwd?: string;
      title?: string;
    }>;
  };
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(tombstones, null, 2)}\n`);
    return;
  }
  if (tombstones.length === 0) {
    process.stdout.write("No deleted sessions.\n");
    return;
  }
  const header = ["DELETED", "AGENT", "SESSION", "UPSTREAM", "CWD", "TITLE"];
  const rows = tombstones.map((t) => [
    t.deletedAt.slice(0, 16).replace("T", " "),
    t.agentId,
    t.sessionId !== undefined ? stripHydraSessionPrefix(t.sessionId) : "-",
    t.upstreamSessionId,
    shortenCwd(t.cwd ?? ""),
    (t.title ?? "").replace(/\s+/g, " ").slice(0, 70),
  ]);
  const widths = header.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => r[i]!.length)),
  );
  const fmt = (cells: string[]): string =>
    cells
      .map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i]!)))
      .join("  ");
  process.stdout.write(`${fmt(header)}\n`);
  for (const r of rows) {
    process.stdout.write(`${fmt(r)}\n`);
  }
  process.stdout.write(
    `\n${tombstones.length} deleted session(s). Restore with: hydra session undelete <id>...\n`,
  );
}

export async function runSessionsExport(
  id: string | undefined,
  outPath: string | undefined,
  tools?: string,
): Promise<void> {
  if (!id) {
    process.stderr.write(
      "Usage: hydra-acp sessions export <session-id> [--out <file>] [--tools inline|summary]\n",
    );
    process.exit(2);
  }
  const serviceToken = await loadServiceToken();
  const baseUrl = await localDaemonBaseUrl();
  // `--tools summary` trims tool diff bodies / stdout from the bundle;
  // default (inline) is the full recorded history.
  const query = tools === "summary" ? "?tools=summary" : "";
  const response = await fetch(
    `${baseUrl}/v1/sessions/${encodeURIComponent(id)}/export${query}`,
    {
      headers: { Authorization: `Bearer ${serviceToken}` },
    },
  );
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    process.stderr.write(`Daemon returned HTTP ${response.status}: ${text}\n`);
    process.exit(1);
  }
  const body = await response.text();
  if (!outPath) {
    process.stdout.write(body);
    if (!body.endsWith("\n")) {
      process.stdout.write("\n");
    }
    return;
  }
  const resolved = outPath === "." ? deriveFilenameFrom(response, id) : outPath;
  await fs.mkdir(path.dirname(path.resolve(resolved)), { recursive: true });
  await fs.writeFile(resolved, body, { encoding: "utf8", mode: 0o600 });
  process.stdout.write(`Wrote ${resolved}\n`);
}

// Render a session as a markdown transcript. Accepts either a session
// id (fetches the daemon's GET /transcript route) or a local .hydra
// bundle file (decoded + rendered in-process via bundleToMarkdown).
// Both paths share the same renderer in core/transcript.ts.
// Parse a --since value: either a bare epoch-millis number or a short
// duration like 45s / 10m / 2h / 3d, resolved against now. Returns
// undefined for an unparseable value so the caller can complain.
export function parseSinceToEpochMs(
  raw: string,
  now: number = Date.now(),
): number | undefined {
  const match = /^(\d+(?:\.\d+)?)([smhd])$/.exec(raw.trim());
  if (match) {
    const value = Number(match[1]);
    const unit = match[2] as "s" | "m" | "h" | "d";
    const scale = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[unit];
    return now - value * scale;
  }
  const asNumber = Number(raw);
  if (Number.isFinite(asNumber) && asNumber > 0) {
    return asNumber;
  }
  return undefined;
}

export interface TranscriptWindowOptions {
  includeTools?: boolean;
  includeThoughts?: boolean;
  from?: number;
  to?: number;
  last?: number;
  sinceMs?: number;
}

export async function runSessionsTranscript(
  idOrFile: string | undefined,
  outPath: string | undefined,
  options: TranscriptWindowOptions = {},
): Promise<void> {
  if (!idOrFile) {
    process.stderr.write(
      "Usage: hydra-acp sessions transcript <session-id>|<file> [--out <file>|.] [--tools] [--thoughts] [--last <n>] [--from <n>] [--to <n>] [--since <dur>]\n",
    );
    process.exit(2);
  }
  const includeTools = options.includeTools ?? false;
  const includeThoughts = options.includeThoughts ?? false;
  const window: {
    from?: number;
    to?: number;
    last?: number;
    sinceMs?: number;
  } = {};
  if (options.from !== undefined) {
    window.from = options.from;
  }
  if (options.to !== undefined) {
    window.to = options.to;
  }
  if (options.last !== undefined) {
    window.last = options.last;
  }
  if (options.sinceMs !== undefined) {
    window.sinceMs = options.sinceMs;
  }
  // File-path branch: avoids a daemon round-trip and works on bundles
  // the user hasn't imported (or on hosts without a daemon running).
  let body: string;
  let defaultName: string;
  const localFile = await readBundleFileIfExists(idOrFile);
  if (localFile !== null) {
    const bundle = decodeBundleOrExit(localFile.raw);
    body = bundleToMarkdown(bundle, {
      includeTools,
      includeThoughts,
      ...window,
    });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    defaultName = `${path.basename(idOrFile, path.extname(idOrFile))}-${stamp}.md`;
  } else {
    const serviceToken = await loadServiceToken();
    const baseUrl = await localDaemonBaseUrl();
    const url = new URL(
      `${baseUrl}/v1/sessions/${encodeURIComponent(idOrFile)}/transcript`,
    );
    if (includeTools) {
      url.searchParams.set("tools", "1");
    }
    if (includeThoughts) {
      url.searchParams.set("thoughts", "1");
    }
    if (window.from !== undefined) {
      url.searchParams.set("from", String(window.from));
    }
    if (window.to !== undefined) {
      url.searchParams.set("to", String(window.to));
    }
    if (window.last !== undefined) {
      url.searchParams.set("last", String(window.last));
    }
    if (window.sinceMs !== undefined) {
      url.searchParams.set("since", String(window.sinceMs));
    }
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${serviceToken}` },
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      process.stderr.write(`Daemon returned HTTP ${response.status}: ${text}\n`);
      process.exit(1);
    }
    body = await response.text();
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    defaultName = `hydra-${idOrFile}-${stamp}.md`;
  }
  if (!outPath) {
    process.stdout.write(body);
    if (!body.endsWith("\n")) {
      process.stdout.write("\n");
    }
    return;
  }
  const resolved = outPath === "." ? defaultName : outPath;
  await fs.mkdir(path.dirname(path.resolve(resolved)), { recursive: true });
  await fs.writeFile(resolved, body, { encoding: "utf8", mode: 0o600 });
  process.stdout.write(`Wrote ${resolved}\n`);
}

// Returns parsed JSON if `arg` refers to an existing readable file,
// otherwise null. Used to disambiguate the file path from a session id
// at the top of runSessionsTranscript. Session ids are alnum + `_-`
// only (see SESSION_ID_PATTERN in core/session-store), so collisions
// with real filenames are vanishingly rare; we still prefer the file
// branch when the path resolves so a user with a session id that
// happens to match a file in their cwd gets a clear "decode this
// file" error instead of a confusing daemon 404.
async function readBundleFileIfExists(
  arg: string,
): Promise<{ raw: unknown } | null> {
  try {
    const stat = await fs.stat(arg);
    if (!stat.isFile()) {
      return null;
    }
  } catch {
    return null;
  }
  const text = await fs.readFile(arg, "utf8");
  try {
    return { raw: JSON.parse(text) };
  } catch (err) {
    process.stderr.write(`Failed to parse bundle file: ${(err as Error).message}\n`);
    process.exit(1);
  }
}

function decodeBundleOrExit(raw: unknown): Bundle {
  try {
    return decodeBundle(raw);
  } catch (err) {
    process.stderr.write(`Not a valid bundle: ${(err as Error).message}\n`);
    process.exit(1);
  }
}

export async function runSessionsImport(
  file: string | undefined,
  opts: { replace?: boolean; cwd?: string; info?: boolean } = {},
): Promise<void> {
  if (!file) {
    process.stderr.write(
      "Usage: hydra-acp sessions import <file>|- [--replace] [--cwd <path>] [--info]\n",
    );
    process.exit(2);
  }
  let cwdOverride: string | undefined;
  if (opts.cwd !== undefined) {
    const resolved = path.resolve(opts.cwd);
    try {
      const stat = await fs.stat(resolved);
      if (!stat.isDirectory()) {
        process.stderr.write(`--cwd ${resolved} is not a directory\n`);
        process.exit(1);
      }
    } catch {
      process.stderr.write(`--cwd ${resolved} does not exist\n`);
      process.exit(1);
    }
    cwdOverride = resolved;
  }
  let body: string;
  if (file === "-") {
    body = await readStdin();
  } else {
    body = await fs.readFile(file, "utf8");
  }
  let bundle: unknown;
  try {
    bundle = JSON.parse(body);
  } catch (err) {
    process.stderr.write(`Failed to parse bundle: ${(err as Error).message}\n`);
    process.exit(1);
  }
  if (opts.info === true) {
    const inspectConfig = await loadConfig();
    printBundleInfo(bundle, inspectConfig.tui.cwdColumnMaxWidth);
    return;
  }
  const res = await daemonFetch("/v1/sessions/import", {
    method: "POST",
    body: {
      bundle,
      replace: opts.replace === true,
      ...(cwdOverride !== undefined ? { cwd: cwdOverride } : {}),
    },
  });
  if (res.status === 409) {
    const detail = (res.body ?? {}) as { existingSessionId?: string };
    process.stderr.write(
      `Bundle already imported as ${detail.existingSessionId ?? "unknown"}. Use --replace to overwrite.\n`,
    );
    process.exit(1);
  }
  if (!res.ok) {
    process.stderr.write(`Daemon returned HTTP ${res.status}\n`);
    process.exit(1);
  }
  const result = res.body as {
    sessionId: string;
    importedFromSessionId: string;
    replaced: boolean;
  };
  process.stdout.write(
    result.replaced
      ? `Replaced ${result.sessionId} (from ${result.importedFromSessionId})\n`
      : `Imported as ${result.sessionId} (from ${result.importedFromSessionId})\n`,
  );
}

// Map a Bundle to the SessionSummary shape the list formatter consumes.
// upstreamSessionId is left undefined so toRow falls through to the
// import-machine breadcrumb (`← <host>`) — that's more informative
// than a bare "-" for a bundle preview, which by definition came
// from another machine. attachedClients/status mark this as inert.
export function bundleToSummary(parsed: Bundle): SessionSummary {
  return {
    sessionId: parsed.session.sessionId,
    cwd: parsed.session.cwd,
    agentId: parsed.session.agentId,
    // Collapse the persisted split (cumulativeCost = retired agent lives,
    // costAmount = current life) into the single lifetime total the list
    // formatter expects. Every other producer of SessionSummary gets this
    // from the daemon already collapsed; a bundle is the raw record.
    currentUsage: collapseUsage(parsed.session.currentUsage),
    title: parsed.session.title,
    importedFromMachine: parsed.exportedFrom.machine,
    attachedClients: 0,
    updatedAt: parsed.session.updatedAt,
    status: "cold",
    compactionState: (parsed.session as Record<string, unknown>).compactionState,
  };
}

// Render a single-row "session list" view of a bundle file, using the
// same column layout as `hydra sessions list`. Local-only — never hits
// the daemon — so it works on a host that isn't running hydra and on
// bundles the user hasn't imported yet.
function printBundleInfo(raw: unknown, cwdColumnMaxWidth: number): void {
  let parsed;
  try {
    parsed = decodeBundle(raw);
  } catch (err) {
    process.stderr.write(`Not a valid bundle: ${(err as Error).message}\n`);
    process.exit(1);
  }
  const summary = bundleToSummary(parsed);
  const row = toRow(summary);
  // Inspect view: always show every column (UPSTREAM included) regardless
  // of the user's list preference — the upstream id is useful detail here.
  const formatOpts: FormatOptions = {
    columns: ALL_COLUMNS,
    cwdMaxWidth: cwdColumnMaxWidth,
  };
  const widths = computeWidths([row], formatOpts);
  const maxWidth = process.stdout.isTTY ? process.stdout.columns : undefined;
  process.stdout.write(formatRow(HEADER, widths, maxWidth, formatOpts) + "\n");
  process.stdout.write(formatRow(row, widths, maxWidth, formatOpts) + "\n");
  const originUpstream = parsed.session.upstreamSessionId ?? "-";
  process.stdout.write(
    `\nlineage: ${parsed.session.lineageId}\n` +
      `exported: ${parsed.exportedAt} from ${parsed.exportedFrom.machine} (hydra ${parsed.exportedFrom.hydraVersion})\n` +
      `origin session: ${parsed.session.sessionId}\n` +
      `origin upstream: ${originUpstream}\n` +
      `history entries: ${parsed.history.length}` +
      (parsed.promptHistory
        ? `, prompt history: ${parsed.promptHistory.length}\n`
        : "\n"),
  );
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function deriveFilenameFrom(response: Response, id: string): string {
  const cd = response.headers.get("content-disposition");
  if (cd) {
    const match = cd.match(/filename="([^"]+)"/);
    if (match) {
      return match[1]!;
    }
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `hydra-${id}-${stamp}.hydra`;
}

export { httpBase };

// Print a hydra:// URL the recipient can paste into `--session`.
// Host precedence: --host flag > config.daemon.publicHost > config.daemon.host
// > "127.0.0.1" (with a warning that the URL is loopback-only).
//
// With no id, falls back to the most-recent session in cwd — mirrors the
// behavior of `hydra-acp tui --reattach`. The wire form of the session
// id (hydra_session_<tail>) is stripped to the short display form so
// the printed URL is short and copy-paste friendly; the attach side
// accepts either form via the daemon's resolveCanonicalId.
export async function runSessionsShare(
  idArg: string | undefined,
  opts: { host?: string; cwd?: string } = {},
): Promise<void> {
  const config = await loadConfig();

  let sessionId: string;
  if (idArg !== undefined && idArg.length > 0) {
    sessionId = idArg;
  } else {
    const target = await resolveLocalTarget(config);
    const cwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd();
    const sessions = await listSessions(target, { cwd, all: true });
    const recent = pickMostRecent(sessions, cwd);
    if (!recent) {
      process.stderr.write(`No sessions found for ${cwd}.\n`);
      process.exit(1);
    }
    sessionId = recent.sessionId;
  }

  const { host, port, isFallback } = resolveShareHost(opts.host, config);
  const short = stripHydraSessionPrefix(sessionId);
  const url = formatHydraUrl({ host, port, sessionId: short });
  process.stdout.write(url + "\n");

  if (isFallback) {
    process.stderr.write(
      "Note: this URL points at loopback (127.0.0.1) and only works from the same machine. " +
        "To accept remote clients, run `hydra-acp daemon listen tailnet` (or `all`), or pass --host <name> " +
        "to advertise an externally-reachable hostname.\n",
    );
  }
}

// Pick the host (and port) to advertise. Precedence:
//   1. --host flag — caller-supplied advertised name. Port defaults
//      to the daemon's native port when not specified; a TLS-fronted
//      tunnel deployment writes `:443` explicitly.
//   2. config.daemon.publicHost — same shape, same default.
//   3. config.daemon.host when it's a real hostname / IP — direct
//      connection, use the daemon's actual bound port.
//   4. Wildcard bind (0.0.0.0 / ::) → guess the machine's mDNS name
//      via os.hostname() (appending `.local` when missing). The user
//      explicitly wanted LAN access; advertising the wildcard is
//      useless to recipients, but the mDNS name almost always works
//      on the same LAN. Not flagged as a fallback — it's the
//      intended share form on a wildcard bind.
//   5. Otherwise (loopback bind) "127.0.0.1" + the daemon's port,
//      with isFallback=true so the caller can warn that the URL is
//      same-machine only.
// Either of #1 or #2 may carry an explicit ":port" suffix, which wins
// over the default.
function resolveShareHost(
  flag: string | undefined,
  config: { daemon: { host: string; port: number; publicHost?: string } },
): { host: string; port: number; isFallback: boolean } {
  if (flag !== undefined && flag.length > 0) {
    const { host, port } = splitHostPort(flag, DEFAULT_DAEMON_PORT);
    return { host, port, isFallback: false };
  }
  if (config.daemon.publicHost && config.daemon.publicHost.length > 0) {
    const { host, port } = splitHostPort(config.daemon.publicHost, DEFAULT_DAEMON_PORT);
    return { host, port, isFallback: false };
  }
  if (isWildcardHost(config.daemon.host)) {
    return { host: mdnsHostname(), port: config.daemon.port, isFallback: false };
  }
  if (!isLoopbackHost(config.daemon.host)) {
    return { host: config.daemon.host, port: config.daemon.port, isFallback: false };
  }
  return { host: "127.0.0.1", port: config.daemon.port, isFallback: true };
}

function isWildcardHost(host: string): boolean {
  return host === "0.0.0.0" || host === "::" || host === "0.0.0.0/0";
}

// Best-effort guess at a LAN-reachable name for this machine. On most
// systems (macOS via Bonjour, Linux via Avahi, Windows with mDNS
// enabled) the machine answers to `<hostname>.local`. We append the
// `.local` suffix only when os.hostname() returns a bare label —
// FQDNs and already-suffixed names pass through unchanged so a host
// with a real DNS entry doesn't get a stray `.local` glued on.
function mdnsHostname(): string {
  const raw = os.hostname();
  if (!raw || raw.length === 0) {
    return "127.0.0.1";
  }
  if (raw.includes(".")) {
    return raw;
  }
  return `${raw}.local`;
}

// Parse a "host:port" or bare "host" value, returning the explicit
// port when present or `defaultPort` otherwise. Bracketed IPv6
// literals (`[::1]:443`) are tolerated. Invalid ports fall through
// to defaultPort silently — we'd rather emit a working URL than abort
// the share over a misconfigured publicHost.
function splitHostPort(input: string, defaultPort: number): { host: string; port: number } {
  if (input.startsWith("[")) {
    const close = input.indexOf("]");
    if (close > 0) {
      const host = input.slice(1, close);
      const rest = input.slice(close + 1);
      if (rest.startsWith(":")) {
        const n = Number(rest.slice(1));
        return { host, port: Number.isInteger(n) && n > 0 ? n : defaultPort };
      }
      return { host, port: defaultPort };
    }
  }
  const colon = input.lastIndexOf(":");
  if (colon > 0 && input.indexOf(":") === colon) {
    const host = input.slice(0, colon);
    const n = Number(input.slice(colon + 1));
    if (Number.isInteger(n) && n > 0) {
      return { host, port: n };
    }
  }
  return { host: input, port: defaultPort };
}

export interface RecallCliOptions {
  json?: boolean;
  limit?: number;
  noTools?: boolean;
  tool?: string;
  kind?: string;
  path?: string;
  noOutput?: boolean;
}

const RECALL_USAGE = `Usage:
  hydra-acp session recall <id> search <query> [--limit <n>] [--no-tools] [--json]
  hydra-acp session recall <id> range <from> <to> [--json]
  hydra-acp session recall <id> tool-calls [--tool <name>] [--kind <kind>] [--path <p>] [--limit <n>] [--no-output] [--json]
`;

// Search, page back, and list tool calls over a session's full history,
// archives included. The CLI form of the recall MCP tools, for agents that
// have no MCP and cannot read the daemon's files.
export async function runSessionsRecall(
  id: string | undefined,
  verb: string | undefined,
  args: string[],
  options: RecallCliOptions = {},
): Promise<void> {
  const fail = (msg: string): never => {
    process.stderr.write(`hydra-acp: ${msg}\n${RECALL_USAGE}`);
    process.exit(2);
  };
  if (!id || !verb) {
    fail("session recall needs a session id and a verb");
  }
  const query = new URLSearchParams();
  let route: string;
  if (verb === "search") {
    const q = args.join(" ");
    if (!q) {
      fail("search needs a query");
    }
    route = "search";
    query.set("q", q);
    if (options.limit !== undefined) {
      query.set("limit", String(options.limit));
    }
    if (options.noTools) {
      query.set("tools", "0");
    }
  } else if (verb === "range") {
    const [from, to] = args;
    if (from === undefined || to === undefined) {
      fail("range needs <from> and <to> entry numbers");
    }
    route = "range";
    query.set("from", from!);
    query.set("to", to!);
  } else if (verb === "tool-calls") {
    route = "tool-calls";
    if (options.tool) {
      query.set("tool", options.tool);
    }
    if (options.kind) {
      query.set("kind", options.kind);
    }
    if (options.path) {
      query.set("path", options.path);
    }
    if (options.limit !== undefined) {
      query.set("limit", String(options.limit));
    }
    if (options.noOutput) {
      query.set("output", "0");
    }
  } else {
    return fail(`unknown recall verb: ${verb}`);
  }
  const serviceToken = await loadServiceToken();
  const baseUrl = await localDaemonBaseUrl();
  const response = await fetch(
    `${baseUrl}/v1/sessions/${encodeURIComponent(id!)}/recall/${route}?${query.toString()}`,
    { headers: { Authorization: `Bearer ${serviceToken}` } },
  );
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    process.stderr.write(`Daemon returned HTTP ${response.status}: ${text}\n`);
    process.exit(1);
  }
  const body = (await response.json()) as Record<string, unknown>;
  if (options.json) {
    process.stdout.write(`${JSON.stringify(body, null, 2)}\n`);
    return;
  }
  process.stdout.write(renderRecall(verb, body));
}

export function renderRecall(verb: string, body: Record<string, unknown>): string {
  const out: string[] = [];
  if (verb === "range") {
    const text = String(body.text ?? "");
    out.push(text.endsWith("\n") ? text.slice(0, -1) : text);
    out.push(`(${body.entry_count} entries${body.truncated ? ", truncated to the session's range" : ""})`);
    return `${out.join("\n")}\n`;
  }
  if (verb === "search") {
    const matches = (body.matches ?? []) as Array<{
      entryId: number;
      speaker: string;
      snippet: string;
    }>;
    for (const m of matches) {
      out.push(`#${m.entryId} [${m.speaker}] ${m.snippet.replace(/\s+/g, " ")}`);
    }
    out.push(
      matches.length === 0
        ? "no matches"
        : `${matches.length} match(es)${body.truncated ? ", more may exist (raise --limit)" : ""}; read one with: range <n> <n>`,
    );
    return `${out.join("\n")}\n`;
  }
  const calls = (body.calls ?? []) as Array<{
    entryId: number;
    tool: string;
    kind?: string;
    args: Record<string, unknown>;
    status: string;
    output?: string;
    outputTruncated?: boolean;
  }>;
  for (const c of calls) {
    const argText = Object.entries(c.args)
      .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
      .join(" ");
    out.push(`#${c.entryId} ${c.tool}${c.kind ? ` (${c.kind})` : ""} ${c.status}: ${argText}`);
    if (c.output !== undefined) {
      out.push(
        ...c.output.split("\n").map((l) => `  | ${l}`),
        ...(c.outputTruncated ? ["  | ... (output truncated)"] : []),
      );
    }
  }
  out.push(calls.length === 0 ? "no matching tool calls" : `${calls.length} call(s)${body.truncated ? ", more may exist (raise --limit)" : ""}`);
  return `${out.join("\n")}\n`;
}
