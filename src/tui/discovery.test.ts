import { describe, expect, it } from "vitest";
import {
  DaemonTimeoutError,
  deleteSession,
  fetchWithTimeout,
  killSession,
  listSessions,
  markSessionRead,
  listSessionsPage,
  mergeSessionListPage,
  pickMostRecent,
  searchSessions,
  syncInstalledAgents,
  renameSession,
  setSessionPriority,
  regenSessionTitle,
  forkSession,
  sideSession,
  createSessionOnRemote,
  listRemoteNames,
  fetchRemoteInfo,
} from "./discovery.js";
import type { DiscoveredSession } from "./discovery.js";
import { toRow } from "../cli/session-row.js";
import type { RemoteTarget } from "../core/remote-target.js";

// Deliberately NOT the real daemon port (DEFAULT_DAEMON_PORT): every
// test injects a fake fetch, but if one ever forgot to, we must not be
// able to reach a live daemon. 1 is in the reserved range and never
// bound by anything, so an accidental real fetch fails fast instead of
// mutating an active daemon.
const target: RemoteTarget = {
  baseUrl: "http://127.0.0.1:1",
  wsUrl: "ws://127.0.0.1:1/acp",
  token: "tok",
  display: "127.0.0.1:1",
  isLocal: true,
};

const fakeOk = (body: unknown): typeof fetch =>
  (async (_input: string | URL | Request) => {
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

describe("listSessions", () => {
  it("issues GET with bearer auth and parses sessions", async () => {
    const captured: { url: string; auth?: string } = { url: "" };
    const fetchImpl = (async (input: string, init?: RequestInit) => {
      captured.url = input as string;
      const headers = init?.headers as Record<string, string> | undefined;
      captured.auth = headers?.["Authorization"];
      return new Response(
        JSON.stringify({
          sessions: [
            {
              sessionId: "s1",
              cwd: "/x",
              updatedAt: "2025-01-01T00:00:00Z",
              attachedClients: 1,
              status: "warm",
              agentId: "claude-acp",
            },
          ],
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    const out = await listSessions(target, { cwd: "/x", all: true }, fetchImpl);
    expect(captured.url).toBe(
      `${target.baseUrl}/v1/sessions?cwd=%2Fx&all=true`,
    );
    expect(captured.auth).toBe("Bearer tok");
    expect(out).toEqual([
      {
        sessionId: "s1",
        cwd: "/x",
        updatedAt: "2025-01-01T00:00:00Z",
        attachedClients: 1,
        status: "warm",
        agentId: "claude-acp",
        upstreamSessionId: undefined,
        title: undefined,
      },
    ]);
  });

  // The picker renders through the same toRow as the CLI, but
  // DiscoveredSession is its own summary type: an optional field the daemon
  // sends is silently dropped if this mapping forgets to copy it, and
  // TypeScript stays quiet because the field is optional on both sides.
  // That is exactly how armedTasks shipped invisible to the TUI while the
  // CLI rendered it correctly. Assert the user-visible outcome, not just
  // the field, so the whole path stays covered.
  it("preserves armedTasks so the picker reflects a pending wakeup", async () => {
    const out = await listSessions(
      target,
      {},
      fakeOk({
        sessions: [
          {
            sessionId: "s1",
            cwd: "/x",
            updatedAt: "2025-01-01T00:00:00Z",
            attachedClients: 1,
            status: "warm",
            busy: false,
            armedTasks: 2,
          },
        ],
      }),
    );
    expect(out[0]?.armedTasks).toBe(2);
    expect(toRow(out[0]!, Date.now()).state).toBe("BUSY");
  });

  it("throws on non-2xx", async () => {
    const fetchImpl = (async () => new Response("nope", { status: 500 })) as typeof fetch;
    await expect(listSessions(target, {}, fetchImpl)).rejects.toThrow(/HTTP 500/);
  });

  it("returns [] when sessions field missing", async () => {
    expect(await listSessions(target, {}, fakeOk({}))).toEqual([]);
  });
});

describe("listSessionsPage", () => {
  it("omits since from the query when not passed", async () => {
    const captured: { url: string } = { url: "" };
    const fetchImpl = (async (input: string) => {
      captured.url = input as string;
      return new Response(JSON.stringify({ sessions: [] }), { status: 200 });
    }) as typeof fetch;
    await listSessionsPage(target, { includeNonInteractive: true }, fetchImpl);
    expect(captured.url).not.toContain("since");
  });

  it("passes since as a query param and surfaces removed + cursor", async () => {
    const captured: { url: string } = { url: "" };
    const fetchImpl = (async (input: string) => {
      captured.url = input as string;
      return new Response(
        JSON.stringify({
          sessions: [
            {
              sessionId: "s1",
              cwd: "/x",
              updatedAt: "2025-01-01T00:00:00Z",
              status: "cold",
            },
          ],
          removed: ["s0"],
          cursor: 1700000000123,
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    const page = await listSessionsPage(target, { since: 1700000000000 }, fetchImpl);
    expect(captured.url).toContain("since=1700000000000");
    expect(page.removed).toEqual(["s0"]);
    expect(page.cursor).toBe(1700000000123);
    expect(page.sessions.map((s) => s.sessionId)).toEqual(["s1"]);
  });

  it("defaults removed to [] and cursor to 0 for a daemon predating this field", async () => {
    const page = await listSessionsPage(target, {}, fakeOk({ sessions: [] }));
    expect(page.removed).toEqual([]);
    expect(page.cursor).toBe(0);
  });
});

describe("mergeSessionListPage", () => {
  const warm = (id: string): DiscoveredSession => ({
    sessionId: id,
    cwd: "/w",
    updatedAt: "2025-01-01T00:00:00Z",
    attachedClients: 1,
    status: "warm",
  });
  const cold = (id: string, updatedAt = "2025-01-01T00:00:00Z"): DiscoveredSession => ({
    sessionId: id,
    cwd: "/w",
    updatedAt,
    attachedClients: 0,
    status: "cold",
  });

  it("replaces wholesale for a non-incremental (first / full) page", () => {
    const current = [warm("stale"), cold("also-stale")];
    const page = { sessions: [cold("fresh")], removed: [], cursor: 1 };
    expect(mergeSessionListPage(current, page, false)).toEqual([cold("fresh")]);
  });

  it("upserts changed cold rows and leaves untouched cold rows alone", () => {
    const current = [cold("unchanged"), cold("stale", "2025-01-01T00:00:00Z")];
    const page = {
      sessions: [cold("stale", "2025-01-02T00:00:00Z")],
      removed: [],
      cursor: 2,
    };
    const merged = mergeSessionListPage(current, page, true);
    expect(merged).toContainEqual(cold("unchanged"));
    expect(merged).toContainEqual(cold("stale", "2025-01-02T00:00:00Z"));
    expect(merged).toHaveLength(2);
  });

  it("drops ids in removed", () => {
    const current = [cold("keep"), cold("drop")];
    const page = { sessions: [], removed: ["drop"], cursor: 3 };
    expect(mergeSessionListPage(current, page, true).map((s) => s.sessionId)).toEqual([
      "keep",
    ]);
  });

  it("replaces the ENTIRE warm set on every incremental page, even a warm row absent from it", () => {
    // The daemon always answers an incremental request with the complete
    // warm set. A warm row this merge doesn't see in `page.sessions` is
    // therefore gone (cooled, killed, resurrected under a new id) —
    // never carried forward as a stale warm entry.
    const current = [warm("was-warm-1"), warm("was-warm-2"), cold("cold-1")];
    const page = { sessions: [warm("was-warm-1")], removed: [], cursor: 4 };
    const merged = mergeSessionListPage(current, page, true);
    expect(merged.map((s) => s.sessionId).sort()).toEqual(["cold-1", "was-warm-1"]);
  });

  it("a session cooling down (present as a changed cold row) replaces its stale warm copy", () => {
    const current = [warm("s1")];
    const page = { sessions: [cold("s1", "2025-01-02T00:00:00Z")], removed: [], cursor: 5 };
    const merged = mergeSessionListPage(current, page, true);
    expect(merged).toEqual([cold("s1", "2025-01-02T00:00:00Z")]);
  });

  it("picks up a field change on a row that stays warm (busy flipping mid-turn)", () => {
    // The daemon returns the full warm set on every incremental page, and
    // `busy` lives only in its memory (never in meta.json, so no mtime
    // moves when it flips). If the merge failed to take the incoming warm
    // copy, the picker would render a mid-turn session as WARM forever.
    const current = [{ ...warm("s1"), busy: false }];
    const page = {
      sessions: [{ ...warm("s1"), busy: true }],
      removed: [],
      cursor: 6,
    };
    expect(mergeSessionListPage(current, page, true)[0]?.busy).toBe(true);
  });

  it("purges a local row with an unknown status instead of stranding it as a live-looking ghost", () => {
    // Regression: the purge used to key on `status === "warm"`, so a row
    // whose status was missing survived AND had nothing in page.sessions
    // to overwrite it. session-row.ts's formatState treats any non-"cold"
    // status as live, so it rendered as WARM on every subsequent poll,
    // forever — the full-replace code this merge superseded had wiped it.
    const ghost = { ...warm("ghost"), status: undefined } as unknown as DiscoveredSession;
    const merged = mergeSessionListPage(
      [ghost, cold("keep")],
      { sessions: [], removed: [], cursor: 7 },
      true,
    );
    expect(merged.map((s) => s.sessionId)).toEqual(["keep"]);
  });
});

describe("killSession", () => {
  it("issues POST .../kill with bearer auth", async () => {
    const captured: { url: string; method?: string; auth?: string } = { url: "" };
    const fetchImpl = (async (input: string, init?: RequestInit) => {
      captured.url = input as string;
      captured.method = init?.method;
      const headers = init?.headers as Record<string, string> | undefined;
      captured.auth = headers?.["Authorization"];
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    await killSession(target, "sess-1", fetchImpl);
    expect(captured.url).toBe(`${target.baseUrl}/v1/sessions/sess-1/kill`);
    expect(captured.method).toBe("POST");
    expect(captured.auth).toBe("Bearer tok");
  });

  it("tolerates 404", async () => {
    const fetchImpl = (async () => new Response("nope", { status: 404 })) as typeof fetch;
    await expect(killSession(target, "sess-1", fetchImpl)).resolves.toBeUndefined();
  });

  it("throws on other non-2xx", async () => {
    const fetchImpl = (async () => new Response("nope", { status: 500 })) as typeof fetch;
    await expect(killSession(target, "sess-1", fetchImpl)).rejects.toThrow(/HTTP 500/);
  });
});

describe("markSessionRead", () => {
  it("issues PATCH { read: true } with bearer auth", async () => {
    const captured: { url: string; method?: string; auth?: string; body?: string } = { url: "" };
    const fetchImpl = (async (input: string, init?: RequestInit) => {
      captured.url = input as string;
      captured.method = init?.method;
      captured.auth = (init?.headers as Record<string, string> | undefined)?.["Authorization"];
      captured.body = init?.body as string;
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    await markSessionRead(target, "peer:sess-1", fetchImpl);
    expect(captured.url).toBe(`${target.baseUrl}/v1/sessions/peer%3Asess-1`);
    expect(captured.method).toBe("PATCH");
    expect(captured.auth).toBe("Bearer tok");
    expect(JSON.parse(captured.body ?? "")).toEqual({ read: true });
  });

  it("never throws, whatever the daemon answers", async () => {
    const answers = [400, 404, 500].map((status) => (async () => new Response("x", { status })) as typeof fetch);
    for (const fetchImpl of answers) {
      await expect(markSessionRead(target, "sess-1", fetchImpl)).resolves.toBeUndefined();
    }
    const failing = (async () => {
      throw new Error("offline");
    }) as typeof fetch;
    await expect(markSessionRead(target, "sess-1", failing)).resolves.toBeUndefined();
  });
});

describe("deleteSession", () => {
  it("issues DELETE with bearer auth", async () => {
    const captured: { url: string; method?: string; auth?: string } = { url: "" };
    const fetchImpl = (async (input: string, init?: RequestInit) => {
      captured.url = input as string;
      captured.method = init?.method;
      const headers = init?.headers as Record<string, string> | undefined;
      captured.auth = headers?.["Authorization"];
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    await deleteSession(target, "sess-1", fetchImpl);
    expect(captured.url).toBe(`${target.baseUrl}/v1/sessions/sess-1`);
    expect(captured.method).toBe("DELETE");
    expect(captured.auth).toBe("Bearer tok");
  });

  it("tolerates 404", async () => {
    const fetchImpl = (async () => new Response("nope", { status: 404 })) as typeof fetch;
    await expect(deleteSession(target, "sess-1", fetchImpl)).resolves.toBeUndefined();
  });
});

describe("pickMostRecent", () => {
  const mk = (
    sessionId: string,
    cwd: string,
    updatedAt: string,
    status: "warm" | "cold" = "warm",
  ) => ({ sessionId, cwd, updatedAt, status, attachedClients: 0 });

  it("returns null when no cwd match", () => {
    expect(pickMostRecent([mk("a", "/x", "2025-01-01")], "/y")).toBeNull();
  });

  it("prefers live over cold", () => {
    const live = mk("a", "/x", "2025-01-01", "warm");
    const coldNewer = mk("b", "/x", "2025-02-01", "cold");
    expect(pickMostRecent([coldNewer, live], "/x")).toBe(live);
  });

  it("resumes the session for a Windows directory however its path is spelled", async () => {
    const { onPlatform } = await import("../core/platform-stub.js");
    await onPlatform("win32", () => {
      // Recorded from one shell, asked for from another: a plain string
      // compare would miss it and start a second session in the same place.
      const recorded = mk("a", "c:\\t\\hydra", "2025-01-01", "warm");
      for (const asked of ["C:\\t\\hydra", "C:/t/hydra", "C:\\t\\hydra\\"]) {
        expect(pickMostRecent([recorded], asked)).toBe(recorded);
      }
      expect(pickMostRecent([recorded], "C:\\t\\other")).toBeNull();
    });
  });

  it("picks most recent within same status", () => {
    const older = mk("a", "/x", "2025-01-01", "warm");
    const newer = mk("b", "/x", "2025-02-01", "warm");
    expect(pickMostRecent([older, newer], "/x")).toBe(newer);
  });
});

describe("searchSessions", () => {
  it("issues POST .../search with q in the JSON body and bearer auth", async () => {
    const captured: {
      url: string;
      method?: string;
      auth?: string;
      body?: unknown;
    } = { url: "" };
    const fetchImpl = (async (input: string, init?: RequestInit) => {
      captured.url = input as string;
      captured.method = init?.method;
      const headers = init?.headers as Record<string, string> | undefined;
      captured.auth = headers?.["Authorization"];
      captured.body = init?.body ? JSON.parse(init.body as string) : undefined;
      return new Response(
        JSON.stringify({ query: "needle", truncated: false, results: [] }),
        { status: 200 },
      );
    }) as typeof fetch;
    const out = await searchSessions(target, "needle", {}, fetchImpl);
    expect(captured.url).toBe(
      `${target.baseUrl}/v1/sessions/search`,
    );
    expect(captured.method).toBe("POST");
    expect(captured.auth).toBe("Bearer tok");
    expect(captured.body).toEqual({ q: "needle" });
    expect(out.results).toEqual([]);
  });

  it("includes sessionIds in the JSON body when provided", async () => {
    const captured: { body?: unknown } = {};
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      captured.body = init?.body ? JSON.parse(init.body as string) : undefined;
      return new Response(
        JSON.stringify({ query: "x", truncated: false, results: [] }),
        { status: 200 },
      );
    }) as typeof fetch;
    await searchSessions(
      target,
      "x",
      { sessionIds: ["sess_a", "sess_b", "sess_c"] },
      fetchImpl,
    );
    expect(captured.body).toEqual({
      q: "x",
      sessionIds: ["sess_a", "sess_b", "sess_c"],
    });
  });

  it("throws on non-2xx", async () => {
    const fetchImpl = (async () => new Response("bad", { status: 400 })) as typeof fetch;
    await expect(searchSessions(target, "x", {}, fetchImpl)).rejects.toThrow(
      /HTTP 400/,
    );
  });
});

describe("syncInstalledAgents", () => {
  it("syncs only installed agents and aggregates counts", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: string, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith("/v1/agents")) {
        return new Response(
          JSON.stringify({
            agents: [
              { id: "opencode", installed: "yes" },
              { id: "claude-acp", installed: "yes" },
              { id: "codex-acp", installed: "no" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/v1/agents/opencode/sync")) {
        return new Response(JSON.stringify({ synced: [{}, {}], skipped: 3 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/v1/agents/claude-acp/sync")) {
        return new Response(JSON.stringify({ synced: [{}], skipped: 1 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("nope", { status: 404 });
    }) as typeof fetch;

    const out = await syncInstalledAgents(target, fetchImpl);
    expect(out).toEqual({ synced: 3, skipped: 4, agents: 2 });
    expect(calls).toContain(
      `POST ${target.baseUrl}/v1/agents/opencode/sync`,
    );
    expect(calls).toContain(
      `POST ${target.baseUrl}/v1/agents/claude-acp/sync`,
    );
    expect(calls).not.toContain(
      `POST ${target.baseUrl}/v1/agents/codex-acp/sync`,
    );
  });

  it("swallows per-agent sync failures", async () => {
    const fetchImpl = (async (input: string) => {
      const url = String(input);
      if (url.endsWith("/v1/agents")) {
        return new Response(
          JSON.stringify({ agents: [{ id: "opencode", installed: "yes" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: "no list cap" }), {
        status: 409,
      });
    }) as typeof fetch;
    const out = await syncInstalledAgents(target, fetchImpl);
    expect(out).toEqual({ synced: 0, skipped: 0, agents: 0 });
  });

  it("throws when the agents listing fails", async () => {
    const fetchImpl = (async () => new Response("x", { status: 500 })) as typeof fetch;
    await expect(syncInstalledAgents(target, fetchImpl)).rejects.toThrow(
      /HTTP 500/,
    );
  });
});

describe("fetchWithTimeout (T2 — picker hang regression)", () => {
  // Drives the picker auto-refresh path: an unresponsive daemon must
  // not freeze the picker forever. With a tight timeout the helper
  // rejects with DaemonTimeoutError instead of pending indefinitely.
  it("rejects with DaemonTimeoutError when the daemon never responds", async () => {
    const fetchImpl = ((_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("aborted");
          (err as Error & { name: string }).name = "AbortError";
          reject(err);
        });
      })) as typeof fetch;
    await expect(
      fetchWithTimeout("http://stuck/", {}, 25, fetchImpl),
    ).rejects.toBeInstanceOf(DaemonTimeoutError);
  });

  it("propagates caller-cancellation as AbortError, not DaemonTimeoutError", async () => {
    const controller = new AbortController();
    const fetchImpl = ((_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("aborted");
          (err as Error & { name: string }).name = "AbortError";
          reject(err);
        });
      })) as typeof fetch;
    const p = fetchWithTimeout(
      "http://stuck/",
      { signal: controller.signal },
      10000,
      fetchImpl,
    );
    controller.abort();
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
  });

  it("listSessions plumbs caller signals through to the fetch", async () => {
    let observedSignal: AbortSignal | undefined;
    const fetchImpl = ((_url: string, init?: RequestInit) => {
      observedSignal = init?.signal ?? undefined;
      return Promise.resolve(
        new Response(JSON.stringify({ sessions: [] }), { status: 200 }),
      );
    }) as typeof fetch;
    const ctrl = new AbortController();
    await listSessions(target, { signal: ctrl.signal }, fetchImpl);
    expect(observedSignal).toBeDefined();
    expect(observedSignal?.aborted).toBe(false);
    ctrl.abort();
    expect(observedSignal?.aborted).toBe(true);
  });
});

// Added ahead of the shared-request refactor: these five had no direct
// coverage, and each has its own tolerated-status set to preserve.
describe("renameSession", () => {
  it("issues PATCH { title } with bearer auth", async () => {
    const captured: { url?: string; method?: string; auth?: string; body?: string; contentType?: string } = {};
    const fetchImpl = (async (input: string, init?: RequestInit) => {
      captured.url = input as string;
      captured.method = init?.method;
      const headers = init?.headers as Record<string, string> | undefined;
      captured.auth = headers?.["Authorization"];
      captured.contentType = headers?.["Content-Type"];
      captured.body = init?.body as string;
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    await renameSession(target, "sess-1", "New title", fetchImpl);
    expect(captured.url).toBe(`${target.baseUrl}/v1/sessions/sess-1`);
    expect(captured.method).toBe("PATCH");
    expect(captured.auth).toBe("Bearer tok");
    expect(captured.contentType).toBe("application/json");
    expect(JSON.parse(captured.body ?? "")).toEqual({ title: "New title" });
  });

  it("tolerates 404 but throws on 500", async () => {
    const notFound = (async () => new Response("x", { status: 404 })) as typeof fetch;
    await expect(renameSession(target, "s", "t", notFound)).resolves.toBeUndefined();
    const boom = (async () => new Response("x", { status: 500 })) as typeof fetch;
    await expect(renameSession(target, "s", "t", boom)).rejects.toThrow(/daemon returned HTTP 500/);
  });
});

describe("setSessionPriority", () => {
  it("PATCHes the priority, null included", async () => {
    const bodies: string[] = [];
    const fetchImpl = (async (_input: string, init?: RequestInit) => {
      bodies.push(init?.body as string);
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    await setSessionPriority(target, "sess-1", 2, fetchImpl);
    await setSessionPriority(target, "sess-1", null, fetchImpl);
    expect(bodies.map((b) => JSON.parse(b))).toEqual([{ priority: 2 }, { priority: null }]);
  });

  it("tolerates 404 but throws on 500", async () => {
    const notFound = (async () => new Response("x", { status: 404 })) as typeof fetch;
    await expect(setSessionPriority(target, "s", 1, notFound)).resolves.toBeUndefined();
    const boom = (async () => new Response("x", { status: 500 })) as typeof fetch;
    await expect(setSessionPriority(target, "s", 1, boom)).rejects.toThrow(/HTTP 500/);
  });
});

describe("regenSessionTitle", () => {
  it("PATCHes { regen: true }", async () => {
    const captured: { body?: string; method?: string } = {};
    const fetchImpl = (async (_input: string, init?: RequestInit) => {
      captured.body = init?.body as string;
      captured.method = init?.method;
      return new Response(null, { status: 202 });
    }) as typeof fetch;
    await regenSessionTitle(target, "sess-1", fetchImpl);
    expect(captured.method).toBe("PATCH");
    expect(JSON.parse(captured.body ?? "")).toEqual({ regen: true });
  });

  it("tolerates 202, 404 and 409 but throws on 500", async () => {
    for (const status of [202, 404, 409]) {
      const fetchImpl = (async () => new Response("x", { status })) as typeof fetch;
      await expect(regenSessionTitle(target, "s", fetchImpl)).resolves.toBeUndefined();
    }
    const boom = (async () => new Response("x", { status: 500 })) as typeof fetch;
    await expect(regenSessionTitle(target, "s", boom)).rejects.toThrow(/HTTP 500/);
  });
});

describe("forkSession / sideSession", () => {
  const result = { sessionId: "hydra_session_new", forkedFromSessionId: "src", forkedAt: "m_1" };

  it("POSTs the fork options and returns the parsed result", async () => {
    const captured: { url?: string; body?: string } = {};
    const fetchImpl = (async (input: string, init?: RequestInit) => {
      captured.url = input as string;
      captured.body = init?.body as string;
      return new Response(JSON.stringify(result), { status: 200 });
    }) as typeof fetch;
    await expect(
      forkSession(target, "src", { forkAt: "m_1", title: "t" }, fetchImpl),
    ).resolves.toEqual(result);
    expect(captured.url).toBe(`${target.baseUrl}/v1/sessions/src/fork`);
    expect(JSON.parse(captured.body ?? "")).toEqual({ forkAt: "m_1", title: "t" });
  });

  it("side forks POST to .../side and errors name the side fork", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: string) => {
      urls.push(input as string);
      return new Response(JSON.stringify({ error: "nope" }), { status: 409 });
    }) as typeof fetch;
    await expect(sideSession(target, "src", {}, fetchImpl)).rejects.toThrow(
      "side fork failed (HTTP 409): nope",
    );
    expect(urls).toEqual([`${target.baseUrl}/v1/sessions/src/side`]);
  });

  it("keeps the status-only message when the error body is not JSON", async () => {
    const fetchImpl = (async () => new Response("not json", { status: 500 })) as typeof fetch;
    await expect(forkSession(target, "src", {}, fetchImpl)).rejects.toThrow(
      "fork failed (HTTP 500)",
    );
  });
});

describe("createSessionOnRemote", () => {
  it("POSTs to /v1/sessions and returns id + agent", async () => {
    const captured: { body?: string } = {};
    const fetchImpl = (async (_input: string, init?: RequestInit) => {
      captured.body = init?.body as string;
      return new Response(JSON.stringify({ sessionId: "peer:abc", agentId: "codex" }), { status: 200 });
    }) as typeof fetch;
    await expect(
      createSessionOnRemote(target, { remote: "peer", cwd: "/w" }, fetchImpl),
    ).resolves.toEqual({ sessionId: "peer:abc", agentId: "codex" });
    expect(JSON.parse(captured.body ?? "")).toEqual({ remote: "peer", cwd: "/w" });
  });

  it("reports the first line of the daemon's error", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ error: "boom\nand more" }), { status: 502 })) as typeof fetch;
    await expect(createSessionOnRemote(target, { remote: "peer" }, fetchImpl)).rejects.toThrow(
      "creating a session on peer failed: boom",
    );
  });

  it("falls back to the HTTP status when the body is not JSON", async () => {
    const fetchImpl = (async () => new Response("x", { status: 502 })) as typeof fetch;
    await expect(createSessionOnRemote(target, { remote: "peer" }, fetchImpl)).rejects.toThrow(
      "creating a session on peer failed: HTTP 502",
    );
  });
});

describe("listRemoteNames / fetchRemoteInfo", () => {
  it("returns names, and [] / undefined on any failure", async () => {
    const ok = fakeOk({ remotes: [{ name: "a" }, {}, { name: "b" }] });
    await expect(listRemoteNames(target, ok)).resolves.toEqual(["a", "b"]);
    const bad = (async () => new Response("x", { status: 500 })) as typeof fetch;
    await expect(listRemoteNames(target, bad)).resolves.toEqual([]);
    const offline = (async () => {
      throw new Error("offline");
    }) as typeof fetch;
    await expect(listRemoteNames(target, offline)).resolves.toEqual([]);
    await expect(fetchRemoteInfo(target, "peer", bad)).resolves.toBeUndefined();
    await expect(fetchRemoteInfo(target, "peer", offline)).resolves.toBeUndefined();
  });

  it("fetchRemoteInfo encodes the peer name and parses agents", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: string) => {
      urls.push(input as string);
      return new Response(
        JSON.stringify({ agents: [{ id: "codex", name: "Codex" }], defaultAgent: "codex" }),
        { status: 200 },
      );
    }) as typeof fetch;
    const info = await fetchRemoteInfo(target, "my peer", fetchImpl);
    expect(urls).toEqual([`${target.baseUrl}/v1/remotes/my%20peer/agents`]);
    expect(info?.agents.map((a) => a.id)).toEqual(["codex"]);
    expect(info?.defaultAgent).toBe("codex");
  });
});
