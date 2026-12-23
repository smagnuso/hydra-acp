import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import type { AddressInfo } from "node:net";
import { registerSessionRoutes, type SessionRouteDefaults } from "./sessions.js";
import { SessionManager } from "../../core/session-manager.js";
import { Registry, type RegistryAgent } from "../../core/registry.js";
import {
  makeMockAgent,
  makeControlledStream,
  type MockAgentControls,
} from "../../__tests__/test-utils.js";
import { JsonRpcConnection } from "../../acp/connection.js";
import { ExtensionMcpRegistry } from "../../core/extension-mcp.js";
import { McpTokenRegistry } from "../mcp/token-registry.js";
import { SessionStore } from "../../core/session-store.js";
import { paths } from "../../core/paths.js";
import { TrackedHistoryStore, TrackedSessionManager, settleTracked } from "../../__tests__/tracked.js";

afterEach(settleTracked);

function fakeRegistryAgent(id = "claude-code"): RegistryAgent {
  return { id, name: id, distribution: { npx: { package: id } } };
}

function fakeRegistry(agents: RegistryAgent[]): Registry {
  return {
    async getAgent(id: string) {
      return agents.find((a) => a.id === id);
    },
    async load() {
      return { version: "0", agents };
    },
    async refresh() {
      return { version: "0", agents };
    },
  } as unknown as Registry;
}

interface Harness {
  app: FastifyInstance;
  manager: SessionManager;
  mocks: MockAgentControls[];
  baseUrl: string;
}

