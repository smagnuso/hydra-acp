import {
  RecallInputError,
  type RecallSource,
  recallRange,
  recallSearch,
  recallToolCalls,
} from "../../core/recall-ops.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import * as zlib from "node:zlib";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { thisMachine } from "../../core/machine.js";
import { paths } from "../../core/paths.js";
import { expandHome, type CompactionConfig } from "../../core/config.js";
import {
  shouldCompactSession,
  estimateTokens,
  estimateContextChars,
} from "../../core/compaction-heuristic.js";
import type {
  SessionListFilter,
  SessionManager,
  WorkspaceRequest,
} from "../../core/session-manager.js";
import type { HistoryEntry as HistoryStoreEntry } from "../../core/history-store.js";
import { decodeBundle, encodeBundle } from "../../core/bundle.js";
import { aggregateFileEdits, foldHunks } from "../../core/history-edits.js";
import {
  applyToolContentMode,
  parseToolContentMode,
} from "../../core/tool-content.js";
import { bundleToMarkdown } from "../../core/transcript.js";
import { JsonRpcErrorCodes } from "../../acp/types.js";
import { HYDRA_VERSION } from "../../core/hydra-version.js";
import { isLoopbackHost } from "../../core/remote-url.js";
import type { AttentionFlag } from "../../acp/types-attention.js";
import { searchHistories } from "../../core/history-search.js";
import { sweepNonInteractiveSessions } from "../../core/session-gc.js";
import { resolveDirectorySessionDefaults } from "../../core/directory-config.js";
import {
  mintExtensionMcpDescriptors,
  type ExtensionMcpMintDeps,
} from "../extension-mcp-mint.js";
import { createOnRemote, ForeignSessionCache, searchAcrossPeers } from "./session-forward.js";
import type { PeerStore } from "../../core/peer-store.js";
import { MAX_TAGS, normalizeTag } from "../../core/tags.js";
import { SessionStreamDiff, type SessionRow } from "../session-stream.js";

// The public wire contract for GET /v1/sessions/:id/events and
// GET /v1/sessions/events. Additive only — new kinds may be added
// without a version bump; removing or renaming entries requires one.
const QUERYABLE_EVENT_KINDS = new Set([
  "usage_update",
  "tool_call",
  "tool_call_update",
  "prompt_received",
  "turn_complete",
  "permission_resolved",
]);

export interface SessionRouteDefaults {
  agentId: string;
  cwd: string;
  // Externally-reachable name (and optional ":port") for this daemon,
  // stamped into exported bundles as exportedFrom.hydraHost so importers
  // can dial back. Resolution mirrors `hydra session share`: publicHost
  // wins; daemon.host is used when non-loopback; loopback is never
  // stamped (the field is omitted instead).
  publicHost?: string;
  host?: string;
  port?: number;
  // Compaction heuristic config used by the GET /compact/status endpoint to
  // compute shouldCompact for clients deciding whether to surface a compaction prompt.
  compaction?: CompactionConfig;
}

function resolveHydraHost(defaults: SessionRouteDefaults): string | undefined {
  if (defaults.publicHost && defaults.publicHost.length > 0) {
    return defaults.publicHost;
  }
  if (defaults.host && !isLoopbackHost(defaults.host)) {
    return defaults.port !== undefined
      ? `${defaults.host}:${defaults.port}`
      : defaults.host;
  }
  return undefined;
}

// Like `status`, an unrecognised value is ignored rather than rejected.
function parseUnreadFilter(raw: string | undefined): boolean | undefined {
  if (raw === "true" || raw === "1") {
    return true;
  }
  if (raw === "false" || raw === "0") {
    return false;
  }
  return undefined;
}

function matchUnread<T extends { unread?: boolean }>(
  rows: T[],
  unread: boolean | undefined,
): T[] {
  if (unread === undefined) {
    return rows;
  }
  return rows.filter((r) => (r.unread === true) === unread);
}