async function buildHarness(
  opts: {
    sessionHistoryMaxEntries?: number;
    compaction?: SessionRouteDefaults["compaction"];
  } = {},
): Promise<Harness> {
  const mocks: MockAgentControls[] = [];
  const manager = new TrackedSessionManager(
    fakeRegistry([fakeRegistryAgent("claude-code")]),
    () => {
      const m = makeMockAgent({ agentId: "claude-code", cwd: "/w" });
      mocks.push(m);
      const requestMock = m.agent.connection.request as ReturnType<typeof vi.fn>;
      requestMock
        .mockResolvedValueOnce({ protocolVersion: 1 })
        .mockResolvedValueOnce({ sessionId: `u_${mocks.length}` });
      return m.agent;
    },
    undefined,
    opts.sessionHistoryMaxEntries !== undefined
      ? { sessionHistoryMaxEntries: opts.sessionHistoryMaxEntries }
      : {},
  );
  const app = Fastify();
  registerSessionRoutes(app, manager, {
    agentId: "claude-code",
    cwd: "/w",
    ...(opts.compaction !== undefined ? { compaction: opts.compaction } : {}),
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const addr = app.server.address() as AddressInfo;
  return { app, manager, mocks, baseUrl: `http://127.0.0.1:${addr.port}` };
}

describe("session routes: termination broadcasts session_closed", () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await buildHarness();
  });

  afterEach(async () => {
    await harness.manager.closeAll().catch(() => undefined);
    await harness.app.close();
  });

  it("POST /v1/sessions/:id/stdin/open + /stdin feed the session's stdin ring", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });

    const openRes = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/stdin/open`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "memory", capacityBytes: 4096 }),
      },
    );
    expect(openRes.status).toBe(200);
    const open = (await openRes.json()) as { capacityBytes: number };
    expect(open.capacityBytes).toBe(4096);

    const writeRes = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/stdin`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chunk: Buffer.from("hello stdin").toString("base64"),
          eof: true,
        }),
      },
    );
    expect(writeRes.status).toBe(200);
    const write = (await writeRes.json()) as { writeCursor: number };
    expect(write.writeCursor).toBe("hello stdin".length);

    // The bytes are now readable from the session's ring (the surface
    // the MCP stdin tools consume in-process).
    const read = await session.streamRead(0, undefined, 0);
    expect(Buffer.from(read.bytes, "base64").toString("utf8")).toBe("hello stdin");
    expect(read.eof).toBe(true);
  });

  it("POST /v1/sessions/:id/stdin 404s for an unknown session", async () => {
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/hydra_session_nope/stdin`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chunk: "" }),
      },
    );
    expect(res.status).toBe(404);
  });

  it("POST /v1/sessions/:id/kill notifies attached clients and demotes the session to cold", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });
    const stream = makeControlledStream();
    await session.attach(
      { clientId: "c1", connection: new JsonRpcConnection(stream) },
      "full",
    );

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/kill`,
      { method: "POST" },
    );
    // Kill is fire-and-forget so the picker doesn't block on the
    // close-time snapshot regen — endpoint returns 202 immediately and
    // the close continues in the background.
    expect(res.status).toBe(202);

    // Poll briefly for the close to complete. Mock agent has no real
    // regen turn so this finishes within a few ms; cap at 2s as a safety.
    const deadline = Date.now() + 2_000;
    while (
      Date.now() < deadline &&
      harness.manager.get(session.sessionId) !== undefined
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const closeMsg = stream.sent.find(
      (m) => "method" in m && m.method === "hydra-acp/session/closed",
    );
    expect(closeMsg).toMatchObject({
      params: { sessionId: session.sessionId },
    });
    // Live entry is gone; record stays on disk so the next attach can
    // resurrect.
    expect(harness.manager.get(session.sessionId)).toBeUndefined();
    expect(await harness.manager.hasRecord(session.sessionId)).toBe(true);
  });

  it("PATCH /v1/sessions/:id with { title } sets the title and broadcasts session_info_update", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });
    const stream = makeControlledStream();
    await session.attach(
      { clientId: "c1", connection: new JsonRpcConnection(stream) },
      "full",
    );

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Renamed from picker" }),
      },
    );
    expect(res.status).toBe(204);

    const infoMsg = stream.sent.find(
      (m) =>
        "method" in m &&
        m.method === "session/update" &&
        (m as { params?: { update?: { sessionUpdate?: string } } }).params
          ?.update?.sessionUpdate === "session_info_update",
    );
    expect(infoMsg).toMatchObject({
      params: {
        sessionId: session.sessionId,
        update: { title: "Renamed from picker" },
      },
    });
  });

  it("PATCH /v1/sessions/:id rejects empty title with 400", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "   " }),
      },
    );
    expect(res.status).toBe(400);
  });

  it("PATCH interactive surfaces a cold session and refuses false", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
      interactive: false,
    });
    const id = session.sessionId;
    await session.close({ deleteRecord: false });

    const patch = (interactive: boolean) =>
      fetch(`${harness.baseUrl}/v1/sessions/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ interactive }),
      });
    expect((await patch(false)).status).toBe(400);
    expect((await patch(true)).status).toBe(204);
    const rows = await harness.manager.list({});
    expect(rows.find((r) => r.sessionId === id)?.interactive).toBe(true);
  });

  it("PATCH /v1/sessions/:id retitles a cold (non-live) session by writing meta.json", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });
    const id = session.sessionId;
    await session.close({ deleteRecord: false });
    expect(harness.manager.get(id)).toBeUndefined();

    const res = await fetch(`${harness.baseUrl}/v1/sessions/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Cold rename" }),
    });
    expect(res.status).toBe(204);

    const entries = await harness.manager.list({
      cwd: "/w",
      includeNonInteractive: true,
    });
    const entry = entries.find((e) => e.sessionId === id);
    expect(entry?.title).toBe("Cold rename");
  });

  describe("read state", () => {
    function endTurn(session: object): void {
      (session as {
        broadcastTurnComplete(originatorClientId: string, response: unknown, promptMessageId?: string): void;
      }).broadcastTurnComplete("some_client", { stopReason: "end_turn" }, "m_1");
    }

    async function row(id: string) {
      const entries = await harness.manager.list({ cwd: "/w", includeNonInteractive: true });
      return entries.find((e) => e.sessionId === id);
    }

    function patchRead(id: string, read: unknown): Promise<Response> {
      return fetch(`${harness.baseUrl}/v1/sessions/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ read }),
      });
    }

    it("lists a live session unread after a turn ends, and read once PATCHed", async () => {
      const session = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
      endTurn(session);
      expect((await row(session.sessionId))?.unread).toBe(true);

      expect((await patchRead(session.sessionId, true)).status).toBe(204);
      expect((await row(session.sessionId))?.unread).toBe(false);

      expect((await patchRead(session.sessionId, false)).status).toBe(204);
      expect((await row(session.sessionId))?.unread).toBe(true);
    });

    it("keeps read state across a close and marks a cold session without moving updatedAt", async () => {
      const session = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
      const id = session.sessionId;
      endTurn(session);
      await settleTracked();
      await session.close({ deleteRecord: false });
      expect(harness.manager.get(id)).toBeUndefined();
      expect((await row(id))?.unread).toBe(true);

      const store = new SessionStore();
      const before = await store.read(id);
      expect((await patchRead(id, true)).status).toBe(204);
      const after = await store.read(id);
      expect(after?.readAt).toBeGreaterThanOrEqual(after?.lastTurnEndedAt ?? Infinity);
      expect(after?.updatedAt).toBe(before?.updatedAt);
      expect((await row(id))?.unread).toBe(false);
    });

    it("filters by unread, and names a cold session in removed once it is read", async () => {
      const unread = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
      endTurn(unread);
      const quiet = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
      await settleTracked();
      await unread.close({ deleteRecord: false });
      await quiet.close({ deleteRecord: false });

      const url = `${harness.baseUrl}/v1/sessions?includeNonInteractive=true&status=cold&unread=true`;
      const first = (await (await fetch(url)).json()) as {
        sessions: Array<{ sessionId: string }>;
        cursor: number;
      };
      expect(first.sessions.map((s) => s.sessionId)).toEqual([unread.sessionId]);

      expect((await patchRead(unread.sessionId, true)).status).toBe(204);
      const delta = (await (await fetch(`${url}&since=${first.cursor}`)).json()) as {
        sessions: unknown[];
        removed: string[];
      };
      expect(delta.sessions).toEqual([]);
      // The cursor is the newest mtime and a row stamped at it is re-sent.
      // The write order is not fixed, so `quiet` may hold it; the filter
      // rejects it, which names it in removed as well.
      expect(delta.removed.filter((id) => id === unread.sessionId)).toHaveLength(1);
      expect(
        delta.removed.filter((id) => id !== unread.sessionId && id !== quiet.sessionId),
      ).toEqual([]);
    });

    it("rejects a read that is not a boolean, and an unknown session", async () => {
      const session = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
      expect((await patchRead(session.sessionId, "yes")).status).toBe(400);
      expect((await patchRead("hydra_session_nope", true)).status).toBe(404);
    });
  });

  it("PATCH /v1/sessions/:id with { workspace: null } clears a cold session's binding", async () => {
    // The binding outlives the workspace directory, which is what makes
    // the next resurrect rebuild it. Clearing it is how a session is
    // told to stop trying, and only the daemon may write that record.
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });
    const id = session.sessionId;
    const meta = paths.sessionFile(id);
    const before = JSON.parse(fs.readFileSync(meta, "utf8")) as Record<string, unknown>;
    // Shaped like a real isolated record: `cwd` IS the workspace path.
    // The fixture used to leave cwd at the source, which made the record
    // already consistent and hid the bug below.
    fs.writeFileSync(
      meta,
      JSON.stringify({
        ...before,
        cwd: "/ws/x",
        workspace: { path: "/ws/x", sourceCwd: "/w", label: "x", provider: "git" },
      }),
    );
    await session.close({ deleteRecord: false });

    const res = await fetch(`${harness.baseUrl}/v1/sessions/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspace: null }),
    });
    expect(res.status).toBe(204);

    const after = JSON.parse(fs.readFileSync(meta, "utf8")) as Record<string, unknown>;
    expect(after.workspace).toBeUndefined();
    // cwd comes back WITH the binding. Leaving it at the workspace path
    // strands the record pointing into a directory that is gone, which
    // shows up as a raw workspace path in `session list` and as a
    // resurrect into nowhere — while this command reports the session
    // will "resume in <source>".
    expect(after.cwd).toBe("/w");
    // Subtracting a field and correcting another, not rewriting the session.
    expect(after.sessionId).toBe(before.sessionId);
    expect(after.agentId).toBe(before.agentId);
  });

  it("PATCH /v1/sessions/:id with { cwd } repairs a cold session's directory", async () => {
    // For a record whose cwd outlived its directory — a removed
    // workspace, a moved checkout. Nothing outside the daemon can fix it,
    // and left alone the session resurrects into nowhere.
    const moved = fs.mkdtempSync(path.join(os.tmpdir(), "hydra-cwd-"));
    const session = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    const id = session.sessionId;
    await session.close({ deleteRecord: false });

    const res = await fetch(`${harness.baseUrl}/v1/sessions/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: moved }),
    });
    expect(res.status).toBe(204);

    const after = JSON.parse(fs.readFileSync(paths.sessionFile(id), "utf8")) as {
      cwd: string;
    };
    expect(after.cwd).toBe(moved);
    fs.rmSync(moved, { recursive: true, force: true });
  });

  it("PATCH /v1/sessions/:id rejects a cwd that is not a usable directory", async () => {
    // Accepting a path that is not there would just move the problem this
    // repairs, so the endpoint refuses rather than recording it.
    const session = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    await session.close({ deleteRecord: false });

    for (const [cwd, status] of [
      ["relative/path", 400],
      ["/definitely/not/here/at/all", 400],
    ] as const) {
      const res = await fetch(`${harness.baseUrl}/v1/sessions/${session.sessionId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd }),
      });
      expect(res.status).toBe(status);
    }
  });

  it("PATCH /v1/sessions/:id refuses a cwd change on a live or isolated session", async () => {
    // Live: the agent was spawned in its cwd and cannot change directory,
    // so moving it is a swap. Isolated: cwd IS the workspace, and the two
    // move together.
    const live = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    const liveRes = await fetch(`${harness.baseUrl}/v1/sessions/${live.sessionId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: os.tmpdir() }),
    });
    expect(liveRes.status).toBe(409);
    expect(((await liveRes.json()) as { error: string }).error).toMatch(/workspace start/);

    const bound = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    const meta = paths.sessionFile(bound.sessionId);
    const rec = JSON.parse(fs.readFileSync(meta, "utf8")) as Record<string, unknown>;
    fs.writeFileSync(
      meta,
      JSON.stringify({
        ...rec,
        cwd: "/ws/y",
        workspace: { path: "/ws/y", sourceCwd: "/w", label: "y", provider: "git" },
      }),
    );
    await bound.close({ deleteRecord: false });

    const boundRes = await fetch(`${harness.baseUrl}/v1/sessions/${bound.sessionId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: os.tmpdir() }),
    });
    expect(boundRes.status).toBe(409);
    expect(((await boundRes.json()) as { error: string }).error).toMatch(/workspace: null/);
  });

  it("PATCH /v1/sessions/:id refuses to clear a LIVE session's binding with 409", async () => {
    // cwd is the workspace for a live session, so dropping the binding
    // without moving the agent leaves it running somewhere nothing
    // points at. `workspace stop` / `detach` does both.
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });
    const res = await fetch(`${harness.baseUrl}/v1/sessions/${session.sessionId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspace: null }),
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/workspace stop/);
  });

  it("PATCH /v1/sessions/:id rejects a non-null workspace with 400", async () => {
    // Binding a session to a workspace swaps the agent's whole world;
    // it is not a field write.
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });
    const res = await fetch(`${harness.baseUrl}/v1/sessions/${session.sessionId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspace: { path: "/ws/y" } }),
    });
    expect(res.status).toBe(400);
  });

  it("PATCH /v1/sessions/:id 404s when no record exists at all", async () => {
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/hydra-doesnotexist`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "nope" }),
      },
    );
    expect(res.status).toBe(404);
  });

  it("PATCH /v1/sessions/:id with { regen: true } returns 202 without waiting for the agent", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });
    const requestMock = harness.mocks[0]!.agent.connection
      .request as ReturnType<typeof vi.fn>;
    // Make the underlying session/prompt that runTitleRegen issues hang
    // forever — if the route awaited it, this test would time out. We
    // expect 202 to come back essentially immediately.
    requestMock.mockImplementationOnce(() => new Promise(() => undefined));

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ regen: true }),
      },
    );
    // Getting a response AT ALL is the proof. The mocked request never
    // resolves, so a route that awaited it could not answer — the fetch
    // would hang until the test timed out.
    //
    // This used to also assert the round trip took under a second, which
    // measured the machine rather than the route: under full-suite load
    // a local fetch can exceed that while the route is behaving
    // perfectly, and it flaked. A wall-clock bound was the weaker check
    // anyway, since it would have passed a route that awaited something
    // taking 900ms.
    expect(res.status).toBe(202);
  });

  it("PATCH /v1/sessions/:id with { regen: true } accepts cold sessions (schedules background synopsis)", async () => {
    // Phase 2.5: cold sessions are no longer rejected. The synopsis
    // coordinator reads history.jsonl + meta.json from disk and spawns
    // an ephemeral agent to generate the synopsis — no warm session
    // required.
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });
    const id = session.sessionId;
    await session.close({ deleteRecord: false });

    const res = await fetch(`${harness.baseUrl}/v1/sessions/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ regen: true }),
    });
    expect(res.status).toBe(202);
  });

  it("DELETE /v1/sessions/:id notifies attached clients and removes the record", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });
    const stream = makeControlledStream();
    await session.attach(
      { clientId: "c1", connection: new JsonRpcConnection(stream) },
      "full",
    );

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}`,
      { method: "DELETE" },
    );
    expect(res.status).toBe(204);

    const closeMsg = stream.sent.find(
      (m) => "method" in m && m.method === "hydra-acp/session/closed",
    );
    expect(closeMsg).toMatchObject({
      params: { sessionId: session.sessionId },
    });
    expect(harness.manager.get(session.sessionId)).toBeUndefined();
    expect(await harness.manager.hasRecord(session.sessionId)).toBe(false);
  });

  it("GET /v1/sessions reports busy: false for an idle warm session", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions?includeNonInteractive=true`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      sessions: Array<{
        sessionId: string;
        status: string;
        busy?: boolean;
        awaitingInput?: boolean;
      }>;
    };
    const entry = body.sessions.find((s) => s.sessionId === session.sessionId);
    expect(entry).toBeDefined();
    expect(entry?.status).toBe("warm");
    expect(entry?.busy).toBe(false);
    expect(entry?.awaitingInput).toBe(false);
  });

  it("GET /v1/sessions always returns a cursor, and an empty removed list without since", async () => {
    await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions?includeNonInteractive=true`,
    );
    const body = (await res.json()) as {
      sessions: unknown[];
      removed: string[];
      cursor: number;
    };
    expect(body.removed).toEqual([]);
    expect(typeof body.cursor).toBe("number");
    expect(body.cursor).toBeGreaterThan(0);
  });

  it("GET /v1/sessions?since= reports a cold session created after the cursor, and stays warm-current", async () => {
    // Establish a cursor before anything is created.
    const first = await fetch(
      `${harness.baseUrl}/v1/sessions?includeNonInteractive=true`,
    );
    const { cursor } = (await first.json()) as { cursor: number };

    const warm = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    const cold = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    await cold.close({ deleteRecord: false });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions?includeNonInteractive=true&since=${cursor}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      sessions: Array<{ sessionId: string; status: string }>;
      removed: string[];
      cursor: number;
    };
    const ids = body.sessions.map((s) => s.sessionId);
    // Warm rows are unconditional, regardless of when their record last changed.
    expect(ids).toContain(warm.sessionId);
    // The cold session's record was written (on close) after the cursor.
    expect(ids).toContain(cold.sessionId);
    expect(body.removed).toEqual([]);
    expect(body.cursor).toBeGreaterThanOrEqual(cursor);
  });

  it("GET /v1/sessions?since= reports a deleted session in removed", async () => {
    const session = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    await session.close({ deleteRecord: false });

    const before = await fetch(
      `${harness.baseUrl}/v1/sessions?includeNonInteractive=true`,
    );
    const { cursor } = (await before.json()) as { cursor: number };

    expect(await harness.manager.deleteRecord(session.sessionId)).toBe(true);

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions?includeNonInteractive=true&since=${cursor}`,
    );
    const body = (await res.json()) as { removed: string[] };
    expect(body.removed).toEqual([session.sessionId]);
  });

  it("GET /v1/sessions?since= rejects a non-numeric cursor", async () => {
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions?since=not-a-number`,
    );
    expect(res.status).toBe(400);
  });

  it("GET /v1/sessions includes compactionState when present on a session", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });
    // Inject compactionState — for warm sessions it must be set on the
    // in-memory object (listUncached reads session.compactionState);
    // the store write covers cold-session exposure.
    session.compactionState = {
      status: "running",
      requestedAt: Date.now(),
      iter: 1,
      attempts: 0,
    };
    const store = (harness.manager as unknown as { store: SessionStore }).store;
    const existing = await store.read(session.sessionId);
    await store.write({
      ...existing!,
      compactionState: session.compactionState,
    });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions?includeNonInteractive=true`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      sessions: Array<{
        sessionId: string;
        compactionState?: { status: string; iter?: number };
      }>;
    };
    const entry = body.sessions.find((s) => s.sessionId === session.sessionId);
    expect(entry).toBeDefined();
    expect(entry?.compactionState).toBeDefined();
    expect(entry?.compactionState?.status).toBe("running");
    expect(entry?.compactionState?.iter).toBe(1);
  });

  it("GET /v1/sessions includes forkSynthesisState when present on a warm session", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });
    // Inject forkSynthesisState — for warm sessions it must be set on the
    // in-memory object (listUncached reads session.forkSynthesisState);
    // the store write covers cold-session exposure.
    session.forkSynthesisState = "running";
    const store = (harness.manager as unknown as { store: SessionStore }).store;
    const existing = await store.read(session.sessionId);
    await store.write({
      ...existing!,
      forkSynthesisState: "running",
    });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions?includeNonInteractive=true`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      sessions: Array<{
        sessionId: string;
        forkSynthesisState?: "running" | "failed";
      }>;
    };
    const entry = body.sessions.find((s) => s.sessionId === session.sessionId);
    expect(entry).toBeDefined();
    expect(entry?.forkSynthesisState).toBe("running");
  });

  it("GET /v1/sessions omits forkSynthesisState when not present", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions?includeNonInteractive=true`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      sessions: Array<{ sessionId: string; forkSynthesisState?: unknown }>;
    };
    const entry = body.sessions.find((s) => s.sessionId === session.sessionId);
    expect(entry).toBeDefined();
    expect(entry?.forkSynthesisState).toBeUndefined();
  });

  it("GET /v1/sessions/:id returns the single entry", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      sessionId: string;
      agentId?: string;
      status?: string;
    };
    expect(body.sessionId).toBe(session.sessionId);
    expect(body.agentId).toBe("claude-code");
    expect(body.status).toBe("warm");
  });

  it("GET /v1/sessions/:id 404s for an unknown id", async () => {
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/hydra_session_nope`,
    );
    expect(res.status).toBe(404);
  });

  it("POST /v1/sessions/search returns grouped hits", async () => {
    // Two sessions, distinct prose, plus an Edit tool call so the file
    // path scan path also runs.
    const a = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });
    const b = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });
    const history = new TrackedHistoryStore();
    await history.append(a.sessionId, {
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "alpha banana split" },
        },
      },
      recordedAt: 1,
    });
    await history.append(b.sessionId, {
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc1",
          name: "Edit",
          title: "Edit /repo/src/foo.ts",
          rawInput: { file_path: "/repo/src/foo.ts" },
        },
      },
      recordedAt: 2,
    });

    const proseRes = await fetch(
      `${harness.baseUrl}/v1/sessions/search`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ q: "banana" }),
      },
    );
    expect(proseRes.status).toBe(200);
    const proseBody = (await proseRes.json()) as {
      query: string;
      truncated: boolean;
      results: Array<{ sessionId: string; totalMatches: number }>;
    };
    expect(proseBody.query).toBe("banana");
    expect(proseBody.truncated).toBe(false);
    expect(proseBody.results.map((r) => r.sessionId)).toEqual([a.sessionId]);

    const toolRes = await fetch(
      `${harness.baseUrl}/v1/sessions/search`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ q: "foo.ts" }),
      },
    );
    const toolBody = (await toolRes.json()) as {
      results: Array<{
        sessionId: string;
        snippets: Array<{ kind: string; toolName?: string; text: string }>;
      }>;
    };
    expect(toolBody.results.map((r) => r.sessionId)).toEqual([b.sessionId]);
    const inputSnippet = toolBody.results[0]?.snippets.find(
      (s) => s.kind === "tool-input",
    );
    expect(inputSnippet?.toolName).toBe("Edit");
    expect(inputSnippet?.text).toContain("foo.ts");
  });

  it("POST /v1/sessions/search scopes the scan to sessionIds when provided", async () => {
    const a = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });
    const b = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });
    const history = new TrackedHistoryStore();
    const sameText = {
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "needle" },
        },
      },
      recordedAt: 1,
    };
    await history.append(a.sessionId, sameText);
    await history.append(b.sessionId, sameText);

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/search`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ q: "needle", sessionIds: [b.sessionId] }),
      },
    );
    const body = (await res.json()) as {
      results: Array<{ sessionId: string }>;
    };
    expect(body.results.map((r) => r.sessionId)).toEqual([b.sessionId]);
  });

  it("POST /v1/sessions/search returns 400 when q is missing or blank", async () => {
    const missing = await fetch(`${harness.baseUrl}/v1/sessions/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(missing.status).toBe(400);
    const blank = await fetch(`${harness.baseUrl}/v1/sessions/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ q: "  " }),
    });
    expect(blank.status).toBe(400);
  });

  it("GET /export?tools=summary sheds diff bodies; default inline keeps them", async () => {
    const s = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    const history = new TrackedHistoryStore();
    const big = "x".repeat(50_000);
    await history.append(s.sessionId, {
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "e1",
          status: "completed",
          content: [{ type: "diff", path: "/repo/foo.ts", oldText: big, newText: big + "\nadded" }],
          rawOutput: { content: big, error: "" },
        },
      },
      recordedAt: 1,
    });

    const auth = { Authorization: "Bearer test" } as Record<string, string>;
    const inlineRes = await fetch(
      `${harness.baseUrl}/v1/sessions/${s.sessionId}/export`,
      { headers: auth },
    );
    const summaryRes = await fetch(
      `${harness.baseUrl}/v1/sessions/${s.sessionId}/export?tools=summary`,
      { headers: auth },
    );
    expect(inlineRes.status).toBe(200);
    expect(summaryRes.status).toBe(200);
    const inlineBody = await inlineRes.text();
    const summaryBody = await summaryRes.text();
    // Inline carries the full file text; summary does not.
    expect(inlineBody).toContain(big);
    expect(summaryBody).not.toContain(big);
    // Summary is dramatically smaller but still names the edited path.
    expect(summaryBody.length).toBeLessThan(inlineBody.length / 10);
    expect(summaryBody).toContain("/repo/foo.ts");
  });

  it("GET /recall/* searches, ranges and lists tool calls without MCP or compaction", async () => {
    const s = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    const history = new TrackedHistoryStore();
    const upd = (update: Record<string, unknown>, recordedAt: number) => ({
      method: "session/update",
      params: { update },
      recordedAt,
    });
    await history.append(
      s.sessionId,
      upd({ sessionUpdate: "prompt_received", prompt: [{ type: "text", text: "run the zebra build" }] }, 1),
    );
    await history.append(
      s.sessionId,
      upd({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Bash", kind: "execute", rawInput: {} }, 2),
    );
    await history.append(
      s.sessionId,
      upd(
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "t1",
          status: "completed",
          rawInput: { command: "make zebra" },
          rawOutput: { output: "built zebra ok" },
        },
        3,
      ),
    );

    const auth = { Authorization: "Bearer test" } as Record<string, string>;
    const get = async (suffix: string) =>
      fetch(`${harness.baseUrl}/v1/sessions/${s.sessionId}/recall/${suffix}`, { headers: auth });

    const search = (await (await get("search?q=zebra")).json()) as {
      matches: Array<{ entryId: number; speaker: string }>;
    };
    expect(search.matches.map((m) => m.speaker)).toEqual(["user", "tool"]);

    const range = (await (await get("range?from=0&to=2")).json()) as { text: string; entry_count: number };
    expect(range.entry_count).toBe(3);
    expect(range.text).toContain("zebra");

    const calls = (await (await get("tool-calls?kind=execute")).json()) as {
      calls: Array<{ args: { command?: string }; output?: string }>;
    };
    expect(calls.calls).toHaveLength(1);
    expect(calls.calls[0]!.args.command).toBe("make zebra");
    expect(calls.calls[0]!.output).toBe("built zebra ok");

    expect((await get("search")).status).toBe(400);
    expect((await get("search?q=x&limit=99")).status).toBe(400);
    expect((await get("tool-calls?kind=execute&limit=101")).status).toBe(400);
    expect((await get("range?from=3&to=1")).status).toBe(400);
    expect((await get("tool-calls")).status).toBe(400);
    const missing = await fetch(`${harness.baseUrl}/v1/sessions/nope/recall/search?q=x`, { headers: auth });
    expect(missing.status).toBe(404);
  });

  it("GET /export?tools=references ships ref-form history + deduped gzipped toolBlobs", async () => {
    const s = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    const history = new TrackedHistoryStore();
    const big = "K".repeat(30_000);
    await history.append(s.sessionId, {
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "e1",
          status: "completed",
          content: [{ type: "diff", path: "/repo/foo.ts", oldText: big, newText: big + "x" }],
        },
      },
      recordedAt: 1,
    });
    const auth = { Authorization: "Bearer test" } as Record<string, string>;
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${s.sessionId}/export?tools=references`,
      { headers: auth },
    );
    expect(res.status).toBe(200);
    const bundle = (await res.json()) as {
      history: Array<{ params: { update: { content: Array<Record<string, unknown>> } } }>;
      toolBlobs?: Record<string, string>;
    };
    const body = JSON.stringify(bundle);
    // History carries refs, not the full text; blobs travel in toolBlobs.
    expect(body).not.toContain(big);
    expect(bundle.toolBlobs).toBeDefined();
    const hashes = Object.keys(bundle.toolBlobs!);
    expect(hashes.length).toBe(2); // old + new, deduped by content
    const block = bundle.history.find((e) =>
      (e.params?.update?.content ?? []).some((b) => b.type === "diff"),
    )!.params.update.content.find((b) => b.type === "diff")!;
    expect((block.oldText as { __hydraBlob?: string }).__hydraBlob).toBeDefined();

    // Re-import under a new lineage and confirm the blobs are restored so a
    // hydrating load reconstructs the original inline content.
    const imp = await fetch(`${harness.baseUrl}/v1/sessions/import`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ bundle, replace: true }),
    });
    expect(imp.status === 200 || imp.status === 201).toBe(true);
    const hydrated = await harness.manager.loadHistory(s.sessionId);
    const diff = (hydrated[0]!.params as { update: { content: Array<Record<string, unknown>> } })
      .update.content[0]!;
    expect(diff.oldText).toBe(big);
    expect(diff.newText).toBe(big + "x");
  });

  it("GET /v1/sessions/:id/diff returns aggregated per-file hunks", async () => {
    const s = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    const history = new TrackedHistoryStore();
    // Two distinct files, one with two snippet edits to exercise hunks[].
    await history.append(s.sessionId, {
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "e1",
          status: "completed",
          content: [{ type: "diff", path: "/repo/a.ts", oldText: "old1", newText: "new1" }],
        },
      },
      recordedAt: 1,
    });
    await history.append(s.sessionId, {
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "e2",
          status: "completed",
          content: [{ type: "diff", path: "/repo/a.ts", oldText: "old2", newText: "new2" }],
        },
      },
      recordedAt: 2,
    });
    await history.append(s.sessionId, {
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "e3",
          status: "completed",
          content: [{ type: "diff", path: "/repo/b.ts", oldText: "x", newText: "y" }],
        },
      },
      recordedAt: 3,
    });
    await history.compact(s.sessionId, 1);

    const auth = { Authorization: "Bearer test" } as Record<string, string>;
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${s.sessionId}/diff`,
      { headers: auth },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{
      path: string;
      hunks: Array<{ oldText: string; newText: string }>;
      created: boolean;
    }>;
    const byPath = Object.fromEntries(body.map((f) => [f.path, f]));
    expect(byPath["/repo/a.ts"]?.hunks).toEqual([
      { oldText: "old1", newText: "new1" },
      { oldText: "old2", newText: "new2" },
    ]);
    expect(byPath["/repo/b.ts"]?.hunks).toEqual([
      { oldText: "x", newText: "y" },
    ]);

    // ?paths= filters results.
    const filtered = await fetch(
      `${harness.baseUrl}/v1/sessions/${s.sessionId}/diff?paths=/repo/b.ts`,
      { headers: auth },
    );
    const filteredBody = (await filtered.json()) as Array<{ path: string }>;
    expect(filteredBody.map((f) => f.path)).toEqual(["/repo/b.ts"]);
  });

  it("GET /v1/sessions/:id/diff returns 404 for an unknown session", async () => {
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/does-not-exist/diff`,
      { headers: { Authorization: "Bearer test" } },
    );
    expect(res.status).toBe(404);
  });

  it("GET /tools/:hash returns an externalized blob, 404 for unknown", async () => {
    const s = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    const history = new TrackedHistoryStore();
    const big = "Z".repeat(20_000);
    await history.append(s.sessionId, {
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "e1",
          status: "completed",
          content: [{ type: "diff", path: "/repo/foo.ts", oldText: big, newText: big }],
        },
      },
      recordedAt: 1,
    });
    // Discover the blob hash from the lean (references) load.
    const lean = await history.load(s.sessionId, { tools: "references" });
    const block = (lean[0]!.params as { update: { content: Array<Record<string, unknown>> } })
      .update.content[0]!;
    const hash = (block.oldText as { __hydraBlob: string }).__hydraBlob;
    expect(typeof hash).toBe("string");

    const auth = { Authorization: "Bearer test" } as Record<string, string>;
    const okRes = await fetch(
      `${harness.baseUrl}/v1/sessions/${s.sessionId}/tools/${hash}`,
      { headers: auth },
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toBe(big);

    const missRes = await fetch(
      `${harness.baseUrl}/v1/sessions/${s.sessionId}/tools/${"a".repeat(64)}`,
      { headers: auth },
    );
    expect(missRes.status).toBe(404);
  });
});

describe("session routes: POST /v1/sessions/:id/side", () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await buildHarness();
  });

  afterEach(async () => {
    await harness.manager.closeAll().catch(() => undefined);
    await harness.app.close();
  });

  const update = (seq: number, update: Record<string, unknown>) => ({
    method: "session/update",
    params: { sessionId: "u_src", update },
    recordedAt: seq,
    seq,
  });

  async function seedSource(): Promise<string> {
    const imported = await harness.manager.importBundle({
      version: 1 as const,
      exportedAt: "2026-05-13T00:00:00.000Z",
      exportedFrom: { hydraVersion: "0.1.0", machine: "h" },
      session: {
        sessionId: "hydra_session_src",
        lineageId: "lin_route_side",
        agentId: "claude-code",
        cwd: "/w",
        createdAt: "2026-05-13T00:00:00.000Z",
        updatedAt: "2026-05-13T00:00:00.000Z",
      },
      history: [
        update(1, { sessionUpdate: "prompt_received", messageId: "m_q", prompt: [{ type: "text", text: "hi" }] }),
        update(2, { sessionUpdate: "agent_message_chunk", messageId: "m_a", content: { type: "text", text: "hello" } }),
        update(3, { sessionUpdate: "turn_complete", messageId: "m_a", stopReason: "end_turn" }),
      ],
    });
    return imported.sessionId;
  }

  const post = (id: string, body: unknown): Promise<Response> =>
    fetch(`${harness.baseUrl}/v1/sessions/${id}/side`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  it("forks verbatim and records the side with the end of the copied history", async () => {
    const sourceId = await seedSource();
    const res = await post(sourceId, { selection: { text: "hello", responsePartId: "p1" } });
    expect(res.status).toBe(201);
    const { sessionId, forkedFromSessionId } = (await res.json()) as { sessionId: string; forkedFromSessionId: string };
    expect(forkedFromSessionId).toBe(sourceId);
    const list = (await (await fetch(`${harness.baseUrl}/v1/sessions?includeNonInteractive=1`)).json()) as {
      sessions: Array<{ sessionId: string; side?: unknown }>;
    };
    expect(list.sessions.find((row) => row.sessionId === sessionId)?.side).toEqual({
      selection: { text: "hello", responsePartId: "p1" },
      contextThroughSeq: 3,
    });
    expect(list.sessions.find((row) => row.sessionId === sourceId)?.side).toBeUndefined();
  });

  it("marks a side with no selection too", async () => {
    const sourceId = await seedSource();
    const { sessionId } = (await (await post(sourceId, {})).json()) as { sessionId: string };
    const list = (await (await fetch(`${harness.baseUrl}/v1/sessions?includeNonInteractive=1`)).json()) as {
      sessions: Array<{ sessionId: string; side?: unknown }>;
    };
    expect(list.sessions.find((row) => row.sessionId === sessionId)?.side).toEqual({ contextThroughSeq: 3 });
  });

  it("serves no copied history from the page route", async () => {
    const sourceId = await seedSource();
    const { sessionId } = (await (await post(sourceId, {})).json()) as { sessionId: string };
    const own = await fetch(`${harness.baseUrl}/v1/sessions/${sessionId}/history/page?beforeSeq=100`);
    expect(await own.json()).toEqual({ entries: [], hasMore: false });
    const source = (await (await fetch(`${harness.baseUrl}/v1/sessions/${sourceId}/history/page?beforeSeq=100`)).json()) as {
      entries: unknown[];
    };
    expect(source.entries.length).toBeGreaterThan(0);
  });

  it("rejects an empty selection and an unknown source", async () => {
    const sourceId = await seedSource();
    expect((await post(sourceId, { selection: { text: "" } })).status).toBe(400);
    expect((await post("hydra_session_ghost", {})).status).toBe(404);
  });
});

describe("session routes: POST /v1/sessions/:id/fork", () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await buildHarness();
  });

  afterEach(async () => {
    await harness.manager.closeAll().catch(() => undefined);
    await harness.app.close();
  });

  // Seed a "source" session on disk by importing a bundle that already
  // has at least one completed turn — that's the minimum forkSession
  // needs to compute a default forkAt.
  async function seedSource(): Promise<string> {
    const bundle = {
      version: 1 as const,
      exportedAt: "2026-05-13T00:00:00.000Z",
      exportedFrom: { hydraVersion: "0.1.0", machine: "h" },
      session: {
        sessionId: "hydra_session_src",
        lineageId: "lin_route_fork",
        agentId: "claude-code",
        cwd: "/w",
        createdAt: "2026-05-13T00:00:00.000Z",
        updatedAt: "2026-05-13T00:00:00.000Z",
      },
      history: [
        {
          method: "session/update",
          params: {
            sessionId: "u_src",
            update: {
              sessionUpdate: "turn_complete",
              messageId: "m_only",
              stopReason: "end_turn",
            },
          },
          recordedAt: 1,
        },
      ],
    };
    const imported = await harness.manager.importBundle(bundle);
    return imported.sessionId;
  }

  it("returns 201 with the new session id, breadcrumb, and forkedAt", async () => {
    const sourceId = await seedSource();
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${sourceId}/fork`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "verbatim" }),
      },
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      sessionId: string;
      forkedFromSessionId: string;
      forkedAt: string;
    };
    expect(body.sessionId).toMatch(/^hydra_session_/);
    expect(body.sessionId).not.toBe(sourceId);
    expect(body.forkedFromSessionId).toBe(sourceId);
    expect(body.forkedAt).toBe("m_only");
  });

  it("returns 404 for unknown source session", async () => {
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/hydra_session_ghost/fork`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      },
    );
    expect(res.status).toBe(404);
  });

  it("returns 400 when forkAt is empty string", async () => {
    const sourceId = await seedSource();
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${sourceId}/fork`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ forkAt: "" }),
      },
    );
    expect(res.status).toBe(400);
  });

  it("returns 400 when forkAt messageId does not exist", async () => {
    const sourceId = await seedSource();
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${sourceId}/fork`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ forkAt: "m_missing", mode: "verbatim" }),
      },
    );
    expect(res.status).toBe(400);
  });

  it("returns 400 when agentId is unknown to the registry", async () => {
    const sourceId = await seedSource();
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${sourceId}/fork`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agentId: "no-such-agent" }),
      },
    );
    expect(res.status).toBe(400);
  });

  it("GET /v1/sessions surfaces forkedFromSessionId and forkedFromMessageId on the new fork", async () => {
    const sourceId = await seedSource();
    const forkRes = await fetch(
      `${harness.baseUrl}/v1/sessions/${sourceId}/fork`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "verbatim" }),
      },
    );
    expect(forkRes.status).toBe(201);
    const forkBody = (await forkRes.json()) as { sessionId: string };

    // Forks are created with interactive=false (pristine snapshot), so
    // the default listing hides them. Use includeNonInteractive=1.
    const listRes = await fetch(
      `${harness.baseUrl}/v1/sessions?includeNonInteractive=1`,
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      sessions: Array<{
        sessionId: string;
        forkedFromSessionId?: string;
        forkedFromMessageId?: string;
      }>;
    };
    const fork = listBody.sessions.find((s) => s.sessionId === forkBody.sessionId);
    expect(fork).toBeDefined();
    expect(fork!.forkedFromSessionId).toBe(sourceId);
    expect(fork!.forkedFromMessageId).toBe("m_only");
  });

  it("expands ~ in cwd override", async () => {
    const sourceId = await seedSource();
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${sourceId}/fork`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: "~/forked" }),
      },
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as { sessionId: string };
    // Look up the new record's cwd via GET /v1/sessions and assert it
    // doesn't start with "~". Forks are interactive=false so list with
    // includeNonInteractive=1 to surface them.
    const listRes = await fetch(
      `${harness.baseUrl}/v1/sessions?includeNonInteractive=1`,
    );
    const listBody = (await listRes.json()) as {
      sessions: Array<{ sessionId: string; cwd: string }>;
    };
    const fork = listBody.sessions.find((s) => s.sessionId === body.sessionId);
    expect(fork).toBeDefined();
    expect(fork!.cwd.startsWith("~")).toBe(false);
  });

  it("GET /v1/sessions/:id returns the same shape as the corresponding /v1/sessions row", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });
    const id = session.sessionId;

    const listRes = await fetch(
      `${harness.baseUrl}/v1/sessions?includeNonInteractive=1`,
    );
    const listBody = (await listRes.json()) as {
      sessions: Array<Record<string, unknown>>;
    };
    const listEntry = listBody.sessions.find((s) => s.sessionId === id);
    expect(listEntry).toBeDefined();

    const oneRes = await fetch(`${harness.baseUrl}/v1/sessions/${id}`);
    expect(oneRes.status).toBe(200);
    const oneEntry = (await oneRes.json()) as Record<string, unknown>;

    expect(oneEntry).toEqual(listEntry);
  });

  it("GET /v1/sessions/:id 404s for an unknown session", async () => {
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/hydra-doesnotexist`,
    );
    expect(res.status).toBe(404);
  });
});

describe("POST /v1/sessions extension MCP injection", () => {
  // Mirror the WS session/new behaviour: every extension currently
  // registered with the daemon's ExtensionMcpRegistry must be appended
  // to the new session's mcpServers as an HTTP descriptor pointing at
  // /mcp/<extname>. Without this REST-initiated sessions (Slack
  // `!session`, browser, …) silently lose the planner MCP and the
  // agent can't see `set_plan` / `get_plan` etc.
  let app: FastifyInstance;
  let manager: SessionManager;
  let mocks: MockAgentControls[];
  let baseUrl: string;
  let extensionMcp: ExtensionMcpRegistry;
  let mcpTokenRegistry: McpTokenRegistry;

  beforeEach(async () => {
    mocks = [];
    manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => {
        const m = makeMockAgent({ agentId: "claude-code", cwd: "/w" });
        mocks.push(m);
        const requestMock = m.agent.connection.request as ReturnType<typeof vi.fn>;
        requestMock
          .mockResolvedValueOnce({ protocolVersion: 1 })
          .mockResolvedValueOnce({ sessionId: `u_${mocks.length}` });
        return m.agent;
      },
    );
    extensionMcp = new ExtensionMcpRegistry();
    mcpTokenRegistry = new McpTokenRegistry();
    app = Fastify();
    registerSessionRoutes(
      app,
      manager,
      { agentId: "claude-code", cwd: "/w" },
      {
        extensionMcp,
        mcpTokenRegistry,
        getDaemonOrigin: () => "http://127.0.0.1:9999",
      },
    );
    await app.listen({ host: "127.0.0.1", port: 0 });
    const addr = app.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await manager.closeAll().catch(() => undefined);
    await app.close();
  });

  function findSessionNewCall(mock: MockAgentControls):
    { cwd: unknown; mcpServers: unknown[] } | undefined {
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    const call = requestMock.mock.calls.find((c) => c[0] === "session/new");
    return call?.[1] as { cwd: unknown; mcpServers: unknown[] } | undefined;
  }

  it("appends an HTTP descriptor for each registered extension MCP", async () => {
    const fakeConn = {} as unknown as Parameters<ExtensionMcpRegistry["register"]>[1];
    extensionMcp.register("hydra-acp-planner", fakeConn, undefined, [
      { name: "set_plan", description: "", inputSchema: {} },
    ]);
    extensionMcp.register("hydra-acp-notifier", fakeConn, undefined, [
      { name: "notify", description: "", inputSchema: {} },
    ]);

    const res = await fetch(`${baseUrl}/v1/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: "/w", agentId: "claude-code" }),
    });
    expect(res.status).toBe(201);

    const payload = findSessionNewCall(mocks[0]!);
    expect(payload).toBeDefined();
    const servers = payload!.mcpServers as Array<{
      name: string;
      type: string;
      url: string;
      headers: Array<{ name: string; value: string }>;
    }>;
    const byName = new Map(servers.map((s) => [s.name, s]));
    expect(byName.has("hydra-acp-planner")).toBe(true);
    expect(byName.has("hydra-acp-notifier")).toBe(true);
    const planner = byName.get("hydra-acp-planner")!;
    expect(planner.type).toBe("http");
    expect(planner.url).toBe("http://127.0.0.1:9999/mcp/hydra-acp-planner");
    expect(planner.headers[0]!.name).toBe("Authorization");
    expect(planner.headers[0]!.value).toMatch(/^Bearer [0-9a-f]{64}$/);
    // Same bearer token across all extensions in one session (one
    // reservation, many descriptors).
    expect(byName.get("hydra-acp-notifier")!.headers[0]!.value).toBe(
      planner.headers[0]!.value,
    );
  });

  it("preserves caller-supplied mcpServers and appends extension descriptors after them", async () => {
    const fakeConn = {} as unknown as Parameters<ExtensionMcpRegistry["register"]>[1];
    extensionMcp.register("hydra-acp-planner", fakeConn, undefined, []);

    const callerDescriptor = { name: "caller-mcp", type: "stdio", command: "x" };
    const res = await fetch(`${baseUrl}/v1/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cwd: "/w",
        agentId: "claude-code",
        mcpServers: [callerDescriptor],
      }),
    });
    expect(res.status).toBe(201);

    const payload = findSessionNewCall(mocks[0]!);
    const servers = payload!.mcpServers as unknown[];
    expect(servers[0]).toEqual(callerDescriptor);
    expect(servers).toHaveLength(2);
    expect((servers[1] as { name: string }).name).toBe("hydra-acp-planner");
  });

  it("passes through the caller's mcpServers unchanged when no extensions are registered", async () => {
    const callerDescriptor = { name: "caller-only", type: "stdio", command: "x" };
    const res = await fetch(`${baseUrl}/v1/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cwd: "/w",
        agentId: "claude-code",
        mcpServers: [callerDescriptor],
      }),
    });
    expect(res.status).toBe(201);

    const payload = findSessionNewCall(mocks[0]!);
    expect(payload!.mcpServers).toEqual([callerDescriptor]);
  });
});

describe("POST /v1/sessions honors a directory `.hydra-acp.json`", () => {
  // Encodes the bug report: a session created via a cwd-bearing REST call
  // (Slack `!session`) with no explicit agentId used to always land on the
  // daemon's global config.defaultAgent, silently ignoring a
  // `.hydra-acp.json` between that cwd and $HOME.
  let app: FastifyInstance;
  let manager: SessionManager;
  let mocks: MockAgentControls[];
  let baseUrl: string;
  let dir: string;

  beforeEach(async () => {
    dir = await fsPromises.mkdtemp(
      path.join(os.tmpdir(), "hydra-sessions-dirconfig-"),
    );
    await fsPromises.writeFile(
      path.join(dir, ".hydra-acp.json"),
      JSON.stringify({ defaultAgent: "claude-personal" }),
      "utf8",
    );
    mocks = [];
    manager = new TrackedSessionManager(
      fakeRegistry([
        fakeRegistryAgent("claude-code"),
        fakeRegistryAgent("claude-personal"),
      ]),
      () => {
        const m = makeMockAgent({ agentId: "claude-personal", cwd: dir });
        mocks.push(m);
        const requestMock = m.agent.connection.request as ReturnType<typeof vi.fn>;
        requestMock
          .mockResolvedValueOnce({ protocolVersion: 1 })
          .mockResolvedValueOnce({ sessionId: `u_${mocks.length}` });
        return m.agent;
      },
    );
    app = Fastify();
    registerSessionRoutes(app, manager, { agentId: "claude-code", cwd: "/w" });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const addr = app.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await manager.closeAll().catch(() => undefined);
    await app.close();
    await fsPromises.rm(dir, { recursive: true, force: true });
  });

  it("uses the directory's defaultAgent when the request omits agentId", async () => {
    const res = await fetch(`${baseUrl}/v1/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: dir }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { agentId: string };
    expect(body.agentId).toBe("claude-personal");
  });

  it("still prefers an explicit agentId over the directory default", async () => {
    const res = await fetch(`${baseUrl}/v1/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: dir, agentId: "claude-code" }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { agentId: string };
    expect(body.agentId).toBe("claude-code");
  });
});

describe("session routes: compaction endpoints", () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await buildHarness();
  });

  afterEach(async () => {
    await harness.manager.closeAll().catch(() => undefined);
    await harness.app.close();
  });

  it("POST /v1/sessions/:id/compact returns 202 with { scheduled: true } for a warm session", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/compact`,
      { method: "POST" },
    );
    expect(res.status).toBe(202);
    const body = (await res.json()) as { scheduled: boolean };
    expect(body.scheduled).toBe(true);
  });

  it("POST /v1/sessions/:id/compact returns 404 for an unknown session", async () => {
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/hydra_session_ghost/compact`,
      { method: "POST" },
    );
    expect(res.status).toBe(404);
  });

  it("POST /v1/sessions/:id/compact schedules compaction via coordinator for a cold session", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });
    const id = session.sessionId;
    await session.close({ deleteRecord: false });
    expect(harness.manager.get(id)).toBeUndefined();

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${id}/compact`,
      { method: "POST" },
    );
    expect(res.status).toBe(202);
    const body = (await res.json()) as { scheduled: boolean };
    expect(body.scheduled).toBe(true);
  });

  it("GET /v1/sessions/:id/compact returns current state shape", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/compact/status`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      summarizedThroughEntry?: number;
      inFlight: boolean;
    };
    // A fresh session has never been compacted, so summarizedThroughEntry
    // is undefined and omitted from the JSON response.
    expect(body).toHaveProperty("inFlight");
    expect(typeof body.inFlight).toBe("boolean");
  });

  it("GET /v1/sessions/:id/compact returns summarizedThroughEntry from a warm session", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });
    // New sessions have no summary yet, so summarizedThroughEntry should be undefined.
    session.summarizedThroughEntry = 42;

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/compact/status`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { summarizedThroughEntry?: number };
    expect(body.summarizedThroughEntry).toBe(42);
  });

  it("GET /v1/sessions/:id/compact returns 404 for an unknown session", async () => {
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/hydra_session_ghost/compact`,
    );
    expect(res.status).toBe(404);
  });

  it("GET /v1/sessions/:id/compact returns summarizedThroughEntry for a cold session", async () => {
    // Import a bundle that already has summarizedThroughEntry set,
    // then verify the GET endpoint reads it from disk.
    const bundle = {
      version: 1 as const,
      exportedAt: "2026-05-13T00:00:00.000Z",
      exportedFrom: { hydraVersion: "0.1.0", machine: "h" },
      session: {
        sessionId: "hydra_session_cold",
        lineageId: "lin_cold_get",
        agentId: "claude-code",
        cwd: "/w",
        createdAt: "2026-05-13T00:00:00.000Z",
        updatedAt: "2026-05-13T00:00:00.000Z",
        summarizedThroughEntry: 7,
      },
      history: [
        {
          method: "session/update",
          params: {
            sessionId: "u_cold",
            update: {
              sessionUpdate: "turn_complete",
              messageId: "m_cold",
              stopReason: "end_turn",
            },
          },
          recordedAt: 1,
        },
      ],
    };
    const imported = await harness.manager.importBundle(bundle);

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${imported.sessionId}/compact/status`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { summarizedThroughEntry?: number };
    expect(body.summarizedThroughEntry).toBe(7);
  });

  it("GET /v1/sessions/:id/compact includes compactionState when present", async () => {
    // Import a cold session, then inject compactionState directly via
    // the manager's private store so we can test the GET endpoint reads it.
    const bundle = {
      version: 1 as const,
      exportedAt: "2026-05-14T00:00:00.000Z",
      exportedFrom: { hydraVersion: "0.1.0", machine: "h" },
      session: {
        sessionId: "hydra_session_cs_route",
        lineageId: "lin_cs_route",
        agentId: "claude-code",
        cwd: "/w",
        createdAt: "2026-05-14T00:00:00.000Z",
        updatedAt: "2026-05-14T00:00:00.000Z",
        summarizedThroughEntry: 12,
      },
      history: [] as Array<{
        method: string;
        params: Record<string, unknown>;
        recordedAt: number;
      }>,
    };
    const imported = await harness.manager.importBundle(bundle);
    // Inject compactionState by writing directly through the manager's store.
    const store = (harness.manager as unknown as { store: SessionStore }).store;
    const existing = await store.read(imported.sessionId);
    await store.write({
      ...existing!,
      compactionState: {
        status: "running",
        requestedAt: Date.now(),
        iter: 2,
        attempts: 0,
      },
    });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${imported.sessionId}/compact/status`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      summarizedThroughEntry?: number;
      inFlight: boolean;
      compactionState?: { status: string; iter?: number };
    };
    expect(body.summarizedThroughEntry).toBe(12);
    expect(body.compactionState).toBeDefined();
    expect(body.compactionState?.status).toBe("running");
    expect(body.compactionState?.iter).toBe(2);
  });

  it("GET /v1/sessions/:id/compact includes pendingAgentSwap when a /hydra agent swap is in flight", async () => {
    // Same injection pattern as compactionState above — reattach-time
    // reconciliation (app.ts) reads this field to seed the "switching
    // to X..." indicator for a client that missed the live broadcast.
    const bundle = {
      version: 1 as const,
      exportedAt: "2026-08-21T00:00:00.000Z",
      exportedFrom: { hydraVersion: "0.1.0", machine: "h" },
      session: {
        sessionId: "hydra_session_swap_route",
        lineageId: "lin_swap_route",
        agentId: "claude-code",
        cwd: "/w",
        createdAt: "2026-08-21T00:00:00.000Z",
        updatedAt: "2026-08-21T00:00:00.000Z",
      },
      history: [] as Array<{
        method: string;
        params: Record<string, unknown>;
        recordedAt: number;
      }>,
    };
    const imported = await harness.manager.importBundle(bundle);
    const store = (harness.manager as unknown as { store: SessionStore }).store;
    const existing = await store.read(imported.sessionId);
    await store.write({
      ...existing!,
      pendingAgentSwap: "new-agent",
    });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${imported.sessionId}/compact/status`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { pendingAgentSwap?: string };
    expect(body.pendingAgentSwap).toBe("new-agent");
  });

  it("GET /v1/sessions/:id/compact omits pendingAgentSwap when no swap is pending", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/compact/status`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { pendingAgentSwap?: string };
    expect(body.pendingAgentSwap).toBeUndefined();
  });
});

describe("session routes: compact/status token accounting", () => {
  const compaction = {
    tailK: 20,
    maxIterations: 3,
    contextFraction: 0.5,
    hardCeilingFraction: 0.85,
    absoluteFallback: 200_000,
    idleBeforePromptMs: 300_000,
    modelContextWindows: {},
  } as SessionRouteDefaults["compaction"];

  let harness: Harness;

  afterEach(async () => {
    await harness.manager.closeAll().catch(() => undefined);
    await harness.app.close();
  });

  // 400 chars of text per entry, so estimateTokens gives a round 100
  // tokens each and the expected total is checkable by hand.
  function chunkEntry(i: number) {
    return {
      method: "session/update",
      params: {
        sessionId: "u_cap",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "x".repeat(400) },
        },
      },
      recordedAt: 1_000 + i,
    };
  }

  it("counts history above a watermark that sits past the store's entry cap", async () => {
    // The regression: summarizedThroughEntry is an absolute index, but
    // the route used to read history through the store's default entry
    // cap, which tail-slices. With a watermark past the cap the slice
    // came out empty and the endpoint reported 0 tokens for a session
    // with 10 unsummarized entries in it.
    harness = await buildHarness({ sessionHistoryMaxEntries: 10, compaction });
    const imported = await harness.manager.importBundle({
      version: 1 as const,
      exportedAt: "2026-08-19T00:00:00.000Z",
      exportedFrom: { hydraVersion: "0.1.0", machine: "h" },
      session: {
        sessionId: "hydra_session_cap",
        lineageId: "lin_cap",
        agentId: "claude-code",
        cwd: "/w",
        createdAt: "2026-08-19T00:00:00.000Z",
        updatedAt: "2026-08-19T00:00:00.000Z",
        summarizedThroughEntry: 20,
      },
      history: Array.from({ length: 30 }, (_, i) => chunkEntry(i)),
    });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${imported.sessionId}/compact/status`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { approxTokens?: number };
    // Entries 20..29: 10 * 400 chars / 4.
    expect(body.approxTokens).toBe(1000);
  });

  it("counts the whole file when the watermark is ahead of it", async () => {
    // History spills its head to archives without rebasing the
    // watermark, so a watermark past the end means "stale watermark",
    // not "nothing left to summarize": the same reading the synopsis
    // coordinator takes when it re-baselines.
    harness = await buildHarness({ compaction });
    const imported = await harness.manager.importBundle({
      version: 1 as const,
      exportedAt: "2026-08-19T00:00:00.000Z",
      exportedFrom: { hydraVersion: "0.1.0", machine: "h" },
      session: {
        sessionId: "hydra_session_stale_wm",
        lineageId: "lin_stale_wm",
        agentId: "claude-code",
        cwd: "/w",
        createdAt: "2026-08-19T00:00:00.000Z",
        updatedAt: "2026-08-19T00:00:00.000Z",
        summarizedThroughEntry: 500,
      },
      history: Array.from({ length: 4 }, (_, i) => chunkEntry(i)),
    });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${imported.sessionId}/compact/status`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { approxTokens?: number };
    expect(body.approxTokens).toBe(400);
  });

  it("echoes the agent-reported usage the decision was made on", async () => {
    harness = await buildHarness({ compaction });
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });
    harness.mocks[0]!.triggerNotification("session/update", {
      sessionId: "u_1",
      update: { sessionUpdate: "usage_update", used: 513_500, size: 1_000_000 },
    });
    await new Promise((r) => setImmediate(r));

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/compact/status`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      currentUsage?: { used: number; size: number };
    };
    expect(body.currentUsage).toEqual({ used: 513_500, size: 1_000_000 });
  });

  it("omits currentUsage when the agent has reported none", async () => {
    harness = await buildHarness({ compaction });
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/compact/status`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { currentUsage?: unknown };
    expect(body.currentUsage).toBeUndefined();
  });
});

describe("GET /v1/sessions/:id/events", () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await buildHarness();
  });

  afterEach(async () => {
    await harness.manager.closeAll().catch(() => undefined);
    await harness.app.close();
  });

  it("returns ndjson when kinds=usage_update for a session with recorded usage_updates", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });

    const store = (harness.manager as unknown as { histories: { append: (s: string, e: { method: string; params: Record<string, unknown>; recordedAt: number }) => Promise<void> } }).histories;
    await store.append(session.sessionId, {
      method: "session/update",
      params: { sessionId: "u_1", update: { sessionUpdate: "usage_update", cumulativeCost: 0.01, totalTokens: 100 } },
      recordedAt: 1_000_000_000_000,
    });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/events?kinds=usage_update`,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/x-ndjson");
    const text = await res.text();
    const lines = text.split("\n").filter((l) => l.length > 0);
    expect(lines.length).toBeGreaterThanOrEqual(1);
    const row = JSON.parse(lines[0]!) as { ts: string; kind: string; update: Record<string, unknown> };
    expect(row.kind).toBe("usage_update");
    expect(row.update.cumulativeCost).toBe(0.01);
    expect(row.update.totalTokens).toBe(100);
  });

  it("since filter cuts older rows", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });

    const store = (harness.manager as unknown as { histories: { append: (s: string, e: { method: string; params: Record<string, unknown>; recordedAt: number }) => Promise<void> } }).histories;
    await store.append(session.sessionId, {
      method: "session/update",
      params: { sessionId: "u_1", update: { sessionUpdate: "usage_update", cumulativeCost: 0.01, totalTokens: 100 } },
      recordedAt: 1_000_000_000_000,
    });
    await store.append(session.sessionId, {
      method: "session/update",
      params: { sessionId: "u_2", update: { sessionUpdate: "usage_update", cumulativeCost: 0.02, totalTokens: 200 } },
      recordedAt: 2_000_000_000_000,
    });

    const since = new Date(1_500_000_000_000).toISOString();
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/events?kinds=usage_update&since=${since}`,
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    const lines = text.split("\n").filter((l) => l.length > 0);
    expect(lines.length).toBe(1);
    const row = JSON.parse(lines[0]!) as { kind: string; update: Record<string, unknown> };
    expect(row.kind).toBe("usage_update");
    expect(row.update.cumulativeCost).toBe(0.02);
  });

  it("requesting multiple kinds returns rows of each", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });

    const store = (harness.manager as unknown as { histories: { append: (s: string, e: { method: string; params: Record<string, unknown>; recordedAt: number }) => Promise<void> } }).histories;
    await store.append(session.sessionId, {
      method: "session/update",
      params: { sessionId: "u_1", update: { sessionUpdate: "usage_update", cumulativeCost: 0.01, totalTokens: 100 } },
      recordedAt: 1_000_000_000_000,
    });
    await store.append(session.sessionId, {
      method: "session/update",
      params: { sessionId: "u_2", update: { sessionUpdate: "tool_call", messageId: "msg_tool" } },
      recordedAt: 1_500_000_000_000,
    });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/events?kinds=usage_update,tool_call`,
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    const lines = text.split("\n").filter((l) => l.length > 0);
    expect(lines.length).toBe(2);
    const kinds = lines.map((l: string) => JSON.parse(l).kind);
    expect(kinds).toContain("usage_update");
    expect(kinds).toContain("tool_call");
  });

  it("requesting a disallowed kind returns 400 with a useful message", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/events?kinds=agent_message_chunk`,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("not queryable");
    expect(body.error).toContain("agent_message_chunk");
  });

  it("missing kinds param returns 400", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/events`,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("kinds parameter is required");
  });

  it("unknown sessionId returns 404", async () => {
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/hydra_session_ghost/events?kinds=usage_update`,
    );
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("session not found");
  });

  it("session with no recorded events returns an empty 200 body", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/events?kinds=usage_update`,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/x-ndjson");
    const text = await res.text();
    expect(text.trim()).toBe("");
  });

  it("messageId is included when present, omitted when absent", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });

    const store = (harness.manager as unknown as { histories: { append: (s: string, e: { method: string; params: Record<string, unknown>; recordedAt: number }) => Promise<void> } }).histories;
    await store.append(session.sessionId, {
      method: "session/update",
      params: { sessionId: "u_1", update: { sessionUpdate: "tool_call", messageId: "msg_id_123" } },
      recordedAt: 1_000_000_000_000,
    });
    await store.append(session.sessionId, {
      method: "session/update",
      params: { sessionId: "u_2", update: { sessionUpdate: "turn_complete", stopReason: "end_turn" } },
      recordedAt: 1_500_000_000_000,
    });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/events?kinds=tool_call,turn_complete`,
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    const lines = text.split("\n").filter((l) => l.length > 0);
    expect(lines.length).toBe(2);

    const toolRow = JSON.parse(lines[0]!) as { messageId?: string; kind: string };
    expect(toolRow.kind).toBe("tool_call");
    expect(toolRow.messageId).toBe("msg_id_123");

    const turnRow = JSON.parse(lines[1]!) as { messageId?: string; kind: string };
    expect(turnRow.kind).toBe("turn_complete");
    expect(turnRow.messageId).toBeUndefined();
  });

  it("malformed JSONL lines are skipped without error", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });

    const store = (harness.manager as unknown as { histories: { append: (s: string, e: { method: string; params: Record<string, unknown>; recordedAt: number }) => Promise<void> } }).histories;
    await store.append(session.sessionId, {
      method: "session/update",
      params: { sessionId: "u_1", update: { sessionUpdate: "usage_update", cumulativeCost: 0.01, totalTokens: 100 } },
      recordedAt: 1_000_000_000_000,
    });

    const { paths } = await import("../../core/paths.js");
    const historyPath = paths.historyFile(session.sessionId);
    await fsPromises.appendFile(historyPath, "this is not json\n");
    await fsPromises.appendFile(historyPath, "\n");

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/events?kinds=usage_update`,
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    const lines = text.split("\n").filter((l) => l.length > 0);
    expect(lines.length).toBe(1);
  });

  it("empty kinds param returns 400", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/events?kinds=`,
    );
    expect(res.status).toBe(400);
  });

  it("invalid since returns 400", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/events?kinds=usage_update&since=not-a-date`,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("not a valid ISO-8601 timestamp");
  });
});