export function registerSessionRoutes(
  app: FastifyInstance,
  manager: SessionManager,
  defaults: SessionRouteDefaults,
  // Optional. When provided, POST /v1/sessions augments the new
  // session's mcpServers with HTTP descriptors for every
  // currently-registered extension MCP server, mirroring what the ACP
  // WS session/new handler does. Sessions created via the REST surface
  // (Slack `!session`, browser, etc.) need this or their agent's tool
  // registry comes up empty — no `set_plan`, no planner tools at all.
  extMcpDeps: ExtensionMcpMintDeps = {},
  // Optional. When provided, POST /v1/sessions with a `remote` field
  // forwards to that peer instead of creating locally. Absent in tests
  // that don't care about federation.
  peerStore?: PeerStore,
  // Optional. When provided, GET /v1/sessions merges in every stored
  // peer's own (periodically-refreshed) session list, host-prefixed,
  // on every call — incremental (`since=`) or not. See
  // ForeignSessionCache's doc comment for why this reads a cache
  // rather than fetching peers live per-request.
  foreignSessions?: ForeignSessionCache,
): void {
  app.get("/v1/sessions", async (request, reply) => {
    const query = request.query as
      | {
          cwd?: string;
          includeNonInteractive?: string;
          status?: string;
          unread?: string;
          since?: string;
        }
      | undefined;
    const includeNonInteractive =
      query?.includeNonInteractive === "1" ||
      query?.includeNonInteractive === "true";
    // `since=<cursor>`: a cursor from an earlier response. The answer is
    // then every warm row plus only the cold rows written at or after the
    // cursor, with `removed` naming ids deleted since. Same shape either
    // way; only the contents narrow.
    let since: number | undefined;
    if (query?.since !== undefined) {
      since = Number(query.since);
      if (!Number.isFinite(since) || since < 0) {
        return reply.code(400).send({
          error: `since must be a non-negative number, got ${JSON.stringify(query.since)}`,
        });
      }
    }
    // `status=warm` returns only live sessions, served without touching the
    // session store. Cheap enough to poll: a machine with a thousand cold
    // records answers it from the in-memory map instead of statting all of
    // them and serializing half a megabyte the caller will discard.
    //
    // An unrecognised value is ignored rather than rejected, so a client
    // asking for something this daemon doesn't know gets the full list and
    // can filter for itself — the same way an older daemon behaves for a
    // client that sends the param at all.
    const status =
      query?.status === "warm" || query?.status === "cold"
        ? query.status
        : undefined;
    const unread = parseUnreadFilter(query?.unread);
    const filter: SessionListFilter = {
      cwd: query?.cwd,
      includeNonInteractive,
      ...(status ? { status: status as "warm" | "cold" } : {}),
      ...(unread !== undefined ? { unread } : {}),
    };
    // Peer merge applies to any plain (non-cwd-scoped) call, whether
    // incremental or not — `cwd` is a local-filesystem filter that
    // means nothing against a peer's own tree, but `since` gets no
    // special treatment here: reading foreignSessions' cache is cheap
    // regardless, unlike a live per-peer fetch (see that class's doc
    // comment for why a `since=` call skipping this was actually a bug
    // in practice, not a deliberate scope cut).
    const foreign =
      foreignSessions && !filter.cwd
        ? matchUnread(
          foreignSessions.list({ includeNonInteractive, ...(status ? { status } : {}) }),
          unread,
        )
        : [];
    if (since !== undefined) {
      const delta = await manager.listSince(filter, since);
      return {
        sessions: [...delta.entries, ...foreign],
        removed: delta.removed,
        cursor: delta.cursor,
      };
    }
    const listing = await manager.listing(filter);
    return {
      sessions: [...listing.entries, ...foreign],
      removed: [],
      cursor: listing.cursor,
    };
  });

  // Serves a server-sent stream that is re-read on every session-list tick.
  // `compute` returns the frame to send (none when nothing moved) and may ask
  // for the stream to end. One read runs at a time: a tick that lands
  // mid-read is folded into a single rerun afterwards, so an older snapshot
  // never races a newer one.
  const serveSse = async (
    request: FastifyRequest,
    reply: FastifyReply,
    banner: string,
    compute: () => Promise<{ frame?: unknown; end?: boolean }>,
  ): Promise<void> => {
    let closed = false;
    let busy = false;
    let again = false;

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write(`: ${banner}\n\n`);

    let unsubscribe: (() => void) | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const close = (): void => {
      if (closed) {
        return;
      }
      closed = true;
      clearInterval(heartbeat);
      unsubscribe?.();
      if (!res.writableEnded) {
        res.end();
      }
    };

    const tick = async (): Promise<void> => {
      if (closed) {
        return;
      }
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      try {
        do {
          again = false;
          const out = await compute();
          if (out.frame !== undefined && !closed) {
            res.write(`event: sessions\ndata: ${JSON.stringify(out.frame)}\n\n`);
          }
          if (out.end) {
            close();
          }
        } while (again && !closed);
      } catch {
        // A failed read is retried on the next tick or heartbeat.
      } finally {
        busy = false;
      }
    };

    unsubscribe = manager.listHub.subscribe(() => void tick());
    // Doubles as the liveness ping and as the re-read that picks up changes
    // no local event announces (peer rows).
    heartbeat = setInterval(() => {
      res.write(": ping\n\n");
      void tick();
    }, 20_000);
    heartbeat.unref?.();
    request.raw.on("close", close);
    res.on("error", close);
    await tick();
  };

  // Server-sent stream of session list changes. Same frame shape as a
  // `GET /v1/sessions?since=` page, so a client merges it the same way.
  // The first frame is everything the filter matches (narrowed by `since`
  // when given); after that only rows whose state moved, and ids that left.
  // Takes the same filters as the plain list.
  app.get("/v1/sessions/stream", async (request, reply) => {
    const query = request.query as
      | {
          cwd?: string;
          includeNonInteractive?: string;
          status?: string;
          unread?: string;
          since?: string;
        }
      | undefined;
    let since: number | undefined;
    if (query?.since !== undefined) {
      since = Number(query.since);
      if (!Number.isFinite(since) || since < 0) {
        return reply.code(400).send({
          error: `since must be a non-negative number, got ${JSON.stringify(query.since)}`,
        });
      }
    }
    const includeNonInteractive =
      query?.includeNonInteractive === "1" ||
      query?.includeNonInteractive === "true";
    const status =
      query?.status === "warm" || query?.status === "cold"
        ? query.status
        : undefined;
    const unread = parseUnreadFilter(query?.unread);
    const filter: SessionListFilter = {
      cwd: query?.cwd,
      includeNonInteractive,
      ...(status ? { status } : {}),
      ...(unread !== undefined ? { unread } : {}),
    };
    const diff = new SessionStreamDiff(status === "warm");
    let cursor = since;
    // The first frame is always sent, even empty, so the client learns its
    // cursor without a separate GET.
    let sentFirst = false;

    await serveSse(request, reply, "hydra sessions stream", async () => {
      const foreign =
        foreignSessions && !filter.cwd
          ? matchUnread(
            foreignSessions.list({
              includeNonInteractive,
              ...(status ? { status } : {}),
            }),
            unread,
          )
          : [];
      let entries: SessionRow[];
      let deleted: string[] = [];
      let next: number;
      if (cursor === undefined) {
        const listing = await manager.listing(filter);
        entries = listing.entries;
        next = listing.cursor;
      } else {
        const delta = await manager.listSince(filter, cursor);
        entries = delta.entries;
        deleted = delta.removed;
        next = delta.cursor;
      }
      const frame =
        diff.next([...entries, ...foreign], deleted, next) ??
        (sentFirst ? null : { sessions: [], removed: [], cursor: next });
      cursor = next;
      if (frame === null) {
        return {};
      }
      sentFirst = true;
      return { frame };
    });
  });

  // Server-sent stream of one session's row. The first frame is the row as
  // `GET /v1/sessions/:id` returns it; after that it sends the row again
  // whenever something it shows moved. Same frame shape as the list stream,
  // minus `cursor`. A session that is deleted arrives as `removed: [id]` and
  // ends the stream. An unknown id is a 404 before the stream opens.
  app.get("/v1/sessions/:id/stream", async (request, reply) => {
    const raw = (request.params as { id: string }).id;
    const id = (await manager.resolveCanonicalId(raw)) ?? raw;
    if ((await manager.getOne(id)) === undefined) {
      return reply.code(404).send({ error: "session not found" });
    }
    const diff = new SessionStreamDiff(false);
    let known = false;

    await serveSse(request, reply, `hydra session stream ${id}`, async () => {
      const row = await manager.getOne(id);
      if (row === undefined) {
        if (!known) {
          return { end: true };
        }
        return { frame: { sessions: [], removed: [id] }, end: true };
      }
      const frame = diff.next([row], [], 0);
      if (frame === null) {
        return {};
      }
      known = true;
      return { frame: { sessions: frame.sessions, removed: frame.removed } };
    });
  });

  // Single-session info — the same shape as one `GET /v1/sessions`
  // entry, looked up by id. Useful for callers that already know the
  // sessionId and just want its `_meta` (agentId, currentModel, busy,
  // status, etc.) without scanning the full list. The planner uses
  // this at project-create time to seed `board.orchestratorAgent` /
  // `orchestratorModel` so the status view can show the effective
  // agent/model immediately — before any new `session_info_update`
  // happens to fire.
  app.get("/v1/sessions/:id", async (request, reply) => {
    const raw = (request.params as { id: string }).id;
    const id = (await manager.resolveCanonicalId(raw)) ?? raw;
    const entry = await manager.getOne(id);
    if (!entry) {
      reply.code(404).send({ error: "session not found" });
      return reply;
    }
    return entry;
  });

  // Substring-search session transcripts. `q` is required; `sessionIds`
  // optionally scopes the scan to an allowlist (the picker passes its
  // currently-visible rows so `o`/`h`/`/` filters compose with the
  // find scope). See core/history-search.ts for the coverage rules
  // (which update kinds and which tool fields are scanned).
  //
  // POST rather than GET because the picker passes every visible
  // session id and that allowlist can run thousands of entries on
  // long-lived installs — well past the header size limit when
  // serialized in a query string (HTTP 431).
  //
  // Not covered by registerSessionForwardHook: that hook only fires for
  // routes shaped "/v1/sessions/:id...", and one search can span any
  // number of sessions across any number of peers — there's no single
  // :id to key a forward off. searchAcrossPeers below is this route's
  // own equivalent instead, fanning the same query out to every peer a
  // scoped sessionIds allowlist names (or, unscoped, every registered
  // peer) and merging their hits in, same "ask every peer, skip one
  // that fails" shape ForeignSessionCache uses for GET /v1/sessions.
  app.post("/v1/sessions/search", async (request, reply) => {
    const body = (request.body ?? {}) as {
      q?: unknown;
      sessionIds?: unknown;
      snippetWidth?: unknown;
    };
    const q = typeof body.q === "string" ? body.q : "";
    if (q.trim().length === 0) {
      reply.code(400).send({ error: "q is required" });
      return reply;
    }
    const ids = Array.isArray(body.sessionIds)
      ? body.sessionIds.filter((s): s is string => typeof s === "string" && s.length > 0)
      : undefined;
    // Client-declared render width. searchHistories clamps it; an absent
    // or non-numeric value falls back to the 80-column default.
    const opts: Parameters<typeof searchHistories>[2] = { sessionIds: ids };
    if (typeof body.snippetWidth === "number") {
      opts.snippetWidth = body.snippetWidth;
    }
    const local = await searchHistories(manager, q, opts);
    if (!peerStore) {
      return local;
    }
    const peers = await searchAcrossPeers(peerStore, {
      q,
      ...(ids ? { sessionIds: ids } : {}),
      ...(opts.snippetWidth !== undefined ? { snippetWidth: opts.snippetWidth } : {}),
    });
    return {
      query: q,
      truncated: local.truncated || peers.truncated,
      results: [...local.results, ...peers.results],
    };
  });

  app.post("/v1/sessions", async (request, reply) => {
    const body = (request.body ?? {}) as {
      cwd?: string;
      agentId?: string;
      mcpServers?: unknown[];
      // REST takes the isolation request at the top level rather than
      // under _meta: the _meta nesting exists because ACP's session/new
      // forbids non-spec top-level fields, and this is not that method.
      workspace?: WorkspaceRequest;
      // Create directly on a federated peer instead of locally — see
      // createOnRemote for why none of this handler's local enrichment
      // (extension MCP, directory config, …) applies in that case.
      remote?: string;
    };
    if (body.remote) {
      if (!peerStore) {
        return reply.code(404).send({
          error: `No remote named "${body.remote}". Run \`hydra remote add\` first.`,
        });
      }
      const result = await createOnRemote(peerStore, body.remote, {
        cwd: body.cwd,
        agentId: body.agentId,
        mcpServers: body.mcpServers,
        workspace: body.workspace,
      });
      return reply.code(result.status).send(result.body);
    }
    const cwd = expandHome(body.cwd ?? defaults.cwd);
    // A `.hydra-acp.json` between `cwd` and $HOME can set `defaultAgent` for
    // this tree. Directory config used to be resolved client-side only, so
    // REST-initiated sessions (Slack `!session`, browser, …) always landed
    // on the daemon's global default instead. `cwd` is local to this
    // machine, so the daemon can safely do the same walk the TUI does.
    const directoryDefaults = await resolveDirectorySessionDefaults(cwd);
    const agentId =
      body.agentId ?? directoryDefaults.agentId ?? defaults.agentId;
    // Mirror the ACP WS session/new path: mint one per-session token
    // covering every currently-registered extension MCP server and
    // append the resulting HTTP descriptors to the agent's mcpServers
    // list. Without this, REST-initiated sessions (Slack `!session`,
    // browser, …) come up without planner/extension tools.
    const extMcpMint = mintExtensionMcpDescriptors(extMcpDeps);
    const mcpServers =
      extMcpMint !== undefined
        ? [...(body.mcpServers ?? []), ...extMcpMint.descriptors]
        : body.mcpServers;
    try {
      const session = await manager.create({
        cwd,
        agentId,
        mcpServers,
        ...(body.workspace !== undefined ? { workspace: body.workspace } : {}),
      });
      if (extMcpMint !== undefined) {
        extMcpMint.bindToSession(session);
      }
      reply.code(201).send({
        sessionId: session.sessionId,
        agentId: session.agentId,
        // Effective cwd: the workspace when isolated. Callers that need
        // the originating tree read it off `workspace.sourceCwd`, since
        // it cannot be derived from this path.
        cwd: session.cwd,
        ...(session.workspace !== undefined ? { workspace: session.workspace } : {}),
        // Present when isolation was asked for and did not happen, so a
        // caller is never silently unisolated.
        ...(session.workspaceError !== undefined
          ? { workspaceError: session.workspaceError }
          : {}),
      });
    } catch (err) {
      if (extMcpMint !== undefined) {
        extMcpMint.abandon(err instanceof Error ? err : undefined);
      }
      reply.code(500).send({ error: (err as Error).message });
    }
  });

  // On-demand sweep of non-interactive cold session records. Mirrors
  // what the background GC does, but driven by the user via
  // `hydra sessions collect`. Body lets the caller override the daemon
  // config defaults: `maxAgeDays` (0 / unset → "any age"), `limit`
  // (per-call deletion cap; default 1000 — generous since the CLI is
  // interactive and the daemon is the one doing the work).
  app.post("/v1/sessions/collect", async (request, reply) => {
    const body = (request.body ?? {}) as {
      maxAgeDays?: number;
      limit?: number;
      selection?: "explicit" | "unpromoted";
    };
    const maxAgeMs =
      typeof body.maxAgeDays === "number" && body.maxAgeDays > 0
        ? body.maxAgeDays * 24 * 60 * 60 * 1_000
        : 0;
    const maxDeletions =
      typeof body.limit === "number" && body.limit > 0 ? body.limit : 1000;
    const selection =
      body.selection === "explicit" || body.selection === "unpromoted"
        ? body.selection
        : "unpromoted";
    try {
      const result = await sweepNonInteractiveSessions({
        manager,
        maxAgeMs,
        maxDeletions,
        selection,
        verbose: false,
      });
      reply.code(200).send(result);
    } catch (err) {
      reply.code(500).send({ error: (err as Error).message });
    }
  });

  // Deleted-session tombstones, newest first. Filters: `agent` (store
  // key), `since` (ISO timestamp), `grep` (substring of title, cwd or ids).
  app.get("/v1/sessions/tombstones", async (request, reply) => {
    const q = request.query as { agent?: string; since?: string; grep?: string };
    if (q.since !== undefined && Number.isNaN(Date.parse(q.since))) {
      reply.code(400).send({ error: "since must be an ISO timestamp" });
      return;
    }
    const tombstones = await manager.listTombstones({
      ...(q.agent ? { agentId: q.agent } : {}),
      ...(q.since ? { since: q.since } : {}),
      ...(q.grep ? { grep: q.grep } : {}),
    });
    reply.code(200).send({ tombstones });
  });

  // Reverse deletes by hydra session id or upstream id. Drops each
  // tombstone and re-syncs the owning agent so the row returns; ids that
  // cannot be restored come back in `failed` with the tombstone intact.
  app.post("/v1/sessions/undelete", async (request, reply) => {
    const body = (request.body ?? {}) as { ids?: unknown };
    if (
      !Array.isArray(body.ids) ||
      body.ids.length === 0 ||
      !body.ids.every((i) => typeof i === "string" && i.length > 0)
    ) {
      reply.code(400).send({ error: "ids must be a non-empty array of strings" });
      return;
    }
    try {
      reply.code(200).send(await manager.undeleteSessions(body.ids as string[]));
    } catch (err) {
      reply.code(500).send({ error: (err as Error).message });
    }
  });

  // Demote a warm session to cold: close the in-memory session but keep
  // the on-disk record so it can be resurrected later. Idempotent — a
  // session that's already cold returns 204 without touching disk. Use
  // DELETE /v1/sessions/:id when you want the record gone too.
  app.post("/v1/sessions/:id/kill", async (request, reply) => {
    const raw = (request.params as { id: string }).id;
    const id = (await manager.resolveCanonicalId(raw)) ?? raw;
    const session = manager.get(id);
    if (session) {
      // Fire-and-forget kill. Agent dies immediately; the synopsis is
      // regenerated out-of-band by the synopsis coordinator (scheduled
      // by SessionManager's onClose hook). 202 returns to the caller as
      // soon as the close starts; the actual agent teardown takes <1s.
      void session.close({ deleteRecord: false, by: "REST POST /kill" })
        .catch(() => undefined);
      reply.code(202).send();
      return;
    }
    const exists = await manager.hasRecord(id);
    if (!exists) {
      reply.code(404).send({ error: "session not found" });
      return;
    }
    reply.code(204).send();
  });

  // Producer side of `hydra cat --stream`: feed piped stdin into a live
  // session's in-memory ring, which the agent reads through the
  // `hydra-acp-stdin` MCP server. `open` sizes the ring; `POST /stdin`
  // appends a base64 chunk (and optionally marks EOF).
  app.post("/v1/sessions/:id/stdin/open", async (request, reply) => {
    const raw = (request.params as { id: string }).id;
    const id = (await manager.resolveCanonicalId(raw)) ?? raw;
    const session = manager.get(id);
    if (!session) {
      reply.code(404).send({ error: "session not found" });
      return reply;
    }
    const body = (request.body ?? {}) as {
      mode?: unknown;
      capacityBytes?: unknown;
      fileCapBytes?: unknown;
    };
    const openOpts: Parameters<typeof session.openStream>[0] = {};
    if (body.mode === "memory" || body.mode === "file") {
      openOpts.mode = body.mode;
    }
    if (typeof body.capacityBytes === "number") {
      openOpts.capacityBytes = body.capacityBytes;
    }
    if (typeof body.fileCapBytes === "number") {
      openOpts.fileCapBytes = body.fileCapBytes;
    }
    if ((openOpts.mode ?? "memory") === "file") {
      openOpts.filePathFor = (sid) =>
        path.join(os.tmpdir(), `hydra-acp-stdin-${sid}.log`);
    }
    try {
      return session.openStream(openOpts);
    } catch (err) {
      reply.code(409).send({ error: (err as Error).message });
      return reply;
    }
  });

  app.post("/v1/sessions/:id/stdin", async (request, reply) => {
    const raw = (request.params as { id: string }).id;
    const id = (await manager.resolveCanonicalId(raw)) ?? raw;
    const session = manager.get(id);
    if (!session) {
      reply.code(404).send({ error: "session not found" });
      return reply;
    }
    const body = (request.body ?? {}) as { chunk?: unknown; eof?: unknown };
    const chunk = typeof body.chunk === "string" ? body.chunk : "";
    const eof = body.eof === true;
    try {
      return session.streamWrite(chunk, eof);
    } catch (err) {
      reply.code(409).send({ error: (err as Error).message });
      return reply;
    }
  });

  // Retitle a session. Body shape: { title: string } sets the title
  // directly; { regen: true } triggers the LLM-regen path (same as bare
  // /hydra title in the composer). Plain retitle works on live AND cold
  // sessions — cold just persists straight to meta.json. Regen still
  // requires a warm session (no agent to talk to when cold) and 409s
  // otherwise. Empty/whitespace title without regen is rejected as 400.
  //
  // Regen is fire-and-forget: we accept the request, queue it on the
  // session's prompt queue, and respond 202 immediately so the picker
  // doesn't hang waiting for an in-flight turn to finish. The new title
  // surfaces on the next list/refresh once the regen completes.
  app.patch("/v1/sessions/:id", async (request, reply) => {
    const raw = (request.params as { id: string }).id;
    const id = (await manager.resolveCanonicalId(raw)) ?? raw;
    const body = (request.body ?? {}) as {
      title?: unknown;
      regen?: unknown;
      priority?: unknown;
      tags?: unknown;
      read?: unknown;
      workspace?: unknown;
      cwd?: unknown;
    };
    if (body.cwd !== undefined) {
      // Repairs a record whose cwd outlived its directory (a removed
      // workspace, a moved checkout), which otherwise resurrects into
      // nowhere with no way to fix it from outside the daemon.
      if (typeof body.cwd !== "string" || !path.isAbsolute(body.cwd)) {
        reply.code(400).send({ error: "cwd must be an absolute path" });
        return;
      }
      const outcome = await manager.setCwd(id, body.cwd);
      if (outcome === "missing") {
        reply.code(404).send({ error: "session not found" });
        return;
      }
      if (outcome === "not-a-directory") {
        reply.code(400).send({ error: `${body.cwd} is not a directory` });
        return;
      }
      if (outcome === "live") {
        reply.code(409).send({
          error:
            "session is live; its agent was spawned in its cwd and cannot change directory. " +
            "Moving a live session is a swap — use `workspace start` in it.",
        });
        return;
      }
      if (outcome === "bound") {
        reply.code(409).send({
          error:
            "session is isolated, so its cwd IS its workspace. Clear the binding first " +
            "(PATCH { workspace: null }) or leave the workspace from inside the session.",
        });
        return;
      }
      reply.code(204).send();
      return;
    }
    if ("workspace" in body) {
      // Clear only. Binding a session to a workspace is a swap of the
      // agent's whole world (cwd, re-seeded transcript, snapshot refs)
      // and belongs to `workspace start`, not to a field write.
      if (body.workspace !== null) {
        reply.code(400).send({ error: "workspace may only be set to null (clear the binding)" });
        return;
      }
      const outcome = await manager.clearWorkspaceBinding(id);
      if (outcome === "missing") {
        reply.code(404).send({ error: "session not found" });
        return;
      }
      if (outcome === "live") {
        reply.code(409).send({
          error:
            "session is live; its cwd is the workspace. Use `workspace stop` or " +
            "`workspace detach` in the session so the agent moves with the binding.",
        });
        return;
      }
      reply.code(204).send();
      return;
    }
    if (body.priority !== undefined) {
      // Accept any non-negative integer; 0 / null clears. Reject other
      // shapes so a typo doesn't silently no-op.
      const raw = body.priority;
      let next: number | undefined;
      if (raw === null || raw === 0) {
        next = undefined;
      } else if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) {
        next = raw;
      } else {
        reply.code(400).send({
          error: "priority must be a non-negative integer (or null to clear)",
        });
        return;
      }
      const ok = await manager.setPriority(id, next);
      if (!ok) {
        reply.code(404).send({ error: "session not found" });
        return;
      }
      reply.code(204).send();
      return;
    }
    if (body.tags !== undefined) {
      const raw = body.tags;
      if (raw !== null && !Array.isArray(raw)) {
        reply.code(400).send({ error: "tags must be an array of strings (or null to clear)" });
        return;
      }
      const list = raw === null ? [] : raw;
      const bad = list.filter(
        (t: unknown) => typeof t !== "string" || normalizeTag(t) === undefined,
      );
      if (bad.length > 0 || list.length > MAX_TAGS) {
        reply.code(400).send({
          error: `tags must be at most ${MAX_TAGS} strings of letters, digits, . _ / -`,
        });
        return;
      }
      const ok = await manager.setTags(id, list as string[]);
      if (!ok) {
        reply.code(404).send({ error: "session not found" });
        return;
      }
      reply.code(204).send();
      return;
    }
    if (body.read !== undefined) {
      // Clients call this when a person has seen (or wants to flag) the
      // session; being attached is not enough, since extensions attach
      // with nobody looking. Leaves updatedAt alone.
      if (typeof body.read !== "boolean") {
        reply.code(400).send({ error: "read must be a boolean" });
        return;
      }
      const ok = await manager.setRead(id, body.read);
      if (!ok) {
        reply.code(404).send({ error: "session not found" });
        return;
      }
      reply.code(204).send();
      return;
    }
    if (body.regen === true) {
      // Picker T and /hydra title (no arg) both land here. The synopsis
      // coordinator handles warm and cold sessions uniformly: warm agents
      // are kept alive; the ephemeral synopsis agent runs in parallel
      // from the cold record + history.jsonl. Return 202 immediately.
      const exists = manager.get(id) !== undefined || (await manager.hasRecord(id));
      if (!exists) {
        reply.code(404).send({ error: "session not found" });
        return;
      }
      manager.scheduleSynopsis(id);
      reply.code(202).send();
      return;
    }
    if (typeof body.title !== "string" || body.title.trim().length === 0) {
      reply.code(400).send({ error: "title must be a non-empty string" });
      return;
    }
    const ok = await manager.setTitle(id, body.title);
    if (!ok) {
      reply.code(404).send({ error: "session not found" });
      return;
    }
    reply.code(204).send();
  });

  app.delete("/v1/sessions/:id", async (request, reply) => {
    const raw = (request.params as { id: string }).id;
    const id = (await manager.resolveCanonicalId(raw)) ?? raw;
    const session = manager.get(id);
    if (session) {
      await session.close({ deleteRecord: true, by: "REST DELETE /v1/sessions" });
      await manager.waitForDeletion(id);
      // Safety net: if the live close raced an earlier markClosed (e.g.
      // agent.onExit fired before our DELETE landed), the deleteRecord
      // intent may not have produced a pendingDeletion chain. Fall
      // through to the cold-record delete so the on-disk record is
      // guaranteed gone before we 204.
      if (await manager.hasRecord(id)) {
        await manager.deleteRecord(id);
      }
      reply.code(204).send();
      return;
    }
    const removed = await manager.deleteRecord(id);
    if (!removed) {
      reply.code(404).send({ error: "session not found" });
      return;
    }
    reply.code(204).send();
  });

  // Export a session as a JSON bundle: meta + history + (optional)
  // prompt history. Recipients can import via POST /v1/sessions/import.
  // Resolves the bundle's lineageId lazily — pre-lineage records get
  // a fresh one persisted on export so subsequent re-exports stay
  // consistent. Filename in Content-Disposition uses the local id and
  // a UTC timestamp; consumers can rename freely.
  app.get("/v1/sessions/:id/export", async (request, reply) => {
    const raw = (request.params as { id: string }).id;
    const id = (await manager.resolveCanonicalId(raw)) ?? raw;
    // `?tools=` shapes tool payload in the bundle:
    //   inline (default) — byte-for-byte the recorded history.
    //   references       — ref-form history + deduped, gzipped toolBlobs
    //                      (complete + compact backup; archiver uses this).
    //   summary          — shed bodies entirely (smallest, lossy).
    const toolsRaw = (request.query as { tools?: unknown } | undefined)?.tools;
    const toolMode =
      toolsRaw === "references"
        ? "references"
        : parseToolContentMode(toolsRaw);
    const exported = await manager.exportBundle(
      id,
      toolMode === "references" ? { tools: "references" } : {},
    );
    if (!exported) {
      reply.code(404).send({ error: "session not found" });
      return;
    }
    const bundle = encodeBundle({
      record: exported.record,
      history:
        toolMode === "summary"
          ? applyToolContentMode(exported.history, "summary")
          : exported.history,
      promptHistory:
        exported.promptHistory.length > 0 ? exported.promptHistory : undefined,
      ...(exported.toolBlobs !== undefined
        ? { toolBlobs: exported.toolBlobs }
        : {}),
      hydraVersion: HYDRA_VERSION,
      machine: thisMachine(),
      hydraHost: resolveHydraHost(defaults),
    });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    reply.header(
      "Content-Disposition",
      `attachment; filename="${id}-${stamp}.hydra"`,
    );
    reply.code(200).send(bundle);
  });

  // Reconstructed per-file diff for a session — the same aggregation
  // `hydra session diff --json` runs client-side, but server-side so
  // other consumers (e.g. the planner's verified_diff audit) can fetch
  // a ready-made shape with a single HTTP call instead of pulling the
  // full export and redoing the walk. Output shape matches the CLI's
  // --json output exactly: an array of { path, hunks: [...], created }.
  //
  // Query params:
  //   ?fold=true       — collapse sequential hunks that rewrite the
  //                      same region into one net-effect hunk (same
  //                      semantics as the CLI's --fold flag).
  //   ?paths=a,b,c     — filter results to only the listed paths.
  //                      Order is preserved from the aggregation.
  app.get("/v1/sessions/:id/diff", async (request, reply) => {
    const raw = (request.params as { id: string }).id;
    const id = (await manager.resolveCanonicalId(raw)) ?? raw;
    const exported = await manager.exportBundle(id, { includeArchivedHistory: true });
    if (!exported) {
      reply.code(404).send({ error: "session not found" });
      return;
    }
    const query = (request.query as
      | { fold?: string; paths?: string }
      | undefined) ?? {};
    const fold = query.fold === "true" || query.fold === "1";
    const pathFilter =
      typeof query.paths === "string" && query.paths.length > 0
        ? new Set(query.paths.split(",").map((p) => p.trim()).filter((p) => p.length > 0))
        : undefined;
    let files = aggregateFileEdits(exported.history as unknown as Parameters<typeof aggregateFileEdits>[0]);
    if (pathFilter) {
      files = files.filter((f) => pathFilter.has(f.path));
    }
    if (fold) {
      files = files.map((f) => ({ ...f, hunks: foldHunks(f.hunks) }));
    }
    reply.code(200).send(files);
  });

  // Fetch a single externalized tool-content blob by its sha256. Used by
  // clients attached in `tools: "references"` mode to lazily pull a diff /
  // stdout body when the user expands it. Content-addressed, so the body is
  // immutable for a given hash.
  app.get("/v1/sessions/:id/tools/:hash", async (request, reply) => {
    const params = request.params as { id: string; hash: string };
    const id = (await manager.resolveCanonicalId(params.id)) ?? params.id;
    const blob = await manager.loadToolBlob(id, params.hash);
    if (blob === null) {
      reply.code(404).send({ error: "tool blob not found" });
      return;
    }
    reply.header("Content-Type", "text/plain; charset=utf-8");
    reply.code(200).send(blob);
  });

  // Recall verbs over a session's full history (archives plus live), for
  // agents without the recall MCP server and for federated agents that
  // cannot read the daemon's files. Same logic as the MCP tools, but not
  // gated on the session having been compacted.
  const recallSourceFor = async (
    request: { params: unknown },
    reply: { code: (n: number) => { send: (b: unknown) => void } },
  ): Promise<RecallSource | undefined> => {
    const raw = (request.params as { id: string }).id;
    const id = await manager.resolveCanonicalId(raw);
    if (!id) {
      reply.code(404).send({ error: "session not found" });
      return undefined;
    }
    return manager.recallSource(id);
  };
  const recallInt = (v: string | undefined): number | undefined => {
    if (v === undefined || v === "") {
      return undefined;
    }
    return Number(v);
  };
  const recallBool = (v: string | undefined, dflt: boolean): boolean =>
    v === undefined ? dflt : v === "1" || v === "true" || v === "yes";
  // Bad input is a RecallInputError from recall-ops, which owns the limits
  // and the required-filter rules; anything else is a real failure.
  const recallReply = async (
    reply: { code: (n: number) => { send: (b: unknown) => void }; send: (b: unknown) => void },
    run: () => Promise<unknown>,
  ): Promise<void> => {
    try {
      reply.send(await run());
    } catch (err) {
      if (err instanceof RecallInputError) {
        reply.code(400).send({ error: err.message });
        return;
      }
      throw err;
    }
  };

  app.get("/v1/sessions/:id/recall/search", async (request, reply) => {
    const src = await recallSourceFor(request, reply);
    if (!src) {
      return;
    }
    const q = request.query as { q?: string; limit?: string; tools?: string };
    const limit = recallInt(q.limit);
    await recallReply(reply, () =>
      recallSearch(src, {
        query: q.q ?? "",
        ...(limit !== undefined ? { limit } : {}),
        includeToolCalls: recallBool(q.tools, true),
      }),
    );
  });

  app.get("/v1/sessions/:id/recall/range", async (request, reply) => {
    const src = await recallSourceFor(request, reply);
    if (!src) {
      return;
    }
    const q = request.query as { from?: string; to?: string };
    await recallReply(reply, () =>
      recallRange(src, recallInt(q.from) ?? Number.NaN, recallInt(q.to) ?? Number.NaN),
    );
  });

  app.get("/v1/sessions/:id/recall/tool-calls", async (request, reply) => {
    const src = await recallSourceFor(request, reply);
    if (!src) {
      return;
    }
    const q = request.query as {
      tool?: string;
      kind?: string;
      path?: string;
      limit?: string;
      output?: string;
    };
    const limit = recallInt(q.limit);
    await recallReply(reply, () =>
      recallToolCalls(src, {
        ...(q.tool ? { tool_name: q.tool } : {}),
        ...(q.kind ? { kind: q.kind } : {}),
        ...(q.path ? { file_path: q.path } : {}),
        ...(limit !== undefined ? { limit } : {}),
        include_output: recallBool(q.output, true),
      }),
    );
  });

  // Render a session as a markdown transcript. Shares the bundle
  // assembly with /export and pipes the result through
  // bundleToMarkdown — the same function the CLI's file-path branch
  // calls locally — so output is byte-identical across surfaces.
  app.get("/v1/sessions/:id/transcript", async (request, reply) => {
    const raw = (request.params as { id: string }).id;
    const id = (await manager.resolveCanonicalId(raw)) ?? raw;
    const exported = await manager.exportBundle(id);
    if (!exported) {
      reply.code(404).send({ error: "session not found" });
      return;
    }
    const bundle = encodeBundle({
      record: exported.record,
      history: exported.history,
      promptHistory:
        exported.promptHistory.length > 0 ? exported.promptHistory : undefined,
      hydraVersion: HYDRA_VERSION,
      machine: thisMachine(),
      hydraHost: resolveHydraHost(defaults),
    });
    const q = request.query as
      | {
          tools?: string;
          thoughts?: string;
          from?: string;
          to?: string;
          last?: string;
          since?: string;
        }
      | undefined;
    // ?tools=1 / true / yes opts into the bulleted tool list, and
    // ?thoughts=1 into the reasoning stream. Default (missing or
    // anything else) omits both.
    const isTruthy = (v: string | undefined): boolean =>
      v === "1" || v === "true" || v === "yes";
    // ?from / ?to / ?last window by turn (negatives count from the
    // end), ?since by epoch millis. A malformed value is a 400 rather
    // than a silent full render: a caller asking for the last 5 turns
    // and getting 500 has no way to notice from the body.
    const numeric = (
      name: "from" | "to" | "last" | "since",
    ): number | undefined | "bad" => {
      const v = q?.[name];
      if (v === undefined || v === "") {
        return undefined;
      }
      const n = Number(v);
      return Number.isFinite(n) ? n : "bad";
    };
    const window: Record<string, number> = {};
    for (const name of ["from", "to", "last", "since"] as const) {
      const value = numeric(name);
      if (value === "bad") {
        reply.code(400).send({ error: `${name} must be a number` });
        return;
      }
      if (value !== undefined) {
        window[name === "since" ? "sinceMs" : name] = value;
      }
    }
    reply.header("Content-Type", "text/markdown; charset=utf-8");
    reply.code(200).send(
      bundleToMarkdown(bundle, {
        includeTools: isTruthy(q?.tools),
        includeThoughts: isTruthy(q?.thoughts),
        ...window,
      }),
    );
  });

  // Import a session bundle. Body shape: { bundle, replace? }. Without
  // replace, a lineageId clash with an existing local session returns
  // 409 BundleAlreadyImported citing the existing local id. With
  // replace:true, the existing local session is overwritten in-place
  // (its local id is preserved); any live in-memory copy is closed so
  // the next attach triggers the import-reseed path.
  // Branch an existing local session. Source can be live or cold. The
  // new session is minted with a fresh local sessionId + lineageId and
  // marked with forkedFromSessionId so list views can trace ancestry.
  // forkAt defaults to the source's most recent turn_complete; cwd
  // and agentId default to the source's. The new session carries
  // upstreamSessionId="" so its first attach triggers seedFromImport.
  const forkRoute = (side: boolean) => async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const raw = (request.params as { id: string }).id;
    const id = (await manager.resolveCanonicalId(raw)) ?? raw;
    const body = (request.body ?? {}) as {
      forkAt?: unknown;
      cwd?: unknown;
      agentId?: unknown;
      title?: unknown;
      mode?: unknown;
      model?: unknown;
      selection?: unknown;
    };
    const opts: {
      forkAt?: string;
      cwd?: string;
      agentId?: string;
      title?: string;
      mode?: "verbatim" | "synthesis";
      model?: string;
      side?: { selection?: { text: string; responsePartId?: string } };
    } = {};
    if (body.forkAt !== undefined) {
      if (typeof body.forkAt !== "string" || body.forkAt.length === 0) {
        reply.code(400).send({ error: "forkAt must be a non-empty string" });
        return;
      }
      opts.forkAt = body.forkAt;
    }
    if (body.cwd !== undefined) {
      if (typeof body.cwd !== "string" || body.cwd.length === 0) {
        reply.code(400).send({ error: "cwd must be a non-empty string" });
        return;
      }
      opts.cwd = expandHome(body.cwd);
    }
    if (body.agentId !== undefined) {
      if (typeof body.agentId !== "string" || body.agentId.length === 0) {
        reply.code(400).send({ error: "agentId must be a non-empty string" });
        return;
      }
      opts.agentId = body.agentId;
    }
    if (body.title !== undefined) {
      if (typeof body.title !== "string") {
        reply.code(400).send({ error: "title must be a string" });
        return;
      }
      opts.title = body.title;
    }
    if (side) {
      const selection = body.selection as { text?: unknown; responsePartId?: unknown } | undefined;
      if (selection !== undefined) {
        if (typeof selection.text !== "string" || selection.text.length === 0) {
          reply.code(400).send({ error: "selection.text must be a non-empty string" });
          return;
        }
        opts.side = {
          selection: {
            text: selection.text,
            ...(typeof selection.responsePartId === "string" ? { responsePartId: selection.responsePartId } : {}),
          },
        };
      } else {
        opts.side = {};
      }
    }
    if (body.mode !== undefined && !side) {
      if (body.mode !== "verbatim" && body.mode !== "synthesis") {
        reply.code(400).send({ error: "mode must be \"verbatim\" or \"synthesis\"" });
        return;
      }
      opts.mode = body.mode;
    }
    if (body.model !== undefined) {
      if (typeof body.model !== "string" || body.model.length === 0) {
        reply.code(400).send({ error: "model must be a non-empty string" });
        return;
      }
      opts.model = body.model;
    }
    try {
      const result = await manager.forkSession(id, opts);
      reply.code(201).send(result);
    } catch (err) {
      const e = err as Error & { code?: number };
      if (e.code === JsonRpcErrorCodes.SessionNotFound) {
        reply.code(404).send({ error: e.message });
        return;
      }
      if (
        e.code === JsonRpcErrorCodes.InvalidParams ||
        e.code === JsonRpcErrorCodes.AgentNotInstalled
      ) {
        reply.code(400).send({ error: e.message });
        return;
      }
      reply.code(500).send({ error: e.message });
    }
  };
  app.post("/v1/sessions/:id/fork", forkRoute(false));
  // Branch for an aside: same as fork, verbatim, with the copied history marked as context only.
  app.post("/v1/sessions/:id/side", forkRoute(true));

  // Edit-and-resend: drop every turn after the one holding keepThrough
  // (null drops them all), in place, under the same session id.
  app.post("/v1/sessions/:id/rewind", async (request, reply) => {
    const raw = (request.params as { id: string }).id;
    const id = (await manager.resolveCanonicalId(raw)) ?? raw;
    const keepThrough = ((request.body ?? {}) as { keepThrough?: unknown }).keepThrough;
    if (keepThrough !== null && (typeof keepThrough !== "string" || keepThrough.length === 0)) {
      reply.code(400).send({ error: "keepThrough must be a non-empty messageId, or null to drop every turn" });
      return;
    }
    try {
      reply.code(200).send(await manager.rewindSession(id, keepThrough));
    } catch (err) {
      const e = err as Error & { code?: number };
      if (e.code === JsonRpcErrorCodes.SessionNotFound) {
        reply.code(404).send({ error: e.message });
        return;
      }
      if (e.code === JsonRpcErrorCodes.InvalidParams) {
        reply.code(400).send({ error: e.message });
        return;
      }
      if (e.code === JsonRpcErrorCodes.InvalidRequest) {
        reply.code(409).send({ error: e.message });
        return;
      }
      reply.code(500).send({ error: e.message });
    }
  });

  app.post("/v1/sessions/import", async (request, reply) => {
    const body = (request.body ?? {}) as {
      bundle?: unknown;
      replace?: boolean;
      cwd?: unknown;
    };
    if (body.bundle === undefined) {
      reply.code(400).send({ error: "missing bundle" });
      return;
    }
    let cwdOverride: string | undefined;
    if (body.cwd !== undefined) {
      if (typeof body.cwd !== "string" || body.cwd.length === 0) {
        reply.code(400).send({ error: "cwd must be a non-empty string" });
        return;
      }
      cwdOverride = body.cwd;
    }
    let bundle;
    try {
      bundle = decodeBundle(body.bundle);
    } catch (err) {
      reply.code(400).send({
        error: "invalid bundle",
        details: (err as Error).message,
      });
      return;
    }
    try {
      const result = await manager.importBundle(bundle, {
        replace: body.replace === true,
        ...(cwdOverride !== undefined ? { cwd: cwdOverride } : {}),
      });
      reply.code(201).send(result);
    } catch (err) {
      const e = err as Error & { code?: number; existingSessionId?: string };
      if (e.code === JsonRpcErrorCodes.BundleAlreadyImported) {
        reply.code(409).send({
          error: "bundle already imported",
          existingSessionId: e.existingSessionId,
        });
        return;
      }
      reply.code(500).send({ error: e.message });
    }
  });

  // Compaction state — current watermark + the daemon-computed
  // shouldCompact boolean so callers can decide whether to prompt the
  // user. Read-only; does not schedule any work. POST /compact is the
  // separate endpoint that actually starts a compaction.
  app.get("/v1/sessions/:id/compact/status", async (request, reply) => {
    const raw = (request.params as { id: string }).id;
    const id = (await manager.resolveCanonicalId(raw)) ?? raw;
    const session = manager.get(id);
    let summarizedThroughEntry: number | undefined;
    if (session) {
      summarizedThroughEntry = session.summarizedThroughEntry;
    } else {
      summarizedThroughEntry = await manager.getSummarizedThroughEntry(id);
    }
    if (summarizedThroughEntry === undefined && !(await manager.hasRecord(id))) {
      reply.code(404).send({ error: "session not found" });
      return reply;
    }
    // synopsisCoordinator.size() is global; if any compaction is
    // in flight or queued session-wide, report inFlight=true.
    const compactionState = await manager.getCompactionState(id);
    const rollbackBreadcrumb = await manager.getRollbackBreadcrumb(id);
    const pendingAgentSwap = await manager.getPendingAgentSwap(id);

    // Compute shouldCompact for clients deciding whether to surface a compaction prompt.
    let shouldCompact = false;
    let approxTokens: number | undefined;
    // The agent-reported usage the shouldCompact decision is made on when
    // it's available, echoed back so a client can phrase its prompt from
    // the same numbers the status bar shows rather than from approxTokens,
    // which is a separate estimate over a different quantity and can
    // disagree with it wildly.
    const usage = session?.currentUsage;
    const currentUsage =
      typeof usage?.used === "number" &&
      typeof usage?.size === "number" &&
      usage.size > 0
        ? { used: usage.used, size: usage.size }
        : undefined;
    // Uncapped, and in "references" mode.
    //
    // Uncapped because `summarizedThroughEntry` is an ABSOLUTE index into
    // the history: the synopsis coordinator sets it from a
    // `maxEntries: Infinity` load. A capped load (getHistory, and the
    // store's 10k default) TAIL-slices, so indexing it by the watermark
    // cuts at the wrong entry, and once the watermark passes the cap the
    // slice is empty and approxTokens reads 0 for a session holding half
    // a million tokens.
    //
    // "references" because estimateContextChars counts a
    // `{__hydraBlob, bytes}` ref as the content it stands for, so the
    // estimate is identical to the inline load without reading every
    // externalized tool payload off disk on each attach.
    const history = await manager
      .loadHistory(id, { tools: "references", maxEntries: Infinity })
      .catch(() => [] as HistoryStoreEntry[]);
    if (history.length > 0 && defaults.compaction) {
      const summarized = summarizedThroughEntry ?? 0;
      const totalEntries = history.length;
      // A watermark past the end means the head of history.jsonl was
      // trimmed out from under it: the store spills to archives without
      // rebasing the watermark. The synopsis coordinator reads that as
      // "watermark corrupt, re-baseline" and re-summarizes the whole
      // file, so count the whole file here rather than reporting zero.
      const start = summarized <= history.length ? summarized : 0;
      const unsummarizedLines = history.slice(start);
      // Count only context-bearing payload: message/thought text plus each
      // tool call's largest input+output snapshot. Summing the raw JSON of
      // every entry instead (the original approach) counted the streaming
      // envelope and re-counted every tool_call_update's full payload, which
      // overshot an agent's own reported usage by ~2x and much worse for
      // delta-heavy agents.
      const unsummarizedChars = estimateContextChars(unsummarizedLines);
      approxTokens = estimateTokens(unsummarizedChars);
      const currentModel = session?.currentModel;
      const lastActivityMs = history.at(-1)!.recordedAt;
      // The heuristic prefers the agent's own numbers over the
      // char-estimate so utilization matches what the status bar shows.
      shouldCompact = shouldCompactSession({
        summarizedThroughEntry: summarized,
        totalEntries,
        unsummarizedChars,
        compactionInFlight: manager.getCompactionInFlight(),
        currentModel,
        lastActivityMs,
        nowMs: Date.now(),
        config: defaults.compaction as unknown as import("../../core/compaction-heuristic.js").CompactionHeuristicConfig,
        ...(typeof usage?.used === "number" ? { agentReportedUsed: usage.used } : {}),
        ...(typeof usage?.size === "number" ? { agentReportedSize: usage.size } : {}),
      });
    }

    return {
      summarizedThroughEntry: summarizedThroughEntry ?? undefined,
      inFlight: manager.getCompactionInFlight(),
      shouldCompact,
      ...(approxTokens != null ? { approxTokens } : {}),
      ...(currentUsage != null ? { currentUsage } : {}),
      ...(compactionState != null ? { compactionState } : {}),
      ...(rollbackBreadcrumb != null ? { rollbackBreadcrumb } : {}),
      ...(pendingAgentSwap != null ? { pendingAgentSwap } : {}),
    };
  });

  // Trigger compaction on a session. Fire-and-forget: returns 202
  // immediately and the synopsis coordinator runs the compaction
  // asynchronously (it may defer if the session is non-quiesced).
  app.post("/v1/sessions/:id/compact", async (request, reply) => {
    const raw = (request.params as { id: string }).id;
    const id = (await manager.resolveCanonicalId(raw)) ?? raw;
    const session = manager.get(id);
    if (session) {
      manager.scheduleCompaction(id);
      reply.code(202).send({ scheduled: true });
      return;
    }
    const exists = await manager.hasRecord(id);
    if (!exists) {
      reply.code(404).send({ error: "session not found" });
      return;
    }
    // Cold session — still schedule (coordinator reads from disk).
    manager.scheduleCompaction(id);
    reply.code(202).send({ scheduled: true });
  });

  // Roll back the most recent compaction swap on a session. Only
  // succeeds when a rollback breadcrumb exists and the session is
  // quiesced with no new turns since the swap. Returns 202 on success,
  // 404 for unknown sessions, 409 for guard failures.
  app.post("/v1/sessions/:id/compact/rollback", async (request, reply) => {
    const raw = (request.params as { id: string }).id;
    const id = (await manager.resolveCanonicalId(raw)) ?? raw;
    if (!(await manager.hasRecord(id))) {
      reply.code(404).send({ error: "session not found" });
      return;
    }
    try {
      await manager.performUncompact(id);
      reply.code(202).send({ rolledBack: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      reply.code(409).send({ error: message });
    }
  });

  // Put a live session's workspace back to the state it was created in.
  //
  // Live sessions only, and deliberately so. Every guard that makes this
  // safe is a property of the live session: the agent has to be quiesced
  // (its tree is about to be rewritten underneath it), a co-tenant has to
  // be absent, and the reply is how the agent learns its files are gone.
  // None of that exists for a cold record, and a cold `clean` that skipped
  // those guards would be a different, more dangerous operation wearing
  // the same name. `409` for cold, matching PATCH's stance that anything
  // moving a session's tree belongs inside the session.
  //
  // 202 rather than 204: the body carries the same report the slash
  // command prints, including the recovery refs, which a caller has no
  // other way to obtain.
  app.post("/v1/sessions/:id/workspace/clean", async (request, reply) => {
    const raw = (request.params as { id: string }).id;
    const id = (await manager.resolveCanonicalId(raw)) ?? raw;
    const body = (request.body ?? {}) as { deep?: unknown };
    if (body.deep !== undefined && typeof body.deep !== "boolean") {
      reply.code(400).send({ error: "deep must be a boolean" });
      return;
    }
    if (!(await manager.hasRecord(id))) {
      reply.code(404).send({ error: "session not found" });
      return;
    }
    if (manager.get(id) === undefined) {
      reply.code(409).send({
        error:
          "session is not live. Cleaning rewrites the workspace under a running agent, so it " +
          "is only available inside a live session (`/hydra workspace clean`). For a cold " +
          "workspace use `hydra workspace remove` instead.",
      });
      return;
    }
    try {
      const report = await manager.runWorkspaceAction(id, "clean", undefined, {
        deep: body.deep === true,
      });
      reply.code(202).send({ report });
    } catch (err) {
      reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // One page of history older than ?beforeSeq, up to ?turns turns
  // (default 10, max 100), oldest-first and coalesced like an attach
  // replay. Reaches into archived history that attach never replays.
  // Pass the seq of the oldest frame already held; follow `hasMore` until
  // it is false.
  app.get("/v1/sessions/:id/history/page", async (request, reply) => {
    const raw = (request.params as { id: string }).id;
    const q = request.query as { beforeSeq?: string; turns?: string } | undefined;
    const beforeSeq = Number(q?.beforeSeq);
    if (q?.beforeSeq === undefined || q.beforeSeq === "" || !Number.isFinite(beforeSeq)) {
      reply.code(400).send({ error: "beforeSeq must be a number" });
      return;
    }
    const turnsRaw = q.turns === undefined || q.turns === "" ? 10 : Number(q.turns);
    if (!Number.isInteger(turnsRaw) || turnsRaw < 1) {
      reply.code(400).send({ error: "turns must be a positive integer" });
      return;
    }
    const id = (await manager.resolveCanonicalId(raw)) ?? raw;
    const page = await manager.pageHistory(id, {
      beforeSeq,
      turns: Math.min(turnsRaw, 100),
    });
    if (!page) {
      reply.code(404).send({ error: "session not found" });
      return;
    }
    reply.code(200).send({
      entries: page.entries,
      hasMore: page.hasMore,
    });
  });

  // Tail a session's recorded conversation as NDJSON (one entry per
  // line). One-shot by default; ?follow=1 keeps the connection open
  // and streams new entries as they're broadcast — useful for
  // external archivers (slack uploader, web export) that want the
  // canonical conversation stream without participating as an ACP
  // client. Snapshot state (model/mode/title/commands) lives on the
  // session record, not here; fetch it from GET /v1/sessions if
  // needed alongside.
  app.get("/v1/sessions/:id/history", async (request, reply) => {
    const raw = (request.params as { id: string }).id;
    const query = request.query as { follow?: string } | undefined;
    const follow = query?.follow === "1" || query?.follow === "true";
    const id = (await manager.resolveCanonicalId(raw)) ?? raw;

    const live = manager.get(id);
    // For follow mode against a warm session, subscribe BEFORE reading
    // the snapshot so we don't lose entries that land during the
    // disk-read window. Buffer those into `pending` and flush after
    // the snapshot to preserve order; switch to direct emission once
    // we've drained.
    let snapshot: ReadonlyArray<unknown> | undefined;
    let unsubscribe: (() => void) | undefined;
    let snapshotDone = false;
    // Bound the bridge buffer so a chatty session during the snapshot
    // read window can't grow it unboundedly. Drop oldest on overflow —
    // those entries should also appear in the snapshot most of the time
    // (we de-dupe by recordedAt below).
    const PENDING_MAX = 10_000;
    const pending: unknown[] = [];
    if (live) {
      if (follow) {
        unsubscribe = live.onBroadcast((entry) => {
          if (reply.raw.writableEnded) {
            return;
          }
          if (snapshotDone) {
            reply.raw.write(JSON.stringify(entry) + "\n");
          } else {
            pending.push(entry);
            if (pending.length > PENDING_MAX) {
              pending.shift();
            }
          }
        });
      }
      request.raw.on("close", () => {
        unsubscribe?.();
        if (!reply.raw.writableEnded) {
          reply.raw.end();
        }
      });
      try {
        snapshot = await live.getHistorySnapshot();
      } catch (err) {
        unsubscribe?.();
        throw err;
      }
    } else {
      const cold = await manager.getHistory(id);
      if (cold === undefined) {
        reply.code(404).send({ error: "session not found" });
        return reply;
      }
      snapshot = cold;
    }

    reply.raw.setHeader("Content-Type", "application/x-ndjson");
    reply.raw.setHeader("Cache-Control", "no-cache");
    reply.raw.statusCode = 200;
    const snapshotKeys = new Set<string>();
    for (const entry of snapshot ?? []) {
      reply.raw.write(JSON.stringify(entry) + "\n");
      const e = entry as { recordedAt?: number };
      if (typeof e.recordedAt === "number") {
        snapshotKeys.add(String(e.recordedAt));
      }
    }
    // Drain any entries that landed during the snapshot read window,
    // skipping ones already in the snapshot. Loop until pending is
    // empty so entries that arrive during the drain are also flushed
    // before we flip snapshotDone and switch to direct emission.
    while (pending.length > 0) {
      const batch = pending.splice(0, pending.length);
      for (const entry of batch) {
        const e = entry as { recordedAt?: number };
        const key = typeof e.recordedAt === "number" ? String(e.recordedAt) : "";
        if (key && snapshotKeys.has(key)) {
          continue;
        }
        reply.raw.write(JSON.stringify(entry) + "\n");
      }
    }
    snapshotDone = true;

    if (!unsubscribe) {
      reply.raw.end();
      return reply;
    }

    // Follow mode against a warm session — keep the connection open
    // until the client disconnects. The on('close') handler that
    // unsubscribes was registered earlier (before the snapshot await)
    // so an abort during the snapshot phase also cleans up.
    return reply;
  });

  // Parse one line from a history.jsonl file and return structured event data
  // if it matches the kind allowlist and since boundary, or null otherwise.
  // The caller must supply the same `kindSet` and `sinceMs` used for validation.
  function parseHistoryLine(
    line: string,
    kindSet: Set<string>,
    sinceMs: number | undefined,
  ): { recordedAt: number; entry: Record<string, unknown> } | null {
    const trimmed = typeof line === "string" ? line.trim() : "";
    if (trimmed.length === 0) {
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      console.debug("events endpoint: skipping malformed JSONL line");
      return null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      console.debug("events endpoint: skipping non-object JSONL line");
      return null;
    }
    const entry = parsed as { method?: string; params?: unknown; recordedAt?: number };
    if (typeof entry.recordedAt !== "number") {
      return null;
    }
    if (sinceMs !== undefined && entry.recordedAt < sinceMs) {
      return null;
    }
    if (typeof entry.params !== "object" || entry.params === null || Array.isArray(entry.params)) {
      return null;
    }
    const params = entry.params as Record<string, unknown>;
    if (typeof params.update !== "object" || params.update === null || Array.isArray(params.update)) {
      return null;
    }
    const updateObj = params.update as Record<string, unknown>;
    const kind = updateObj.sessionUpdate;
    if (typeof kind !== "string") {
      return null;
    }
    if (!kindSet.has(kind)) {
      return null;
    }
    return {
      recordedAt: entry.recordedAt,
      entry: parsed as Record<string, unknown>,
    };
  }

  // Build the output row for a cross-session event (includes sessionId).
  function buildCrossSessionRow(
    sessionId: string,
    entry: Record<string, unknown>,
    kind: string,
  ): Record<string, unknown> {
    const params = entry.params as Record<string, unknown>;
    const updateObj = params.update as Record<string, unknown>;
    const row: Record<string, unknown> = {
      sessionId,
      ts: new Date(entry.recordedAt as number).toISOString(),
      kind,
      update: updateObj,
    };
    if (updateObj.messageId !== undefined && updateObj.messageId !== null) {
      row.messageId = updateObj.messageId;
    }
    return row;
  }

  // K-way merge iterator state for cross-session events.
  //
  // Each iterator owns one async generator over its session's history.jsonl
  // that yields only matching parsed lines. We deliberately do NOT use two
  // separate `for await` blocks on the same readline.Interface — breaking
  // out of `for await` calls the async iterator's `return()` method, which
  // closes the readline. A subsequent `for await` on the same `rl` yields
  // nothing, which silently truncated the cross-session stream (each
  // session emitted at most its first matching event).
  interface SessionIterator {
    sessionId: string;
    rl: { close(): void };
    gen: AsyncGenerator<{ ts: number; row: Record<string, unknown> }, void, undefined>;
    current: { ts: number; row: Record<string, unknown> } | null;
    exhausted: boolean;
  }

  async function* matchingEvents(
    sessionId: string,
    rl: AsyncIterable<string>,
    kindSet: Set<string>,
    sinceMs: number | undefined,
  ): AsyncGenerator<{ ts: number; row: Record<string, unknown> }, void, undefined> {
    for await (const line of rl) {
      const parsed = parseHistoryLine(line, kindSet, sinceMs);
      if (parsed) {
        const kind = ((parsed.entry.params as Record<string, unknown>)
          .update as Record<string, unknown>).sessionUpdate as string;
        yield { ts: parsed.recordedAt, row: buildCrossSessionRow(sessionId, parsed.entry, kind) };
      }
    }
  }

  // Spilled history segments (history.jsonl.N / .N.gz), oldest first, then
  // the live file. Archives whose last write predates `since` cannot hold a
  // matching event and are skipped without being opened.
  async function historySegments(
    sessionId: string,
    historyPath: string,
    sinceMs: number | undefined,
  ): Promise<string[]> {
    const byIndex = new Map<number, string>();
    try {
      for (const name of await fs.promises.readdir(paths.sessionDir(sessionId))) {
        const m = /^history\.jsonl\.(\d+)(\.gz)?$/.exec(name);
        if (!m) {
          continue;
        }
        const index = Number.parseInt(m[1]!, 10);
        if (m[2] !== undefined || !byIndex.has(index)) {
          byIndex.set(index, path.join(paths.sessionDir(sessionId), name));
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }
    const out: string[] = [];
    for (const index of [...byIndex.keys()].sort((x, y) => x - y)) {
      const file = byIndex.get(index)!;
      if (sinceMs !== undefined) {
        try {
          if ((await fs.promises.stat(file)).mtimeMs < sinceMs) {
            continue;
          }
        } catch {
          continue;
        }
      }
      out.push(file);
    }
    out.push(historyPath);
    return out;
  }

  async function initIterator(
    sessionId: string,
    historyPath: string,
    kindSet: Set<string>,
    sinceMs: number | undefined,
  ): Promise<SessionIterator> {
    const files = await historySegments(sessionId, historyPath, sinceMs);
    let active: readline.Interface | null = null;
    let closed = false;
    async function* lines(): AsyncGenerator<string, void, undefined> {
      for (const file of files) {
        if (closed) {
          return;
        }
        const raw = fs.createReadStream(file);
        let input: NodeJS.ReadableStream = raw;
        if (file.endsWith(".gz")) {
          const gunzip = zlib.createGunzip();
          raw.on("error", (e) => gunzip.destroy(e));
          input = raw.pipe(gunzip);
        }
        const rl = readline.createInterface({ input, crlfDelay: Infinity });
        active = rl;
        try {
          yield* rl;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") {
            continue;
          }
          throw err;
        } finally {
          rl.close();
          raw.destroy();
        }
      }
    }
    const rl = {
      close(): void {
        closed = true;
        active?.close();
      },
    };
    const gen = matchingEvents(sessionId, lines(), kindSet, sinceMs);
    const first = await gen.next();
    const current = first.done ? null : first.value;
    return { sessionId, rl, gen, current, exhausted: current === null };
  }

  async function advanceIterator(it: SessionIterator): Promise<void> {
    const next = await it.gen.next();
    if (next.done) {
      it.exhausted = true;
      it.current = null;
    } else {
      it.current = next.value;
    }
  }

 // Stream selected session/update kinds from every session's history
  // (spilled archives, then the live history.jsonl),
  // interleaved by ts ascending (k-way merge). `kinds` is required and
  // validated against QUERYABLE_EVENT_KINDS. `since` is an optional ISO-8601
  // lower bound on recordedAt. Sessions whose updatedAt falls before `since`
  // are pre-filtered out so their history.jsonl is never opened. Each emitted
  // row carries a `sessionId` field alongside the standard shape. Streams via
  // Content-Type: application/x-ndjson.

  app.get<{ Querystring: { kinds?: string; since?: string } }>(
    "/v1/sessions/events",
    async (request, reply) => {
      const query = request.query as { kinds?: string; since?: string };

      const kindsParam = query.kinds;
      if (!kindsParam || kindsParam.trim().length === 0) {
        reply.code(400).send({ error: "kinds parameter is required" });
        return reply;
      }

      const requestedKinds = kindsParam.split(",").map((k) => k.trim());
      if (requestedKinds.length === 0) {
        reply.code(400).send({ error: "kinds parameter is required" });
        return reply;
      }

      for (const kind of requestedKinds) {
        if (!QUERYABLE_EVENT_KINDS.has(kind)) {
          reply.code(400).send({
            error: `kind "${kind}" is not queryable; allowed kinds: ${[...QUERYABLE_EVENT_KINDS].join(", ")}`,
          });
          return reply;
        }
      }

      const kindSet = new Set(requestedKinds);
      let sinceMs: number | undefined;
      if (query.since !== undefined && query.since.trim().length > 0) {
        const parsed = new Date(query.since);
        if (isNaN(parsed.getTime())) {
          reply.code(400).send({ error: "since is not a valid ISO-8601 timestamp" });
          return reply;
        }
        sinceMs = parsed.getTime();
      }

      // Pre-filter sessions by updatedAt to avoid opening history.jsonl
      // for sessions that definitely have no matching events.
      const allSessions = await manager.list({ includeNonInteractive: true });
      const survivingSessions =
        sinceMs !== undefined
          ? allSessions.filter((s) => new Date(s.updatedAt).getTime() >= sinceMs)
          : allSessions;

      reply.raw.setHeader("content-type", "application/x-ndjson");
      reply.raw.statusCode = 200;

      // Init iterators: each reads the first matching line from its session.
      const iterators: SessionIterator[] = [];
      for (const session of survivingSessions) {
        try {
          const historyPath = paths.historyFile(session.sessionId);
          const it = await initIterator(session.sessionId, historyPath, kindSet, sinceMs);
          if (!it.exhausted) {
            iterators.push(it);
          }
        } catch (err) {
          const e = err as NodeJS.ErrnoException;
          if (e.code === "ENOENT") {
            continue;
          }
          throw err;
        }
      }

      // Handle client disconnect — abort all open file streams.
      request.raw.on("close", () => {
        for (const it of iterators) {
          try {
            it.rl.close();
          } catch {
            /* ignore */
          }
        }
        if (!reply.raw.writableEnded) {
          reply.raw.end();
        }
      });

      // K-way merge: pick the smallest ts, emit, advance that iterator.
      try {
        while (iterators.length > 0) {
          let minIdx = -1;
          let minTs = Infinity;
          for (let i = 0; i < iterators.length; i++) {
            const it = iterators[i]!;
            if (it.current !== null && it.current.ts < minTs) {
              minTs = it.current.ts;
              minIdx = i;
            }
          }

          if (minIdx === -1) break;
          const chosen = iterators[minIdx]!;

          reply.raw.write(JSON.stringify(chosen.current!.row) + "\n");

          await advanceIterator(chosen);

          if (chosen.exhausted) {
            try {
              chosen.rl.close();
            } catch {
              /* ignore */
            }
            iterators.splice(minIdx, 1);
          }
        }
      } catch (err) {
        for (const it of iterators) {
          try {
            it.rl.close();
          } catch {
            /* ignore */
          }
        }
        throw err;
      }

      reply.raw.end();
      return reply;
    },
  );

  app.get<{ Params: { id: string }; Querystring: { kinds?: string; since?: string } }>(
    "/v1/sessions/:id/events",
    async (request, reply) => {
      const raw = (request.params as { id: string }).id;
      const query = request.query as { kinds?: string; since?: string };
      const id = (await manager.resolveCanonicalId(raw)) ?? raw;

      const session = manager.get(id);
      if (!session) {
        const exists = await manager.hasRecord(id);
        if (!exists) {
          reply.code(404).send({ error: "session not found" });
          return reply;
        }
      }

      const kindsParam = query.kinds;
      if (!kindsParam || kindsParam.trim().length === 0) {
        reply.code(400).send({ error: "kinds parameter is required" });
        return reply;
      }

      const requestedKinds = kindsParam.split(",").map((k) => k.trim());
      if (requestedKinds.length === 0) {
        reply.code(400).send({ error: "kinds parameter is required" });
        return reply;
      }

      for (const kind of requestedKinds) {
        if (!QUERYABLE_EVENT_KINDS.has(kind)) {
          reply.code(400).send({
            error: `kind "${kind}" is not queryable; allowed kinds: ${[...QUERYABLE_EVENT_KINDS].join(", ")}`,
          });
          return reply;
        }
      }

      const kindSet = new Set(requestedKinds);
      let sinceMs: number | undefined;
      if (query.since !== undefined && query.since.trim().length > 0) {
        const parsed = new Date(query.since);
        if (isNaN(parsed.getTime())) {
          reply.code(400).send({ error: "since is not a valid ISO-8601 timestamp" });
          return reply;
        }
        sinceMs = parsed.getTime();
      }

      const historyPath = paths.historyFile(id);
      const fileStream = fs.createReadStream(historyPath);
      const rl = readline.createInterface({ input: fileStream, crlfDelay: Infinity });

      reply.raw.setHeader("content-type", "application/x-ndjson");
      reply.raw.statusCode = 200;

      try {
        for await (const line of rl) {
        const trimmed = typeof line === "string" ? line.trim() : "";
        if (trimmed.length === 0) {
          continue;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          console.debug("events endpoint: skipping malformed JSONL line in %s", historyPath);
          continue;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          console.debug("events endpoint: skipping non-object JSONL line in %s", historyPath);
          continue;
        }
        const entry = parsed as { method?: string; params?: unknown; recordedAt?: number };
        if (typeof entry.recordedAt !== "number") {
          continue;
        }
        if (typeof entry.params !== "object" || entry.params === null || Array.isArray(entry.params)) {
          continue;
        }
        const params = entry.params as Record<string, unknown>;
        if (typeof params.update !== "object" || params.update === null || Array.isArray(params.update)) {
          continue;
        }
        const updateObj = params.update as Record<string, unknown>;
        const kind = updateObj.sessionUpdate;
        if (typeof kind !== "string") {
          continue;
        }
        if (!kindSet.has(kind)) {
          continue;
        }
        if (sinceMs !== undefined && entry.recordedAt < sinceMs) {
          continue;
        }
        const output: Record<string, unknown> = {
          ts: new Date(entry.recordedAt).toISOString(),
          kind,
          update: updateObj,
        };
        if (updateObj.messageId !== undefined && updateObj.messageId !== null) {
          output.messageId = updateObj.messageId;
        }
        reply.raw.write(JSON.stringify(output) + "\n");
      }
      } catch (err) {
        const e = err as NodeJS.ErrnoException;
        if (e.code === "ENOENT") {
          reply.raw.end();
          return reply;
        }
        throw err;
      }

      reply.raw.end();
      return reply;
    },
  );

  // POST /v1/sessions/:id/prompt/:messageId/notify — register a one-shot
  // HTTP callback fired when this specific prompt's turn completes (see
  // Session.registerTurnNotify / turn-notify.ts). Body:
  // { callbackUrl, secret }. Warm sessions only — a cold session has no
  // turn in flight to wait for; any prompt it ever ran has already
  // resolved, so there's nothing a callback could tell you that
  // GET .../attention or the session record doesn't already have.
  app.post<{ Params: { id: string; messageId: string } }>(
    "/v1/sessions/:id/prompt/:messageId/notify",
    async (request, reply) => {
      const params = request.params as { id: string; messageId: string };
      const raw = params.id;
      const id = (await manager.resolveCanonicalId(raw)) ?? raw;
      const messageId = params.messageId;
      const body = request.body as Record<string, unknown> | undefined;
      const callbackUrl = typeof body?.callbackUrl === "string" ? body.callbackUrl : "";
      const secret = typeof body?.secret === "string" ? body.secret : "";
      if (!messageId || !callbackUrl || !secret) {
        reply.code(400).send({ error: "messageId, callbackUrl, and secret are all required" });
        return;
      }
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(callbackUrl);
      } catch {
        reply.code(400).send({ error: "callbackUrl must be a valid absolute URL" });
        return;
      }
      if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
        reply.code(400).send({ error: "callbackUrl must be http or https" });
        return;
      }
      const session = manager.get(id);
      if (!session) {
        reply.code(404).send({ error: "session not found or not warm" });
        return;
      }
      const result = session.registerTurnNotify(messageId, callbackUrl, secret);
      if (result.alreadyTerminal) {
        reply.code(200).send({ status: "already_terminal", stopReason: result.stopReason });
        return;
      }
      reply.code(202).send({ status: "registered" });
    },
  );

  // GET /v1/sessions/:id/attention — return the attention flags for a
  // single session. 404 when the session is unknown.
  app.get<{ Params: { id: string } }>("/v1/sessions/:id/attention", async (request, reply) => {
    const raw = (request.params as { id: string }).id;
    const id = (await manager.resolveCanonicalId(raw)) ?? raw;
    const session = manager.get(id);
    if (!session && !(await manager.hasRecord(id))) {
      reply.code(404).send({ error: "session not found" });
      return reply;
    }
    if (session) {
      return { flags: session.listAttentionFlags() };
    }
    // Cold session — read flags from the persisted record.
    const store = (manager as unknown as { store: import("../../core/session-store.js").SessionStore }).store;
    const record = await store.read(id);
    const flags = record?.attentionFlags ?? [];
    return { flags };
  });

  // GET /v1/sessions/attention?source=<name> — return attention flags
  // from ALL sessions (warm + cold) whose source matches the query
  // parameter. Each entry includes sessionId alongside the standard
  // AttentionFlag shape.
  app.get<{ Querystring: { source?: string } }>("/v1/sessions/attention", async (request, reply) => {
    const query = request.query as { source?: string };
    if (!query.source || query.source.trim().length === 0) {
      reply.code(400).send({ error: "source query parameter is required" });
      return reply;
    }
    const allSessions = await manager.list({ includeNonInteractive: true });
    const results: Array<AttentionFlag & { sessionId: string }> = [];
    for (const sess of allSessions) {
      const live = manager.get(sess.sessionId);
      let flags: AttentionFlag[];
      if (live) {
        flags = live.listAttentionFlags();
      } else {
        // Cold session — read from the persisted store.
        const store = (manager as unknown as { store: import("../../core/session-store.js").SessionStore }).store;
        const record = await store.read(sess.sessionId);
        flags = record?.attentionFlags ?? [];
      }
      for (const flag of flags) {
        if (flag.source === query.source) {
          results.push({ ...flag, sessionId: sess.sessionId });
        }
      }
    }
    return { flags: results };
  });

  // POST /v1/sessions/:id/attention/clear — clear attention flags on a
  // session. Body `{source, reason}` clears exactly that flag; body `{}`
  // clears all flags. For warm sessions this uses the in-memory mutation
  // path (which broadcasts to attached clients). For cold sessions it
  // reads the persisted record, mutates the flags array, and writes back
  // through mutateRecord so the change survives a daemon restart.
  app.post<{ Params: { id: string } }>("/v1/sessions/:id/attention/clear", async (request, reply) => {
    const raw = (request.params as { id: string }).id;
    const id = (await manager.resolveCanonicalId(raw)) ?? raw;
    const body = request.body as Record<string, unknown> | undefined;
    const parsed = (body ?? {}) as { source?: unknown; reason?: unknown };

    // Determine clear mode. Both source and reason must be non-empty strings
    // to clear a specific flag; otherwise the body must be {} to clear all.
    const src = typeof parsed.source === "string" ? parsed.source : "";
    const rsn = typeof parsed.reason === "string" ? parsed.reason : "";
    if ((src.length > 0 || rsn.length > 0) && !(src.length > 0 && rsn.length > 0)) {
      reply.code(400).send({ error: "both source and reason are required to clear a specific flag, or omit both to clear all" });
      return;
    }
    if (src.length === 0 && rsn.length === 0) {
      // body is {} — will clear all flags.
    }

    const session = manager.get(id);
    if (session) {
      if (src.length > 0 && rsn.length > 0) {
        session.clearAttentionFlag(src, rsn);
      } else {
        // Clear all flags by iterating a snapshot of keys.
        const keys = Array.from(session.listAttentionFlags()).map((f) => `${f.source}::${f.reason}`);
        for (const key of keys) {
          session.clearAttentionFlag(key.split("::")[0]!, key.split("::").slice(1).join("::"));
        }
      }
      reply.code(204).send();
      return;
    }

    // Cold session — persist directly via mutateRecord.
    if (!(await manager.hasRecord(id))) {
      reply.code(404).send({ error: "session not found" });
      return;
    }

    const store = (manager as unknown as { store: import("../../core/session-store.js").SessionStore }).store;
    const record = await store.read(id);
    if (!record) {
      reply.code(404).send({ error: "session not found" });
      return;
    }

    const currentFlags = record.attentionFlags ?? [];
    let nextFlags: AttentionFlag[];
    if (src.length > 0 && rsn.length > 0) {
      const key = `${src}::${rsn}`;
      nextFlags = currentFlags.filter((f) => `${f.source}::${f.reason}` !== key);
    } else {
      nextFlags = [];
    }

    if (nextFlags.length === currentFlags.length && nextFlags.every((f, i) => f.source === currentFlags[i]!.source && f.reason === currentFlags[i]!.reason)) {
      // No change — the flag was already absent or all flags were already empty.
      reply.code(204).send();
      return;
    }

    await store.write({ ...record, attentionFlags: nextFlags });
    reply.code(204).send();
  });
}