describe("GET /v1/sessions/events (cross-session k-way merge)", () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await buildHarness();
  });

  afterEach(async () => {
    await harness.manager.closeAll().catch(() => undefined);
    await harness.app.close();
  });

  function appendEvent(manager: SessionManager, sessionId: string, event: { method: string; params: Record<string, unknown>; recordedAt: number }): Promise<void> {
    const store = (manager as unknown as { histories: { append: (s: string, e: { method: string; params: Record<string, unknown>; recordedAt: number }) => Promise<void> } }).histories;
    return store.append(sessionId, event);
  }

  function setHistoryMtime(sessionId: string, date: Date): Promise<void> {
    return fsPromises.utimes(
      paths.historyFile(sessionId),
      date,
      date,
    );
  }

  it("interleaves events from two sessions sorted by ts ascending", async () => {
    const a = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    const b = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });

    // Session A events at t=100, t=300
    await appendEvent(harness.manager, a.sessionId, {
      method: "session/update",
      params: { sessionId: "u_a1", update: { sessionUpdate: "usage_update", cumulativeCost: 0.01 } },
      recordedAt: 100_000,
    });
    await appendEvent(harness.manager, a.sessionId, {
      method: "session/update",
      params: { sessionId: "u_a2", update: { sessionUpdate: "usage_update", cumulativeCost: 0.03 } },
      recordedAt: 300_000,
    });

    // Session B events at t=50, t=200
    await appendEvent(harness.manager, b.sessionId, {
      method: "session/update",
      params: { sessionId: "u_b1", update: { sessionUpdate: "usage_update", cumulativeCost: 0.02 } },
      recordedAt: 50_000,
    });
    await appendEvent(harness.manager, b.sessionId, {
      method: "session/update",
      params: { sessionId: "u_b2", update: { sessionUpdate: "usage_update", cumulativeCost: 0.04 } },
      recordedAt: 200_000,
    });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/events?kinds=usage_update`,
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    const lines = text.split("\n").filter((l) => l.length > 0);
    expect(lines.length).toBe(4);

    // Verify interleaved order: 50k (B), 100k (A), 200k (B), 300k (A)
    const rows = lines.map((l: string) => JSON.parse(l) as { sessionId: string; update: { cumulativeCost: number } });
    expect(rows[0]!.sessionId).toBe(b.sessionId);
    expect(rows[1]!.sessionId).toBe(a.sessionId);
    expect(rows[2]!.sessionId).toBe(b.sessionId);
    expect(rows[3]!.sessionId).toBe(a.sessionId);

    // Timestamps are ascending (50k, 100k, 200k, 300k) so costs follow:
    // B@50k=0.02, A@100k=0.01, B@200k=0.04, A@300k=0.03
    expect(rows.map((r) => r.update.cumulativeCost)).toEqual([0.02, 0.01, 0.04, 0.03]);
  });

  it("since pre-filter drops sessions whose updatedAt < since", async () => {
    const a = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    const b = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    const c = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });

    // Add events to all three sessions (creates history.jsonl files).
    await appendEvent(harness.manager, a.sessionId, {
      method: "session/update",
      params: { sessionId: "u_a1", update: { sessionUpdate: "usage_update", cumulativeCost: 0.01 } },
      recordedAt: 1_000_000_000_000,
    });
    await appendEvent(harness.manager, b.sessionId, {
      method: "session/update",
      params: { sessionId: "u_b1", update: { sessionUpdate: "usage_update", cumulativeCost: 0.02 } },
      recordedAt: 2_000_000_000_000,
    });
    await appendEvent(harness.manager, c.sessionId, {
      method: "session/update",
      params: { sessionId: "u_c1", update: { sessionUpdate: "usage_update", cumulativeCost: 0.03 } },
      recordedAt: 3_000_000_000_000,
    });

    // Set history.jsonl mtime on sessions A and B to an old date so
    // manager.list() computes their updatedAt from that mtime (historyStatus
    // returns mtime which list uses as the updatedAt fallback). Session C
    // keeps its fresh mtime.
    const oldTime = new Date("2025-01-01T00:00:00.000Z");
    await setHistoryMtime(a.sessionId, oldTime);
    await setHistoryMtime(b.sessionId, oldTime);

    const sinceBoundary = new Date("2026-01-01T00:00:00.000Z").toISOString();
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/events?kinds=usage_update&since=${encodeURIComponent(sinceBoundary)}`,
    );
    expect(res.status).toBe(200);

    const text = await res.text();
    const lines = text.split("\n").filter((l) => l.length > 0);
    expect(lines.length).toBe(1);
    const row = JSON.parse(lines[0]!) as { sessionId: string; update: { cumulativeCost: number } };
    expect(row.sessionId).toBe(c.sessionId);
    expect(row.update.cumulativeCost).toBe(0.03);

    // Only session C's events appear because sessions A and B were
    // pre-filtered out by their updatedAt timestamps — their history.jsonl
    // files are never opened, saving I/O for stale sessions.
  });

  it("includes spilled archives (plain and .gz) ahead of the live history", async () => {
    const a = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    const row = (cost: number, at: number): string =>
      JSON.stringify({
        method: "session/update",
        params: { sessionId: "u", update: { sessionUpdate: "usage_update", cost: { amount: cost, currency: "USD" } } },
        recordedAt: at,
      }) + "\n";
    const dir = paths.sessionDir(a.sessionId);
    const now = Date.now();
    await fsPromises.writeFile(path.join(dir, "history.jsonl.1.gz"), zlib.gzipSync(row(1, now - 3000)));
    await fsPromises.writeFile(path.join(dir, "history.jsonl.2"), row(2, now - 2000));
    await appendEvent(harness.manager, a.sessionId, {
      method: "session/update",
      params: { sessionId: "u", update: { sessionUpdate: "usage_update", cost: { amount: 3, currency: "USD" } } },
      recordedAt: now - 1000,
    });

    const res = await fetch(`${harness.baseUrl}/v1/sessions/events?kinds=usage_update`);
    const costs = (await res.text())
      .split("\n")
      .filter((l) => l.length > 0)
      .map((l) => (JSON.parse(l) as { update: { cost: { amount: number } } }).update.cost.amount);
    expect(costs).toEqual([1, 2, 3]);
  });

  it("skips archives last written before since", async () => {
    const a = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    const dir = paths.sessionDir(a.sessionId);
    const old = path.join(dir, "history.jsonl.1");
    await fsPromises.writeFile(
      old,
      JSON.stringify({
        method: "session/update",
        params: { sessionId: "u", update: { sessionUpdate: "usage_update", cost: { amount: 9, currency: "USD" } } },
        recordedAt: Date.now() - 10_000,
      }) + "\n",
    );
    const past = new Date(Date.now() - 3_600_000);
    await fsPromises.utimes(old, past, past);
    await appendEvent(harness.manager, a.sessionId, {
      method: "session/update",
      params: { sessionId: "u", update: { sessionUpdate: "usage_update", cost: { amount: 4, currency: "USD" } } },
      recordedAt: Date.now(),
    });

    const since = new Date(Date.now() - 60_000).toISOString();
    const res = await fetch(`${harness.baseUrl}/v1/sessions/events?kinds=usage_update&since=${encodeURIComponent(since)}`);
    const lines = (await res.text()).split("\n").filter((l) => l.length > 0);
    expect(lines).toHaveLength(1);
    expect((JSON.parse(lines[0]!) as { update: { cost: { amount: number } } }).update.cost.amount).toBe(4);
  });

  it("missing kinds param returns 400", async () => {
    const session = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });

    const res = await fetch(`${harness.baseUrl}/v1/sessions/events`);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("kinds parameter is required");
  });

  it("disallowed kind returns 400", async () => {
    const session = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/events?kinds=agent_message_chunk`,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("not queryable");
    expect(body.error).toContain("agent_message_chunk");
  });

  it("empty result when no sessions match returns empty 200 body", async () => {
    const session = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });

    // Append an event so history.jsonl exists, then set its mtime to old.
    await appendEvent(harness.manager, session.sessionId, {
      method: "session/update",
      params: { sessionId: "u_1", update: { sessionUpdate: "usage_update", cumulativeCost: 0.01 } },
      recordedAt: 1_000_000_000_000,
    });
    const oldTime = new Date("2025-01-01T00:00:00.000Z");
    await setHistoryMtime(session.sessionId, oldTime);

    const sinceBoundary = new Date("2026-01-01T00:00:00.000Z").toISOString();
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/events?kinds=usage_update&since=${encodeURIComponent(sinceBoundary)}`,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/x-ndjson");
    const text = await res.text();
    expect(text.trim()).toBe("");
  });

  it("session with no matching events is skipped during merge", async () => {
    // Create a session with only non-matching event kinds.
    const a = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    const b = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });

    await appendEvent(harness.manager, a.sessionId, {
      method: "session/update",
      params: { sessionId: "u_a1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } } },
      recordedAt: 100_000,
    });
    await appendEvent(harness.manager, b.sessionId, {
      method: "session/update",
      params: { sessionId: "u_b1", update: { sessionUpdate: "usage_update", cumulativeCost: 0.01 } },
      recordedAt: 200_000,
    });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/events?kinds=usage_update`,
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    const lines = text.split("\n").filter((l) => l.length > 0);
    expect(lines.length).toBe(1);
    const row = JSON.parse(lines[0]!) as { sessionId: string };
    expect(row.sessionId).toBe(b.sessionId);
  });

  it("each emitted row includes sessionId", async () => {
    const a = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });

    await appendEvent(harness.manager, a.sessionId, {
      method: "session/update",
      params: { sessionId: "u_a1", update: { sessionUpdate: "tool_call", messageId: "msg_abc" } },
      recordedAt: 100_000,
    });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/events?kinds=tool_call`,
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    const lines = text.split("\n").filter((l) => l.length > 0);
    expect(lines.length).toBe(1);
    const row = JSON.parse(lines[0]!) as { sessionId: string; kind: string; ts: string; messageId?: string };
    expect(row.sessionId).toBe(a.sessionId);
    expect(row.kind).toBe("tool_call");
    expect(typeof row.ts).toBe("string");
    expect(row.messageId).toBe("msg_abc");
  });

  it("since filter on events cuts older rows within surviving sessions", async () => {
    const a = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });

    await appendEvent(harness.manager, a.sessionId, {
      method: "session/update",
      params: { sessionId: "u_a1", update: { sessionUpdate: "usage_update", cumulativeCost: 0.01 } },
      recordedAt: 1_000_000_000_000,
    });
    await appendEvent(harness.manager, a.sessionId, {
      method: "session/update",
      params: { sessionId: "u_a2", update: { sessionUpdate: "usage_update", cumulativeCost: 0.02 } },
      recordedAt: 2_000_000_000_000,
    });

    const since = new Date(1_500_000_000_000).toISOString();
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/events?kinds=usage_update&since=${encodeURIComponent(since)}`,
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    const lines = text.split("\n").filter((l) => l.length > 0);
    expect(lines.length).toBe(1);
    const row = JSON.parse(lines[0]!) as { update: { cumulativeCost: number } };
    expect(row.update.cumulativeCost).toBe(0.02);
  });

  it("invalid since returns 400", async () => {
    const session = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/events?kinds=usage_update&since=not-a-date`,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("not a valid ISO-8601 timestamp");
  });

  it("empty kinds param returns 400", async () => {
    const session = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });

    const res = await fetch(`${harness.baseUrl}/v1/sessions/events?kinds=`);
    expect(res.status).toBe(400);
  });

  it("multiple kinds returns rows of each kind with correct sessionId", async () => {
    const a = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    const b = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });

    await appendEvent(harness.manager, a.sessionId, {
      method: "session/update",
      params: { sessionId: "u_a1", update: { sessionUpdate: "usage_update", cumulativeCost: 0.01 } },
      recordedAt: 100_000,
    });
    await appendEvent(harness.manager, b.sessionId, {
      method: "session/update",
      params: { sessionId: "u_b1", update: { sessionUpdate: "tool_call", messageId: "tc1" } },
      recordedAt: 50_000,
    });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/events?kinds=usage_update,tool_call`,
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    const lines = text.split("\n").filter((l) => l.length > 0);
    expect(lines.length).toBe(2);

    const rows = lines.map((l: string) => JSON.parse(l) as { kind: string; sessionId: string });
    // t=50k (B, tool_call), t=100k (A, usage_update)
    expect(rows[0]!.kind).toBe("tool_call");
    expect(rows[0]!.sessionId).toBe(b.sessionId);
    expect(rows[1]!.kind).toBe("usage_update");
    expect(rows[1]!.sessionId).toBe(a.sessionId);
  });

  it("emits every matching event from each session (regression: k-way merge truncation)", async () => {
    // Regression for a bug where the cross-session merge emitted at most
    // the first matching event per session because initIterator did
    // `for await ... break`, which closes the readline and prevents
    // advanceIterator from reading further lines.
    const a = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    const b = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });

    const N = 25;
    for (let i = 0; i < N; i++) {
      await appendEvent(harness.manager, a.sessionId, {
        method: "session/update",
        params: { sessionId: `u_a${i}`, update: { sessionUpdate: "usage_update", cumulativeCost: 0.01 * (i + 1) } },
        recordedAt: 100_000 + i * 2,
      });
      await appendEvent(harness.manager, b.sessionId, {
        method: "session/update",
        params: { sessionId: `u_b${i}`, update: { sessionUpdate: "usage_update", cumulativeCost: 0.02 * (i + 1) } },
        recordedAt: 100_001 + i * 2,
      });
    }

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/events?kinds=usage_update`,
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    const lines = text.split("\n").filter((l) => l.length > 0);
    expect(lines.length).toBe(N * 2);

    const rows = lines.map((l: string) => JSON.parse(l) as { sessionId: string; ts: string });
    const aCount = rows.filter((r) => r.sessionId === a.sessionId).length;
    const bCount = rows.filter((r) => r.sessionId === b.sessionId).length;
    expect(aCount).toBe(N);
    expect(bCount).toBe(N);

    for (let i = 1; i < rows.length; i++) {
      expect(new Date(rows[i]!.ts).getTime()).toBeGreaterThanOrEqual(
        new Date(rows[i - 1]!.ts).getTime(),
      );
    }
  });
});

describe("POST /v1/sessions/:id/prompt/:messageId/notify", () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await buildHarness();
  });

  afterEach(async () => {
    await harness.manager.closeAll().catch(() => undefined);
    await harness.app.close();
  });

  function completeTurn(
    session: Awaited<ReturnType<typeof harness.manager.create>>,
    messageId: string,
    stopReason: string,
  ): void {
    (session as unknown as {
      broadcastTurnComplete(
        originatorClientId: string,
        response: unknown,
        promptMessageId?: string,
      ): void;
    }).broadcastTurnComplete("some_client", { stopReason }, messageId);
  }

  it("returns 400 when a required field is missing", async () => {
    const session = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/prompt/m_1/notify`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      },
    );
    expect(res.status).toBe(400);
  });

  it("returns 400 for a malformed callbackUrl", async () => {
    const session = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/prompt/m_1/notify`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          callbackUrl: "not-a-url",
          secret: "s3cr3t",
        }),
      },
    );
    expect(res.status).toBe(400);
  });

  it("returns 404 for an unknown session", async () => {
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/hydra_session_nope/prompt/m_1/notify`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          callbackUrl: "https://example.invalid/callback",
          secret: "s3cr3t",
        }),
      },
    );
    expect(res.status).toBe(404);
  });

  it("returns 202 registered for a fresh registration", async () => {
    const session = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/prompt/m_1/notify`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          callbackUrl: "https://example.invalid/callback",
          secret: "s3cr3t",
        }),
      },
    );
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ status: "registered" });
  });

  it("returns 200 already_terminal when the turn already completed", async () => {
    const session = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    completeTurn(session, "m_1", "end_turn");

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/prompt/m_1/notify`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          callbackUrl: "https://example.invalid/callback",
          secret: "s3cr3t",
        }),
      },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "already_terminal", stopReason: "end_turn" });
  });
});

describe("GET /v1/sessions/:id/attention", () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await buildHarness();
  });

  afterEach(async () => {
    await harness.manager.closeAll().catch(() => undefined);
    await harness.app.close();
  });

  function setFlag(session: Awaited<ReturnType<typeof harness.manager.create>>, source: string, reason: string, payload: unknown): void {
    (session as any).setAttentionFlag(source, reason, payload);
  }

  it("returns flags for a warm session that has attention flags", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });
    await setFlag(session, "daemon", "permission_request", { tool: "Edit" });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/attention`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { flags: Array<{ source: string; reason: string; raisedAt: number; payload: unknown }> };
    expect(body.flags).toHaveLength(1);
    expect(body.flags[0]!.source).toBe("daemon");
    expect(body.flags[0]!.reason).toBe("permission_request");
    expect(typeof body.flags[0]!.raisedAt).toBe("number");
    expect(body.flags[0]!.payload).toEqual({ tool: "Edit" });
  });

  it("returns 404 for an unknown session", async () => {
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/hydra_session_nope/attention`,
    );
    expect(res.status).toBe(404);
  });

  it("returns empty array when a warm session has no flags", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/attention`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { flags: unknown[] };
    expect(body.flags).toEqual([]);
  });

  it("returns empty array for a cold session with no flags", async () => {
    const session = await harness.manager.create({
      cwd: "/w",
      agentId: "claude-code",
    });
    const id = session.sessionId;
    await session.close({ deleteRecord: false });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${id}/attention`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { flags: unknown[] };
    expect(body.flags).toEqual([]);
  });

  it("returns 404 for a completely unknown session id", async () => {
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/hydra_nonexistent_session/attention`,
    );
    expect(res.status).toBe(404);
  });
});

describe("GET /v1/sessions/attention?source=", () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await buildHarness();
  });

  afterEach(async () => {
    await harness.manager.closeAll().catch(() => undefined);
    await harness.app.close();
  });

  function setFlag(session: Awaited<ReturnType<typeof harness.manager.create>>, source: string, reason: string, payload: unknown): void {
    (session as any).setAttentionFlag(source, reason, payload);
  }

  it("returns flags from multiple sessions filtered by source", async () => {
    const a = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    const b = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });

    await setFlag(a, "daemon", "perm_a", { session: "a" });
    await setFlag(a, "other", "noise", {});
    await setFlag(b, "daemon", "perm_b", { session: "b" });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/attention?source=daemon`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      flags: Array<{ source: string; reason: string; sessionId: string }>;
    };
    expect(body.flags).toHaveLength(2);
    const sources = body.flags.map((f) => f.source);
    expect(sources).toEqual(["daemon", "daemon"]);
    const sessionIds = body.flags.map((f) => f.sessionId);
    expect(sessionIds).toContain(a.sessionId);
    expect(sessionIds).toContain(b.sessionId);
  });

  it("returns empty array when no sessions have flags matching the source", async () => {
    const a = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    await setFlag(a, "daemon", "perm_a", {});

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/attention?source=ghost`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { flags: unknown[] };
    expect(body.flags).toEqual([]);
  });

  it("returns 400 when source query param is missing", async () => {
    const session = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });

    const res = await fetch(`${harness.baseUrl}/v1/sessions/attention`);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("source");
  });

  it("returns 400 when source query param is empty", async () => {
    const session = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });

    const res = await fetch(`${harness.baseUrl}/v1/sessions/attention?source=`);
    expect(res.status).toBe(400);
  });

  it("includes sessionId on each flag entry", async () => {
    const a = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    await setFlag(a, "daemon", "perm", { val: 1 });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/attention?source=daemon`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { flags: Array<{ sessionId: string; source: string }>; };
    expect(body.flags[0]!.sessionId).toBe(a.sessionId);
    expect(body.flags[0]!.source).toBe("daemon");
  });

  it("returns flags from cold sessions by reading the persisted store", async () => {
    // Session A is live with a flag.
    const a = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    await setFlag(a, "daemon", "live_flag", { origin: "live" });

    // Session B is cold: create it, write attention flags directly to the store,
    // then remove it from the live map so cross-session GET reads from disk.
    const b = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    const store = (harness.manager as unknown as { store: import("../../core/session-store.js").SessionStore }).store;
    const existingB = await store.read(b.sessionId);
    await store.write({ ...existingB!, attentionFlags: [
      { source: "daemon", reason: "cold_flag", raisedAt: 9000, payload: { origin: "cold" } },
      { source: "other", reason: "noise", raisedAt: 9100, payload: {} },
    ]});

    // Remove session B from the live map so it's treated as cold.
    const liveMap = (harness.manager as unknown as { sessions: Map<string, any> }).sessions;
    liveMap.delete(b.sessionId);

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/attention?source=daemon`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      flags: Array<{ source: string; reason: string; sessionId: string; payload: unknown }>;
    };
    expect(body.flags).toHaveLength(2);
    const reasons = body.flags.map((f) => f.reason);
    expect(reasons).toContain("live_flag");
    expect(reasons).toContain("cold_flag");
    const sessionIds = body.flags.map((f) => f.sessionId);
    expect(sessionIds).toContain(a.sessionId);
    expect(sessionIds).toContain(b.sessionId);
  });
});

describe("POST /v1/sessions/:id/attention/clear", () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await buildHarness();
  });

  afterEach(async () => {
    await harness.manager.closeAll().catch(() => undefined);
    await harness.app.close();
  });

  function setFlag(session: Awaited<ReturnType<typeof harness.manager.create>>, source: string, reason: string, payload: unknown): void {
    (session as any).setAttentionFlag(source, reason, payload);
  }

  it("clears a specific flag when both source and reason are provided", async () => {
    const session = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    await setFlag(session, "daemon", "perm_a", { val: 1 });
    await setFlag(session, "daemon", "perm_b", { val: 2 });

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/attention/clear`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: "daemon", reason: "perm_a" }),
      },
    );
    expect(res.status).toBe(204);

    // The remaining flag should still be there.
    const flags = session.listAttentionFlags();
    expect(flags).toHaveLength(1);
    expect(flags[0]!.reason).toBe("perm_b");
  });

  it("clears all flags when body is {}", async () => {
    const session = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    await setFlag(session, "daemon", "perm_a", {});
    await setFlag(session, "other", "noise", {});

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/attention/clear`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      },
    );
    expect(res.status).toBe(204);

    const flags = session.listAttentionFlags();
    expect(flags).toEqual([]);
  });

  it("clears a specific flag on a cold session via persisted state", async () => {
    // Create a session and set up attention flags directly in the store.
    // We don't close the session — instead we create a separate harness-level
    // manager to read from disk as a "cold" consumer, simulating what happens
    // when the main manager no longer has the session live.
    const session = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    const id = session.sessionId;
    // Set up attention flags directly in the store so they persist to disk.
    const store = (harness.manager as unknown as { store: import("../../core/session-store.js").SessionStore }).store;
    const existing = await store.read(id);
    await store.write({ ...existing!, attentionFlags: [
      { source: "daemon", reason: "perm_a", raisedAt: 1000, payload: {} },
      { source: "other", reason: "noise", raisedAt: 2000, payload: {} },
    ]});

    // Detach the warm session from the manager's in-memory map so GET/POST
    // treat it as cold (no warm session branch). This mirrors a killed session.
    const liveMap = (harness.manager as unknown as { sessions: Map<string, any> }).sessions;
    liveMap.delete(id);

    // Clear one flag on the cold session.
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${id}/attention/clear`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: "daemon", reason: "perm_a" }),
      },
    );
    expect(res.status).toBe(204);

    // Verify via GET that the remaining flag is still there.
    const getRes = await fetch(`${harness.baseUrl}/v1/sessions/${id}/attention`);
    expect(getRes.status).toBe(200);
    const body = (await getRes.json()) as { flags: Array<{ source: string; reason: string }> };
    expect(body.flags).toHaveLength(1);
    expect(body.flags[0]!.source).toBe("other");
    expect(body.flags[0]!.reason).toBe("noise");
  });

  it("clears all flags on a cold session via persisted state", async () => {
    const session = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    const id = session.sessionId;
    // Set up attention flags directly in the store so they persist to disk.
    const store = (harness.manager as unknown as { store: import("../../core/session-store.js").SessionStore }).store;
    const existing = await store.read(id);
    await store.write({ ...existing!, attentionFlags: [
      { source: "daemon", reason: "perm_a", raisedAt: 1000, payload: {} },
      { source: "other", reason: "noise", raisedAt: 2000, payload: {} },
    ]});

    // Detach from live map so it's treated as cold.
    const liveMap = (harness.manager as unknown as { sessions: Map<string, any> }).sessions;
    liveMap.delete(id);

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${id}/attention/clear`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      },
    );
    expect(res.status).toBe(204);

    const getRes = await fetch(`${harness.baseUrl}/v1/sessions/${id}/attention`);
    expect(getRes.status).toBe(200);
    const body = (await getRes.json()) as { flags: unknown[] };
    expect(body.flags).toEqual([]);
  });

  it("returns 404 for a completely unknown session", async () => {
    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/hydra_session_ghost/attention/clear`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      },
    );
    expect(res.status).toBe(404);
  });

  it("returns 400 when source is present but reason is a non-string type", async () => {
    const session = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    await setFlag(session, "daemon", "perm_a", {});

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/attention/clear`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: "daemon", reason: 42 }),
      },
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("reason");
  });

  it("returns 400 when source is a non-string type", async () => {
    const session = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    await setFlag(session, "daemon", "perm_a", {});

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/attention/clear`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: 42, reason: "perm_a" }),
      },
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("source");
  });

  it("returns 400 when source is missing entirely", async () => {
    const session = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    await setFlag(session, "daemon", "perm_a", {});

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/attention/clear`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "perm_a" }),
      },
    );
    expect(res.status).toBe(400);
  });

  it("returns 400 when reason is present but source is missing", async () => {
    const session = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    await setFlag(session, "daemon", "perm_a", {});

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/attention/clear`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "perm_a" }),
      },
    );
    expect(res.status).toBe(400);
  });

  it("clearing a specific flag that does not exist is a no-op returning 204", async () => {
    const session = await harness.manager.create({ cwd: "/w", agentId: "claude-code" });
    await setFlag(session, "daemon", "perm_a", {});

    const res = await fetch(
      `${harness.baseUrl}/v1/sessions/${session.sessionId}/attention/clear`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: "daemon", reason: "perm_missing" }),
      },
    );
    expect(res.status).toBe(204);

    // The original flag should still be there.
    const flags = session.listAttentionFlags();
    expect(flags).toHaveLength(1);
  });
});

describe("session routes: POST /v1/sessions/:id/rewind", () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await buildHarness();
  });

  afterEach(async () => {
    await harness.manager.closeAll().catch(() => undefined);
    await harness.app.close();
  });

  const update = (sessionUpdate: string, messageId: string, recordedAt: number) => ({
    method: "session/update",
    params: { sessionId: "u_src", update: { sessionUpdate, messageId } },
    recordedAt,
  });

  async function seedTwoTurns(): Promise<string> {
    const imported = await harness.manager.importBundle({
      version: 1 as const,
      exportedAt: "2026-05-13T00:00:00.000Z",
      exportedFrom: { hydraVersion: "0.1.0", machine: "h" },
      session: {
        sessionId: "hydra_session_rewound",
        lineageId: "lin_route_rewind",
        agentId: "claude-code",
        cwd: "/w",
        createdAt: "2026-05-13T00:00:00.000Z",
        updatedAt: "2026-05-13T00:00:00.000Z",
      },
      history: [
        update("prompt_received", "p1", 1),
        update("turn_complete", "t1", 2),
        update("prompt_received", "p2", 3),
        update("turn_complete", "t2", 4),
      ],
    });
    return imported.sessionId;
  }

  const rewind = (id: string, body: unknown): Promise<Response> =>
    fetch(`${harness.baseUrl}/v1/sessions/${id}/rewind`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  it("drops the turns after the kept one on a cold session and keeps its id", async () => {
    const id = await seedTwoTurns();
    const res = await rewind(id, { keepThrough: "p1" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sessionId: id, removed: 2 });
    const kept = await new TrackedHistoryStore().load(id);
    expect(kept.map((e) => (e.params as { update: { messageId: string } }).update.messageId)).toEqual(["p1", "t1"]);
    const record = await new SessionStore().read(id);
    expect(record?.upstreamSessionId).toBe("");
  });

  it("drops every turn for a null keepThrough", async () => {
    const id = await seedTwoTurns();
    const res = await rewind(id, { keepThrough: null });
    expect(res.status).toBe(200);
    expect(await new TrackedHistoryStore().load(id)).toEqual([]);
  });

  it("returns 400 for a missing keepThrough or one the history does not hold", async () => {
    const id = await seedTwoTurns();
    expect((await rewind(id, {})).status).toBe(400);
    expect((await rewind(id, { keepThrough: "nope" })).status).toBe(400);
  });

  it("returns 404 for an unknown session", async () => {
    expect((await rewind("hydra_session_ghost", { keepThrough: null })).status).toBe(404);
  });
});
