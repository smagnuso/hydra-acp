import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from "vitest";
import * as fs from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// Resurrect now reseeds when the recorded cwd is gone (the agent's own
// session is pinned to it), so resurrect-path tests need a cwd that
// actually exists. These stand in for the old WORK_CWD / W_CWD placeholders.
const WORK_CWD = mkdtempSync(path.join(os.tmpdir(), "hydra-test-work-"));
const W_CWD = mkdtempSync(path.join(os.tmpdir(), "hydra-test-w-"));
import {
  SessionManager,
  extractInitialModel,
  extractInitialModels,
  effectiveInteractive,
  isClaudeAcpFamily,
  mergeForPersistence,
  appendUpstreamGeneration,
  matchesCwdFilter,
} from "./session-manager.js";
import { Registry, type RegistryAgent } from "./registry.js";
import type { SessionRecord } from "./session-store.js";
import {
  makeMockAgent,
  type MockAgentControls,
} from "../__tests__/test-utils.js";
import { JsonRpcErrorCodes } from "../acp/types.js";
import { HYDRA_CAT_CLIENT_NAME } from "./hydra-version.js";
import { SynopsisCoordinator } from "./synopsis-coordinator.js";
import { TrackedSessionManager, settleTracked } from "../__tests__/tracked.js";

afterEach(settleTracked);

function fakeRegistryAgent(id = "claude-code"): RegistryAgent {
  return {
    id,
    name: id,
    distribution: { npx: { package: id } },
  };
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

describe("SessionManager.create cwd", () => {
  it("expands a leading ~ before the agent is spawned", async () => {
    const seen: string[] = [];
    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      (opts: { cwd: string }) => {
        seen.push(opts.cwd);
        const m = makeMockAgent({ agentId: "claude-code", cwd: opts.cwd });
        const requestMock = m.agent.connection.request as ReturnType<typeof vi.fn>;
        requestMock
          .mockResolvedValueOnce({ protocolVersion: 1 })
          .mockResolvedValueOnce({ sessionId: "u_new" });
        return m.agent;
      },
    );
    await manager.create({ cwd: "~/proj", agentId: "claude-code" });
    expect(seen).toEqual([path.join(os.homedir(), "proj")]);
  });
});

describe("SessionManager.resurrect", () => {
  let mocks: MockAgentControls[];
  let mockIndex: number;
  let manager: SessionManager;

  beforeEach(() => {
    mocks = [];
    mockIndex = 0;
    manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => {
        const m = makeMockAgent({ agentId: "claude-code", cwd: WORK_CWD });
        mocks.push(m);
        const requestMock = m.agent.connection.request as ReturnType<typeof vi.fn>;
        requestMock
          .mockResolvedValueOnce({ protocolVersion: 1 })
          .mockResolvedValueOnce({ sessionId: "u_loaded" });
        return m.agent;
      },
    );
  });

  it("spawns the agent, calls initialize then session/load, and registers a session", async () => {
    // Use a real dir so the resurrect cwd-heal is a no-op and the cwd
    // threading assertion below stays meaningful.
    const realCwd = process.cwd();
    const session = await manager.resurrect({
      hydraSessionId: "sess_hyd",
      upstreamSessionId: "u_loaded",
      agentId: "claude-code",
      cwd: realCwd,
    });

    expect(session.sessionId).toBe("sess_hyd");
    expect(session.upstreamSessionId).toBe("u_loaded");

    const requestMock = mocks[0]!.agent.connection.request as ReturnType<typeof vi.fn>;
    expect(requestMock.mock.calls[0]?.[0]).toBe("initialize");
    expect(requestMock.mock.calls[1]).toMatchObject([
      "session/load",
      { sessionId: "u_loaded", cwd: realCwd },
    ]);
    void mockIndex;
  });

  it("carries the idle clock of a restored session into the next snapshot", async () => {
    const lastActivityAt = Date.now() - 60_000;
    await manager.resurrect({
      hydraSessionId: "sess_warm",
      upstreamSessionId: "u_loaded",
      agentId: "claude-code",
      cwd: process.cwd(),
      title: "had a turn",
      lastActivityAt,
    });

    expect(manager.warmSnapshot()).toEqual([
      { sessionId: "sess_warm", lastActivityAt },
    ]);
  });

  it("forwards params.mcpServers into the agent's session/load call", async () => {
    // Resurrect used to hardcode `mcpServers: []`, which left cold sessions
    // without the extension MCP servers they had at original create time
    // (the daemon's per-session bearer tokens are in-memory and die on
    // restart, so the descriptors baked into the agent's session snapshot
    // stop authenticating). The WS layer now mints fresh descriptors and
    // passes them through ResurrectParams; this asserts the manager
    // forwards them rather than silently dropping them.
    const realCwd = process.cwd();
    const descriptors = [
      {
        name: "hydra-acp-planner",
        type: "http",
        url: "http://127.0.0.1:0/mcp/hydra-acp-planner",
        headers: [{ name: "Authorization", value: "Bearer test" }],
      },
    ];
    await manager.resurrect({
      hydraSessionId: "sess_hyd_mcp",
      upstreamSessionId: "u_loaded",
      agentId: "claude-code",
      cwd: realCwd,
      mcpServers: descriptors,
    });
    const requestMock = mocks[0]!.agent.connection.request as ReturnType<typeof vi.fn>;
    expect(requestMock.mock.calls[1]).toMatchObject([
      "session/load",
      { sessionId: "u_loaded", cwd: realCwd, mcpServers: descriptors },
    ]);
  });

  it("returns the existing session if hydraSessionId is already known", async () => {
    const first = await manager.resurrect({
      hydraSessionId: "sess_hyd",
      upstreamSessionId: "u_loaded",
      agentId: "claude-code",
      cwd: WORK_CWD,
    });
    const second = await manager.resurrect({
      hydraSessionId: "sess_hyd",
      upstreamSessionId: "u_loaded",
      agentId: "claude-code",
      cwd: WORK_CWD,
    });
    expect(second).toBe(first);
    expect(mocks).toHaveLength(1);
  });

  it("rejects mismatched upstream IDs for the same hydra session", async () => {
    await manager.resurrect({
      hydraSessionId: "sess_hyd",
      upstreamSessionId: "u_loaded",
      agentId: "claude-code",
      cwd: WORK_CWD,
    });
    await expect(
      manager.resurrect({
        hydraSessionId: "sess_hyd",
        upstreamSessionId: "u_DIFFERENT",
        agentId: "claude-code",
        cwd: WORK_CWD,
      }),
    ).rejects.toMatchObject({ code: JsonRpcErrorCodes.AlreadyAttached });
  });

  it("serializes concurrent resurrections of the same hydra session", async () => {
    const [a, b] = await Promise.all([
      manager.resurrect({
        hydraSessionId: "sess_concurrent",
        upstreamSessionId: "u_c",
        agentId: "claude-code",
        cwd: WORK_CWD,
      }),
      manager.resurrect({
        hydraSessionId: "sess_concurrent",
        upstreamSessionId: "u_c",
        agentId: "claude-code",
        cwd: WORK_CWD,
      }),
    ]);
    expect(a).toBe(b);
    expect(mocks).toHaveLength(1);
  });

  it("recovers via import-reseed when session/load fails for the upstream id", async () => {
    let spawnCount = 0;
    const failingMgr = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => {
        const m = makeMockAgent({ agentId: "claude-code", cwd: W_CWD });
        mocks.push(m);
        const requestMock = m.agent.connection.request as ReturnType<typeof vi.fn>;
        if (spawnCount === 0) {
          requestMock
            .mockResolvedValueOnce({ protocolVersion: 1 })
            .mockRejectedValueOnce(new Error("loadSession not supported"));
        } else {
          // Recovery: initialize + session/new return a fresh upstream
          // id. No session/prompt expected — no history is planted, so
          // buildSwitchTranscript yields an empty string and the seed
          // is a no-op.
          requestMock
            .mockResolvedValueOnce({ protocolVersion: 1 })
            .mockResolvedValueOnce({ sessionId: "u_new" });
        }
        spawnCount += 1;
        return m.agent;
      },
    );

    const session = await failingMgr.resurrect({
      hydraSessionId: "sess_fail",
      upstreamSessionId: "u_fail",
      agentId: "claude-code",
      cwd: W_CWD,
    });

    expect(session.upstreamSessionId).toBe("u_new");
    expect(mocks[0]?.agent.kill).toHaveBeenCalled();
    expect(spawnCount).toBe(2);

    const reloaded = await failingMgr.loadFromDisk("sess_fail");
    expect(reloaded?.upstreamSessionId).toBe("u_new");
  });

  it("propagates AUTH_REQUIRED from session/load with enriched authMethods (no recovery)", async () => {
    let spawnCount = 0;
    const authMethods = [
      { id: "claude-login", description: "Log in", type: "agent" as const },
    ];
    const authMgr = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => {
        const m = makeMockAgent({ agentId: "claude-code", cwd: W_CWD });
        mocks.push(m);
        spawnCount += 1;
        const requestMock = m.agent.connection.request as ReturnType<typeof vi.fn>;
        const authErr = Object.assign(new Error("auth needed"), {
          code: JsonRpcErrorCodes.AuthRequired,
        });
        requestMock
          .mockResolvedValueOnce({ protocolVersion: 1, authMethods })
          .mockRejectedValueOnce(authErr);
        return m.agent;
      },
    );

    let caught: unknown;
    try {
      await authMgr.resurrect({
        hydraSessionId: "sess_auth",
        upstreamSessionId: "u_auth",
        agentId: "claude-code",
        cwd: W_CWD,
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeDefined();
    const err = caught as { code: number; message: string; data: Record<string, unknown> };
    expect(err.code).toBe(JsonRpcErrorCodes.AuthRequired);
    expect(err.message).toBe("auth needed");
    const meta = err.data._meta as Record<string, unknown>;
    const hydraMeta = meta["hydra-acp"] as { agentId: string; authMethods: unknown[] };
    expect(hydraMeta.agentId).toBe("claude-code");
    expect(hydraMeta.authMethods).toEqual(authMethods);
    // Recovery/reseed path must NOT run for AUTH_REQUIRED.
    expect(spawnCount).toBe(1);
    expect(mocks[0]?.agent.kill).toHaveBeenCalled();
  });

  it("still recovers via import-reseed when session/load fails with a non-auth code (regression guard)", async () => {
    let spawnCount = 0;
    const recoverMgr = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => {
        const m = makeMockAgent({ agentId: "claude-code", cwd: W_CWD });
        mocks.push(m);
        const requestMock = m.agent.connection.request as ReturnType<typeof vi.fn>;
        if (spawnCount === 0) {
          const otherErr = Object.assign(new Error("session not found"), {
            code: JsonRpcErrorCodes.SessionNotFound,
          });
          requestMock
            .mockResolvedValueOnce({ protocolVersion: 1 })
            .mockRejectedValueOnce(otherErr);
        } else {
          requestMock
            .mockResolvedValueOnce({ protocolVersion: 1 })
            .mockResolvedValueOnce({ sessionId: "u_recovered" });
        }
        spawnCount += 1;
        return m.agent;
      },
    );
    const session = await recoverMgr.resurrect({
      hydraSessionId: "sess_recover",
      upstreamSessionId: "u_old",
      agentId: "claude-code",
      cwd: W_CWD,
    });
    expect(session.upstreamSessionId).toBe("u_recovered");
    expect(spawnCount).toBe(2);
  });

  it("captures the agent's _meta on session/load for passthrough", async () => {
    const passthroughMgr = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => {
        const m = makeMockAgent({ agentId: "claude-code", cwd: W_CWD });
        mocks.push(m);
        const requestMock = m.agent.connection.request as ReturnType<typeof vi.fn>;
        requestMock
          .mockResolvedValueOnce({ protocolVersion: 1 })
          .mockResolvedValueOnce({
            _meta: { "agent-vendor": { sequence: 7 } },
          });
        return m.agent;
      },
    );
    const session = await passthroughMgr.resurrect({
      hydraSessionId: "sess_meta",
      upstreamSessionId: "u",
      agentId: "claude-code",
      cwd: W_CWD,
    });
    expect(session.agentMeta).toEqual({ "agent-vendor": { sequence: 7 } });
  });

  it("captures agent.steeringSupported from initialize's _meta.steering.supported on resurrect", async () => {
    const steeringMgr = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => {
        const m = makeMockAgent({ agentId: "claude-code", cwd: W_CWD });
        mocks.push(m);
        const requestMock = m.agent.connection.request as ReturnType<typeof vi.fn>;
        requestMock
          .mockResolvedValueOnce({
            protocolVersion: 1,
            _meta: { steering: { supported: true } },
          })
          .mockResolvedValueOnce({ sessionId: "u" });
        return m.agent;
      },
    );
    const session = await steeringMgr.resurrect({
      hydraSessionId: "sess_steer",
      upstreamSessionId: "u",
      agentId: "claude-code",
      cwd: W_CWD,
    });
    expect(session.agent.steeringSupported).toBe(true);
  });

  it("defaults agent.steeringSupported to false when initialize's _meta omits it", async () => {
    const noSteeringMgr = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => {
        const m = makeMockAgent({ agentId: "claude-code", cwd: W_CWD });
        mocks.push(m);
        const requestMock = m.agent.connection.request as ReturnType<typeof vi.fn>;
        requestMock
          .mockResolvedValueOnce({ protocolVersion: 1 })
          .mockResolvedValueOnce({ sessionId: "u" });
        return m.agent;
      },
    );
    const session = await noSteeringMgr.resurrect({
      hydraSessionId: "sess_nosteer",
      upstreamSessionId: "u",
      agentId: "claude-code",
      cwd: W_CWD,
    });
    expect(session.agent.steeringSupported).toBe(false);
  });

  it("captures a non-model/mode config option from session/load's configOptions, category and description intact", async () => {
    const configOptMgr = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => {
        const m = makeMockAgent({ agentId: "claude-code", cwd: W_CWD });
        mocks.push(m);
        const requestMock = m.agent.connection.request as ReturnType<typeof vi.fn>;
        requestMock
          .mockResolvedValueOnce({ protocolVersion: 1 })
          .mockResolvedValueOnce({
            configOptions: [
              {
                id: "effort",
                name: "Effort",
                description: "Reasoning effort level",
                category: "thought_level",
                currentValue: "default",
                options: [
                  { value: "default", name: "Default" },
                  { value: "high", name: "High" },
                ],
              },
              // Ids hydra owns must never be re-harvested under themselves.
              { id: "model", currentValue: "x", options: [{ value: "x" }] },
              { id: "mode", currentValue: "y", options: [{ value: "y" }] },
              { id: "agent", currentValue: "z", options: [{ value: "z" }] },
            ],
          });
        return m.agent;
      },
    );
    const session = await configOptMgr.resurrect({
      hydraSessionId: "sess_cfg_load",
      upstreamSessionId: "u",
      agentId: "claude-code",
      cwd: W_CWD,
    });
    const effort = session.buildConfigOptions().find((o) => o.id === "effort");
    expect(effort).toBeDefined();
    expect(effort?.category).toBe("thought_level");
    expect(effort?.description).toBe("Reasoning effort level");
    expect(effort?.options.map((v) => v.value)).toEqual(["default", "high"]);
    // The reserved ids' own harvested entries never surface under those
    // ids (hydra's own model/mode/agent entries in buildConfigOptions()
    // are separate and always present regardless of what the agent sent).
    const agentOwnedIds = ["model", "mode", "agent"];
    expect(
      session.buildConfigOptions().filter((o) => agentOwnedIds.includes(o.id)),
    ).toHaveLength(3);
  });

  it("harvests the restored model's reply on resurrect, not the snapshot session/load came up on", async () => {
    // Resurrect restores the persisted model, which can put the agent on a
    // different one than session/load reported — and the dimensions follow
    // the model. The reply is the only chance to see them: the drain right
    // after the restore discards any notification it prompted.
    const restoreMgr = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => {
        const m = makeMockAgent({ agentId: "claude-code", cwd: W_CWD });
        mocks.push(m);
        const requestMock = m.agent.connection.request as ReturnType<typeof vi.fn>;
        requestMock
          .mockResolvedValueOnce({ protocolVersion: 1 })
          .mockResolvedValueOnce({
            // Came up on sonnet, which offers only the default level.
            configOptions: [
              {
                id: "model",
                currentValue: "sonnet",
                options: [{ value: "sonnet" }, { value: "opus" }],
              },
              {
                id: "effort",
                name: "Effort",
                category: "thought_level",
                currentValue: "default",
                options: [{ value: "default", name: "Default" }],
              },
            ],
          })
          // The restore pushes the persisted opus back, and opus rebuilds
          // effort with a level sonnet never had.
          .mockResolvedValueOnce({
            configOptions: [
              {
                id: "model",
                currentValue: "opus",
                options: [{ value: "sonnet" }, { value: "opus" }],
              },
              {
                id: "effort",
                name: "Effort",
                category: "thought_level",
                currentValue: "xhigh",
                options: [
                  { value: "default", name: "Default" },
                  { value: "xhigh", name: "Extra high" },
                ],
              },
            ],
          });
        return m.agent;
      },
    );
    const session = await restoreMgr.resurrect({
      hydraSessionId: "sess_cfg_restore",
      upstreamSessionId: "u",
      agentId: "claude-code",
      cwd: W_CWD,
      currentModel: "opus",
    });

    expect(session.currentModel).toBe("opus");
    const effort = session.buildConfigOptions().find((o) => o.id === "effort");
    expect(effort?.currentValue).toBe("xhigh");
    expect(effort?.options.map((v) => v.value)).toEqual(["default", "xhigh"]);
  });

  it("does not let the first prompt after resurrect clobber the persisted title", async () => {
    const titledMgr = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => {
        const m = makeMockAgent({ agentId: "claude-code", cwd: W_CWD });
        mocks.push(m);
        const requestMock = m.agent.connection.request as ReturnType<typeof vi.fn>;
        requestMock
          .mockResolvedValueOnce({ protocolVersion: 1 })
          .mockResolvedValueOnce({})
          .mockResolvedValueOnce({ stopReason: "end_turn" });
        return m.agent;
      },
    );
    const session = await titledMgr.resurrect({
      hydraSessionId: "sess_resurrect_title",
      upstreamSessionId: "u",
      agentId: "claude-code",
      cwd: W_CWD,
      title: "feature-X",
    });
    const { JsonRpcConnection } = await import("../acp/connection.js");
    const { makeControlledStream } = await import(
      "../__tests__/test-utils.js"
    );
    const stream = makeControlledStream();
    const conn = new JsonRpcConnection(stream);
    await session.attach({ clientId: "c1", connection: conn }, "full");

    await session.prompt("c1", {
      prompt: [{ type: "text", text: "first prompt of the new life" }],
    });
    expect(session.title).toBe("feature-X");
    await titledMgr.flushMetaWrites();
    await titledMgr.flushHistoryWrites();
  });

  it("does not let the resurrected agent's own session_info_update clobber the persisted title (regression: only the first-prompt heuristic was gated, not the agent-emitted one)", async () => {
    const titledMgr = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => {
        const m = makeMockAgent({ agentId: "claude-code", cwd: W_CWD });
        mocks.push(m);
        const requestMock = m.agent.connection.request as ReturnType<typeof vi.fn>;
        requestMock
          .mockResolvedValueOnce({ protocolVersion: 1 })
          .mockResolvedValueOnce({});
        return m.agent;
      },
    );
    const session = await titledMgr.resurrect({
      hydraSessionId: "sess_resurrect_agent_title",
      upstreamSessionId: "u",
      agentId: "claude-code",
      cwd: W_CWD,
      title: "feature-X",
    });

    // The freshly loaded agent treats the replayed transcript as a new
    // conversation and emits its own title guess, unprompted.
    mocks[0]!.triggerNotification("session/update", {
      sessionId: session.upstreamSessionId,
      update: {
        sessionUpdate: "session_info_update",
        title: "agent-derived title for the replayed transcript",
      },
    });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    expect(session.title).toBe("feature-X");
    await titledMgr.flushMetaWrites();
    await titledMgr.flushHistoryWrites();
  });

  it("re-seeds the title from the next prompt when the resurrected record had none (firstPromptSeeded gates on title)", async () => {
    const untitledMgr = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => {
        const m = makeMockAgent({ agentId: "claude-code", cwd: W_CWD });
        mocks.push(m);
        const requestMock = m.agent.connection.request as ReturnType<typeof vi.fn>;
        requestMock
          .mockResolvedValueOnce({ protocolVersion: 1 })
          .mockResolvedValueOnce({})
          .mockResolvedValueOnce({ stopReason: "end_turn" });
        return m.agent;
      },
    );
    const session = await untitledMgr.resurrect({
      hydraSessionId: "sess_no_title",
      upstreamSessionId: "u",
      agentId: "claude-code",
      cwd: W_CWD,
      // No title — should NOT lock firstPromptSeeded on.
    });
    const { JsonRpcConnection } = await import("../acp/connection.js");
    const { makeControlledStream } = await import(
      "../__tests__/test-utils.js"
    );
    const stream = makeControlledStream();
    const conn = new JsonRpcConnection(stream);
    await session.attach({ clientId: "c1", connection: conn }, "full");

    await session.prompt("c1", {
      prompt: [{ type: "text", text: "recovered title line" }],
    });
    expect(session.title).toBe("recovered title line");
    // Drain pending persistTitle + history.append writes before tmpHome
    // cleanup so a straggler's fs.mkdir doesn't race the rmSync and
    // surface as ENOTEMPTY in the next test's teardown.
    await untitledMgr.flushMetaWrites();
    await untitledMgr.flushHistoryWrites();
  });

  it("propagates title onto the resurrected session and into list()", async () => {
    const titledMgr = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => {
        const m = makeMockAgent({ agentId: "claude-code", cwd: W_CWD });
        mocks.push(m);
        const requestMock = m.agent.connection.request as ReturnType<typeof vi.fn>;
        requestMock
          .mockResolvedValueOnce({ protocolVersion: 1 })
          .mockResolvedValueOnce({});
        return m.agent;
      },
    );
    const session = await titledMgr.resurrect({
      hydraSessionId: "sess_titled",
      upstreamSessionId: "u",
      agentId: "claude-code",
      cwd: W_CWD,
      title: "feature-X",
    });
    expect(session.title).toBe("feature-X");
    const entries = await titledMgr.list({ includeNonInteractive: true });
    expect(entries[0]?.title).toBe("feature-X");
  });

  it("rejects when the agent ID is not in the registry", async () => {
    await expect(
      manager.resurrect({
        hydraSessionId: "x",
        upstreamSessionId: "u",
        agentId: "unknown-agent",
        cwd: "/",
      }),
    ).rejects.toMatchObject({ code: JsonRpcErrorCodes.AgentNotInstalled });
  });
});

describe("SessionManager.resurrect: dead cwd reseed", () => {
  it("reseeds a fresh agent session in defaultCwd (not session/load) when the recorded cwd is gone, and persists the new id + cwd", async () => {
    const { SessionStore } = await import("./session-store.js");
    const store = new SessionStore();
    const deadCwd = "/no/such/hydra/dir/abc123";
    const fallback = process.cwd();

    await store.write({
      sessionId: "hydra_dead_cwd",
      cwd: deadCwd,
      agentId: "claude-code",
      upstreamSessionId: "u_dead",
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      updatedAt: new Date(Date.now() - 30_000).toISOString(),
      attentionFlags: [],
    });

    let spawnedCwd: string | undefined;
    const mock = makeMockAgent({ agentId: "claude-code", cwd: fallback });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock.mockImplementation((method: string) => {
      if (method === "initialize") {
        return Promise.resolve({ protocolVersion: 1 });
      }
      if (method === "session/new") {
        return Promise.resolve({ sessionId: "u_reseeded" });
      }
      return Promise.resolve({});
    });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      (opts) => {
        spawnedCwd = opts.cwd;
        return mock.agent;
      },
      undefined,
      { defaultCwd: fallback },
    );

    const params = await manager.loadFromDisk("hydra_dead_cwd");
    expect(params).not.toBeNull();
    const session = await manager.resurrect(params!);

    // The dead-dir session can't be resumed (its agent is pinned to a gone
    // cwd), so we reseed: a fresh session/new in the fallback cwd, never a
    // session/load against the stale upstream id.
    expect(spawnedCwd).toBe(fallback);
    const methods = requestMock.mock.calls.map((c) => c[0]);
    expect(methods).toContain("session/new");
    expect(methods).not.toContain("session/load");
    expect(session.cwd).toBe(fallback);
    expect(session.upstreamSessionId).toBe("u_reseeded");

    // The new upstream id + healed cwd are persisted so the next resurrect
    // resumes normally instead of pointing at the dead dir.
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    const reloaded = await manager.loadFromDisk("hydra_dead_cwd");
    expect(reloaded?.cwd).toBe(fallback);
    expect(reloaded?.upstreamSessionId).toBe("u_reseeded");
  });
});

describe("SessionManager.loadFromDisk: stale pending-request flags", () => {
  it("drops permission and elicitation flags but keeps the rest", async () => {
    const { SessionStore } = await import("./session-store.js");
    const store = new SessionStore();
    const flag = (source: string, reason: string) => ({
      source,
      reason,
      raisedAt: 1,
      payload: null,
    });
    await store.write({
      sessionId: "hydra_stale_flags",
      cwd: W_CWD,
      agentId: "claude-code",
      upstreamSessionId: "u_flags",
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      updatedAt: new Date(Date.now() - 30_000).toISOString(),
      attentionFlags: [
        flag("daemon", "permission:p1"),
        flag("daemon", "elicitation:e1"),
        flag("daemon", "other"),
        flag("ext", "elicitation:e2"),
      ],
    });
    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => makeMockAgent({ agentId: "claude-code", cwd: W_CWD }).agent,
    );
    const params = await manager.loadFromDisk("hydra_stale_flags");
    const reasons = (params?.attentionFlags ?? []).map(
      (f: { reason: string }) => f.reason,
    );
    expect(reasons).toEqual(["other", "elicitation:e2"]);
  });
});

describe("SessionManager.reapIfOrphanedNonInteractive", () => {
  // create()/reap never stat the cwd, so any existing dir works — use one
  // that needs no import so this block stands on its own.
  const REAP_CWD = process.cwd();
  function makeCreateManager(): {
    manager: SessionManager;
    requestMock: ReturnType<typeof vi.fn>;
  } {
    const mock = makeMockAgent({ agentId: "claude-code", cwd: REAP_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock.mockImplementation((method: string) => {
      if (method === "initialize") {
        return Promise.resolve({ protocolVersion: 1 });
      }
      if (method === "session/new") {
        return Promise.resolve({ sessionId: `u_${Math.random()}` });
      }
      return Promise.resolve({});
    });
    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => mock.agent,
    );
    return { manager, requestMock };
  }

  it("closes an orphaned cat-origin session (kills agent, keeps cold record)", async () => {
    const { manager } = makeCreateManager();
    const session = await manager.create({
      cwd: REAP_CWD,
      agentId: "claude-code",
      originatingClient: { name: HYDRA_CAT_CLIENT_NAME },
    });
    const id = session.sessionId;
    expect(manager.get(id)).toBeDefined();
    expect(session.attachedCount).toBe(0);

    await manager.reapIfOrphanedNonInteractive(id);

    // Live agent dropped, but the cold record survives for a later refine.
    expect(manager.get(id)).toBeUndefined();
    expect(await manager.loadFromDisk(id)).toBeDefined();
  });

  // Regression: `hydra cat --no-wait` enqueues a prompt and detaches as
  // soon as the daemon acks the enqueue, so the turn is still queued when
  // the detach handler runs. Reaping there killed the agent mid-flight
  // and the message vanished with no error on either side.
  it("defers reaping while a queued turn is still in flight", async () => {
    const { manager } = makeCreateManager();
    const session = await manager.create({
      cwd: REAP_CWD,
      agentId: "claude-code",
      originatingClient: { name: HYDRA_CAT_CLIENT_NAME },
    });
    const id = session.sessionId;

    // A queued entry with nobody attached is exactly the --no-wait shape.
    const client = {
      clientId: "c_nowait",
      clientInfo: { name: HYDRA_CAT_CLIENT_NAME },
      connection: { notify: vi.fn(async () => undefined) },
    };
    session.attach(client as never, "none");
    void session.prompt(client.clientId, {
      prompt: [{ type: "text", text: "fire and forget" }],
      _meta: { "hydra-acp": { ancillary: true } },
    });
    session.detach(client.clientId);
    expect(session.hasWorkInFlight).toBe(true);

    await manager.reapIfOrphanedNonInteractive(id);

    expect(manager.get(id)).toBeDefined();
  });

  it("leaves an interactive session running", async () => {
    const { manager } = makeCreateManager();
    const session = await manager.create({
      cwd: REAP_CWD,
      agentId: "claude-code",
      originatingClient: { name: "hydra-acp-tui" },
      interactive: true,
    });
    const id = session.sessionId;

    await manager.reapIfOrphanedNonInteractive(id);

    expect(manager.get(id)).toBeDefined();
  });

  it("reaps an orphaned never-prompted non-cat session (interactive===undefined)", async () => {
    const { manager } = makeCreateManager();
    const session = await manager.create({
      cwd: REAP_CWD,
      agentId: "claude-code",
      originatingClient: { name: "hydra-acp-tui" },
    });
    const id = session.sessionId;
    expect(session.interactive).toBeUndefined();
    expect(session.attachedCount).toBe(0);

    await manager.reapIfOrphanedNonInteractive(id);

    // Never promoted to interactive → reaped, cold record kept.
    expect(manager.get(id)).toBeUndefined();
    expect(await manager.loadFromDisk(id)).toBeDefined();
  });

  it("leaves a session that was promoted to interactive by a real prompt", async () => {
    const { manager } = makeCreateManager();
    const session = await manager.create({
      cwd: REAP_CWD,
      agentId: "claude-code",
      originatingClient: { name: "hydra-acp-tui" },
    });
    const id = session.sessionId;
    expect(session.interactive).toBeUndefined();

    const { JsonRpcConnection } = await import("../acp/connection.js");
    const { makeControlledStream } = await import(
      "../__tests__/test-utils.js"
    );
    const stream = makeControlledStream();
    const conn = new JsonRpcConnection(stream);
    await session.attach({ clientId: "c1", connection: conn }, "full");
    await session.prompt("c1", {
      prompt: [{ type: "text", text: "a real, non-ancillary prompt" }],
    });
    expect(session.interactive).toBe(true);
    session.detach("c1");
    expect(session.attachedCount).toBe(0);

    await manager.reapIfOrphanedNonInteractive(id);

    expect(manager.get(id)).toBeDefined();
  });

  it("does not reap while another client is still attached", async () => {
    const { manager } = makeCreateManager();
    const session = await manager.create({
      cwd: REAP_CWD,
      agentId: "claude-code",
      originatingClient: { name: HYDRA_CAT_CLIENT_NAME },
    });
    const id = session.sessionId;
    const { JsonRpcConnection } = await import("../acp/connection.js");
    const { makeControlledStream } = await import(
      "../__tests__/test-utils.js"
    );
    const stream = makeControlledStream();
    const conn = new JsonRpcConnection(stream);
    await session.attach({ clientId: "c1", connection: conn }, "full");
    expect(session.attachedCount).toBe(1);

    await manager.reapIfOrphanedNonInteractive(id);

    expect(manager.get(id)).toBeDefined();
  });
});

describe("SessionManager: history persistence", () => {
  let tmpHome: string;
  let mocks: MockAgentControls[];
  let manager: SessionManager;

  beforeEach(() => {
    tmpHome = process.env.HYDRA_ACP_HOME!;
    mocks = [];
    manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => {
        const m = makeMockAgent({ agentId: "claude-code", cwd: W_CWD });
        mocks.push(m);
        const requestMock = m.agent.connection.request as ReturnType<
          typeof vi.fn
        >;
        // initialize + (session/new on create, session/load on resurrect).
        requestMock
          .mockResolvedValueOnce({ protocolVersion: 1 })
          .mockResolvedValueOnce({ sessionId: "u_freshly_loaded" });
        return m.agent;
      },
    );
  });

  // Helper: history-store appends are fire-and-forget, so tests need
  // to give them time to settle before reading back.
  async function flushHistoryWrites(): Promise<void> {
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
  }

  it("persists broadcast notifications to disk and serves them on getHistory", async () => {
    const session = await manager.create({
      cwd: W_CWD,
      agentId: "claude-code",
    });
    const m = mocks[0]!;
    m.triggerNotification("session/update", {
      sessionId: session.upstreamSessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "hello world" },
      },
    });
    await flushHistoryWrites();

    const history = await manager.getHistory(session.sessionId);
    expect(history).toBeDefined();
    const chunk = history!.find(
      (e) =>
        (e.params as { update?: { sessionUpdate?: string } }).update
          ?.sessionUpdate === "agent_message_chunk",
    );
    expect(chunk).toBeDefined();
    // Persisted form has the hydra sessionId substituted in (rewriteForClient).
    expect((chunk!.params as { sessionId: string }).sessionId).toBe(
      session.sessionId,
    );
  });

  it("replays the persisted history to the next attaching client after resurrect", async () => {
    // First incarnation: emit a notification, then idle-close (no record delete).
    const live = await manager.create({ cwd: W_CWD, agentId: "claude-code" });
    const sessionId = live.sessionId;
    mocks[0]!.triggerNotification("session/update", {
      sessionId: live.upstreamSessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "first turn output" },
      },
    });
    await flushHistoryWrites();
    await live.close({ deleteRecord: false });

    // Resurrect via the loadFromDisk path (no resume hints).
    const resumeParams = await manager.loadFromDisk(sessionId);
    expect(resumeParams).toBeDefined();

    const revived = await manager.resurrect(resumeParams!);
    expect(revived.sessionId).toBe(sessionId);

    // Fresh client attaches; replay should include the persisted chunk.
    const { JsonRpcConnection } = await import("../acp/connection.js");
    const { makeControlledStream } = await import(
      "../__tests__/test-utils.js"
    );
    const stream = makeControlledStream();
    const conn = new JsonRpcConnection(stream);
    const { entries: replay } = await revived.attach(
      { clientId: "c1", connection: conn },
      "full",
    );

    const replayedChunk = replay.find(
      (e) =>
        (e.params as { update?: { sessionUpdate?: string } }).update
          ?.sessionUpdate === "agent_message_chunk",
    );
    expect(replayedChunk).toBeDefined();
    expect(
      (replayedChunk!.params as { update: { content: { text: string } } })
        .update.content.text,
    ).toBe("first turn output");
  });

  it("drops the agent's session/load replay instead of re-recording it (regression: doubled history every resurrect)", async () => {
    // First incarnation: emit one real chunk that legitimately lands in
    // history, then idle-close so the disk record sticks around.
    const live = await manager.create({ cwd: W_CWD, agentId: "claude-code" });
    const sessionId = live.sessionId;
    const upstream = live.upstreamSessionId;
    mocks[0]!.triggerNotification("session/update", {
      sessionId: upstream,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "original turn output" },
      },
    });
    await vi.waitFor(async () => {
      expect(await manager.getHistory(sessionId)).not.toHaveLength(0);
    });
    await live.close({ deleteRecord: false });

    // Fresh SessionManager whose session/load mock simulates the
    // ACP-spec behavior: agent re-emits the conversation via
    // session/update notifications before its session/load reply
    // returns. Those land in the connection's pre-handler buffer.
    // Without drainBuffered, wireAgent's subscription would flush
    // them through recordAndBroadcast and double the on-disk log.
    const replayMgr = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => {
        const m = makeMockAgent({ agentId: "claude-code", cwd: W_CWD });
        mocks.push(m);
        const requestMock = m.agent.connection.request as ReturnType<
          typeof vi.fn
        >;
        requestMock
          .mockResolvedValueOnce({ protocolVersion: 1 })
          .mockImplementationOnce(async (method: string) => {
            if (method === "session/load") {
              m.triggerNotification("session/update", {
                sessionId: upstream,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: {
                    type: "text",
                    text: "REPLAYED — should not be recorded",
                  },
                },
              });
            }
            return {};
          });
        return m.agent;
      },
    );

    await replayMgr.resurrect({
      hydraSessionId: sessionId,
      upstreamSessionId: upstream,
      agentId: "claude-code",
      cwd: W_CWD,
    });
    await flushHistoryWrites();

    const history = await replayMgr.getHistory(sessionId);
    expect(history).toBeDefined();
    const chunks = history!.filter(
      (e) =>
        (e.params as { update?: { sessionUpdate?: string } }).update
          ?.sessionUpdate === "agent_message_chunk",
    );
    expect(chunks).toHaveLength(1);
    expect(
      (chunks[0]!.params as { update: { content: { text: string } } }).update
        .content.text,
    ).toBe("original turn output");
  });

  it("loads history from disk on resume-hints resurrect (regression: hints used to skip the disk load)", async () => {
    // Pre-create + emit a chunk so a history file exists on disk.
    const live = await manager.create({ cwd: W_CWD, agentId: "claude-code" });
    const sessionId = live.sessionId;
    mocks[0]!.triggerNotification("session/update", {
      sessionId: live.upstreamSessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "should replay even on hints path" },
      },
    });
    await flushHistoryWrites();
    await live.close({ deleteRecord: false });

    // Hints-style resurrect (no seedHistory passed). History still
    // comes from the on-disk store via the Session's historyStore.
    const revived = await manager.resurrect({
      hydraSessionId: sessionId,
      upstreamSessionId: "u_freshly_loaded",
      agentId: "claude-code",
      cwd: W_CWD,
    });

    const { JsonRpcConnection } = await import("../acp/connection.js");
    const { makeControlledStream } = await import(
      "../__tests__/test-utils.js"
    );
    const stream = makeControlledStream();
    const conn = new JsonRpcConnection(stream);
    const { entries: replay } = await revived.attach(
      { clientId: "c1", connection: conn },
      "full",
    );

    const hasChunk = replay.some(
      (e) =>
        (e.params as { update?: { sessionUpdate?: string } }).update
          ?.sessionUpdate === "agent_message_chunk",
    );
    expect(hasChunk).toBe(true);
  });

  it("self-heals a missing title from the first prompt in history on loadFromDisk", async () => {
    const live = await manager.create({ cwd: W_CWD, agentId: "claude-code" });
    const sessionId = live.sessionId;
    // Drive a prompt_received into history without the in-memory title
    // path firing setTitle's persist hook — simulate the race that
    // leaves the title in memory but not on disk by clearing it before
    // close.
    mocks[0]!.triggerNotification("session/update", {
      sessionId: live.upstreamSessionId,
      update: {
        sessionUpdate: "prompt_received",
        prompt: [{ type: "text", text: "implement the cache layer" }],
      },
    });
    await flushHistoryWrites();
    // Mimic the persisted-without-title state by stripping title from
    // meta.json directly (would require the SessionStore but we'll
    // approximate via a fresh resurrect path).
    await live.close({ deleteRecord: false });

    // Wipe the title field on disk to simulate the lost-title state.
    const metaPath = path.join(
      tmpHome,
      "sessions",
      sessionId,
      "meta.json",
    );
    const raw = await fs.readFile(metaPath, "utf8");
    const parsed = JSON.parse(raw);
    delete parsed.title;
    await fs.writeFile(metaPath, JSON.stringify(parsed, null, 2) + "\n");

    const resumeParams = await manager.loadFromDisk(sessionId);
    expect(resumeParams?.title).toBe("implement the cache layer");
  });

  it("skips slash commands and peer prompts when deriving a title on loadFromDisk", async () => {
    // The live heuristic declines both (administrative, and not this
    // person's summary of their own session), so the cold path must
    // agree. Without the slash rule, a session that opened with
    // `/hydra workspace start` — left untitled by the live path — gets
    // titled with the literal command text by the next cold load.
    const live = await manager.create({ cwd: W_CWD, agentId: "claude-code" });
    const sessionId = live.sessionId;
    for (const update of [
      {
        sessionUpdate: "prompt_received",
        prompt: [{ type: "text", text: "/hydra workspace start" }],
      },
      {
        sessionUpdate: "prompt_received",
        prompt: [{ type: "text", text: "heads up: I changed flush()" }],
        sentBy: { clientId: "c_peer", fromSession: "hydra_session_peer" },
      },
      {
        // emitToQueue injection: machine traffic that bypasses
        // Session.prompt, so the live heuristic never sees it and only
        // this path can exclude it.
        sessionUpdate: "prompt_received",
        prompt: [{ type: "text", text: "Workspace changed; re-read the tree." }],
        sentBy: { clientId: "transformer:hydra-acp-observe", name: "hydra-acp-observe" },
      },
      {
        sessionUpdate: "prompt_received",
        prompt: [{ type: "text", text: "now fix the parser bug" }],
      },
    ]) {
      mocks[0]!.triggerNotification("session/update", {
        sessionId: live.upstreamSessionId,
        update,
      });
    }
    await flushHistoryWrites();
    await live.close({ deleteRecord: false });

    const metaPath = path.join(tmpHome, "sessions", sessionId, "meta.json");
    const parsed = JSON.parse(await fs.readFile(metaPath, "utf8"));
    delete parsed.title;
    await fs.writeFile(metaPath, JSON.stringify(parsed, null, 2) + "\n");

    const resumeParams = await manager.loadFromDisk(sessionId);
    expect(resumeParams?.title).toBe("now fix the parser bug");
  });

  it("preserves createdAt across resurrect (regression: attachManagerHooks used to reset it)", async () => {
    const live = await manager.create({ cwd: W_CWD, agentId: "claude-code" });
    const sessionId = live.sessionId;
    const original = await manager.loadFromDisk(sessionId);
    const originalCreatedAt = original?.createdAt;
    expect(originalCreatedAt).toBeDefined();

    // Force the second clock tick before resurrect so a regression
    // (createdAt = new Date().toISOString()) would change the value.
    await new Promise((r) => setTimeout(r, 20));
    await live.close({ deleteRecord: false });
    const revived = await manager.resurrect({
      hydraSessionId: sessionId,
      upstreamSessionId: "u_resurrected",
      agentId: "claude-code",
      cwd: W_CWD,
      title: original?.title,
      createdAt: original?.createdAt,
    });
    void revived;

    const after = await manager.loadFromDisk(sessionId);
    expect(after?.createdAt).toBe(originalCreatedAt);
  });

  it("deletes the history file when the session record is destroyed", async () => {
    const session = await manager.create({
      cwd: W_CWD,
      agentId: "claude-code",
    });
    mocks[0]!.triggerNotification("session/update", {
      sessionId: session.upstreamSessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "x" },
      },
    });
    await flushHistoryWrites();
    const historyPath = path.join(
      tmpHome,
      "sessions",
      session.sessionId,
      "history.jsonl",
    );
    // Ensure the history file exists before close.
    const before = await manager.getHistory(session.sessionId);
    expect((before ?? []).length).toBeGreaterThan(0);

    await session.close({ deleteRecord: true });

    // Poll briefly because close handlers run fire-and-forget.
    // 200ms was not enough on a Windows runner, where a deletion can wait
    // on a handle the writer has not dropped yet.
    let exists = true;
    for (let i = 0; i < 60; i++) {
      try {
        await fs.access(historyPath);
      } catch {
        exists = false;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(exists).toBe(false);
  });

  it("preserves the history file across idle close (deleteRecord: false)", async () => {
    const session = await manager.create({
      cwd: W_CWD,
      agentId: "claude-code",
    });
    mocks[0]!.triggerNotification("session/update", {
      sessionId: session.upstreamSessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "preserved" },
      },
    });
    await flushHistoryWrites();
    await session.close({ deleteRecord: false });

    const history = await manager.getHistory(session.sessionId);
    expect(history).toBeDefined();
    const chunk = history!.find(
      (e) =>
        (e.params as { update?: { sessionUpdate?: string } }).update
          ?.sessionUpdate === "agent_message_chunk",
    );
    expect(chunk).toBeDefined();
  });

  describe("snapshot state (model/mode/commands) in meta.json", () => {
    // persistSnapshot is fire-and-forget (read + write hops on top of
    // the notification dispatch). Poll loadFromDisk until the expected
    // shape arrives or we run out of attempts.
    async function eventually<T>(
      check: () => Promise<T | undefined>,
      pred: (v: T | undefined) => boolean,
    ): Promise<T | undefined> {
      // Returns as soon as the predicate holds, so a generous ceiling costs
      // nothing on a fast disk. 30x10ms was not long enough for the meta
      // write to land on a Windows runner.
      //
      // Waits are longer rather than more numerous on purpose: each check
      // opens meta.json while the writer is renaming onto it, which Windows
      // is far less tolerant of than POSIX. A first pass at this kept the
      // 10ms interval and simply raised the count, and a neighbouring test
      // that had been passing started failing.
      for (let i = 0; i < 60; i++) {
        const v = await check();
        if (pred(v)) {
          return v;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      return check();
    }

    it("persists current_model_update + current_mode_update into meta.json", async () => {
      const session = await manager.create({
        cwd: W_CWD,
        agentId: "claude-code",
      });
      const m = mocks[0]!;
      m.triggerNotification("session/update", {
        sessionId: session.upstreamSessionId,
        update: { sessionUpdate: "_hydra_current_model_update", currentModel: "sonnet-4.6" },
      });
      m.triggerNotification("session/update", {
        sessionId: session.upstreamSessionId,
        update: { sessionUpdate: "current_mode_update", currentMode: "plan" },
      });
      // Sanity check: in-memory Session state should reflect the
      // notifications synchronously — handler dispatch is direct.
      expect(session.currentModel).toBe("sonnet-4.6");
      expect(session.currentMode).toBe("plan");

      const params = await eventually(
        () => manager.loadFromDisk(session.sessionId),
        (p) => p?.currentModel === "sonnet-4.6" && p?.currentMode === "plan",
      );
      expect(params?.currentModel).toBe("sonnet-4.6");
      expect(params?.currentMode).toBe("plan");
    });

    it("persists agent-emitted available_commands_update into meta.json", async () => {
      const session = await manager.create({
        cwd: W_CWD,
        agentId: "claude-code",
      });
      mocks[0]!.triggerNotification("session/update", {
        sessionId: session.upstreamSessionId,
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [
            { name: "create_plan", description: "Plan a thing" },
            { name: "research" },
          ],
        },
      });

      const params = await eventually(
        () => manager.loadFromDisk(session.sessionId),
        (p) => (p?.agentCommands?.length ?? 0) === 2,
      );
      expect(params?.agentCommands).toEqual([
        { name: "create_plan", description: "Plan a thing" },
        { name: "research" },
      ]);
    });

    it("filters snapshot updates out of history (transcript stays focused on conversation)", async () => {
      const session = await manager.create({
        cwd: W_CWD,
        agentId: "claude-code",
      });
      mocks[0]!.triggerNotification("session/update", {
        sessionId: session.upstreamSessionId,
        update: { sessionUpdate: "_hydra_current_model_update", currentModel: "x" },
      });
      mocks[0]!.triggerNotification("session/update", {
        sessionId: session.upstreamSessionId,
        update: { sessionUpdate: "current_mode_update", currentMode: "y" },
      });
      mocks[0]!.triggerNotification("session/update", {
        sessionId: session.upstreamSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "this stays in history" },
        },
      });
      await flushHistoryWrites();

      const history = await manager.getHistory(session.sessionId);
      const kinds = (history ?? []).map(
        (e) =>
          (e.params as { update?: { sessionUpdate?: string } }).update
            ?.sessionUpdate,
      );
      expect(kinds).toContain("agent_message_chunk");
      expect(kinds).not.toContain("_hydra_current_model_update");
      expect(kinds).not.toContain("current_mode_update");
      expect(kinds).not.toContain("available_commands_update");
    });

    it("threads snapshot state into the resurrected Session", async () => {
      const live = await manager.create({ cwd: W_CWD, agentId: "claude-code" });
      const sessionId = live.sessionId;
      mocks[0]!.triggerNotification("session/update", {
        sessionId: live.upstreamSessionId,
        update: {
          sessionUpdate: "_hydra_current_model_update",
          currentModel: "opus-4.7",
        },
      });
      mocks[0]!.triggerNotification("session/update", {
        sessionId: live.upstreamSessionId,
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [{ name: "create_plan" }],
        },
      });
      await eventually(
        () => manager.loadFromDisk(sessionId),
        (p) =>
          p?.currentModel === "opus-4.7" &&
          (p?.agentCommands?.length ?? 0) === 1,
      );
      await live.close({ deleteRecord: false });

      const resumeParams = await manager.loadFromDisk(sessionId);
      const revived = await manager.resurrect(resumeParams!);
      expect(revived.currentModel).toBe("opus-4.7");
      const merged = revived.mergedAvailableCommands().map((c) => c.name);
      expect(merged).toContain("create_plan");
      expect(merged).toContain("hydra");
    });

    it("pushes persisted currentMode back to the agent via session/set_mode on resurrect (regression: plan mode silently reverted to default on daemon restart)", async () => {
      const live = await manager.create({ cwd: W_CWD, agentId: "claude-code" });
      const sessionId = live.sessionId;
      mocks[0]!.triggerNotification("session/update", {
        sessionId: live.upstreamSessionId,
        update: {
          sessionUpdate: "current_mode_update",
          currentMode: "plan",
        },
      });
      await eventually(
        () => manager.loadFromDisk(sessionId),
        (p) => p?.currentMode === "plan",
      );
      await live.close({ deleteRecord: false });

      const resumeParams = await manager.loadFromDisk(sessionId);
      const revived = await manager.resurrect(resumeParams!);

      expect(revived.currentMode).toBe("plan");

      // mocks[1] is the freshly spawned agent for the resurrect. The
      // default spawner queue answers initialize + session/load; the
      // set_mode call falls through to the vi.fn() default (undefined),
      // which is a fine response for a void method.
      const requestMock = mocks[1]!.agent.connection.request as ReturnType<
        typeof vi.fn
      >;
      const setModeCall = requestMock.mock.calls.find(
        (c) => c[0] === "session/set_mode",
      );
      expect(setModeCall).toBeDefined();
      expect(setModeCall?.[1]).toMatchObject({
        sessionId: revived.upstreamSessionId,
        modeId: "plan",
      });
    });

    it("skips session/set_mode on resurrect when the agent already reports the persisted mode", async () => {
      // Replace the default spawner so the resurrect agent's session/load
      // returns currentModeId: "plan" — i.e. the agent is already in the
      // mode we want, so no reapply is needed.
      const localMocks: MockAgentControls[] = [];
      let callIndex = 0;
      const localManager = new TrackedSessionManager(
        fakeRegistry([fakeRegistryAgent("claude-code")]),
        () => {
          const m = makeMockAgent({ agentId: "claude-code", cwd: WORK_CWD });
          localMocks.push(m);
          const requestMock = m.agent.connection.request as ReturnType<
            typeof vi.fn
          >;
          if (callIndex === 0) {
            requestMock
              .mockResolvedValueOnce({ protocolVersion: 1 })
              .mockResolvedValueOnce({ sessionId: "u_already_plan" });
          } else {
            requestMock
              .mockResolvedValueOnce({ protocolVersion: 1 })
              .mockResolvedValueOnce({
                sessionId: "u_already_plan",
                currentModeId: "plan",
              });
          }
          callIndex += 1;
          return m.agent;
        },
      );

      const live = await localManager.create({
        cwd: W_CWD,
        agentId: "claude-code",
      });
      const sessionId = live.sessionId;
      localMocks[0]!.triggerNotification("session/update", {
        sessionId: live.upstreamSessionId,
        update: {
          sessionUpdate: "current_mode_update",
          currentMode: "plan",
        },
      });
      await eventually(
        () => localManager.loadFromDisk(sessionId),
        (p) => p?.currentMode === "plan",
      );
      await live.close({ deleteRecord: false });

      const resumeParams = await localManager.loadFromDisk(sessionId);
      const revived = await localManager.resurrect(resumeParams!);
      expect(revived.currentMode).toBe("plan");

      const requestMock = localMocks[1]!.agent.connection.request as ReturnType<
        typeof vi.fn
      >;
      const setModeCall = requestMock.mock.calls.find(
        (c) => c[0] === "session/set_mode",
      );
      expect(setModeCall).toBeUndefined();
    });

    it("skips session/set_mode on resurrect when the persisted mode is not in the agent's advertised modes", async () => {
      // Resurrect agent advertises a single mode "default" — the
      // persisted "plan" is unknown to the new agent, so we should not
      // blindly forward it (would be rejected, or worse, accepted as
      // garbage). Effective mode falls back to the agent's reported
      // mode.
      const localMocks: MockAgentControls[] = [];
      let callIndex = 0;
      const localManager = new TrackedSessionManager(
        fakeRegistry([fakeRegistryAgent("claude-code")]),
        () => {
          const m = makeMockAgent({ agentId: "claude-code", cwd: WORK_CWD });
          localMocks.push(m);
          const requestMock = m.agent.connection.request as ReturnType<
            typeof vi.fn
          >;
          if (callIndex === 0) {
            requestMock
              .mockResolvedValueOnce({ protocolVersion: 1 })
              .mockResolvedValueOnce({ sessionId: "u_no_plan_mode" });
          } else {
            requestMock
              .mockResolvedValueOnce({ protocolVersion: 1 })
              .mockResolvedValueOnce({
                sessionId: "u_no_plan_mode",
                currentModeId: "default",
                availableModes: [{ id: "default" }],
              });
          }
          callIndex += 1;
          return m.agent;
        },
      );

      const live = await localManager.create({
        cwd: W_CWD,
        agentId: "claude-code",
      });
      const sessionId = live.sessionId;
      localMocks[0]!.triggerNotification("session/update", {
        sessionId: live.upstreamSessionId,
        update: {
          sessionUpdate: "current_mode_update",
          currentMode: "plan",
        },
      });
      await eventually(
        () => localManager.loadFromDisk(sessionId),
        (p) => p?.currentMode === "plan",
      );
      await live.close({ deleteRecord: false });

      const resumeParams = await localManager.loadFromDisk(sessionId);
      const revived = await localManager.resurrect(resumeParams!);
      // Falls back to the agent's reported mode rather than the
      // unsupported persisted one.
      expect(revived.currentMode).toBe("default");

      const requestMock = localMocks[1]!.agent.connection.request as ReturnType<
        typeof vi.fn
      >;
      const setModeCall = requestMock.mock.calls.find(
        (c) => c[0] === "session/set_mode",
      );
      expect(setModeCall).toBeUndefined();
    });

    it("persists a non-model/mode config option (e.g. effort) and pushes it back via session/set_config_option on resurrect (regression: effort silently reverted to the agent's default on daemon restart)", async () => {
      // Resurrect agent's session/load advertises "effort" (needed to
      // resolve/validate the persisted value against) but reports it
      // currently on "low" — the persisted "xhigh" from the prior life
      // should get pushed back.
      const localMocks: MockAgentControls[] = [];
      let callIndex = 0;
      const localManager = new TrackedSessionManager(
        fakeRegistry([fakeRegistryAgent("claude-code")]),
        () => {
          const m = makeMockAgent({ agentId: "claude-code", cwd: WORK_CWD });
          localMocks.push(m);
          const requestMock = m.agent.connection.request as ReturnType<
            typeof vi.fn
          >;
          if (callIndex === 0) {
            requestMock
              .mockResolvedValueOnce({ protocolVersion: 1 })
              .mockResolvedValueOnce({ sessionId: "u_effort_restore" });
          } else {
            requestMock
              .mockResolvedValueOnce({ protocolVersion: 1 })
              .mockResolvedValueOnce({
                sessionId: "u_effort_restore",
                configOptions: [
                  {
                    id: "effort",
                    currentValue: "low",
                    options: [{ value: "low" }, { value: "xhigh" }],
                  },
                ],
              });
          }
          callIndex += 1;
          return m.agent;
        },
      );

      const live = await localManager.create({
        cwd: W_CWD,
        agentId: "claude-code",
      });
      const sessionId = live.sessionId;
      // Mirrors the daemon's session/set_config_option WS handler for a
      // non-model/mode configId (acp-ws.ts): apply the agent's reply, then
      // broadcast — that broadcast is what fires the persist hook. A raw
      // agent-emitted config_option_update notification does NOT do this
      // (maybeApplyAgentConfigOption relies on the original frame being
      // relayed as-is), so triggerNotification would not exercise it.
      live.applyAgentConfigOptionResponse(
        {
          configOptions: [
            {
              id: "effort",
              currentValue: "xhigh",
              options: [{ value: "low" }, { value: "xhigh" }],
            },
          ],
        },
        "effort",
      );
      live.broadcastConfigOptions();
      const settled = await eventually(
        () => localManager.loadFromDisk(sessionId),
        (p) => p?.configOptionValues?.effort === "xhigh",
      );
      expect(settled?.configOptionValues?.effort).toBe("xhigh");
      await live.close({ deleteRecord: false });

      const resumeParams = await localManager.loadFromDisk(sessionId);
      const revived = await localManager.resurrect(resumeParams!);
      expect(
        revived.buildConfigOptions().find((o) => o.id === "effort")
          ?.currentValue,
      ).toBe("xhigh");

      const requestMock = localMocks[1]!.agent.connection.request as ReturnType<
        typeof vi.fn
      >;
      const setConfigCall = requestMock.mock.calls.find(
        (c) => c[0] === "session/set_config_option",
      );
      expect(setConfigCall).toBeDefined();
      expect(setConfigCall?.[1]).toMatchObject({
        sessionId: "u_effort_restore",
        configId: "effort",
        value: "xhigh",
      });
    });

    it("requests summarized thinking and the background-task level on both session/new and session/load", async () => {
      // Without an explicit --thinking-display the CLI forces "omitted" for a
      // non-interactive session, so claude streams signature-only thinking
      // blocks with empty text and no agent_thought_chunk ever reaches a
      // client. Both verbs need it: a resurrect that drops the meta comes
      // back with thoughts silently off.
      const localMocks: MockAgentControls[] = [];
      let callIndex = 0;
      const localManager = new TrackedSessionManager(
        fakeRegistry([fakeRegistryAgent("claude-acp")]),
        () => {
          const m = makeMockAgent({ agentId: "claude-acp", cwd: WORK_CWD });
          localMocks.push(m);
          const requestMock = m.agent.connection.request as ReturnType<typeof vi.fn>;
          requestMock
            .mockResolvedValueOnce({ protocolVersion: 1 })
            .mockResolvedValueOnce({ sessionId: "u_think" });
          callIndex += 1;
          return m.agent;
        },
      );

      const live = await localManager.create({ cwd: W_CWD, agentId: "claude-acp" });
      const sessionId = live.sessionId;
      const newMock = localMocks[0]!.agent.connection.request as ReturnType<typeof vi.fn>;
      const newCall = newMock.mock.calls.find((c) => c[0] === "session/new");
      expect(newCall?.[1]).toMatchObject({
        _meta: {
          claudeCode: {
            options: { extraArgs: { "thinking-display": "summarized" } },
            emitRawSDKMessages: [
              { type: "system", subtype: "background_tasks_changed" },
            ],
          },
        },
      });

      await live.close({ deleteRecord: false });
      const resumeParams = await localManager.loadFromDisk(sessionId);
      await localManager.resurrect(resumeParams!);

      const loadMock = localMocks[1]!.agent.connection.request as ReturnType<typeof vi.fn>;
      const loadCall = loadMock.mock.calls.find((c) => c[0] === "session/load");
      expect(loadCall?.[1]).toMatchObject({
        _meta: {
          claudeCode: {
            options: { extraArgs: { "thinking-display": "summarized" } },
            // A resurrect that drops this comes back permanently blind to
            // background-task endings, silently falling back to the edge
            // inference that can only ever overstate.
            emitRawSDKMessages: [
              { type: "system", subtype: "background_tasks_changed" },
            ],
          },
        },
      });
      expect(callIndex).toBe(2);
    });

    it("sends no _meta to agents that don't read claudeCode options", async () => {
      const localMocks: MockAgentControls[] = [];
      const localManager = new TrackedSessionManager(
        fakeRegistry([fakeRegistryAgent("opencode")]),
        () => {
          const m = makeMockAgent({ agentId: "opencode", cwd: WORK_CWD });
          localMocks.push(m);
          const requestMock = m.agent.connection.request as ReturnType<typeof vi.fn>;
          requestMock
            .mockResolvedValueOnce({ protocolVersion: 1 })
            .mockResolvedValueOnce({ sessionId: "u_oc" });
          return m.agent;
        },
      );

      await localManager.create({ cwd: W_CWD, agentId: "opencode" });
      const newMock = localMocks[0]!.agent.connection.request as ReturnType<typeof vi.fn>;
      const newCall = newMock.mock.calls.find((c) => c[0] === "session/new");
      expect(newCall?.[1]).not.toHaveProperty("_meta");
    });

    it("passes persisted model via _meta to session/load on resurrect (regression: opus[1m] silently reverted to sonnet on daemon restart)", async () => {
      // doResurrect passes _meta.claudeCode.options.model in the session/load
      // call so the agent initializes claude with --model <id> at resume time —
      // equivalent to `claude --resume --model opus`. The session model is then
      // whatever the agent reports back (which should now be opus).
      const localMocks: MockAgentControls[] = [];
      let callIndex = 0;
      const localManager = new TrackedSessionManager(
        fakeRegistry([fakeRegistryAgent("claude-acp")]),
        () => {
          const m = makeMockAgent({ agentId: "claude-acp", cwd: WORK_CWD });
          localMocks.push(m);
          const requestMock = m.agent.connection.request as ReturnType<typeof vi.fn>;
          if (callIndex === 0) {
            // create(): initialize + session/new
            requestMock
              .mockResolvedValueOnce({ protocolVersion: 1 })
              .mockResolvedValueOnce({ sessionId: "u_orig" });
          } else {
            // resurrect's session/load agent: reports opus[1m] (agent honored _meta)
            requestMock
              .mockResolvedValueOnce({ protocolVersion: 1 })
              .mockResolvedValueOnce({ sessionId: "u_orig", currentModelId: "opus[1m]" });
          }
          callIndex += 1;
          return m.agent;
        },
      );

      const live = await localManager.create({ cwd: W_CWD, agentId: "claude-acp" });
      const sessionId = live.sessionId;
      localMocks[0]!.triggerNotification("session/update", {
        sessionId: live.upstreamSessionId,
        update: { sessionUpdate: "_hydra_current_model_update", currentModel: "opus[1m]" },
      });
      await eventually(
        () => localManager.loadFromDisk(sessionId),
        (p) => p?.currentModel === "opus[1m]",
      );
      await live.close({ deleteRecord: false });

      const resumeParams = await localManager.loadFromDisk(sessionId);
      const revived = await localManager.resurrect(resumeParams!);

      // The session/load call must include _meta with the persisted model.
      const loadAgentMock = localMocks[1]!.agent.connection.request as ReturnType<typeof vi.fn>;
      const loadCall = loadAgentMock.mock.calls.find((c) => c[0] === "session/load");
      expect(loadCall?.[1]).toMatchObject({
        _meta: { claudeCode: { options: { model: "opus[1m]" } } },
      });
      // Session uses whatever model the agent reported after session/load.
      expect(revived.currentModel).toBe("opus[1m]");
    });

    it("skips session/set_model on resurrect when the agent already reports the persisted model", async () => {
      const localMocks: MockAgentControls[] = [];
      let callIndex = 0;
      const localManager = new TrackedSessionManager(
        fakeRegistry([fakeRegistryAgent("claude-code")]),
        () => {
          const m = makeMockAgent({ agentId: "claude-code", cwd: WORK_CWD });
          localMocks.push(m);
          const requestMock = m.agent.connection.request as ReturnType<
            typeof vi.fn
          >;
          if (callIndex === 0) {
            requestMock
              .mockResolvedValueOnce({ protocolVersion: 1 })
              .mockResolvedValueOnce({ sessionId: "u_already_opus" });
          } else {
            requestMock
              .mockResolvedValueOnce({ protocolVersion: 1 })
              .mockResolvedValueOnce({
                sessionId: "u_already_opus",
                currentModelId: "opus[1m]",
              });
          }
          callIndex += 1;
          return m.agent;
        },
      );

      const live = await localManager.create({
        cwd: W_CWD,
        agentId: "claude-code",
      });
      const sessionId = live.sessionId;
      localMocks[0]!.triggerNotification("session/update", {
        sessionId: live.upstreamSessionId,
        update: {
          sessionUpdate: "_hydra_current_model_update",
          currentModel: "opus[1m]",
        },
      });
      await eventually(
        () => localManager.loadFromDisk(sessionId),
        (p) => p?.currentModel === "opus[1m]",
      );
      await live.close({ deleteRecord: false });

      const resumeParams = await localManager.loadFromDisk(sessionId);
      const revived = await localManager.resurrect(resumeParams!);
      expect(revived.currentModel).toBe("opus[1m]");

      const requestMock = localMocks[1]!.agent.connection.request as ReturnType<
        typeof vi.fn
      >;
      const setModelCall = requestMock.mock.calls.find(
        (c) => c[0] === "session/set_model",
      );
      expect(setModelCall).toBeUndefined();
    });

    it("falls back to agent-reported model when both _meta and set_model are rejected", async () => {
      // Agent reports a different model from session/load AND rejects set_model.
      // doResurrect should fall back to whatever the agent actually reported.
      const localMocks: MockAgentControls[] = [];
      let callIndex = 0;
      const localManager = new TrackedSessionManager(
        fakeRegistry([fakeRegistryAgent("claude-code")]),
        () => {
          const m = makeMockAgent({ agentId: "claude-code", cwd: WORK_CWD });
          localMocks.push(m);
          const requestMock = m.agent.connection.request as ReturnType<typeof vi.fn>;
          if (callIndex === 0) {
            requestMock
              .mockResolvedValueOnce({ protocolVersion: 1 })
              .mockResolvedValueOnce({ sessionId: "u_orig" });
          } else {
            // session/load reports wrong model; set_model then rejects
            requestMock
              .mockResolvedValueOnce({ protocolVersion: 1 })
              .mockResolvedValueOnce({ sessionId: "u_orig", currentModelId: "sonnet" })
              .mockImplementationOnce((method: string) => {
                if (method === "session/set_model")
                  return Promise.reject(new Error("unknown model"));
                return Promise.resolve({});
              });
          }
          callIndex += 1;
          return m.agent;
        },
      );

      const live = await localManager.create({ cwd: W_CWD, agentId: "claude-code" });
      const sessionId = live.sessionId;
      localMocks[0]!.triggerNotification("session/update", {
        sessionId: live.upstreamSessionId,
        update: { sessionUpdate: "_hydra_current_model_update", currentModel: "opus[1m]" },
      });
      await eventually(
        () => localManager.loadFromDisk(sessionId),
        (p) => p?.currentModel === "opus[1m]",
      );
      await live.close({ deleteRecord: false });

      const resumeParams = await localManager.loadFromDisk(sessionId);
      const revived = await localManager.resurrect(resumeParams!);
      // Both _meta and set_model failed — session uses what the agent reported.
      expect(revived.currentModel).toBe("sonnet");
    });

    it("restores persisted model via set_model when agent reports wrong model on session/load (codex-acp path)", async () => {
      // codex-acp has no _meta extension, so it boots its default model after
      // session/load. doResurrect calls set_model as a fallback to push the
      // persisted model back. When set_model succeeds the session uses the
      // persisted model, not the agent's default.
      const localMocks: MockAgentControls[] = [];
      let callIndex = 0;
      const localManager = new TrackedSessionManager(
        fakeRegistry([fakeRegistryAgent("codex-acp")]),
        () => {
          const m = makeMockAgent({ agentId: "codex-acp", cwd: WORK_CWD });
          localMocks.push(m);
          const requestMock = m.agent.connection.request as ReturnType<typeof vi.fn>;
          if (callIndex === 0) {
            requestMock
              .mockResolvedValueOnce({ protocolVersion: 1 })
              .mockResolvedValueOnce({ sessionId: "u_codex" });
          } else {
            // session/load: agent boots default (gpt-5.4/medium) ignoring model
            requestMock
              .mockResolvedValueOnce({ protocolVersion: 1 })
              .mockResolvedValueOnce({ sessionId: "u_codex", currentModelId: "gpt-5.4/medium" });
            // set_model accepts the persisted model
          }
          callIndex += 1;
          return m.agent;
        },
      );

      const live = await localManager.create({ cwd: W_CWD, agentId: "codex-acp" });
      const sessionId = live.sessionId;
      localMocks[0]!.triggerNotification("session/update", {
        sessionId: live.upstreamSessionId,
        update: { sessionUpdate: "_hydra_current_model_update", currentModel: "gpt-5" },
      });
      await eventually(
        () => localManager.loadFromDisk(sessionId),
        (p) => p?.currentModel === "gpt-5",
      );
      await live.close({ deleteRecord: false });

      const resumeParams = await localManager.loadFromDisk(sessionId);
      const revived = await localManager.resurrect(resumeParams!);
      // set_model succeeded — session uses the persisted model.
      expect(revived.currentModel).toBe("gpt-5");

      const requestMock = localMocks[1]!.agent.connection.request as ReturnType<typeof vi.fn>;
      const setModelCall = requestMock.mock.calls.find((c) => c[0] === "session/set_model");
      expect(setModelCall?.[1]).toMatchObject({ modelId: "gpt-5" });
    });

    it("preserves cumulative cost across resurrect (regression: meta.json overwritten with raw cost after restart)", async () => {
      const live = await manager.create({ cwd: W_CWD, agentId: "claude-code" });
      const sessionId = live.sessionId;
      mocks[0]!.triggerNotification("session/update", {
        sessionId: live.upstreamSessionId,
        update: {
          sessionUpdate: "usage_update",
          cost: { amount: 3, currency: "USD" },
        },
      });
      await eventually(
        () => manager.loadFromDisk(sessionId),
        (p) =>
          (p?.currentUsage?.cumulativeCost ?? p?.currentUsage?.costAmount) === 3,
      );
      await live.close({ deleteRecord: false });

      const resumeParams = await manager.loadFromDisk(sessionId);
      // loadFromDisk passes the persisted split through untouched. All $3 was
      // spent on the upstream session we are about to reload, so it stays in
      // costAmount; nothing has been retired yet, so cumulativeCost is absent.
      // Session.armCostLedgerProbe needs that distinction to tell a reloading
      // agent's re-reported history apart from genuinely new spend.
      expect(resumeParams?.currentUsage?.costAmount).toBe(3);
      expect(resumeParams?.currentUsage?.cumulativeCost).toBeUndefined();

      const revived = await manager.resurrect(resumeParams!);
      // The currentUsage getter returns the running total (cumulativeCost +
      // raw). With no new usage from the resurrected agent yet, that's the
      // preserved $3.
      expect(revived.currentUsage?.costAmount).toBe(3);
      // The getter strips cumulativeCost so it never leaks to consumers /
      // persistence paths.
      expect(revived.currentUsage?.cumulativeCost).toBeUndefined();

      // A new agent life now reports $0.50 raw — total must be $3.50, not $0.50.
      mocks[1]!.triggerNotification("session/update", {
        sessionId: revived.upstreamSessionId,
        update: {
          sessionUpdate: "usage_update",
          cost: { amount: 0.5, currency: "USD" },
        },
      });
      expect(revived.currentUsage?.costAmount).toBe(3.5);
    });

    it("does not drop currentUsage when resurrectParams is rebuilt with resume-hint identity overrides (regression: src/daemon/acp-ws.ts hydraHints branch)", async () => {
      const live = await manager.create({ cwd: W_CWD, agentId: "claude-code" });
      const sessionId = live.sessionId;
      mocks[0]!.triggerNotification("session/update", {
        sessionId: live.upstreamSessionId,
        update: {
          sessionUpdate: "usage_update",
          cost: { amount: 7.5, currency: "USD" },
        },
      });
      await eventually(
        () => manager.loadFromDisk(sessionId),
        (p) =>
          (p?.currentUsage?.cumulativeCost ?? p?.currentUsage?.costAmount) ===
          7.5,
      );
      await live.close({ deleteRecord: false });

      const fromDisk = await manager.loadFromDisk(sessionId);

      // First: prove the bug. Mirror the PRE-FIX shape of acp-ws.ts's
      // hydraHints branch — a fresh object with selective copies of
      // fromDisk that *omits* currentUsage. The resurrected session
      // should have lost the cumulative.
      const buggyResurrectParams = {
        hydraSessionId: sessionId,
        upstreamSessionId: "u_resume_hint_buggy",
        agentId: "claude-code",
        cwd: W_CWD,
        title: fromDisk?.title,
        agentArgs: fromDisk?.agentArgs,
        currentModel: fromDisk?.currentModel,
        currentMode: fromDisk?.currentMode,
        agentCommands: fromDisk?.agentCommands,
        createdAt: fromDisk?.createdAt,
      };
      let requestMock = mocks[0]!.agent.connection.request as ReturnType<
        typeof vi.fn
      >;
      requestMock
        .mockResolvedValueOnce({ protocolVersion: 1 })
        .mockResolvedValueOnce({ sessionId: "u_resume_hint_buggy" });
      const buggyRevived = await manager.resurrect(buggyResurrectParams);
      expect(buggyRevived.currentUsage?.costAmount).toBeUndefined();
      await buggyRevived.close({ deleteRecord: false });

      // Now the fix: ...fromDisk spread first, identity fields override.
      // Snapshot fields (currentUsage, agentModes, agentModels) flow
      // through, so cumulativeCost survives the resurrect.
      const fromDiskAfterBug = await manager.loadFromDisk(sessionId);
      const fixedResurrectParams = {
        ...fromDiskAfterBug!,
        upstreamSessionId: "u_resume_hint_fixed",
        agentId: "claude-code",
        cwd: W_CWD,
      };
      requestMock = mocks[0]!.agent.connection.request as ReturnType<
        typeof vi.fn
      >;
      requestMock
        .mockResolvedValueOnce({ protocolVersion: 1 })
        .mockResolvedValueOnce({ sessionId: "u_resume_hint_fixed" });
      const fixedRevived = await manager.resurrect(fixedResurrectParams);
      expect(fixedRevived.currentUsage?.costAmount).toBe(7.5);
    });
  });

  describe("getHistory (used by the REST history endpoint)", () => {
    it("returns the persisted history for a hot session (disk is the source of truth)", async () => {
      const session = await manager.create({
        cwd: W_CWD,
        agentId: "claude-code",
      });
      mocks[0]!.triggerNotification("session/update", {
        sessionId: session.upstreamSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "live" },
        },
      });
      await flushHistoryWrites();

      const history = await manager.getHistory(session.sessionId);
      expect(history).toBeDefined();
      const kinds = history!.map(
        (e) =>
          (e.params as { update?: { sessionUpdate?: string } }).update
            ?.sessionUpdate,
      );
      expect(kinds).toContain("agent_message_chunk");
    });

    it("falls back to on-disk history for a cold session", async () => {
      const live = await manager.create({
        cwd: W_CWD,
        agentId: "claude-code",
      });
      const sessionId = live.sessionId;
      mocks[0]!.triggerNotification("session/update", {
        sessionId: live.upstreamSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "persisted" },
        },
      });
      await flushHistoryWrites();
      await live.close({ deleteRecord: false });

      const history = await manager.getHistory(sessionId);
      expect(history).toBeDefined();
      expect(history!.length).toBeGreaterThan(0);
    });

    it("returns undefined for a completely unknown session id", async () => {
      const history = await manager.getHistory("hydra_session_does_not_exist");
      expect(history).toBeUndefined();
    });
  });

  describe("flushMetaWrites", () => {
    it("awaits pending title persistence so a shutdown right after setTitle doesn't lose it", async () => {
      const session = await manager.create({
        cwd: W_CWD,
        agentId: "claude-code",
      });
      // Drive a title set; persistTitle is fire-and-forget.
      mocks[0]!.triggerNotification("session/update", {
        sessionId: session.upstreamSessionId,
        update: {
          sessionUpdate: "session_info_update",
          title: "near-shutdown title",
        },
      });
      // flushMetaWrites is what daemon shutdown calls; after it, disk
      // must reflect the just-set title even though we never awaited
      // anything else.
      await manager.flushMetaWrites();
      const after = await manager.loadFromDisk(session.sessionId);
      expect(after?.title).toBe("near-shutdown title");
    });
  });
});

describe("SessionManager: /hydra agent persistence", () => {
  let tmpHome: string;
  beforeEach(() => {
    tmpHome = process.env.HYDRA_ACP_HOME!;
  });

  it("stamps pendingAgentSwap on the on-disk record when /hydra agent runs (the swap itself is dispatched async via the coordinator)", async () => {
    const oldMock = makeMockAgent({ agentId: "old", cwd: WORK_CWD });
    const handed: MockAgentControls[] = [oldMock];
    let idx = 0;

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("old"), fakeRegistryAgent("new")]),
      () => {
        const m = handed[idx++];
        if (!m) throw new Error("unexpected extra spawner call");
        const requestMock = m.agent.connection.request as ReturnType<typeof vi.fn>;
        requestMock
          .mockResolvedValueOnce({ protocolVersion: 1 })
          .mockResolvedValueOnce({ sessionId: "u_old" });
        return m.agent;
      },
    );

    const session = await manager.create({
      cwd: WORK_CWD,
      agentId: "old",
    });

    // Attach a client so prompt() will accept the slash command.
    const { JsonRpcConnection } = await import("../acp/connection.js");
    const { makeControlledStream } = await import(
      "../__tests__/test-utils.js"
    );
    const stream = makeControlledStream();
    const conn = new JsonRpcConnection(stream);
    await session.attach({ clientId: "c1", connection: conn }, "full");

    await session.prompt("c1", {
      prompt: [{ type: "text", text: "/hydra agent new" }],
    });

    // Live session stays on the original agent — the cross-agent swap is
    // async via the coordinator's synthesis + idle-edge dispatch.
    expect(session.agentId).toBe("old");
    expect(session.upstreamSessionId).toBe("u_old");

    // pendingAgentSwap is the breadcrumb the resume scan reads on
    // daemon restart.  Persistence is fire-and-forget; poll briefly.
    const recordPath = path.join(
      tmpHome,
      "sessions",
      session.sessionId,
      "meta.json",
    );
    // Longer waits rather than more of them, and a tolerant read: each
    // attempt opens meta.json while the writer is renaming onto it, which
    // Windows minds far more than POSIX. A read landing inside that
    // window is a retry, not a failure.
    let record: { agentId?: string; pendingAgentSwap?: string } | undefined;
    for (let i = 0; i < 60; i++) {
      try {
        record = JSON.parse(await fs.readFile(recordPath, "utf8"));
      } catch {
        record = undefined;
      }
      if (record?.pendingAgentSwap === "new") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(record?.pendingAgentSwap).toBe("new");
    expect(record?.agentId).toBe("old");
  });

  it("scheduleCompaction skips synthesis entirely for a session with zero turns, dispatching the swap straight onto the empty tail", async () => {
    const oldMock = makeMockAgent({ agentId: "old", cwd: WORK_CWD });
    const handed: MockAgentControls[] = [oldMock];
    let idx = 0;

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("old"), fakeRegistryAgent("new")]),
      () => {
        const m = handed[idx++];
        if (!m) throw new Error("unexpected extra spawner call");
        const requestMock = m.agent.connection.request as ReturnType<typeof vi.fn>;
        requestMock
          .mockResolvedValueOnce({ protocolVersion: 1 })
          .mockResolvedValueOnce({ sessionId: "u_old" });
        return m.agent;
      },
    );

    const session = await manager.create({
      cwd: WORK_CWD,
      agentId: "old",
    });

    // No prompts sent — the session has zero turns.
    const coordinatorSpy = vi.spyOn(
      SynopsisCoordinator.prototype,
      "scheduleCompaction",
    );
    const dispatchSpy = vi.spyOn(
      manager as unknown as {
        dispatchSynthesisSwap: (...args: unknown[]) => Promise<void>;
      },
      "dispatchSynthesisSwap",
    );

    manager.scheduleCompaction(session.sessionId, { targetAgentId: "new" });

    // The fast-path check is async (reads the record + history off disk);
    // wait for dispatchSynthesisSwap to be called rather than polling a
    // fixed sleep.
    for (let i = 0; i < 200 && dispatchSpy.mock.calls.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(dispatchSpy).toHaveBeenCalledWith(
      session.sessionId,
      undefined,
      0,
      "new",
    );
    expect(coordinatorSpy).not.toHaveBeenCalled();
  });

  it("drops the cached listing once a swap lands, so no client is handed the old agent", async () => {
    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("old"), fakeRegistryAgent("new")]),
      () => {
        throw new Error("unexpected spawner call");
      },
    );
    const internals = manager as unknown as {
      performSynthesisSwap: (...args: unknown[]) => Promise<void>;
      invalidateListCache: () => void;
    };
    const invalidate = vi.spyOn(internals, "invalidateListCache");
    const live = {
      sessionId: "hydra_session_absent",
      swapUpstream: vi.fn().mockResolvedValue(undefined),
    };

    await internals.performSynthesisSwap(live, undefined, 0, 0, "new");

    expect(live.swapUpstream).toHaveBeenCalled();
    expect(invalidate).toHaveBeenCalled();
  });
});

describe("SessionManager: importBundle", () => {
  let tmpHome: string;
  beforeEach(() => {
    tmpHome = process.env.HYDRA_ACP_HOME!;
    void tmpHome;
  });

  function bundleFor(opts: {
    lineageId: string;
    sessionId?: string;
    upstreamSessionId?: string;
    agentId?: string;
    cwd?: string;
    title?: string;
    machine?: string;
    history?: Array<{ method: string; params: unknown; recordedAt: number }>;
    promptHistory?: string[];
    createdAt?: string;
    updatedAt?: string;
    interactive?: boolean;
    originatingClient?: { name: string; version?: string };
  }) {
    return {
      version: 1 as const,
      exportedAt: "2026-05-13T00:00:00.000Z",
      exportedFrom: { hydraVersion: "0.1.0", machine: opts.machine ?? "h" },
      session: {
        sessionId: opts.sessionId ?? "hydra_session_origin",
        lineageId: opts.lineageId,
        ...(opts.upstreamSessionId !== undefined
          ? { upstreamSessionId: opts.upstreamSessionId }
          : {}),
        agentId: opts.agentId ?? "claude-code",
        cwd: opts.cwd ?? WORK_CWD,
        title: opts.title,
        ...(opts.interactive !== undefined
          ? { interactive: opts.interactive }
          : {}),
        ...(opts.originatingClient !== undefined
          ? { originatingClient: opts.originatingClient }
          : {}),
        createdAt: opts.createdAt ?? "2026-05-13T00:00:00.000Z",
        updatedAt: opts.updatedAt ?? "2026-05-13T00:00:00.000Z",
      },
      history: opts.history ?? [],
      ...(opts.promptHistory ? { promptHistory: opts.promptHistory } : {}),
    };
  }

  function noSpawnManager(): SessionManager {
    return new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => {
        throw new Error("spawner should not be called from importBundle alone");
      },
    );
  }

  it("creates a fresh local session for a new bundle (no lineage match)", async () => {
    const manager = noSpawnManager();
    const result = await manager.importBundle(
      bundleFor({ lineageId: "hydra_lineage_aaa" }),
    );
    expect(result.replaced).toBe(false);
    expect(result.importedFromSessionId).toBe("hydra_session_origin");
    expect(result.sessionId).toMatch(/^hydra_session_/);
    expect(result.sessionId).not.toBe("hydra_session_origin");
  });

  it("persists upstreamSessionId='' so the next attach triggers reseed", async () => {
    const manager = noSpawnManager();
    const result = await manager.importBundle(
      bundleFor({ lineageId: "hydra_lineage_b" }),
    );
    const metaPath = path.join(
      process.env.HYDRA_ACP_HOME!,
      "sessions",
      result.sessionId,
      "meta.json",
    );
    const raw = await fs.readFile(metaPath, "utf8");
    const record = JSON.parse(raw);
    expect(record.upstreamSessionId).toBe("");
    expect(record.lineageId).toBe("hydra_lineage_b");
    expect(record.importedFromSessionId).toBe("hydra_session_origin");
  });

  it("persists origin machine and origin upstream id on import", async () => {
    const manager = noSpawnManager();
    const result = await manager.importBundle(
      bundleFor({
        lineageId: "hydra_lineage_origin",
        upstreamSessionId: "agent-side-xyz",
        machine: "build-host",
      }),
    );
    const metaPath = path.join(
      process.env.HYDRA_ACP_HOME!,
      "sessions",
      result.sessionId,
      "meta.json",
    );
    const record = JSON.parse(await fs.readFile(metaPath, "utf8"));
    expect(record.importedFromMachine).toBe("build-host");
    expect(record.importedFromUpstreamSessionId).toBe("agent-side-xyz");
  });

  it("carries the source's raw interactive value rather than forcing true", async () => {
    const manager = noSpawnManager();
    const readInteractive = async (sessionId: string): Promise<unknown> => {
      const metaPath = path.join(
        process.env.HYDRA_ACP_HOME!,
        "sessions",
        sessionId,
        "meta.json",
      );
      const record = JSON.parse(await fs.readFile(metaPath, "utf8"));
      return record.interactive;
    };

    // Real conversation: arrives true → visible immediately.
    const real = await manager.importBundle(
      bundleFor({ lineageId: "hydra_lineage_real", interactive: true }),
    );
    expect(await readInteractive(real.sessionId)).toBe(true);

    // Empty / undecided source: stays undefined (no forced true), so it's
    // hidden until a real turn lands here.
    const empty = await manager.importBundle(
      bundleFor({ lineageId: "hydra_lineage_empty" }),
    );
    expect(await readInteractive(empty.sessionId)).toBeUndefined();
  });

  it("keeps an imported cat session hidden but promotable", async () => {
    const manager = noSpawnManager();
    const result = await manager.importBundle(
      bundleFor({
        lineageId: "hydra_lineage_cat",
        originatingClient: { name: "hydra-acp-cat" },
        history: [
          { method: "session/update", params: { x: 1 }, recordedAt: 1 },
        ],
      }),
    );
    const record = JSON.parse(
      await fs.readFile(
        path.join(
          process.env.HYDRA_ACP_HOME!,
          "sessions",
          result.sessionId,
          "meta.json",
        ),
        "utf8",
      ),
    );
    // Raw value never frozen to false — it stays undefined (promotable)…
    expect(record.interactive).toBeUndefined();
    expect(record.originatingClient).toEqual({ name: "hydra-acp-cat" });
    // …but the read-time resolver still hides it via the cat-name hint
    // even though it has history content.
    expect(effectiveInteractive(record, true)).toBe(false);
  });

  it("stamps history file mtime with the bundle's updatedAt so AGE reflects source activity, not import time", async () => {
    const manager = noSpawnManager();
    const sourceUpdatedAt = "2026-05-13T00:00:00.000Z";
    const result = await manager.importBundle(
      bundleFor({
        lineageId: "hydra_lineage_mtime",
        updatedAt: sourceUpdatedAt,
      }),
    );
    const historyPath = path.join(
      process.env.HYDRA_ACP_HOME!,
      "sessions",
      result.sessionId,
      "history.jsonl",
    );
    const st = await fs.stat(historyPath);
    expect(new Date(st.mtimeMs).toISOString()).toBe(sourceUpdatedAt);

    const metaPath = path.join(
      process.env.HYDRA_ACP_HOME!,
      "sessions",
      result.sessionId,
      "meta.json",
    );
    const record = JSON.parse(await fs.readFile(metaPath, "utf8"));
    expect(record.updatedAt).toBe(sourceUpdatedAt);
  });

  it("preserves origin machine and origin upstream id across --replace", async () => {
    const manager = noSpawnManager();
    const first = await manager.importBundle(
      bundleFor({
        lineageId: "hydra_lineage_rep_origin",
        upstreamSessionId: "agent-1",
        machine: "host-1",
      }),
    );
    await manager.importBundle(
      bundleFor({
        lineageId: "hydra_lineage_rep_origin",
        upstreamSessionId: "agent-2",
        machine: "host-2",
      }),
      { replace: true },
    );
    const metaPath = path.join(
      process.env.HYDRA_ACP_HOME!,
      "sessions",
      first.sessionId,
      "meta.json",
    );
    const record = JSON.parse(await fs.readFile(metaPath, "utf8"));
    expect(record.importedFromMachine).toBe("host-2");
    expect(record.importedFromUpstreamSessionId).toBe("agent-2");
  });

  it("rejects a duplicate import (lineage match) without --replace", async () => {
    const manager = noSpawnManager();
    const first = await manager.importBundle(
      bundleFor({ lineageId: "hydra_lineage_dup" }),
    );
    await expect(
      manager.importBundle(bundleFor({ lineageId: "hydra_lineage_dup" })),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCodes.BundleAlreadyImported,
      existingSessionId: first.sessionId,
    });
  });

  it("overwrites in place with --replace, preserving the local sessionId", async () => {
    const manager = noSpawnManager();
    const first = await manager.importBundle(
      bundleFor({ lineageId: "hydra_lineage_rep", title: "first" }),
    );
    const second = await manager.importBundle(
      bundleFor({ lineageId: "hydra_lineage_rep", title: "second" }),
      { replace: true },
    );
    expect(second.replaced).toBe(true);
    expect(second.sessionId).toBe(first.sessionId);

    const metaPath = path.join(
      process.env.HYDRA_ACP_HOME!,
      "sessions",
      first.sessionId,
      "meta.json",
    );
    const raw = await fs.readFile(metaPath, "utf8");
    const record = JSON.parse(raw);
    expect(record.title).toBe("second");
    expect(record.lineageId).toBe("hydra_lineage_rep");
  });

  it("writes history and prompt-history to disk", async () => {
    const manager = noSpawnManager();
    const result = await manager.importBundle(
      bundleFor({
        lineageId: "hydra_lineage_hist",
        history: [
          {
            method: "session/update",
            params: { update: { sessionUpdate: "prompt_received" } },
            recordedAt: 1,
          },
          {
            method: "session/update",
            params: { update: { sessionUpdate: "agent_message_chunk" } },
            recordedAt: 2,
          },
        ],
        promptHistory: ["one", "two"],
      }),
    );
    const histPath = path.join(
      process.env.HYDRA_ACP_HOME!,
      "sessions",
      result.sessionId,
      "history.jsonl",
    );
    const histRaw = await fs.readFile(histPath, "utf8");
    expect(histRaw.split("\n").filter((l) => l.length > 0)).toHaveLength(2);

    const promptPath = path.join(
      process.env.HYDRA_ACP_HOME!,
      "sessions",
      result.sessionId,
      "prompt-history",
    );
    const promptRaw = await fs.readFile(promptPath, "utf8");
    expect(promptRaw).toContain('"one"');
    expect(promptRaw).toContain('"two"');
  });

  it("persists the caller's cwd override instead of the bundle's recorded cwd", async () => {
    const manager = noSpawnManager();
    const result = await manager.importBundle(
      bundleFor({ lineageId: "hydra_lineage_cwd", cwd: "/home/abakken/dev/owm" }),
      { cwd: "/home/smagnuson/local-target" },
    );
    const metaPath = path.join(
      process.env.HYDRA_ACP_HOME!,
      "sessions",
      result.sessionId,
      "meta.json",
    );
    const record = JSON.parse(await fs.readFile(metaPath, "utf8"));
    expect(record.cwd).toBe("/home/smagnuson/local-target");
  });

  it("honors the cwd override on --replace too", async () => {
    const manager = noSpawnManager();
    const first = await manager.importBundle(
      bundleFor({ lineageId: "hydra_lineage_cwd_rep", cwd: "/orig" }),
    );
    const second = await manager.importBundle(
      bundleFor({ lineageId: "hydra_lineage_cwd_rep", cwd: "/orig" }),
      { replace: true, cwd: "/picked-on-replace" },
    );
    expect(second.replaced).toBe(true);
    expect(second.sessionId).toBe(first.sessionId);

    const metaPath = path.join(
      process.env.HYDRA_ACP_HOME!,
      "sessions",
      first.sessionId,
      "meta.json",
    );
    const record = JSON.parse(await fs.readFile(metaPath, "utf8"));
    expect(record.cwd).toBe("/picked-on-replace");
  });

  it("falls back to the bundle's cwd when no override is given", async () => {
    const manager = noSpawnManager();
    const result = await manager.importBundle(
      bundleFor({ lineageId: "hydra_lineage_no_cwd", cwd: "/bundle-orig" }),
    );
    const metaPath = path.join(
      process.env.HYDRA_ACP_HOME!,
      "sessions",
      result.sessionId,
      "meta.json",
    );
    const record = JSON.parse(await fs.readFile(metaPath, "utf8"));
    expect(record.cwd).toBe("/bundle-orig");
  });

  it("closes a warm session backed by the replaced record and notifies attached clients", async () => {
    // Replace-over-live is the only importBundle path that can yank the
    // session out from under an attached client; assert it broadcasts
    // hydra-acp/session/closed so the TUI's cold-banner handler trips.
    const mock = makeMockAgent({ agentId: "claude-code", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    // bootstrap: initialize + session/new for the resurrect-from-import
    // path. No history in the bundle → seedFromImport is a no-op.
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({ sessionId: "u_live_imported" });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => mock.agent,
    );

    const imported = await manager.importBundle(
      bundleFor({ lineageId: "hydra_lineage_replace_live" }),
    );

    const live = await manager.resurrect({
      hydraSessionId: imported.sessionId,
      upstreamSessionId: "",
      agentId: "claude-code",
      cwd: WORK_CWD,
    });

    const { JsonRpcConnection } = await import("../acp/connection.js");
    const { makeControlledStream } = await import(
      "../__tests__/test-utils.js"
    );
    const stream = makeControlledStream();
    const conn = new JsonRpcConnection(stream);
    await live.attach({ clientId: "c1", connection: conn }, "full");

    const replaced = await manager.importBundle(
      bundleFor({ lineageId: "hydra_lineage_replace_live", title: "second" }),
      { replace: true },
    );
    expect(replaced.replaced).toBe(true);

    const closeMsg = stream.sent.find(
      (m) => "method" in m && m.method === "hydra-acp/session/closed",
    );
    expect(closeMsg).toMatchObject({
      params: { sessionId: imported.sessionId },
    });
    expect(manager.get(imported.sessionId)).toBeUndefined();
  });
});

describe("SessionManager: closeAll", () => {
  it("broadcasts hydra-acp/session/closed to every attached client", async () => {
    // Daemon graceful shutdown calls closeAll; without this, attached
    // clients would just see the WS drop and never the explicit "session
    // is gone" signal that drives the cold banner.
    const mocks: MockAgentControls[] = [];
    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => {
        const m = makeMockAgent({ agentId: "claude-code", cwd: W_CWD });
        mocks.push(m);
        const requestMock = m.agent.connection.request as ReturnType<typeof vi.fn>;
        requestMock
          .mockResolvedValueOnce({ protocolVersion: 1 })
          .mockResolvedValueOnce({ sessionId: `u_${mocks.length}` });
        return m.agent;
      },
    );

    const sessionA = await manager.create({ cwd: W_CWD, agentId: "claude-code" });
    const sessionB = await manager.create({ cwd: W_CWD, agentId: "claude-code" });

    const { JsonRpcConnection } = await import("../acp/connection.js");
    const { makeControlledStream } = await import(
      "../__tests__/test-utils.js"
    );
    const streamA = makeControlledStream();
    const streamB = makeControlledStream();
    await sessionA.attach(
      { clientId: "cA", connection: new JsonRpcConnection(streamA) },
      "full",
    );
    await sessionB.attach(
      { clientId: "cB", connection: new JsonRpcConnection(streamB) },
      "full",
    );

    await manager.closeAll();

    for (const [stream, session] of [
      [streamA, sessionA],
      [streamB, sessionB],
    ] as const) {
      const closeMsg = stream.sent.find(
        (m) => "method" in m && m.method === "hydra-acp/session/closed",
      );
      expect(closeMsg).toMatchObject({
        params: { sessionId: session.sessionId },
      });
    }
    expect(manager.get(sessionA.sessionId)).toBeUndefined();
    expect(manager.get(sessionB.sessionId)).toBeUndefined();
  });
});

describe("SessionManager: resurrect from import", () => {
  it("bootstraps a fresh agent and runs seedFromImport when upstreamSessionId is empty", async () => {
    const mock = makeMockAgent({ agentId: "claude-code", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    // bootstrap: initialize + session/new, then seedFromImport's
    // session/prompt (transcript replay).
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({ sessionId: "u_fresh" })
      .mockResolvedValueOnce({ stopReason: "end_turn" });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => mock.agent,
    );

    // Plant an imported-style record on disk via importBundle.
    const imported = await manager.importBundle({
      version: 1,
      exportedAt: "2026-05-13T00:00:00.000Z",
      exportedFrom: { hydraVersion: "0.1.0", machine: "h" },
      session: {
        sessionId: "hydra_session_origin",
        lineageId: "hydra_lineage_reseed",
        agentId: "claude-code",
        cwd: WORK_CWD,
        createdAt: "2026-05-13T00:00:00.000Z",
        updatedAt: "2026-05-13T00:00:00.000Z",
      },
      // At least one prompt_received entry so buildSwitchTranscript
      // produces non-empty output and triggers runInternalPrompt.
      history: [
        {
          method: "session/update",
          params: {
            update: {
              sessionUpdate: "prompt_received",
              prompt: [{ type: "text", text: "hello" }],
            },
          },
          recordedAt: 1,
        },
      ],
    });

    const session = await manager.resurrect({
      hydraSessionId: imported.sessionId,
      upstreamSessionId: "",
      agentId: "claude-code",
      cwd: WORK_CWD,
    });

    expect(session.upstreamSessionId).toBe("u_fresh");

    // Allow the fire-and-forget seedFromImport to land.
    for (let i = 0; i < 120; i += 1) {
      if (requestMock.mock.calls.length >= 3) {
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(requestMock.mock.calls[0]?.[0]).toBe("initialize");
    expect(requestMock.mock.calls[1]?.[0]).toBe("session/new");
    expect(requestMock.mock.calls[2]?.[0]).toBe("session/prompt");
  });
});

describe("SessionManager: bootstrap failures and unknown ids", () => {
  it("create() rejects and kills the agent when initialize fails", async () => {
    const mocks: MockAgentControls[] = [];
    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => {
        const m = makeMockAgent({ agentId: "claude-code", cwd: W_CWD });
        mocks.push(m);
        const requestMock = m.agent.connection.request as ReturnType<typeof vi.fn>;
        requestMock.mockRejectedValueOnce(new Error("spawn ENOENT: npx-not-found"));
        return m.agent;
      },
    );
    await expect(
      manager.create({ cwd: W_CWD, agentId: "claude-code" }),
    ).rejects.toThrow(/npx-not-found/);
    expect(mocks[0]?.agent.kill).toHaveBeenCalled();
  });

  it("create() rejects and kills the agent when session/new fails", async () => {
    const mocks: MockAgentControls[] = [];
    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => {
        const m = makeMockAgent({ agentId: "claude-code", cwd: W_CWD });
        mocks.push(m);
        const requestMock = m.agent.connection.request as ReturnType<typeof vi.fn>;
        requestMock
          .mockResolvedValueOnce({ protocolVersion: 1 })
          .mockRejectedValueOnce(new Error("session/new rejected: bad model"));
        return m.agent;
      },
    );
    await expect(
      manager.create({ cwd: W_CWD, agentId: "claude-code" }),
    ).rejects.toThrow(/bad model/);
    expect(mocks[0]?.agent.kill).toHaveBeenCalled();
  });

  it("create() rejects when the agent id isn't in the registry", async () => {
    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => makeMockAgent({ agentId: "claude-code", cwd: W_CWD }).agent,
    );
    await expect(
      manager.create({ cwd: W_CWD, agentId: "ghost-agent" }),
    ).rejects.toMatchObject({ code: JsonRpcErrorCodes.AgentNotInstalled });
  });

  it("resurrect() rejects and kills the agent when initialize fails", async () => {
    const mocks: MockAgentControls[] = [];
    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => {
        const m = makeMockAgent({ agentId: "claude-code", cwd: W_CWD });
        mocks.push(m);
        const requestMock = m.agent.connection.request as ReturnType<typeof vi.fn>;
        requestMock.mockRejectedValueOnce(new Error("agent died mid-handshake"));
        return m.agent;
      },
    );
    await expect(
      manager.resurrect({
        hydraSessionId: "sess_init_fail",
        upstreamSessionId: "u_old",
        agentId: "claude-code",
        cwd: W_CWD,
      }),
    ).rejects.toThrow(/died mid-handshake/);
    expect(mocks[0]?.agent.kill).toHaveBeenCalled();
  });

  it("resurrect() throws cleanly when both session/load and the recovery spawn fail", async () => {
    let spawnCount = 0;
    const mocks: MockAgentControls[] = [];
    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => {
        const m = makeMockAgent({ agentId: "claude-code", cwd: W_CWD });
        mocks.push(m);
        const requestMock = m.agent.connection.request as ReturnType<typeof vi.fn>;
        if (spawnCount === 0) {
          requestMock
            .mockResolvedValueOnce({ protocolVersion: 1 })
            .mockRejectedValueOnce(new Error("session/load: no such id"));
        } else {
          requestMock.mockRejectedValueOnce(
            new Error("recovery spawn: agent binary missing"),
          );
        }
        spawnCount += 1;
        return m.agent;
      },
    );
    await expect(
      manager.resurrect({
        hydraSessionId: "sess_cascade",
        upstreamSessionId: "u_gone",
        agentId: "claude-code",
        cwd: W_CWD,
      }),
    ).rejects.toThrow(/agent binary missing/);
    expect(spawnCount).toBe(2);
    expect(mocks[0]?.agent.kill).toHaveBeenCalled();
    expect(mocks[1]?.agent.kill).toHaveBeenCalled();
  });

  it("loadFromDisk returns undefined for an unknown session id", async () => {
    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => makeMockAgent({ agentId: "claude-code", cwd: W_CWD }).agent,
    );
    const result = await manager.loadFromDisk("hydra_session_does_not_exist");
    expect(result).toBeUndefined();
  });

  it("hasRecord returns false for an unknown session id", async () => {
    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => makeMockAgent({ agentId: "claude-code", cwd: W_CWD }).agent,
    );
    expect(await manager.hasRecord("hydra_session_does_not_exist")).toBe(false);
  });

  it("getHistory returns undefined for an unknown session id", async () => {
    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => makeMockAgent({ agentId: "claude-code", cwd: W_CWD }).agent,
    );
    expect(await manager.getHistory("hydra_session_does_not_exist")).toBeUndefined();
  });
});

describe("extractInitialModel", () => {
  it("pulls models.currentModelId (opencode-style)", () => {
    expect(
      extractInitialModel({
        sessionId: "ses_xxx",
        models: {
          currentModelId: "ollama/qwen3:8b",
          availableModels: [{ modelId: "ollama/qwen3:8b" }],
        },
        modes: { availableModes: [], currentModeId: "build" },
      }),
    ).toBe("ollama/qwen3:8b");
  });

  it("pulls _meta.<ns>.modelId when nothing else carries it", () => {
    expect(
      extractInitialModel({
        sessionId: "ses_xxx",
        _meta: {
          opencode: { modelId: "openai/gpt-5-codex", variant: null },
          "hydra-acp": { whatever: 1 },
        },
      }),
    ).toBe("openai/gpt-5-codex");
  });

  it("pulls a top-level currentModelId / currentModel / modelId / model", () => {
    expect(extractInitialModel({ sessionId: "x", currentModelId: "a" })).toBe("a");
    expect(extractInitialModel({ sessionId: "x", currentModel: "b" })).toBe("b");
    expect(extractInitialModel({ sessionId: "x", modelId: "c" })).toBe("c");
    expect(extractInitialModel({ sessionId: "x", model: "d" })).toBe("d");
  });

  it("returns undefined when the response carries no model anywhere", () => {
    expect(
      extractInitialModel({
        sessionId: "ses_xxx",
        agentCapabilities: {},
        _meta: { "hydra-acp": { upstreamSessionId: "u" } },
      }),
    ).toBeUndefined();
  });

  it("ignores blank-string model fields", () => {
    expect(extractInitialModel({ sessionId: "x", currentModel: "   " })).toBeUndefined();
  });
});

describe("extractInitialModels", () => {
  it("pulls top-level availableModels (spec-strict agent)", () => {
    expect(
      extractInitialModels({
        sessionId: "x",
        availableModels: [
          { modelId: "openai/gpt-5", name: "GPT-5" },
          { modelId: "openai/o3" },
        ],
      }),
    ).toEqual([
      { modelId: "openai/gpt-5", name: "GPT-5" },
      { modelId: "openai/o3" },
    ]);
  });

  it("pulls models.availableModels (opencode / claude-agent-acp shape)", () => {
    expect(
      extractInitialModels({
        sessionId: "x",
        models: {
          currentModelId: "ollama/qwen3:8b",
          availableModels: [{ modelId: "ollama/qwen3:8b" }],
        },
      }),
    ).toEqual([{ modelId: "ollama/qwen3:8b" }]);
  });

  it("pulls _meta.<ns>.availableModels when the agent only namespaces it", () => {
    expect(
      extractInitialModels({
        sessionId: "x",
        _meta: {
          opencode: {
            availableModels: [{ modelId: "x" }, { modelId: "y" }],
          },
          "hydra-acp": { upstreamSessionId: "u" },
        },
      }),
    ).toEqual([{ modelId: "x" }, { modelId: "y" }]);
  });

  it("accepts the opencode config-option shape ({ value, name }) interchangeably", () => {
    // parseModelsList is the shared parser so it must accept both
    // { modelId, name } and { value, name }. This guards against a
    // future refactor splitting the two shapes apart.
    expect(
      extractInitialModels({
        sessionId: "x",
        availableModels: [
          { value: "x/y", name: "X over Y" },
          { value: "a/b" },
        ],
      }),
    ).toEqual([{ modelId: "x/y", name: "X over Y" }, { modelId: "a/b" }]);
  });

  it("returns [] when the response carries nothing", () => {
    expect(extractInitialModels({ sessionId: "x" })).toEqual([]);
  });

  it("drops malformed entries silently rather than crashing", () => {
    expect(
      extractInitialModels({
        sessionId: "x",
        availableModels: [
          null,
          "not-an-object",
          { description: "no id" },
          { modelId: "good" },
        ],
      }),
    ).toEqual([{ modelId: "good" }]);
  });
});

describe("SessionManager: sessionDefaults", () => {
  it("issues session/set_model after session/new and seeds currentModel", async () => {
    const mock = makeMockAgent({ agentId: "opencode", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({ sessionId: "u_fresh" })
      .mockResolvedValueOnce({ ok: true });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("opencode")]),
      () => mock.agent,
      undefined,
      { sessionDefaults: { opencode: { model: "openai/gpt-5-codex" } } },
    );

    const session = await manager.create({ cwd: WORK_CWD, agentId: "opencode" });

    expect(requestMock.mock.calls[0]?.[0]).toBe("initialize");
    expect(requestMock.mock.calls[1]?.[0]).toBe("session/new");
    expect(requestMock.mock.calls[2]).toEqual([
      "session/set_model",
      { sessionId: "u_fresh", modelId: "openai/gpt-5-codex" },
    ]);
    expect(session.currentModel).toBe("openai/gpt-5-codex");
  });

  it("does not replay a stale config_option_update over the seeded effort", async () => {
    const mock = makeMockAgent({ agentId: "opencode", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    const effortOpt = (currentValue: string) => ({
      id: "effort",
      name: "Effort",
      category: "thought_level",
      currentValue,
      options: [
        { value: "none", name: "None" },
        { value: "medium", name: "Medium" },
      ],
    });
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({
        sessionId: "u_fresh",
        configOptions: [effortOpt("none")],
      })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ configOptions: [effortOpt("medium")] });
    // The model switch's own notification, still carrying the pre-seed value.
    mock.triggerNotification("session/update", {
      sessionId: "u_fresh",
      update: {
        sessionUpdate: "config_option_update",
        configOptions: [effortOpt("none")],
      },
    });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("opencode")]),
      () => mock.agent,
      undefined,
      {
        sessionDefaults: {
          opencode: { model: "openai/gpt-5-codex", effort: "medium" },
        },
      },
    );

    const session = await manager.create({ cwd: WORK_CWD, agentId: "opencode" });

    expect(session.extraConfigOptionValues()).toEqual({ effort: "medium" });
  });

  it("skips session/set_model when the agent already reports that model", async () => {
    const mock = makeMockAgent({ agentId: "opencode", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({
        sessionId: "u_fresh",
        models: { currentModelId: "openai/gpt-5-codex" },
      });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("opencode")]),
      () => mock.agent,
      undefined,
      { sessionDefaults: { opencode: { model: "openai/gpt-5-codex" } } },
    );

    await manager.create({ cwd: WORK_CWD, agentId: "opencode" });
    expect(requestMock.mock.calls.length).toBe(2);
  });

  it("skips session/set_model when no default model is configured for the agent", async () => {
    const mock = makeMockAgent({ agentId: "claude-code", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({ sessionId: "u_fresh" });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => mock.agent,
      undefined,
      { sessionDefaults: { opencode: { model: "openai/gpt-5-codex" } } },
    );

    await manager.create({ cwd: WORK_CWD, agentId: "claude-code" });
    expect(requestMock.mock.calls.length).toBe(2);
  });

  it("passes persisted model (not sessionDefaults config) to session/load _meta on resurrect for claude-acp", async () => {
    // _meta.claudeCode.options.model must use the persisted model — not sessionDefaults[agentId].model.
    const mocks: ReturnType<typeof makeMockAgent>[] = [];
    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-acp")]),
      () => {
        const m = makeMockAgent({ agentId: "claude-acp", cwd: WORK_CWD });
        mocks.push(m);
        const req = m.agent.connection.request as ReturnType<typeof vi.fn>;
        req
          .mockResolvedValueOnce({ protocolVersion: 1 })
          .mockResolvedValueOnce({ sessionId: "u_loaded" });
        return m.agent;
      },
      undefined,
      { sessionDefaults: { "claude-acp": { model: "sonnet" } } },
    );

    await manager.resurrect({
      hydraSessionId: "sess_hyd",
      upstreamSessionId: "u_loaded",
      agentId: "claude-acp",
      cwd: WORK_CWD,
      currentModel: "opus[1m]",
    });

    const req = mocks[0]!.agent.connection.request as ReturnType<typeof vi.fn>;
    const loadCall = req.mock.calls.find((c) => c[0] === "session/load");
    expect(loadCall?.[1]).toMatchObject({
      _meta: { claudeCode: { options: { model: "opus[1m]" } } },
    });
    expect(loadCall?.[1]._meta?.claudeCode?.options?.model).not.toBe("sonnet");
    // No session/set_mode or session/set_config_option either — resurrect
    // never reads sessionDefaults, only the persisted state.
    expect(req.mock.calls.some((c) => c[0] === "session/set_mode")).toBe(false);
    expect(
      req.mock.calls.some((c) => c[0] === "session/set_config_option"),
    ).toBe(false);
  });

  it("does not inject _meta.claudeCode into session/load for non-claude-acp agents", async () => {
    // opencode and other agents restore model from their own session state;
    // injecting _meta.claudeCode would be noise (and potentially harmful).
    const mocks: ReturnType<typeof makeMockAgent>[] = [];
    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("opencode")]),
      () => {
        const m = makeMockAgent({ agentId: "opencode", cwd: WORK_CWD });
        mocks.push(m);
        const req = m.agent.connection.request as ReturnType<typeof vi.fn>;
        req
          .mockResolvedValueOnce({ protocolVersion: 1 })
          .mockResolvedValueOnce({ sessionId: "u_loaded" });
        return m.agent;
      },
    );

    await manager.resurrect({
      hydraSessionId: "sess_hyd",
      upstreamSessionId: "u_loaded",
      agentId: "opencode",
      cwd: WORK_CWD,
      currentModel: "ncp-anthropic/claude-opus-4-7",
    });

    const req = mocks[0]!.agent.connection.request as ReturnType<typeof vi.fn>;
    const loadCall = req.mock.calls.find((c) => c[0] === "session/load");
    expect(loadCall?.[1]._meta).toBeUndefined();
  });

  it("prefers params.model over sessionDefaults[agentId].model on create", async () => {
    const mock = makeMockAgent({ agentId: "opencode", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({ sessionId: "u_fresh" })
      .mockResolvedValueOnce({ ok: true });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("opencode")]),
      () => mock.agent,
      undefined,
      { sessionDefaults: { opencode: { model: "openai/gpt-5-codex" } } },
    );

    const session = await manager.create({
      cwd: WORK_CWD,
      agentId: "opencode",
      model: "openai/gpt-5",
    });

    expect(requestMock.mock.calls[2]).toEqual([
      "session/set_model",
      { sessionId: "u_fresh", modelId: "openai/gpt-5" },
    ]);
    expect(session.currentModel).toBe("openai/gpt-5");
  });

  it("uses params.model when no default model is configured", async () => {
    const mock = makeMockAgent({ agentId: "claude-code", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({ sessionId: "u_fresh" })
      .mockResolvedValueOnce({ ok: true });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => mock.agent,
      undefined,
      { sessionDefaults: {} },
    );

    await manager.create({
      cwd: WORK_CWD,
      agentId: "claude-code",
      model: "claude-opus-4-7",
    });

    expect(requestMock.mock.calls[2]).toEqual([
      "session/set_model",
      { sessionId: "u_fresh", modelId: "claude-opus-4-7" },
    ]);
  });

  it("falls back to the agent's chosen model when set_model rejects", async () => {
    const mock = makeMockAgent({ agentId: "opencode", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({
        sessionId: "u_fresh",
        models: { currentModelId: "openai/gpt-4o" },
      })
      .mockRejectedValueOnce(new Error("unknown model id"));

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("opencode")]),
      () => mock.agent,
      undefined,
      { sessionDefaults: { opencode: { model: "bogus/no-such-model" } } },
    );

    const session = await manager.create({ cwd: WORK_CWD, agentId: "opencode" });
    expect(session.currentModel).toBe("openai/gpt-4o");
  });

  it("skips session/set_model when sessionDefaults[agentId].model is not in the agent's advertised availableModels", async () => {
    // Regression: with sessionDefaults[opencode].model set to a value
    // that looks like a claude-acp id (e.g. "claude-opus-4-7[1m]" — a
    // real user-config bug we hit), the old code would fire set_model
    // anyway, opencode would silently store garbage as the model id,
    // and every subsequent prompt returned end_turn with no message.
    // Validate against the response's advertised list before firing.
    const mock = makeMockAgent({ agentId: "opencode", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({
        sessionId: "u_fresh",
        models: {
          currentModelId: "ncp-anthropic/claude-opus-4-7",
          availableModels: [
            { modelId: "ncp-anthropic/claude-opus-4-7" },
            { modelId: "openai/gpt-5" },
          ],
        },
      });

    const warnMessages: string[] = [];
    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("opencode")]),
      () => mock.agent,
      undefined,
      // Intentionally a claude-acp-shaped id on an opencode agent.
      {
        sessionDefaults: { opencode: { model: "claude-opus-4-7[1m]" } },
        logger: { info: () => {}, warn: (msg) => warnMessages.push(msg) },
      },
    );

    const session = await manager.create({ cwd: WORK_CWD, agentId: "opencode" });

    // initialize + session/new only — NO session/set_model.
    expect(requestMock.mock.calls.length).toBe(2);
    expect(requestMock.mock.calls.map(([m]) => m)).toEqual([
      "initialize",
      "session/new",
    ]);
    // The session falls through to whatever the agent already picked.
    expect(session.currentModel).toBe("ncp-anthropic/claude-opus-4-7");
    // A warn was emitted so the operator can see why opus wasn't applied.
    expect(warnMessages.length).toBe(1);
    expect(warnMessages[0]).toContain("claude-opus-4-7[1m]");
    expect(warnMessages[0]).toContain("availableModels");
    // And the advertised list propagates into the in-memory snapshot.
    expect(session.availableModels()).toEqual([
      { modelId: "ncp-anthropic/claude-opus-4-7" },
      { modelId: "openai/gpt-5" },
    ]);
  });

  it("resolves a bare sessionDefaults model id to the provider-prefixed advertised id", async () => {
    // The motivating bug: sessionDefaults[pi-dev].model = "claude-opus-4-7"
    // but the agent advertises "anthropic/claude-opus-4-7". The bare id
    // isn't an exact match, but it's the only trailing-segment match, so
    // we resolve it and fire set_model with the advertised id.
    const mock = makeMockAgent({ agentId: "pi-dev", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({
        sessionId: "u_fresh",
        models: {
          currentModelId: "anthropic/claude-opus-4-8",
          availableModels: [
            { modelId: "anthropic/claude-opus-4-7" },
            { modelId: "anthropic/claude-opus-4-8" },
          ],
        },
      })
      .mockResolvedValueOnce({ ok: true });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("pi-dev")]),
      () => mock.agent,
      undefined,
      { sessionDefaults: { "pi-dev": { model: "claude-opus-4-7" } } },
    );

    const session = await manager.create({ cwd: WORK_CWD, agentId: "pi-dev" });

    // set_model fired with the resolved, fully-qualified id.
    expect(requestMock.mock.calls[2]).toEqual([
      "session/set_model",
      { sessionId: "u_fresh", modelId: "anthropic/claude-opus-4-7" },
    ]);
    expect(session.currentModel).toBe("anthropic/claude-opus-4-7");
  });

  it("skips set_model when a bare sessionDefaults model id is ambiguous across providers", async () => {
    const mock = makeMockAgent({ agentId: "opencode", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({
        sessionId: "u_fresh",
        models: {
          currentModelId: "openai/gpt-5",
          availableModels: [
            { modelId: "anthropic/claude-opus-4-7" },
            { modelId: "ncp-anthropic/claude-opus-4-7" },
            { modelId: "openai/gpt-5" },
          ],
        },
      });

    const warnMessages: string[] = [];
    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("opencode")]),
      () => mock.agent,
      undefined,
      {
        sessionDefaults: { opencode: { model: "claude-opus-4-7" } },
        logger: { info: () => {}, warn: (msg) => warnMessages.push(msg) },
      },
    );

    const session = await manager.create({ cwd: WORK_CWD, agentId: "opencode" });

    // No set_model — ambiguous match left untouched.
    expect(requestMock.mock.calls.length).toBe(2);
    expect(session.currentModel).toBe("openai/gpt-5");
    expect(warnMessages.length).toBe(1);
    expect(warnMessages[0]).toContain("ambiguous");
  });

  it("still fires set_model when the agent didn't advertise an availableModels list (pass-through fallback)", async () => {
    // Some agents only announce their model via current_model_update
    // later, not in the session/new response. In that case we can't
    // validate locally — fall back to the previous behavior of
    // forwarding optimistically. The agent's own validation (or
    // silence) is the safety net.
    const mock = makeMockAgent({ agentId: "opencode", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({ sessionId: "u_fresh" })
      .mockResolvedValueOnce({ ok: true });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("opencode")]),
      () => mock.agent,
      undefined,
      { sessionDefaults: { opencode: { model: "openai/gpt-5-codex" } } },
    );

    await manager.create({ cwd: WORK_CWD, agentId: "opencode" });

    expect(requestMock.mock.calls[2]).toEqual([
      "session/set_model",
      { sessionId: "u_fresh", modelId: "openai/gpt-5-codex" },
    ]);
  });

  it("seeds mode after model settles, via session/set_mode", async () => {
    const mock = makeMockAgent({ agentId: "opencode", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({
        sessionId: "u_fresh",
        modes: {
          currentModeId: "default",
          availableModes: [{ id: "default" }, { id: "plan" }],
        },
      })
      .mockResolvedValueOnce({ ok: true }) // session/set_model
      .mockResolvedValueOnce({ ok: true }); // session/set_mode

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("opencode")]),
      () => mock.agent,
      undefined,
      {
        sessionDefaults: {
          opencode: { model: "openai/gpt-5-codex", mode: "plan" },
        },
      },
    );

    const session = await manager.create({ cwd: WORK_CWD, agentId: "opencode" });

    expect(requestMock.mock.calls[2]?.[0]).toBe("session/set_model");
    expect(requestMock.mock.calls[3]).toEqual([
      "session/set_mode",
      { sessionId: "u_fresh", modeId: "plan" },
    ]);
    expect(session.currentMode).toBe("plan");
  });

  it("skips session/set_mode when no default mode is configured", async () => {
    const mock = makeMockAgent({ agentId: "opencode", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({
        sessionId: "u_fresh",
        modes: { currentModeId: "default", availableModes: [{ id: "default" }] },
      });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("opencode")]),
      () => mock.agent,
      undefined,
      { sessionDefaults: {} },
    );

    await manager.create({ cwd: WORK_CWD, agentId: "opencode" });
    expect(requestMock.mock.calls.length).toBe(2);
  });

  it("skips session/set_mode when the configured mode isn't in the agent's advertised availableModes", async () => {
    const mock = makeMockAgent({ agentId: "opencode", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock.mockResolvedValueOnce({ protocolVersion: 1 }).mockResolvedValueOnce({
      sessionId: "u_fresh",
      modes: { currentModeId: "default", availableModes: [{ id: "default" }] },
    });

    const warnMessages: string[] = [];
    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("opencode")]),
      () => mock.agent,
      undefined,
      {
        sessionDefaults: { opencode: { mode: "no-such-mode" } },
        logger: { info: () => {}, warn: (msg) => warnMessages.push(msg) },
      },
    );

    const session = await manager.create({ cwd: WORK_CWD, agentId: "opencode" });

    // initialize + session/new only — NO session/set_mode.
    expect(requestMock.mock.calls.length).toBe(2);
    expect(session.currentMode).toBe("default");
    expect(warnMessages.length).toBe(1);
    expect(warnMessages[0]).toContain("no-such-mode");
    expect(warnMessages[0]).toContain("availableModes");
  });

  it("seeds a generic configId (effort) last, resolving against the current advertised options", async () => {
    const mock = makeMockAgent({ agentId: "claude-acp", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({
        sessionId: "u_fresh",
        configOptions: [
          {
            id: "effort",
            name: "Effort",
            type: "select",
            currentValue: "medium",
            options: [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }],
          },
        ],
      })
      .mockResolvedValueOnce({
        // session/set_config_option reply: the effort options rebuilt
        // for whichever model the session actually landed on.
        configOptions: [
          {
            id: "effort",
            name: "Effort",
            type: "select",
            currentValue: "high",
            options: [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }],
          },
        ],
      });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-acp")]),
      () => mock.agent,
      undefined,
      { sessionDefaults: { "claude-acp": { effort: "high" } } },
    );

    const session = await manager.create({ cwd: WORK_CWD, agentId: "claude-acp" });

    expect(requestMock.mock.calls[2]).toEqual([
      "session/set_config_option",
      { sessionId: "u_fresh", configId: "effort", value: "high" },
    ]);
    expect(
      session.buildConfigOptions().find((o) => o.id === "effort")?.currentValue,
    ).toBe("high");
  });

  it("reflects a seeded config option when the agent reply has no options snapshot", async () => {
    const mock = makeMockAgent({ agentId: "claude-acp", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({
        sessionId: "u_fresh",
        configOptions: [
          {
            id: "effort",
            name: "Effort",
            type: "select",
            currentValue: "none",
            options: [
              { value: "none", name: "None" },
              { value: "max", name: "Max" },
            ],
          },
        ],
      })
      .mockResolvedValueOnce({});

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-acp")]),
      () => mock.agent,
      undefined,
      { sessionDefaults: { "claude-acp": { effort: "max" } } },
    );

    const session = await manager.create({
      cwd: WORK_CWD,
      agentId: "claude-acp",
    });

    expect(requestMock.mock.calls[2]).toEqual([
      "session/set_config_option",
      { sessionId: "u_fresh", configId: "effort", value: "max" },
    ]);
    expect(
      session.buildConfigOptions().find((o) => o.id === "effort")?.currentValue,
    ).toBe("max");
  });

  it("resolves a generic configId value fuzzily against the advertised options", async () => {
    const mock = makeMockAgent({ agentId: "claude-acp", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({
        sessionId: "u_fresh",
        configOptions: [
          {
            id: "effort",
            name: "Effort",
            type: "select",
            currentValue: "anthropic/medium",
            options: [
              { value: "anthropic/medium", name: "Medium" },
              { value: "anthropic/high", name: "High" },
            ],
          },
        ],
      })
      .mockResolvedValueOnce({ ok: true });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-acp")]),
      () => mock.agent,
      undefined,
      { sessionDefaults: { "claude-acp": { effort: "high" } } },
    );

    await manager.create({ cwd: WORK_CWD, agentId: "claude-acp" });

    expect(requestMock.mock.calls[2]).toEqual([
      "session/set_config_option",
      { sessionId: "u_fresh", configId: "effort", value: "anthropic/high" },
    ]);
  });

  it("skips a generic configId the agent doesn't currently advertise", async () => {
    const mock = makeMockAgent({ agentId: "claude-acp", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({ sessionId: "u_fresh", configOptions: [] });

    const warnMessages: string[] = [];
    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-acp")]),
      () => mock.agent,
      undefined,
      {
        sessionDefaults: { "claude-acp": { effort: "high" } },
        logger: { info: () => {}, warn: (msg) => warnMessages.push(msg) },
      },
    );

    await manager.create({ cwd: WORK_CWD, agentId: "claude-acp" });

    expect(requestMock.mock.calls.length).toBe(2);
    expect(warnMessages.length).toBe(1);
    expect(warnMessages[0]).toContain("does not currently advertise");
  });

  it("skips a generic configId value that's ambiguous against the advertised options", async () => {
    const mock = makeMockAgent({ agentId: "claude-acp", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({
        sessionId: "u_fresh",
        configOptions: [
          {
            id: "effort",
            name: "Effort",
            type: "select",
            currentValue: "medium",
            options: [
              { value: "anthropic/high", name: "High" },
              { value: "openai/high", name: "High" },
            ],
          },
        ],
      });

    const warnMessages: string[] = [];
    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-acp")]),
      () => mock.agent,
      undefined,
      {
        sessionDefaults: { "claude-acp": { effort: "high" } },
        logger: { info: () => {}, warn: (msg) => warnMessages.push(msg) },
      },
    );

    await manager.create({ cwd: WORK_CWD, agentId: "claude-acp" });

    expect(requestMock.mock.calls.length).toBe(2);
    expect(warnMessages.length).toBe(1);
    expect(warnMessages[0]).toContain("ambiguous");
  });

  it("resolves a generic configId against the post-model-seed snapshot, not session/new's", async () => {
    // claude-acp rebuilds effort levels per model: session/new advertises
    // one set, and the model seed's reply advertises a different one for
    // the model the session actually landed on. The effort seed must
    // resolve against the LATTER, not the stale session/new snapshot.
    const mock = makeMockAgent({ agentId: "claude-acp", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({
        sessionId: "u_fresh",
        models: { currentModelId: "claude-sonnet-4-6" },
        // session/new's effort snapshot has no "max" option.
        configOptions: [
          {
            id: "effort",
            name: "Effort",
            type: "select",
            currentValue: "medium",
            options: [{ value: "medium", name: "Medium" }],
          },
        ],
      })
      .mockResolvedValueOnce({
        // session/set_model's reply advertises the opus-only "max" level.
        configOptions: [
          {
            id: "effort",
            name: "Effort",
            type: "select",
            currentValue: "medium",
            options: [
              { value: "medium", name: "Medium" },
              { value: "max", name: "Max" },
            ],
          },
        ],
      })
      .mockResolvedValueOnce({ ok: true }); // session/set_config_option

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-acp")]),
      () => mock.agent,
      undefined,
      {
        sessionDefaults: {
          "claude-acp": { model: "claude-opus-4-7", effort: "max" },
        },
      },
    );

    await manager.create({ cwd: WORK_CWD, agentId: "claude-acp" });

    expect(requestMock.mock.calls[2]?.[0]).toBe("session/set_model");
    expect(requestMock.mock.calls[3]).toEqual([
      "session/set_config_option",
      { sessionId: "u_fresh", configId: "effort", value: "max" },
    ]);
  });
});

describe("SessionManager: resurrectPendingQueues", () => {
  it("replays queued prompts persisted on disk against a resurrected session", async () => {
    const { paths } = await import("./paths.js");
    const { SessionStore } = await import("./session-store.js");
    const { rewriteQueue } = await import("./queue-store.js");
    const store = new SessionStore();

    // Persist a session record so SessionManager.list / loadFromDisk
    // can find it on startup.
    await store.write({
      sessionId: "hydra_session_replay",
      cwd: WORK_CWD,
      agentId: "claude-code",
      upstreamSessionId: "u_replay",
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      updatedAt: new Date(Date.now() - 30_000).toISOString(),
      attentionFlags: [],
    });
    // And drop a fresh queue file alongside it.
    await rewriteQueue("hydra_session_replay", [
      {
        messageId: "m_replay_AAA",
        originator: { clientInfo: { name: "tui", version: "0.3.0" } },
        prompt: [{ type: "text", text: "resume me" }],
        enqueuedAt: Date.now() - 5_000,
      },
    ]);

    const mock = makeMockAgent({ agentId: "claude-code", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({ sessionId: "u_replay" })
      // The replayed queue's upstream session/prompt — hangs so we
      // can observe it was called without the test running to
      // completion.
      .mockImplementationOnce(() => new Promise(() => undefined));

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => mock.agent,
    );

    await manager.resurrectPendingQueues();
    // Give the replay's drainQueue a tick to fire the upstream
    // session/prompt.
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    const promptCalls = requestMock.mock.calls.filter(
      ([m]) => m === "session/prompt",
    );
    expect(promptCalls).toHaveLength(1);
    expect(
      (promptCalls[0]?.[1] as { prompt: Array<{ text: string }> })
        .prompt[0]?.text,
    ).toBe("resume me");
  });

  it("drops persisted entries past the TTL and doesn't resurrect for stale-only queues", async () => {
    const { SessionStore } = await import("./session-store.js");
    const { rewriteQueue, loadQueue } = await import("./queue-store.js");
    const store = new SessionStore();

    await store.write({
      sessionId: "hydra_session_stale",
      cwd: WORK_CWD,
      agentId: "claude-code",
      upstreamSessionId: "u_stale",
      createdAt: new Date(Date.now() - 86_400_000).toISOString(),
      updatedAt: new Date(Date.now() - 86_400_000).toISOString(),
      attentionFlags: [],
    });
    // enqueuedAt well past TTL (TTL is 15 min, this is a day).
    await rewriteQueue("hydra_session_stale", [
      {
        messageId: "m_stale_AAA",
        originator: { clientInfo: { name: "tui" } },
        prompt: [{ type: "text", text: "yesterday's prompt" }],
        enqueuedAt: Date.now() - 86_400_000,
      },
    ]);

    let spawnCount = 0;
    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => {
        spawnCount += 1;
        return makeMockAgent({ agentId: "claude-code", cwd: WORK_CWD }).agent;
      },
    );

    await manager.resurrectPendingQueues();

    // No spawn happened — the queue was all stale, nothing to replay.
    expect(spawnCount).toBe(0);
    // And the stale file got rewritten to empty (and then deleted).
    expect(await loadQueue("hydra_session_stale")).toEqual([]);
  });
});

describe("SessionManager.syncFromAgent", () => {
  function makeSyncManager(opts: {
    capability?: unknown;
    pages: Array<{
      sessions: Array<{
        sessionId: string;
        cwd: string;
        title?: string;
        updatedAt?: string;
      }>;
      nextCursor?: string;
    }>;
  }): { manager: SessionManager; mock: MockAgentControls } {
    const mock = makeMockAgent({ agentId: "claude-code", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock.mockResolvedValueOnce({
      protocolVersion: 1,
      agentCapabilities:
        opts.capability === undefined
          ? {}
          : { sessionCapabilities: { list: opts.capability } },
    });
    for (const page of opts.pages) {
      requestMock.mockResolvedValueOnce(page);
    }
    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => mock.agent,
    );
    return { manager, mock };
  }

  it("persists a cold record per agent-side session with pendingHistorySync set", async () => {
    const { manager, mock } = makeSyncManager({
      capability: {},
      pages: [
        {
          sessions: [
            {
              sessionId: "u_one",
              cwd: "/projects/a",
              title: "explore atlas",
              updatedAt: "2026-05-01T00:00:00.000Z",
            },
            { sessionId: "u_two", cwd: "/projects/b" },
          ],
        },
      ],
    });
    const { synced, skipped } = await manager.syncFromAgent("claude-code");
    expect(synced).toHaveLength(2);
    expect(skipped).toBe(0);
    expect(synced.every((r) => r.pendingHistorySync === true)).toBe(true);
    expect(synced.map((r) => r.upstreamSessionId).sort()).toEqual([
      "u_one",
      "u_two",
    ]);
    expect(synced.find((r) => r.upstreamSessionId === "u_one")?.title).toBe(
      "explore atlas",
    );
    expect(synced.find((r) => r.upstreamSessionId === "u_two")?.title).toBeUndefined();
    expect(mock.agent.kill).toHaveBeenCalled();
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    expect(requestMock.mock.calls[0]?.[0]).toBe("initialize");
    expect(requestMock.mock.calls[1]?.[0]).toBe("session/list");
  });

  it("imports hook-payload titles as non-interactive and real ones as interactive", async () => {
    const { manager } = makeSyncManager({
      capability: {},
      pages: [
        {
          sessions: [
            {
              sessionId: "u_hook",
              cwd: "/projects/a",
              title:
                '{"session_id":"ses_abc","transcript_path":"/home/u/.claude/transcripts/ses_abc.jsonl","cwd":"/projects/a","permission_mode"…',
            },
            {
              sessionId: "u_hook2",
              cwd: "/projects/a",
              title:
                '{"session_id":"ses_abc","cwd":"/projects/a","permission_mode":"bypassPermissions","hook_event_name":"PreToolUse","tool_name":"Bash"…',
            },
            { sessionId: "u_real", cwd: "/projects/a", title: "fix the build" },
            { sessionId: "u_untitled", cwd: "/projects/a" },
          ],
        },
      ],
    });
    const { synced } = await manager.syncFromAgent("claude-code");
    const interactiveOf = (id: string) =>
      synced.find((r) => r.upstreamSessionId === id)?.interactive;
    expect(interactiveOf("u_hook")).toBe(false);
    expect(interactiveOf("u_hook2")).toBe(false);
    expect(interactiveOf("u_real")).toBe(true);
    expect(interactiveOf("u_untitled")).toBe(true);
  });

  it("skips entries whose (agentId, upstreamSessionId) is already tracked locally", async () => {
    const { SessionStore } = await import("./session-store.js");
    const store = new SessionStore();
    await store.write({
      sessionId: "hydra_session_existing",
      cwd: "/projects/a",
      agentId: "claude-code",
      upstreamSessionId: "u_one",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      attentionFlags: [],
    });

    const { manager } = makeSyncManager({
      capability: {},
      pages: [
        {
          sessions: [
            { sessionId: "u_one", cwd: "/projects/a" },
            { sessionId: "u_new", cwd: "/projects/b" },
          ],
        },
      ],
    });
    const { synced, skipped } = await manager.syncFromAgent("claude-code");
    expect(skipped).toBe(1);
    expect(synced).toHaveLength(1);
    expect(synced[0]?.upstreamSessionId).toBe("u_new");
  });

  it("reports each live session's upstream updatedAt back to it", async () => {
    const { manager } = makeSyncManager({
      capability: {},
      pages: [
        {
          sessions: [
            {
              sessionId: "u_live",
              cwd: "/projects/a",
              updatedAt: "2026-10-16T07:40:00.000Z",
            },
            { sessionId: "u_other", cwd: "/projects/b" },
          ],
        },
      ],
    });
    const noted = vi.fn();
    const sessions = (manager as unknown as {
      sessions: Map<string, unknown>;
    }).sessions;
    sessions.set("hydra_session_live", {
      agentId: "claude-code",
      upstreamSessionId: "u_live",
      noteUpstreamUpdatedAt: noted,
    });

    await manager.syncFromAgent("claude-code");

    expect(noted).toHaveBeenCalledTimes(1);
    expect(noted).toHaveBeenCalledWith("2026-10-16T07:40:00.000Z");
  });

  it("skips upstream sessions a local record has already retired", async () => {
    // Every swap (compaction, workspace enter/leave, agent switch)
    // retires one upstream session and mints another, and the agent
    // remembers all of them. Matching only the CURRENT id made each
    // superseded generation look new, so sync imported it as its own cold
    // row: no history, createdAt == updatedAt, and a cwd wherever that
    // generation was spawned. One session that had moved between
    // workspaces a few times produced six phantoms in `session list`.
    const { SessionStore } = await import("./session-store.js");
    const store = new SessionStore();
    const now = new Date().toISOString();
    await store.write({
      sessionId: "hydra_session_swapper",
      cwd: "/projects/a",
      agentId: "claude-code",
      upstreamSessionId: "u_current",
      upstreamGenerations: [
        { upstreamSessionId: "u_gen1", agentId: "claude-code" },
        { upstreamSessionId: "u_gen2", agentId: "claude-code" },
        { upstreamSessionId: "u_current", agentId: "claude-code" },
      ],
      createdAt: now,
      updatedAt: now,
      attentionFlags: [],
    });

    const { manager } = makeSyncManager({
      capability: {},
      pages: [
        {
          sessions: [
            { sessionId: "u_current", cwd: "/projects/a" },
            { sessionId: "u_gen1", cwd: "/ws/one" },
            { sessionId: "u_gen2", cwd: "/ws/two" },
            { sessionId: "u_unrelated", cwd: "/projects/b" },
          ],
        },
      ],
    });

    const { synced, skipped } = await manager.syncFromAgent("claude-code");

    expect(skipped).toBe(3);
    expect(synced.map((s) => s.upstreamSessionId)).toEqual(["u_unrelated"]);
  });

  it("skips upstream sessions retired by a session that was later DELETED", async () => {
    // The trail lives in the record, so deleting the session deletes it.
    // Tombstoning only the current id therefore left every retired
    // generation with no record and no tombstone, and sync reimported
    // each as its own row — the surviving phantoms after a cleanup, and
    // the ones hardest to attribute afterwards precisely because their
    // owner is gone.
    const { SessionStore } = await import("./session-store.js");
    const store = new SessionStore();
    const now = new Date().toISOString();
    await store.write({
      sessionId: "hydra_session_doomed",
      cwd: "/projects/a",
      agentId: "claude-code",
      upstreamSessionId: "u_last",
      upstreamGenerations: [
        { upstreamSessionId: "u_first", agentId: "claude-code" },
        { upstreamSessionId: "u_last", agentId: "claude-code" },
      ],
      createdAt: now,
      updatedAt: now,
      attentionFlags: [],
    });

    const { manager } = makeSyncManager({
      capability: {},
      pages: [
        {
          sessions: [
            { sessionId: "u_first", cwd: "/ws/one" },
            { sessionId: "u_last", cwd: "/projects/a" },
            { sessionId: "u_other", cwd: "/projects/b" },
          ],
        },
      ],
    });

    // Delete it: the record and its trail go, tombstones remain.
    expect(await manager.deleteRecord("hydra_session_doomed")).toBe(true);

    const { synced, skipped } = await manager.syncFromAgent("claude-code");

    expect(skipped).toBe(2);
    expect(synced.map((s) => s.upstreamSessionId)).toEqual(["u_other"]);
  });

  it("throws and kills the agent when sessionCapabilities.list is not advertised", async () => {
    const { manager, mock } = makeSyncManager({ pages: [] });
    await expect(manager.syncFromAgent("claude-code")).rejects.toThrow(
      /does not advertise sessionCapabilities\.list/,
    );
    expect(mock.agent.kill).toHaveBeenCalled();
  });

  it("threads nextCursor across pages", async () => {
    const { manager, mock } = makeSyncManager({
      capability: {},
      pages: [
        {
          sessions: [{ sessionId: "u_p1", cwd: "/a" }],
          nextCursor: "cursor-2",
        },
        { sessions: [{ sessionId: "u_p2", cwd: "/b" }] },
      ],
    });
    const { synced } = await manager.syncFromAgent("claude-code");
    expect(synced.map((r) => r.upstreamSessionId).sort()).toEqual([
      "u_p1",
      "u_p2",
    ]);
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    expect(requestMock.mock.calls[1]).toEqual(["session/list", {}]);
    expect(requestMock.mock.calls[2]).toEqual([
      "session/list",
      { cursor: "cursor-2" },
    ]);
  });

  it("rejects when the agent is not in the registry", async () => {
    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => makeMockAgent({ agentId: "claude-code" }).agent,
    );
    await expect(manager.syncFromAgent("unknown-agent")).rejects.toMatchObject({
      code: JsonRpcErrorCodes.AgentNotInstalled,
    });
  });

  it("skips entries whose cwd is under hydra's data dir (synopsis ephemerals)", async () => {
    const { paths } = await import("./paths.js");
    const synopsisCwd = paths.sessionDir("hydra_session_some_other");
    const { manager } = makeSyncManager({
      capability: {},
      pages: [
        {
          sessions: [
            { sessionId: "u_real", cwd: "/projects/real" },
            { sessionId: "u_synopsis_leak", cwd: synopsisCwd },
          ],
        },
      ],
    });
    const { synced, skipped } = await manager.syncFromAgent("claude-code");
    expect(synced.map((r) => r.upstreamSessionId)).toEqual(["u_real"]);
    expect(skipped).toBe(1);
  });

  describe("undeleteSessions", () => {
    async function tombstone(
      over: { upstreamSessionId: string; sessionId?: string },
    ): Promise<InstanceType<typeof import("./tombstone-store.js").TombstoneStore>> {
      const { TombstoneStore } = await import("./tombstone-store.js");
      const tombstones = new TombstoneStore();
      await tombstones.add({
        agentId: "claude-code",
        deletedAt: "2026-09-24T00:00:00.000Z",
        upstreamUpdatedAt: "2026-09-23T00:00:00.000Z",
        reason: "user",
        cwd: "/projects/a",
        title: "old work",
        ...over,
      });
      return tombstones;
    }

    it("drops the tombstone and re-imports the row, by upstream or hydra id", async () => {
      const tombstones = await tombstone({
        upstreamSessionId: "u_gone",
        sessionId: "hydra_session_gone",
      });
      const { manager } = makeSyncManager({
        capability: {},
        pages: [
          {
            sessions: [
              {
                sessionId: "u_gone",
                cwd: "/projects/a",
                updatedAt: "2026-09-25T00:00:00.000Z",
              },
            ],
          },
        ],
      });
      const { restored, failed } = await manager.undeleteSessions(["gone"]);
      expect(failed).toEqual([]);
      expect(restored).toHaveLength(1);
      expect(restored[0]?.upstreamSessionId).toBe("u_gone");
      expect(restored[0]?.sessionId).not.toBe("hydra_session_gone");
      expect(await tombstones.has("claude-code", "u_gone")).toBe(false);
    });

    it("keeps the tombstone when the agent no longer lists the session", async () => {
      const tombstones = await tombstone({ upstreamSessionId: "u_forgotten" });
      const { manager } = makeSyncManager({
        capability: {},
        pages: [{ sessions: [] }],
      });
      const { restored, failed } = await manager.undeleteSessions(["u_forgotten"]);
      expect(restored).toEqual([]);
      expect(failed).toHaveLength(1);
      expect(failed[0]?.reason).toContain("no longer lists");
      expect(await tombstones.has("claude-code", "u_forgotten")).toBe(true);
    });

    it("refuses an ambiguous hydra id and reports the candidates", async () => {
      await tombstone({ upstreamSessionId: "u_gen1", sessionId: "hydra_session_multi" });
      const tombstones = await tombstone({
        upstreamSessionId: "u_gen2",
        sessionId: "hydra_session_multi",
      });
      const { manager } = makeSyncManager({ capability: {}, pages: [] });
      const { restored, failed } = await manager.undeleteSessions(["hydra_session_multi"]);
      expect(restored).toEqual([]);
      expect(failed[0]?.candidates?.sort()).toEqual(["u_gen1", "u_gen2"]);
      expect(await tombstones.has("claude-code", "u_gen1")).toBe(true);
    });

    it("reports an unknown id without touching anything", async () => {
      const { manager } = makeSyncManager({ capability: {}, pages: [] });
      const { restored, failed } = await manager.undeleteSessions(["nope"]);
      expect(restored).toEqual([]);
      expect(failed[0]?.reason).toBe("no tombstone found");
    });
  });

  it("lists tombstones newest first with filters", async () => {
    const { TombstoneStore } = await import("./tombstone-store.js");
    const tombstones = new TombstoneStore();
    for (const [id, at, title] of [
      ["u_a", "2026-09-01T00:00:00.000Z", "alpha"],
      ["u_b", "2026-09-10T00:00:00.000Z", "beta"],
    ] as const) {
      await tombstones.add({
        agentId: "claude-code",
        upstreamSessionId: id,
        deletedAt: at,
        reason: "user",
        title,
      });
    }
    const { manager } = makeSyncManager({ capability: {}, pages: [] });
    expect((await manager.listTombstones()).map((t) => t.upstreamSessionId)).toEqual([
      "u_b",
      "u_a",
    ]);
    expect(
      (await manager.listTombstones({ since: "2026-09-05T00:00:00.000Z" })).map(
        (t) => t.upstreamSessionId,
      ),
    ).toEqual(["u_b"]);
    expect(
      (await manager.listTombstones({ grep: "ALPHA" })).map((t) => t.upstreamSessionId),
    ).toEqual(["u_a"]);
  });

  it("skips entries that match a tombstone with an unchanged upstreamUpdatedAt", async () => {
    const { TombstoneStore } = await import("./tombstone-store.js");
    const tombstones = new TombstoneStore();
    await tombstones.add({
      agentId: "claude-code",
      upstreamSessionId: "u_dead",
      deletedAt: "2026-06-01T00:00:00.000Z",
      upstreamUpdatedAt: "2026-05-31T00:00:00.000Z",
      reason: "user",
    });
    const { manager } = makeSyncManager({
      capability: {},
      pages: [
        {
          sessions: [
            {
              sessionId: "u_dead",
              cwd: "/projects/a",
              updatedAt: "2026-05-31T00:00:00.000Z",
            },
            { sessionId: "u_new", cwd: "/projects/b" },
          ],
        },
      ],
    });
    const { synced, skipped } = await manager.syncFromAgent("claude-code");
    expect(synced.map((r) => r.upstreamSessionId)).toEqual(["u_new"]);
    expect(skipped).toBe(1);
    expect(await tombstones.has("claude-code", "u_dead")).toBe(true);
  });

  it("resurrects (drops tombstone, reimports) when the agent reports newer updatedAt", async () => {
    const { TombstoneStore } = await import("./tombstone-store.js");
    const tombstones = new TombstoneStore();
    await tombstones.add({
      agentId: "claude-code",
      upstreamSessionId: "u_revived",
      deletedAt: "2026-06-01T00:00:00.000Z",
      upstreamUpdatedAt: "2026-05-31T00:00:00.000Z",
      reason: "expired",
    });
    const { manager } = makeSyncManager({
      capability: {},
      pages: [
        {
          sessions: [
            {
              sessionId: "u_revived",
              cwd: "/projects/a",
              updatedAt: "2026-06-02T00:00:00.000Z",
              title: "back from the dead",
            },
          ],
        },
      ],
    });
    const { synced, skipped } = await manager.syncFromAgent("claude-code");
    expect(skipped).toBe(0);
    expect(synced).toHaveLength(1);
    expect(synced[0]?.upstreamSessionId).toBe("u_revived");
    expect(synced[0]?.title).toBe("back from the dead");
    expect(await tombstones.has("claude-code", "u_revived")).toBe(false);
  });

  it("does not resurrect when the agent reports no updatedAt", async () => {
    const { TombstoneStore } = await import("./tombstone-store.js");
    const tombstones = new TombstoneStore();
    await tombstones.add({
      agentId: "claude-code",
      upstreamSessionId: "u_dead2",
      deletedAt: "2026-06-01T00:00:00.000Z",
      upstreamUpdatedAt: "2026-05-31T00:00:00.000Z",
    });
    const { manager } = makeSyncManager({
      capability: {},
      pages: [{ sessions: [{ sessionId: "u_dead2", cwd: "/a" }] }],
    });
    const { synced, skipped } = await manager.syncFromAgent("claude-code");
    expect(synced).toHaveLength(0);
    expect(skipped).toBe(1);
    expect(await tombstones.has("claude-code", "u_dead2")).toBe(true);
  });
});

describe("SessionManager.deleteRecord", () => {
  it("writes a tombstone capturing upstream identity and updatedAt", async () => {
    const { SessionStore } = await import("./session-store.js");
    const { TombstoneStore } = await import("./tombstone-store.js");
    const store = new SessionStore();
    await store.write({
      sessionId: "hydra_session_doomed",
      lineageId: "hydra_lineage_xxxxxxxxxxxxxxxx",
      upstreamSessionId: "u_doomed",
      agentId: "claude-code",
      cwd: "/work",
      title: "rip",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-05-15T10:00:00.000Z",
      attentionFlags: [],
    });
    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => makeMockAgent({ agentId: "claude-code" }).agent,
    );
    const removed = await manager.deleteRecord("hydra_session_doomed");
    expect(removed).toBe(true);

    const tombstones = new TombstoneStore();
    const t = await tombstones.read("claude-code", "u_doomed");
    expect(t).toMatchObject({
      agentId: "claude-code",
      upstreamSessionId: "u_doomed",
      upstreamUpdatedAt: "2026-05-15T10:00:00.000Z",
      title: "rip",
      cwd: "/work",
      reason: "user",
    });
  });
});

describe("SessionManager.resurrect: pendingHistorySync", () => {
  it("keeps the agent's session/load replay and clears the flag", async () => {
    const mock = makeMockAgent({ agentId: "claude-code", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({});
    const drainSpy = vi.spyOn(mock.agent.connection, "drainBuffered");

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => mock.agent,
    );

    // Seed the on-disk record with pendingHistorySync so the clear path
    // has something to overwrite (loadFromDisk forwards the flag through
    // ResurrectParams; using resurrect() directly mirrors that wire-up).
    const { SessionStore } = await import("./session-store.js");
    const store = new SessionStore();
    await store.write({
      sessionId: "hydra_session_synced",
      cwd: WORK_CWD,
      agentId: "claude-code",
      upstreamSessionId: "u_synced",
      pendingHistorySync: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      attentionFlags: [],
    });

    await manager.resurrect({
      hydraSessionId: "hydra_session_synced",
      upstreamSessionId: "u_synced",
      agentId: "claude-code",
      cwd: WORK_CWD,
      pendingHistorySync: true,
    });

    expect(drainSpy).not.toHaveBeenCalled();
    await manager.flushMetaWrites();
    const reread = await store.read("hydra_session_synced");
    expect(reread?.pendingHistorySync).toBeUndefined();
  });
});


describe("SessionManager: parentSessionId", () => {
  it("surfaces parentSessionId for a warm session in list()", async () => {
    const mock = makeMockAgent({ agentId: "claude-code", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({ sessionId: "u_child" });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => mock.agent,
    );

    await manager.create({
      agentId: "claude-code",
      cwd: WORK_CWD,
      parentSessionId: "hydra_session_parent",
    });

    const entries = await manager.list({ includeNonInteractive: true });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.parentSessionId).toBe("hydra_session_parent");
  });

  // The reason status=warm exists: three extensions poll this every 2s to
  // find the handful of live sessions, and answering it from the store cost
  // ~200ms of daemon CPU per uncached call on an install with a thousand
  // records. status=warm is answered from the in-memory map — so the
  // assertion that matters is that the store is never touched.
  it("answers list({status:'warm'}) without reading the session store", async () => {
    const mock = makeMockAgent({ agentId: "claude-code", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({ sessionId: "u_live" });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => mock.agent,
    );
    await manager.create({ agentId: "claude-code", cwd: WORK_CWD });

    const store = (manager as unknown as { store: { list: () => unknown } }).store;
    const listSpy = vi.spyOn(store, "list");

    const warm = await manager.list({
      includeNonInteractive: true,
      status: "warm",
    });
    expect(warm).toHaveLength(1);
    expect(warm[0]!.status).toBe("warm");
    expect(listSpy).not.toHaveBeenCalled();

    // The unfiltered call still does, so the two share no cache entry.
    await manager.list({ includeNonInteractive: true });
    expect(listSpy).toHaveBeenCalled();
  });

  // A `status` param that only honoured one of its two values would be a
  // trap. cold=only still has to consult the live map — live ids are what
  // exclude a running session's record from the cold set — but it skips the
  // per-live-session stats and entry building.
  it("answers list({status:'cold'}) without the live session", async () => {
    const mock = makeMockAgent({ agentId: "claude-code", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({ sessionId: "u_live" });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => mock.agent,
    );
    const live = await manager.create({ agentId: "claude-code", cwd: WORK_CWD });

    const cold = await manager.list({
      includeNonInteractive: true,
      status: "cold",
    });
    // The live session has a record on disk, but it is live, so it must not
    // show up as cold.
    expect(cold.map((e) => e.sessionId)).not.toContain(live.sessionId);
    expect(cold.every((e) => e.status === "cold")).toBe(true);
  });

  it("surfaces parentSessionId for a cold session in list()", async () => {
    const { SessionStore } = await import("./session-store.js");
    const store = new SessionStore();

    await store.write({
      sessionId: "hydra_session_child",
      cwd: WORK_CWD,
      agentId: "claude-code",
      upstreamSessionId: "u_cold_child",
      parentSessionId: "hydra_session_parent_cold",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      attentionFlags: [],
    });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => { throw new Error("should not spawn"); },
    );

    const entries = await manager.list({ includeNonInteractive: true });
    const child = entries.find((e) => e.sessionId === "hydra_session_child");
    expect(child?.parentSessionId).toBe("hydra_session_parent_cold");
  });
});

describe("SessionManager: createdAt in list()", () => {
  it("reports when a warm session was created, unmoved by later activity", async () => {
    const mock = makeMockAgent({ agentId: "claude-code", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({ sessionId: "u_created" });
    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => mock.agent,
    );
    const session = await manager.create({ agentId: "claude-code", cwd: WORK_CWD });

    const [entry] = await manager.list({ includeNonInteractive: true, status: "warm" });
    expect(entry?.createdAt).toBe(new Date(session.createdAt).toISOString());
  });

  it("reports a cold session's createdAt from its record", async () => {
    const { SessionStore } = await import("./session-store.js");
    await new SessionStore().write({
      sessionId: "hydra_session_created_cold",
      cwd: WORK_CWD,
      agentId: "claude-code",
      upstreamSessionId: "u_created_cold",
      createdAt: "2026-01-02T03:04:05.000Z",
      updatedAt: "2026-02-02T03:04:05.000Z",
      attentionFlags: [],
    });
    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => { throw new Error("should not spawn"); },
    );

    const entries = await manager.list({ includeNonInteractive: true });
    const cold = entries.find((e) => e.sessionId === "hydra_session_created_cold");
    expect(cold?.createdAt).toBe("2026-01-02T03:04:05.000Z");
  });
});

describe("SessionManager: originatingClient", () => {
  it("surfaces originatingClient for a warm session in list() and persists it", async () => {
    const mock = makeMockAgent({ agentId: "claude-code", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({ sessionId: "u_origin" });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => mock.agent,
    );

    const session = await manager.create({
      agentId: "claude-code",
      cwd: WORK_CWD,
      originatingClient: { name: "hydra-acp-cat", version: "9.9.9" },
    });

    const entries = await manager.list({ includeNonInteractive: true });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.originatingClient).toEqual({
      name: "hydra-acp-cat",
      version: "9.9.9",
    });

    const { SessionStore } = await import("./session-store.js");
    const store = new SessionStore();
    const record = await store.read(session.sessionId);
    expect(record?.originatingClient).toEqual({
      name: "hydra-acp-cat",
      version: "9.9.9",
    });
  });

  it("surfaces originatingClient for a cold session in list()", async () => {
    const { SessionStore } = await import("./session-store.js");
    const store = new SessionStore();

    await store.write({
      sessionId: "hydra_session_cat_cold",
      cwd: WORK_CWD,
      agentId: "claude-code",
      upstreamSessionId: "u_cold_cat",
      originatingClient: { name: "hydra-acp-cat" },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      attentionFlags: [],
    });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => { throw new Error("should not spawn"); },
    );

    const entries = await manager.list({ includeNonInteractive: true });
    const cat = entries.find((e) => e.sessionId === "hydra_session_cat_cold");
    expect(cat?.originatingClient).toEqual({ name: "hydra-acp-cat" });
  });
});

describe("SessionManager.create: transformChain threading", () => {
  it("wires the resolved transform chain onto the created session", async () => {
    const { JsonRpcConnection } = await import("../acp/connection.js");
    const { makeControlledStream } = await import("../__tests__/test-utils.js");

    const mock = makeMockAgent({ agentId: "claude-code", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({ sessionId: "u_chain" });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => mock.agent,
    );

    const stream = makeControlledStream();
    const conn = new JsonRpcConnection(stream);
    const transformerRef = {
      name: "t1",
      intercepts: new Set(["request:session/prompt"]),
      connection: conn,
    };

    const session = await manager.create({
      agentId: "claude-code",
      cwd: WORK_CWD,
      transformChain: [transformerRef],
    });

    // The chain should be live on the session.
    expect((session as unknown as { transformChain: unknown[] }).transformChain).toHaveLength(1);
    expect(
      (session as unknown as { transformChain: Array<{ name: string }> }).transformChain[0]!.name,
    ).toBe("t1");
  });

  it("session has empty chain when no transformChain is provided", async () => {
    const mock = makeMockAgent({ agentId: "claude-code", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({ sessionId: "u_no_chain" });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => mock.agent,
    );

    const session = await manager.create({ agentId: "claude-code", cwd: WORK_CWD });
    expect(
      (session as unknown as { transformChain: unknown[] }).transformChain,
    ).toHaveLength(0);
  });
});

describe("SessionManager.create: agent:initialize intercept", () => {
  it("runs agent:initialize chain intercept and passes modified capabilities to the session", async () => {
    const { makeControlledStream } = await import("../__tests__/test-utils.js");
    const { JsonRpcConnection } = await import("../acp/connection.js");

    const mock = makeMockAgent({ agentId: "claude-code", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    // initialize returns capabilities; session/new returns session id.
    requestMock
      .mockResolvedValueOnce({
        protocolVersion: 1,
        agentCapabilities: { promptCapabilities: { image: false } },
      })
      .mockResolvedValueOnce({ sessionId: "u_init_intercept" });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => mock.agent,
    );

    const interceptedRequests: unknown[] = [];
    const stream = makeControlledStream();
    const conn = new JsonRpcConnection(stream);
    // Spy on hydra-acp/transformer/message calls and return a replaced capabilities object.
    const connRequestSpy = vi.spyOn(conn, "request").mockImplementation(
      async (_method: string, params: unknown) => {
        interceptedRequests.push(params);
        return {
          action: "stop",
          payload: { promptCapabilities: { image: true, injected: true } },
        };
      },
    );

    const transformerRef = {
      name: "caps-injector",
      intercepts: new Set(["agent:initialize"]),
      connection: conn,
    };

    await manager.create({
      agentId: "claude-code",
      cwd: WORK_CWD,
      transformChain: [transformerRef],
    });

    // The intercept should have received a hydra-acp/transformer/message call.
    expect(connRequestSpy).toHaveBeenCalledWith(
      "hydra-acp/transformer/message",
      expect.objectContaining({ method: "initialize", phase: "response" }),
    );
    // The envelope passed should carry the agent's original capabilities.
    const call = interceptedRequests[0] as { envelope: Record<string, unknown> };
    expect(call.envelope).toMatchObject({ promptCapabilities: { image: false } });
  });

  it("skips the intercept when no transformer declares agent:initialize", async () => {
    const mock = makeMockAgent({ agentId: "claude-code", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({ sessionId: "u_no_intercept" });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => mock.agent,
    );

    const { makeControlledStream } = await import("../__tests__/test-utils.js");
    const { JsonRpcConnection } = await import("../acp/connection.js");
    const stream = makeControlledStream();
    const conn = new JsonRpcConnection(stream);
    const connRequestSpy = vi.spyOn(conn, "request");

    await manager.create({
      agentId: "claude-code",
      cwd: WORK_CWD,
      transformChain: [{
        name: "prompt-only",
        intercepts: new Set(["request:session/prompt"]), // no agent:initialize
        connection: conn,
      }],
    });

    expect(connRequestSpy).not.toHaveBeenCalled();
  });
});

describe("SessionManager.create: captures child authMethods on AgentInstance", () => {
  it("populates agent.authMethods from the initialize response for a brand-new session", async () => {
    const mock = makeMockAgent({ agentId: "claude-code", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({
        protocolVersion: 1,
        agentCapabilities: {},
        authMethods: [
          {
            id: "claude-login",
            description: "Log in with Claude account",
            type: "agent",
          },
          {
            id: "api-key",
            description: "Use ANTHROPIC_API_KEY",
            type: "terminal",
          },
        ],
      })
      .mockResolvedValueOnce({ sessionId: "u_auth_capture" });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => mock.agent,
    );

    await manager.create({ agentId: "claude-code", cwd: WORK_CWD });

    expect(mock.agent.authMethods).toEqual([
      {
        id: "claude-login",
        description: "Log in with Claude account",
        type: "agent",
      },
      {
        id: "api-key",
        description: "Use ANTHROPIC_API_KEY",
        type: "terminal",
      },
    ]);
  });

  it("preserves name and plain-object _meta verbatim and drops malformed variants", async () => {
    const mock = makeMockAgent({ agentId: "qwen-code", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({
        protocolVersion: 1,
        agentCapabilities: {},
        authMethods: [
          {
            id: "qwen-oauth",
            name: "Qwen OAuth",
            description: "Sign in via Qwen",
            _meta: { type: "terminal", args: ["--auth", "qwen"] },
          },
          {
            id: "bad-meta-array",
            description: "meta is array",
            _meta: ["nope"],
          },
          {
            id: "bad-meta-null",
            description: "meta is null",
            _meta: null,
          },
          {
            id: "bad-meta-string",
            description: "meta is string",
            _meta: "nope",
          },
          {
            id: "bad-name",
            description: "name not string",
            name: 42,
          },
          {
            id: "plain",
            description: "no extras",
          },
        ],
      })
      .mockResolvedValueOnce({ sessionId: "u_auth_meta" });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("qwen-code")]),
      () => mock.agent,
    );

    await manager.create({ agentId: "qwen-code", cwd: WORK_CWD });

    expect(mock.agent.authMethods).toEqual([
      {
        id: "qwen-oauth",
        description: "Sign in via Qwen",
        name: "Qwen OAuth",
        _meta: { type: "terminal", args: ["--auth", "qwen"] },
      },
      { id: "bad-meta-array", description: "meta is array" },
      { id: "bad-meta-null", description: "meta is null" },
      { id: "bad-meta-string", description: "meta is string" },
      { id: "bad-name", description: "name not string" },
      { id: "plain", description: "no extras" },
    ]);
  });

  it("leaves agent.authMethods undefined when the initialize response omits the field", async () => {
    const mock = makeMockAgent({ agentId: "claude-code", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1, agentCapabilities: {} })
      .mockResolvedValueOnce({ sessionId: "u_no_auth" });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => mock.agent,
    );

    await manager.create({ agentId: "claude-code", cwd: WORK_CWD });

    expect(mock.agent.authMethods).toBeUndefined();
  });
});

describe("SessionManager.create: initial config options beyond model/mode", () => {
  it("captures a non-model/mode config option from session/new's configOptions, category and description intact", async () => {
    const mock = makeMockAgent({ agentId: "claude-code", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({
        sessionId: "u_cfg_new",
        configOptions: [
          {
            id: "fast",
            name: "Fast mode",
            description: "Trade quality for speed",
            category: "model_config",
            currentValue: "off",
            options: [
              { value: "off", name: "Off" },
              { value: "on", name: "On", description: "Faster responses" },
            ],
          },
          // Ids hydra owns must never be re-harvested under themselves.
          { id: "model", currentValue: "x", options: [{ value: "x" }] },
          { id: "mode", currentValue: "y", options: [{ value: "y" }] },
          { id: "agent", currentValue: "z", options: [{ value: "z" }] },
        ],
      });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => mock.agent,
    );
    const session = await manager.create({ agentId: "claude-code", cwd: WORK_CWD });

    const fast = session.buildConfigOptions().find((o) => o.id === "fast");
    expect(fast).toBeDefined();
    expect(fast?.category).toBe("model_config");
    expect(fast?.description).toBe("Trade quality for speed");
    expect(fast?.options.find((v) => v.value === "on")?.description).toBe(
      "Faster responses",
    );
    const agentOwnedIds = ["model", "mode", "agent"];
    expect(
      session.buildConfigOptions().filter((o) => agentOwnedIds.includes(o.id)),
    ).toHaveLength(3);
  });

  it("harvests the seed model's own reply, not the snapshot for the model it replaced", async () => {
    // claude-acp rebuilds effort levels per model. When hydra seeds a
    // different model than the agent started on, the set_config_option reply
    // is the only word on the new model's dimensions — no notification
    // follows. Reading session/new instead advertises the replaced model's
    // levels, which the agent will now refuse, at its currentValue.
    const mock = makeMockAgent({ agentId: "claude-code", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({
        sessionId: "u_seed_cfg",
        configOptions: [
          {
            id: "model",
            currentValue: "sonnet",
            options: [{ value: "sonnet" }, { value: "opus" }],
          },
          {
            id: "effort",
            name: "Effort",
            category: "thought_level",
            currentValue: "default",
            options: [{ value: "default", name: "Default" }],
          },
        ],
      })
      .mockResolvedValueOnce({
        configOptions: [
          {
            id: "model",
            currentValue: "opus",
            options: [{ value: "sonnet" }, { value: "opus" }],
          },
          {
            id: "effort",
            name: "Effort",
            category: "thought_level",
            currentValue: "xhigh",
            options: [
              { value: "default", name: "Default" },
              { value: "xhigh", name: "Extra high" },
            ],
          },
        ],
      });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => mock.agent,
      undefined,
      { sessionDefaults: { "claude-code": { model: "opus" } } },
    );
    const session = await manager.create({
      agentId: "claude-code",
      cwd: WORK_CWD,
    });

    expect(session.currentModel).toBe("opus");
    const effort = session.buildConfigOptions().find((o) => o.id === "effort");
    expect(effort?.currentValue).toBe("xhigh");
    expect(effort?.options.map((v) => v.value)).toEqual(["default", "xhigh"]);
  });

  it("keeps session/new's config options when the seed verb answers without a snapshot", async () => {
    // session/set_model is still the lead verb and answers with nothing to
    // harvest. Preferring an empty reply there would drop every dimension
    // the agent did advertise rather than refresh it.
    const mock = makeMockAgent({ agentId: "opencode", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({
        sessionId: "u_seed_plain",
        configOptions: [
          {
            id: "effort",
            name: "Effort",
            category: "thought_level",
            currentValue: "default",
            options: [
              { value: "default", name: "Default" },
              { value: "high", name: "High" },
            ],
          },
        ],
      })
      .mockResolvedValueOnce({ ok: true });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("opencode")]),
      () => mock.agent,
      undefined,
      { sessionDefaults: { opencode: { model: "openai/gpt-5-codex" } } },
    );
    const session = await manager.create({ cwd: WORK_CWD, agentId: "opencode" });

    const effort = session.buildConfigOptions().find((o) => o.id === "effort");
    expect(effort?.currentValue).toBe("default");
    expect(effort?.options.map((v) => v.value)).toEqual(["default", "high"]);
  });
});

describe("SessionManager.create: agent.steeringSupported capture", () => {
  it("captures agent.steeringSupported from initialize's _meta.steering.supported on a fresh session", async () => {
    const mock = makeMockAgent({ agentId: "claude-code", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({
        protocolVersion: 1,
        _meta: { steering: { supported: true } },
      })
      .mockResolvedValueOnce({ sessionId: "u_steer_new" });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => mock.agent,
    );
    const session = await manager.create({ agentId: "claude-code", cwd: WORK_CWD });

    expect(session.agent.steeringSupported).toBe(true);
  });

  it("defaults agent.steeringSupported to false for an agent that doesn't advertise it", async () => {
    const mock = makeMockAgent({ agentId: "claude-code", cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock
      .mockResolvedValueOnce({ protocolVersion: 1 })
      .mockResolvedValueOnce({ sessionId: "u_nosteer_new" });

    const manager = new TrackedSessionManager(
      fakeRegistry([fakeRegistryAgent("claude-code")]),
      () => mock.agent,
    );
    const session = await manager.create({ agentId: "claude-code", cwd: WORK_CWD });

    expect(session.agent.steeringSupported).toBe(false);
  });
});

describe("SessionManager.forkSession", () => {
  // Build a synthetic history with N completed turns. Each turn produces
  // a single session/update with sessionUpdate=turn_complete and a stable
  // messageId so the slicer has something to anchor on.
  function turnComplete(messageId: string, t = 0): {
    method: string;
    params: unknown;
    recordedAt: number;
  } {
    return {
      method: "session/update",
      params: {
        sessionId: "u_x",
        update: { sessionUpdate: "turn_complete", messageId, stopReason: "end_turn" },
      },
      recordedAt: t,
    };
  }

  function userMessage(text: string, t = 0): {
    method: string;
    params: unknown;
    recordedAt: number;
  } {
    return {
      method: "session/update",
      params: {
        sessionId: "u_x",
        update: { sessionUpdate: "user_message_chunk", content: { type: "text", text } },
      },
      recordedAt: t,
    };
  }

  function bundleWith(opts: {
    lineageId: string;
    sessionId?: string;
    agentId?: string;
    cwd?: string;
    title?: string;
    history: Array<{ method: string; params: unknown; recordedAt: number }>;
    promptHistory?: string[];
    currentModel?: string;
    currentMode?: string;
    currentUsage?: { cumulativeCost?: number; costAmount?: number };
    interactive?: boolean;
  }) {
    return {
      version: 1 as const,
      exportedAt: "2026-05-13T00:00:00.000Z",
      exportedFrom: { hydraVersion: "0.1.0", machine: "h" },
      session: {
        sessionId: opts.sessionId ?? "hydra_session_src",
        lineageId: opts.lineageId,
        agentId: opts.agentId ?? "claude-code",
        cwd: opts.cwd ?? WORK_CWD,
        ...(opts.title !== undefined ? { title: opts.title } : {}),
        ...(opts.currentModel !== undefined ? { currentModel: opts.currentModel } : {}),
        ...(opts.currentMode !== undefined ? { currentMode: opts.currentMode } : {}),
        ...(opts.currentUsage !== undefined ? { currentUsage: opts.currentUsage } : {}),
        ...(opts.interactive !== undefined ? { interactive: opts.interactive } : {}),
        createdAt: "2026-05-13T00:00:00.000Z",
        updatedAt: "2026-05-13T00:00:00.000Z",
      },
      history: opts.history,
      ...(opts.promptHistory ? { promptHistory: opts.promptHistory } : {}),
    };
  }

  function noSpawnManager(agents = ["claude-code"]): SessionManager {
    return new TrackedSessionManager(
      fakeRegistry(agents.map((id) => fakeRegistryAgent(id))),
      () => {
        throw new Error("spawner should not be called from forkSession");
      },
    );
  }

  async function readMeta(sessionId: string): Promise<Record<string, unknown>> {
    const metaPath = path.join(
      process.env.HYDRA_ACP_HOME!,
      "sessions",
      sessionId,
      "meta.json",
    );
    return JSON.parse(await fs.readFile(metaPath, "utf8"));
  }

  async function readHistory(sessionId: string): Promise<
    Array<{ method: string; params: unknown; recordedAt: number }>
  > {
    const histPath = path.join(
      process.env.HYDRA_ACP_HOME!,
      "sessions",
      sessionId,
      "history.jsonl",
    );
    const raw = await fs.readFile(histPath, "utf8");
    return raw
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line));
  }

  it("forks at last turn_complete by default", async () => {
    const manager = noSpawnManager();
    const source = await manager.importBundle(
      bundleWith({
        lineageId: "lin_default",
        history: [turnComplete("m_one", 1), turnComplete("m_two", 2)],
      }),
    );
    const fork = await manager.forkSession(source.sessionId, { mode: "verbatim" });
    expect(fork.forkedAt).toBe("m_two");
    expect(fork.forkedFromSessionId).toBe(source.sessionId);
    const history = await readHistory(fork.sessionId);
    expect(history.length).toBe(2);
  });

  it("forces interactive=false on the fork regardless of source", async () => {
    // A fork is a pristine snapshot — it has not had a real turn on its
    // own yet. interactive=false (not undefined) bypasses
    // effectiveInteractive's hasContent → true inference, which would
    // otherwise put every fork in the default picker because forks
    // inherit history from the source. The first non-ancillary prompt
    // promotes the fork to interactive=true.
    const manager = noSpawnManager();
    const source = await manager.importBundle(
      bundleWith({
        lineageId: "lin_interactive",
        interactive: true,
        history: [turnComplete("m_one", 1)],
      }),
    );
    const fork = await manager.forkSession(source.sessionId);
    const forkMeta = await readMeta(fork.sessionId);
    expect(forkMeta.interactive).toBe(false);
  });

  it("forks at a specific messageId, truncating later turns", async () => {
    const manager = noSpawnManager();
    const source = await manager.importBundle(
      bundleWith({
        lineageId: "lin_explicit",
        history: [
          turnComplete("m_one", 1),
          turnComplete("m_two", 2),
          turnComplete("m_three", 3),
        ],
      }),
    );
    const fork = await manager.forkSession(source.sessionId, { forkAt: "m_one", mode: "verbatim" });
    expect(fork.forkedAt).toBe("m_one");
    const history = await readHistory(fork.sessionId);
    expect(history.length).toBe(1);
    const update = (history[0]!.params as { update: { messageId: string } }).update;
    expect(update.messageId).toBe("m_one");
  });

  it("keeps the whole turn when forkAt names its prompt", async () => {
    const manager = noSpawnManager();
    const update = (sessionUpdate: string, messageId: string, t: number) => ({
      method: "session/update",
      params: { sessionId: "u", update: { sessionUpdate, messageId } },
      recordedAt: t,
    });
    const source = await manager.importBundle(
      bundleWith({
        lineageId: "lin_prompt_fork",
        history: [
          update("prompt_received", "p1", 1),
          update("agent_message_chunk", "a1", 2),
          turnComplete("t1", 3),
          update("prompt_received", "p2", 4),
          turnComplete("t2", 5),
        ],
      }),
    );
    const fork = await manager.forkSession(source.sessionId, { forkAt: "p1", mode: "verbatim" });
    const history = await readHistory(fork.sessionId);
    expect(history.map((e) => (e.params as { update: { messageId: string } }).update.messageId)).toEqual(["p1", "a1", "t1"]);
  });

  it("prefixes the inherited title with fork:, only once", async () => {
    const manager = noSpawnManager();
    const source = await manager.importBundle(
      bundleWith({
        lineageId: "lin_title",
        title: "feature-X",
        history: [turnComplete("m_one", 1)],
      }),
    );
    const fork = await manager.forkSession(source.sessionId, { mode: "verbatim" });
    expect((await readMeta(fork.sessionId)).title).toBe("fork: feature-X");
    const again = await manager.forkSession(fork.sessionId, { mode: "verbatim" });
    expect((await readMeta(again.sessionId)).title).toBe("fork: feature-X");
  });

  it("mints a fresh lineageId for the fork", async () => {
    const manager = noSpawnManager();
    const source = await manager.importBundle(
      bundleWith({
        lineageId: "lin_orig",
        history: [turnComplete("m_one")],
      }),
    );
    const fork = await manager.forkSession(source.sessionId);
    const sourceMeta = await readMeta(source.sessionId);
    const forkMeta = await readMeta(fork.sessionId);
    expect(typeof forkMeta.lineageId).toBe("string");
    expect(forkMeta.lineageId).not.toBe(sourceMeta.lineageId);
  });

  it("persists forkedFromSessionId and forkedFromMessageId", async () => {
    const manager = noSpawnManager();
    const source = await manager.importBundle(
      bundleWith({
        lineageId: "lin_bread",
        history: [turnComplete("m_only")],
      }),
    );
    const fork = await manager.forkSession(source.sessionId, { mode: "verbatim" });
    const forkMeta = await readMeta(fork.sessionId);
    expect(forkMeta.forkedFromSessionId).toBe(source.sessionId);
    expect(forkMeta.forkedFromMessageId).toBe("m_only");
    expect(forkMeta.importedFromSessionId).toBeUndefined();
    expect(forkMeta.importedFromMachine).toBeUndefined();
  });

  it("errors on unknown source sessionId", async () => {
    const manager = noSpawnManager();
    await expect(
      manager.forkSession("hydra_session_ghost"),
    ).rejects.toMatchObject({ code: JsonRpcErrorCodes.SessionNotFound });
  });

  it("forks at the beginning when source has no completed turns", async () => {
    // Sources with no completed turns (e.g. a freshly-spawned session
    // that hasn't received a prompt yet) used to be unforkable. Now the
    // fork starts with empty history and forkedAt="" as the sentinel —
    // /btw and other fork-based features should work from any state.
    const manager = noSpawnManager();
    const source = await manager.importBundle(
      bundleWith({
        lineageId: "lin_empty",
        history: [userMessage("hello, only user input")],
      }),
    );
    const result = await manager.forkSession(source.sessionId, { mode: "verbatim" });
    expect(result.forkedFromSessionId).toBe(source.sessionId);
    expect(result.forkedAt).toBe("");
    const history = await readHistory(result.sessionId);
    expect(history).toEqual([]);
  });

  it("errors on unknown forkAt", async () => {
    const manager = noSpawnManager();
    const source = await manager.importBundle(
      bundleWith({
        lineageId: "lin_badforkat",
        history: [turnComplete("m_present")],
      }),
    );
    await expect(
      manager.forkSession(source.sessionId, { forkAt: "m_missing", mode: "verbatim" }),
    ).rejects.toMatchObject({ code: JsonRpcErrorCodes.InvalidParams });
  });

  it("inherits the source cwd by default and honours cwd override", async () => {
    const manager = noSpawnManager();
    const source = await manager.importBundle(
      bundleWith({
        lineageId: "lin_cwd",
        cwd: "/orig/cwd",
        history: [turnComplete("m_one")],
      }),
    );
    const inherited = await manager.forkSession(source.sessionId);
    const inheritedMeta = await readMeta(inherited.sessionId);
    expect(inheritedMeta.cwd).toBe("/orig/cwd");

    const overridden = await manager.forkSession(source.sessionId, {
      cwd: "/new/cwd",
    });
    const overriddenMeta = await readMeta(overridden.sessionId);
    expect(overriddenMeta.cwd).toBe("/new/cwd");
  });

  it("cross-agent fork scrubs agent-specific state", async () => {
    const manager = noSpawnManager(["claude-code", "codex"]);
    const source = await manager.importBundle(
      bundleWith({
        lineageId: "lin_xagent",
        agentId: "claude-code",
        title: "shared title",
        currentModel: "claude-sonnet-4-6",
        currentMode: "default",
        currentUsage: { cumulativeCost: 4.2 },
        history: [turnComplete("m_one")],
      }),
    );
    const fork = await manager.forkSession(source.sessionId, { agentId: "codex" });
    const forkMeta = await readMeta(fork.sessionId);
    expect(forkMeta.agentId).toBe("codex");
    expect(forkMeta.title).toBe("fork: shared title");
    expect(forkMeta.currentModel).toBeUndefined();
    expect(forkMeta.currentMode).toBeUndefined();
    expect(forkMeta.currentUsage).toBeUndefined();
    expect(forkMeta.agentCommands).toBeUndefined();
    expect(forkMeta.agentModes).toBeUndefined();
    expect(forkMeta.agentModels).toBeUndefined();
  });

  it("same-agent override behaves like default (model/mode preserved)", async () => {
    const manager = noSpawnManager();
    const source = await manager.importBundle(
      bundleWith({
        lineageId: "lin_sameagent",
        agentId: "claude-code",
        currentModel: "claude-sonnet-4-6",
        currentMode: "default",
        history: [turnComplete("m_one")],
      }),
    );
    const fork = await manager.forkSession(source.sessionId, {
      agentId: "claude-code",
    });
    const forkMeta = await readMeta(fork.sessionId);
    expect(forkMeta.currentModel).toBe("claude-sonnet-4-6");
    expect(forkMeta.currentMode).toBe("default");
  });

  it("same-agent fork wipes currentUsage (fork is a new session for billing)", async () => {
    const manager = noSpawnManager();
    const source = await manager.importBundle(
      bundleWith({
        lineageId: "lin_usage_same",
        agentId: "claude-code",
        currentModel: "claude-sonnet-4-6",
        currentMode: "default",
        currentUsage: { cumulativeCost: 4.2 },
        history: [turnComplete("m_one")],
      }),
    );
    const fork = await manager.forkSession(source.sessionId);
    const forkMeta = await readMeta(fork.sessionId);
    expect(forkMeta.currentUsage).toBeUndefined();
    expect(forkMeta.currentModel).toBe("claude-sonnet-4-6");
    expect(forkMeta.currentMode).toBe("default");
  });

  it("errors on unknown agentId", async () => {
    const manager = noSpawnManager();
    const source = await manager.importBundle(
      bundleWith({
        lineageId: "lin_unknownagent",
        history: [turnComplete("m_one")],
      }),
    );
    await expect(
      manager.forkSession(source.sessionId, { agentId: "no-such-agent" }),
    ).rejects.toMatchObject({ code: JsonRpcErrorCodes.AgentNotInstalled });
  });

  it("sliced history bytes match the source prefix exactly", async () => {
    const manager = noSpawnManager();
    const source = await manager.importBundle(
      bundleWith({
        lineageId: "lin_bytes",
        history: [
          turnComplete("m_one", 1),
          turnComplete("m_two", 2),
          turnComplete("m_three", 3),
        ],
      }),
    );
    const fork = await manager.forkSession(source.sessionId, { forkAt: "m_two", mode: "verbatim" });
    const forkHist = await readHistory(fork.sessionId);
    const sourceHist = await readHistory(source.sessionId);
    expect(forkHist).toEqual(sourceHist.slice(0, 2));
  });

  it("fork is independent of source — later source appends don't affect fork", async () => {
    const manager = noSpawnManager();
    const source = await manager.importBundle(
      bundleWith({
        lineageId: "lin_indep",
        history: [turnComplete("m_one")],
      }),
    );
    const fork = await manager.forkSession(source.sessionId);
    const beforeAppend = await readHistory(fork.sessionId);
    // Append a fresh entry to the source's history on disk. The fork's
    // history file lives in a separate directory, so this should never
    // leak through.
    const sourceHistPath = path.join(
      process.env.HYDRA_ACP_HOME!,
      "sessions",
      source.sessionId,
      "history.jsonl",
    );
    await fs.appendFile(
      sourceHistPath,
      JSON.stringify(turnComplete("m_after_fork", 10)) + "\n",
    );
    const afterAppend = await readHistory(fork.sessionId);
    expect(afterAppend).toEqual(beforeAppend);
  });

  it("prompt history is carried forward to the fork", async () => {
    const manager = noSpawnManager();
    const source = await manager.importBundle(
      bundleWith({
        lineageId: "lin_prompts",
        history: [turnComplete("m_one")],
        promptHistory: ["first prompt", "second prompt"],
      }),
    );
    const fork = await manager.forkSession(source.sessionId);
    const forkPromptPath = path.join(
      process.env.HYDRA_ACP_HOME!,
      "sessions",
      fork.sessionId,
      "prompt-history",
    );
    const raw = await fs.readFile(forkPromptPath, "utf8");
    const lines = raw
      .split("\n")
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as string);
    expect(lines).toEqual(["first prompt", "second prompt"]);
  });

  it("cross-agent fork preserves title and history (positive scrub check)", async () => {
    const manager = noSpawnManager(["claude-code", "codex"]);
    const source = await manager.importBundle(
      bundleWith({
        lineageId: "lin_xagent_keep",
        agentId: "claude-code",
        title: "research thread",
        currentModel: "claude-sonnet-4-6",
        history: [turnComplete("m_one", 1), turnComplete("m_two", 2)],
      }),
    );
    const fork = await manager.forkSession(source.sessionId, { agentId: "codex" });
    const forkMeta = await readMeta(fork.sessionId);
    expect(forkMeta.title).toBe("fork: research thread");
    expect(forkMeta.currentModel).toBeUndefined();
    const forkHist = await readHistory(fork.sessionId);
    expect(forkHist.length).toBe(2);
  });

  it("forking a fork chains forkedFromSessionId one level back", async () => {
    const manager = noSpawnManager();
    const source = await manager.importBundle(
      bundleWith({
        lineageId: "lin_chain",
        history: [turnComplete("m_one")],
      }),
    );
    const fork1 = await manager.forkSession(source.sessionId);
    const fork2 = await manager.forkSession(fork1.sessionId);
    const fork1Meta = await readMeta(fork1.sessionId);
    const fork2Meta = await readMeta(fork2.sessionId);
    expect(fork1Meta.forkedFromSessionId).toBe(source.sessionId);
    expect(fork2Meta.forkedFromSessionId).toBe(fork1.sessionId);
    // Each fork carries a distinct lineageId.
    expect(fork2Meta.lineageId).not.toBe(fork1Meta.lineageId);
    expect(fork1Meta.lineageId).not.toBe("lin_chain");
  });

  it("forking an imported session sets forked* and clears imported*", async () => {
    const manager = noSpawnManager();
    // Source was itself imported from another machine.
    const source = await manager.importBundle(
      bundleWith({
        lineageId: "lin_from_remote",
        history: [turnComplete("m_one")],
      }),
    );
    const sourceMeta = await readMeta(source.sessionId);
    expect(sourceMeta.importedFromMachine).toBe("h");
    const fork = await manager.forkSession(source.sessionId);
    const forkMeta = await readMeta(fork.sessionId);
    // Fork is local, not imported — even though the source row carries
    // import breadcrumbs and the synthesized bundle still passes through
    // writeImportedRecord, the isFork branch must suppress imported*.
    expect(forkMeta.importedFromMachine).toBeUndefined();
    expect(forkMeta.importedFromSessionId).toBeUndefined();
    expect(forkMeta.forkedFromSessionId).toBe(source.sessionId);
  });
});

describe("SessionManager: extension state", () => {
  const EXT_CWD = process.cwd();
  function makeManagerForExt(): SessionManager {
    return new TrackedSessionManager(fakeRegistry([fakeRegistryAgent("claude-code")]), () => {
      const mock = makeMockAgent({ agentId: "claude-code", cwd: EXT_CWD });
      const req = mock.agent.connection.request as ReturnType<typeof vi.fn>;
      req.mockImplementation((method: string) => {
        if (method === "initialize") return Promise.resolve({ protocolVersion: 1 });
        if (method === "session/new") return Promise.resolve({ sessionId: `u_${Math.random()}` });
        return Promise.resolve({});
      });
      return mock.agent;
    });
  }

  it("set/get roundtrips a value under an extension's bucket", async () => {
    const manager = makeManagerForExt();
    const session = await manager.create({ cwd: EXT_CWD, agentId: "claude-code" });
    await manager.setExtensionStateKey(session.sessionId, "planner", "activated", true);
    expect(await manager.getExtensionStateKey(session.sessionId, "planner", "activated")).toBe(true);
  });

  it("get returns undefined for a missing session, extension, or key", async () => {
    const manager = makeManagerForExt();
    expect(await manager.getExtensionStateKey("hydra_unknown", "planner", "k")).toBeUndefined();
    const session = await manager.create({ cwd: EXT_CWD, agentId: "claude-code" });
    expect(await manager.getExtensionStateKey(session.sessionId, "planner", "missing")).toBeUndefined();
    await manager.setExtensionStateKey(session.sessionId, "planner", "k", 1);
    expect(await manager.getExtensionStateKey(session.sessionId, "other", "k")).toBeUndefined();
  });

  it("list returns just the caller extension's bucket, not others", async () => {
    const manager = makeManagerForExt();
    const session = await manager.create({ cwd: EXT_CWD, agentId: "claude-code" });
    await manager.setExtensionStateKey(session.sessionId, "planner", "activated", true);
    await manager.setExtensionStateKey(session.sessionId, "planner", "runs", 3);
    await manager.setExtensionStateKey(session.sessionId, "approver", "policy", "strict");
    const plannerState = await manager.getExtensionState(session.sessionId, "planner");
    expect(plannerState).toEqual({ activated: true, runs: 3 });
    const approverState = await manager.getExtensionState(session.sessionId, "approver");
    expect(approverState).toEqual({ policy: "strict" });
  });

  it("delete removes one key, leaves siblings intact", async () => {
    const manager = makeManagerForExt();
    const session = await manager.create({ cwd: EXT_CWD, agentId: "claude-code" });
    await manager.setExtensionStateKey(session.sessionId, "planner", "a", 1);
    await manager.setExtensionStateKey(session.sessionId, "planner", "b", 2);
    await manager.deleteExtensionStateKey(session.sessionId, "planner", "a");
    expect(await manager.getExtensionState(session.sessionId, "planner")).toEqual({ b: 2 });
  });

  it("delete cleans up an empty bucket entirely", async () => {
    const manager = makeManagerForExt();
    const session = await manager.create({ cwd: EXT_CWD, agentId: "claude-code" });
    await manager.setExtensionStateKey(session.sessionId, "planner", "only", true);
    await manager.deleteExtensionStateKey(session.sessionId, "planner", "only");
    const rec = await manager.loadFromDisk(session.sessionId);
    expect(rec).toBeDefined();
    // The bucket key itself is gone — not lingering as {}.
    expect((rec as unknown as { extensionState?: Record<string, unknown> }).extensionState?.planner).toBeUndefined();
  });

  it("rejects writes that would push a bucket past the size cap", async () => {
    const manager = makeManagerForExt();
    const session = await manager.create({ cwd: EXT_CWD, agentId: "claude-code" });
    // 64KB cap; a 70KB string is a clean rejection.
    const huge = "x".repeat(70 * 1024);
    await expect(
      manager.setExtensionStateKey(session.sessionId, "planner", "blob", huge),
    ).rejects.toThrow(/cap is/);
    // The bucket should NOT have been partially updated.
    expect(await manager.getExtensionStateKey(session.sessionId, "planner", "blob")).toBeUndefined();
  });

  it("extension state survives a cold reload from disk (persistence)", async () => {
    const manager = makeManagerForExt();
    const session = await manager.create({ cwd: EXT_CWD, agentId: "claude-code" });
    const id = session.sessionId;
    await manager.setExtensionStateKey(id, "planner", "activated", true);
    // Fresh manager reads the same on-disk meta.json.
    const manager2 = makeManagerForExt();
    expect(await manager2.getExtensionStateKey(id, "planner", "activated")).toBe(true);
  });

  it("mergeForPersistence preserves extensionState from the on-disk record (resurrect regression)", async () => {
    // Regression: mergeForPersistence used to omit extensionState from
    // the fields it read through from `existing`. Every routine
    // session-lifecycle write path that goes through
    // attachManagerHooks — create AND resurrect — calls
    // mergeForPersistence(session, existing) + store.write(merged).
    // Without an explicit `existing?.extensionState` pass-through, the
    // resurrect write clobbered whatever an extension had just
    // written, silently losing the session's activation flag /
    // budgeter carryover / any other extension state.
    const manager = makeManagerForExt();
    const session = await manager.create({ cwd: EXT_CWD, agentId: "claude-code" });
    const id = session.sessionId;
    // Extension writes state through the daemon-side helper.
    await manager.setExtensionStateKey(id, "planner", "activated", true);
    // Read back the raw on-disk record — this is what a resurrect
    // would pass as `existing` to mergeForPersistence (which needs
    // the full SessionRecord, not the ResurrectParams projection
    // loadFromDisk returns). Reach into the private store field via
    // type cast — testing an internal invariant, so the ugly cast
    // is deliberate.
    const store = (manager as unknown as {
      store: {
        read(id: string): Promise<
          | {
              extensionState?: Record<string, Record<string, unknown>>;
              [k: string]: unknown;
            }
          | undefined
        >;
      };
    }).store;
    const existing = (await store.read(id)) as
      | Parameters<typeof mergeForPersistence>[1]
      | undefined;
    expect(existing).toBeDefined();
    expect(existing!.extensionState).toEqual({
      planner: { activated: true },
    });
    // Now invoke mergeForPersistence exactly the way attachManagerHooks
    // does. The output must carry existing.extensionState through, or
    // a subsequent store.write would wipe it.
    const merged = mergeForPersistence(session, existing);
    expect(merged.extensionState).toBeDefined();
    expect(merged.extensionState).toEqual({
      planner: { activated: true },
    });
  });
});

// Every compaction swap, agent swap and cold resurrect abandons one
// upstream agent session for a fresh one. The upstream id is the only
// durable join key back to the agent's own cost ledger, and the
// transcript that would otherwise reveal it gets pruned, so the chain
// has to be persisted as it happens or the early generations of a
// long-compacted session become permanently unattributable.
// The multi-swap compaction defect, at the layer that actually decides:
// two swaps of one run must leave the breadcrumb pinned at the
// pre-compaction upstream, not at the intermediate one the first swap
// created.
describe("SessionManager: rollback breadcrumb pinning", () => {
  const BC_CWD = process.cwd();
  function makeManagerForBreadcrumb(): SessionManager {
    return new TrackedSessionManager(fakeRegistry([fakeRegistryAgent("claude-code")]), () => {
      const mock = makeMockAgent({ agentId: "claude-code", cwd: BC_CWD });
      const req = mock.agent.connection.request as ReturnType<typeof vi.fn>;
      req.mockImplementation((method: string) => {
        if (method === "initialize") return Promise.resolve({ protocolVersion: 1 });
        if (method === "session/new") return Promise.resolve({ sessionId: `u_${Math.random()}` });
        return Promise.resolve({});
      });
      return mock.agent;
    });
  }

  // Reaches the private persist path the same way swapUpstream does.
  const persist = (
    manager: SessionManager,
    sessionId: string,
    crumb: { previousUpstreamSessionId: string; previousSummarizedThroughEntry?: number; runId?: string },
  ): Promise<void> =>
    (manager as unknown as {
      persistRollbackBreadcrumb: (id: string, c: unknown) => Promise<void>;
    }).persistRollbackBreadcrumb(sessionId, crumb);

  const readCrumb = async (manager: SessionManager, sessionId: string) =>
    (await manager.getRollbackBreadcrumb(sessionId));

  it("keeps the first swap's pin when a later swap of the same run lands", async () => {
    const manager = makeManagerForBreadcrumb();
    const session = await manager.create({ cwd: BC_CWD, agentId: "claude-code" });

    await persist(manager, session.sessionId, {
      previousUpstreamSessionId: "u_pre_compaction",
      previousSummarizedThroughEntry: 11_000,
      runId: "run1",
    });
    // Second swap of the SAME run: its "previous" is the intermediate
    // upstream the first swap produced.
    await persist(manager, session.sessionId, {
      previousUpstreamSessionId: "u_intermediate",
      previousSummarizedThroughEntry: 11_641,
      runId: "run1",
    });

    const crumb = await readCrumb(manager, session.sessionId);
    expect(crumb?.previousUpstreamSessionId).toBe("u_pre_compaction");
    // The watermark has to be pinned with it, or rollback restores the
    // right upstream against the wrong recall gate.
    expect(crumb?.previousSummarizedThroughEntry).toBe(11_000);
  });

  it("replaces the pin for a genuinely new run", async () => {
    const manager = makeManagerForBreadcrumb();
    const session = await manager.create({ cwd: BC_CWD, agentId: "claude-code" });

    await persist(manager, session.sessionId, {
      previousUpstreamSessionId: "u_first",
      runId: "run1",
    });
    await persist(manager, session.sessionId, {
      previousUpstreamSessionId: "u_second",
      runId: "run2",
    });

    expect((await readCrumb(manager, session.sessionId))?.previousUpstreamSessionId).toBe("u_second");
  });

  // Pre-runId behavior: without an id there is nothing to match on, so
  // last-write-wins is the only option. Must not start silently pinning.
  it("falls back to last-write-wins when no runId is supplied", async () => {
    const manager = makeManagerForBreadcrumb();
    const session = await manager.create({ cwd: BC_CWD, agentId: "claude-code" });

    await persist(manager, session.sessionId, { previousUpstreamSessionId: "u_first" });
    await persist(manager, session.sessionId, { previousUpstreamSessionId: "u_second" });

    expect((await readCrumb(manager, session.sessionId))?.previousUpstreamSessionId).toBe("u_second");
  });
});

describe("appendUpstreamGeneration", () => {
  const base: SessionRecord = {
    version: 1 as const,
    sessionId: "hydra_session_gen",
    cwd: "/tmp/x",
    agentId: "opencode",
    upstreamSessionId: "ses_1",
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
    attentionFlags: [],
  };

  it("seeds the outgoing upstream on the first rotation of a legacy record", () => {
    const out = appendUpstreamGeneration(base, "opencode", "ses_2", "2026-06-02T00:00:00.000Z");
    expect(out.map((g) => g.upstreamSessionId)).toEqual(["ses_1", "ses_2"]);
    // The seeded entry's real start was never recorded; inventing one
    // (e.g. from createdAt) would be wrong for an already-rotated
    // session, so it must stay absent.
    expect(out[0]!.startedAt).toBeUndefined();
    expect(out[0]!.endedAt).toBe("2026-06-02T00:00:00.000Z");
    expect(out[1]!.startedAt).toBe("2026-06-02T00:00:00.000Z");
    expect(out[1]!.endedAt).toBeUndefined();
  });

  it("accumulates every generation across repeated rotations", () => {
    let rec = { ...base };
    let gens = appendUpstreamGeneration(rec, "opencode", "ses_2", "2026-06-02T00:00:00.000Z");
    rec = { ...rec, upstreamGenerations: gens, upstreamSessionId: "ses_2" };
    gens = appendUpstreamGeneration(rec, "opencode", "ses_3", "2026-06-03T00:00:00.000Z");
    rec = { ...rec, upstreamGenerations: gens, upstreamSessionId: "ses_3" };
    gens = appendUpstreamGeneration(rec, "opencode", "ses_4", "2026-06-04T00:00:00.000Z");

    expect(gens.map((g) => g.upstreamSessionId)).toEqual(["ses_1", "ses_2", "ses_3", "ses_4"]);
    // Only the live entry is open; every prior one is closed, so a
    // time-window attribution pass has a bounded interval per upstream.
    expect(gens.filter((g) => g.endedAt === undefined)).toHaveLength(1);
    expect(gens[3]!.endedAt).toBeUndefined();
    expect(gens[1]!.endedAt).toBe("2026-06-03T00:00:00.000Z");
  });

  // A resurrect can reload the *same* upstream session. That is not a new
  // generation, and appending it again would make any consumer summing
  // per-generation ledger cost count that upstream twice.
  it("does not append when the rotation lands on the same upstream", () => {
    const rec = {
      ...base,
      upstreamSessionId: "ses_2",
      upstreamGenerations: [
        { upstreamSessionId: "ses_1", agentId: "opencode", endedAt: "2026-06-02T00:00:00.000Z" },
        { upstreamSessionId: "ses_2", agentId: "opencode", startedAt: "2026-06-02T00:00:00.000Z" },
      ],
    };
    const out = appendUpstreamGeneration(rec, "opencode", "ses_2", "2026-06-05T00:00:00.000Z");
    expect(out.map((g) => g.upstreamSessionId)).toEqual(["ses_1", "ses_2"]);
    expect(out[1]!.endedAt).toBeUndefined();
  });

  it("records the agent per generation so a cross-agent swap stays attributable", () => {
    const out = appendUpstreamGeneration(base, "claude-acp", "u_9", "2026-06-02T00:00:00.000Z");
    expect(out[0]!.agentId).toBe("opencode");
    expect(out[1]!.agentId).toBe("claude-acp");
  });

  // The transcript is a ring buffer, so a long session's early
  // usage_update rows are eventually discarded. Stamping the retiring
  // generation's cost at rotation is what makes that spend survive.
  it("stamps the retiring generation's cost when it is rotated away", () => {
    const out = appendUpstreamGeneration(base, "opencode", "ses_2", "2026-06-02T00:00:00.000Z", { retiredCost: 361.11 });
    expect(out[0]!.cost).toBe(361.11);
    expect(out[1]!.cost).toBeUndefined();   // still live, still accruing
  });

  // mergeForPersistence appends without a cost (it has none to pass). If a
  // routine persist wins the race it closes the entry, and the subsequent
  // rotation notify would early-return and drop the figure.
  it("back-fills the cost when a routine persist already closed the entry", () => {
    const rec: SessionRecord = {
      ...base,
      upstreamSessionId: "ses_2",
      upstreamGenerations: [
        { upstreamSessionId: "ses_1", agentId: "opencode", endedAt: "2026-06-02T00:00:00.000Z" },
        { upstreamSessionId: "ses_2", agentId: "opencode", startedAt: "2026-06-02T00:00:00.000Z" },
      ],
    };
    const out = appendUpstreamGeneration(rec, "opencode", "ses_2", "2026-06-02T00:00:01.000Z", { retiredCost: 361.11 });
    expect(out).toHaveLength(2);
    expect(out[0]!.cost).toBe(361.11);
  });

  // Reason is the only thing distinguishing a compaction from a
  // workspace move or an agent switch after the fact — they are the same
  // shape on disk otherwise.
  it("stamps the reason on the generation that begins, not the one retiring", () => {
    const out = appendUpstreamGeneration(
      base,
      "opencode",
      "ses_2",
      "2026-06-02T00:00:00.000Z",
      { reason: "compaction" },
    );
    expect(out[0]!.reason).toBeUndefined();
    expect(out[1]!.reason).toBe("compaction");
  });

  it("leaves the reason absent when the caller cannot say why", () => {
    const out = appendUpstreamGeneration(base, "opencode", "ses_2", "2026-06-02T00:00:00.000Z");
    expect(out[1]!.reason).toBeUndefined();
  });

  // Same race as the cost back-fill: mergeForPersistence knows the
  // upstream rotated but never why, so it pushes a reasonless entry. If
  // the rotation's own notify then early-returns, the cause is lost and
  // the rotation is indistinguishable from a pre-upgrade one forever.
  it("back-fills the reason when a routine persist already pushed the entry", () => {
    const rec: SessionRecord = {
      ...base,
      upstreamSessionId: "ses_2",
      upstreamGenerations: [
        { upstreamSessionId: "ses_1", agentId: "opencode", endedAt: "2026-06-02T00:00:00.000Z" },
        { upstreamSessionId: "ses_2", agentId: "opencode", startedAt: "2026-06-02T00:00:00.000Z" },
      ],
    };
    const out = appendUpstreamGeneration(
      rec,
      "opencode",
      "ses_2",
      "2026-06-02T00:00:01.000Z",
      { reason: "compaction" },
    );
    expect(out).toHaveLength(2);
    expect(out[1]!.reason).toBe("compaction");
  });

  it("does not overwrite a reason already recorded on a generation", () => {
    const rec: SessionRecord = {
      ...base,
      upstreamSessionId: "ses_2",
      upstreamGenerations: [
        { upstreamSessionId: "ses_1", agentId: "opencode", endedAt: "2026-06-02T00:00:00.000Z" },
        {
          upstreamSessionId: "ses_2",
          agentId: "opencode",
          startedAt: "2026-06-02T00:00:00.000Z",
          reason: "workspace-enter" as const,
        },
      ],
    };
    const out = appendUpstreamGeneration(
      rec,
      "opencode",
      "ses_2",
      "2026-06-03T00:00:00.000Z",
      { reason: "compaction" },
    );
    expect(out[1]!.reason).toBe("workspace-enter");
  });

  it("does not overwrite a cost already recorded on a retired generation", () => {
    const rec: SessionRecord = {
      ...base,
      upstreamSessionId: "ses_2",
      upstreamGenerations: [
        { upstreamSessionId: "ses_1", agentId: "opencode", endedAt: "2026-06-02T00:00:00.000Z", cost: 99 },
        { upstreamSessionId: "ses_2", agentId: "opencode", startedAt: "2026-06-02T00:00:00.000Z" },
      ],
    };
    const out = appendUpstreamGeneration(rec, "opencode", "ses_2", "2026-06-03T00:00:00.000Z", { retiredCost: 361.11 });
    expect(out[0]!.cost).toBe(99);
  });

  // The context figures are stamped on opposite entries: what the old
  // generation ended holding goes on the one closing, what the new one
  // opens holding on the one beginning. Getting these backwards would
  // render every compaction as a no-op span.
  it("stamps usedAtEnd on the retiring generation and usedAtStart on the new one", () => {
    const out = appendUpstreamGeneration(base, "opencode", "ses_2", "2026-06-02T00:00:00.000Z", {
      retiredUsed: 868556,
      startedUsed: 79193,
      reason: "compaction",
    });
    expect(out[0]!.usedAtEnd).toBe(868556);
    expect(out[0]!.usedAtStart).toBeUndefined();
    expect(out[1]!.usedAtStart).toBe(79193);
    expect(out[1]!.usedAtEnd).toBeUndefined(); // still live, still growing
  });

  // Same race the cost back-fill covers: a routine persist can append
  // the new entry first, with neither figure. The rotation's own call
  // arrives second holding both and must fill them in rather than
  // no-op because the entry already exists.
  it("back-fills both context figures when a routine persist won the race", () => {
    const rec: SessionRecord = {
      ...base,
      upstreamSessionId: "ses_2",
      upstreamGenerations: [
        { upstreamSessionId: "ses_1", agentId: "opencode", endedAt: "2026-06-02T00:00:00.000Z" },
        { upstreamSessionId: "ses_2", agentId: "opencode", startedAt: "2026-06-02T00:00:00.000Z" },
      ],
    };
    const out = appendUpstreamGeneration(rec, "opencode", "ses_2", "2026-06-02T00:00:01.000Z", {
      retiredUsed: 868556,
      startedUsed: 79193,
      reason: "compaction",
    });
    expect(out).toHaveLength(2);
    expect(out[0]!.usedAtEnd).toBe(868556);
    expect(out[1]!.usedAtStart).toBe(79193);
    expect(out[1]!.reason).toBe("compaction");
  });

  // The undercount this replaced: retiredCost is the last agent
  // PROCESS's spend, and a generation outlives many of them (every cold
  // resurrect starts one whose ledger restarts at $0). Differencing the
  // lifetime total ignores how many times that happened.
  //
  // Numbers are the real ones from the session that surfaced it: the
  // generation opened at a lifetime $753.15, closed at $776.07, and the
  // last process reported only $4.46 of the $22.92 it actually spent.
  it("bills a generation by lifetime difference, not the last process's report", () => {
    const rec: SessionRecord = {
      ...base,
      upstreamSessionId: "ses_1",
      upstreamGenerations: [
        {
          upstreamSessionId: "ses_1",
          agentId: "opencode",
          startedAt: "2026-08-21T04:52:33.650Z",
          lifetimeCostAtStart: 753.1468367499999,
        },
      ],
    };
    const out = appendUpstreamGeneration(rec, "opencode", "ses_2", "2026-08-21T16:26:02.000Z", {
      retiredCost: 4.459696,
      lifetimeCost: 776.0713949999999,
      reason: "compaction",
    });
    expect(out[0]!.cost).toBeCloseTo(22.9245582, 6);
    // And the incoming generation opens where the outgoing one closed,
    // so no spend can fall into the gap between two entries.
    expect(out[1]!.lifetimeCostAtStart).toBe(776.0713949999999);
  });

  // Back-compat: a generation opened before the opening figure existed
  // has nothing to difference against, so it keeps the old behaviour
  // rather than reporting a wrong number or none at all.
  it("falls back to the reported cost when the retiring entry has no opening figure", () => {
    const out = appendUpstreamGeneration(base, "opencode", "ses_2", "2026-06-02T00:00:00.000Z", {
      retiredCost: 361.11,
      lifetimeCost: 999.99,
    });
    expect(out[0]!.cost).toBe(361.11);
    expect(out[1]!.lifetimeCostAtStart).toBe(999.99);
  });

  // The two figures are read at different instants, so float drift (or a
  // rotation that banks nothing) must not produce a negative bill.
  it("never bills a negative amount", () => {
    const rec: SessionRecord = {
      ...base,
      upstreamSessionId: "ses_1",
      upstreamGenerations: [
        { upstreamSessionId: "ses_1", agentId: "opencode", lifetimeCostAtStart: 10.000000002 },
      ],
    };
    const out = appendUpstreamGeneration(rec, "opencode", "ses_2", "2026-06-02T00:00:00.000Z", {
      lifetimeCost: 10,
    });
    expect(out[0]!.cost).toBe(0);
  });

  // A rollback or restart resumes an upstream whose context the agent
  // has not reported yet. Omitting startedUsed must leave the field
  // absent, not write the 0 the usage snapshot was just reset to — 0
  // would render as a compaction to nothing.
  it("records no usedAtStart when the rotation could not observe one", () => {
    const out = appendUpstreamGeneration(base, "opencode", "ses_2", "2026-06-02T00:00:00.000Z", {
      retiredUsed: 868556,
    });
    expect(out[0]!.usedAtEnd).toBe(868556);
    expect(out[1]!.usedAtStart).toBeUndefined();
  });

  // recordFromMemorySession seeds a fresh chain when upstreamGenerations
  // is absent, so any persist path that forgets to pass the existing
  // chain through truncates the lineage back to one entry. That's silent
  // and unrecoverable, so it gets its own test.
  it("survives a routine persist without being truncated to the current upstream", async () => {
    const { recordFromMemorySession } = await import("./session-store.js");
    const chain = [
      { upstreamSessionId: "ses_1", agentId: "opencode", startedAt: "2026-06-01T00:00:00.000Z" },
      { upstreamSessionId: "ses_2", agentId: "opencode", startedAt: "2026-06-02T00:00:00.000Z" },
    ];
    const rebuilt = recordFromMemorySession({
      sessionId: base.sessionId,
      upstreamSessionId: "ses_2",
      agentId: "opencode",
      cwd: base.cwd,
      upstreamGenerations: chain,
      createdAt: base.createdAt,
    });
    expect(rebuilt.upstreamGenerations).toHaveLength(2);
    expect(rebuilt.upstreamGenerations!.map((g) => g.upstreamSessionId)).toEqual(["ses_1", "ses_2"]);
  });

  it("seeds a timestamped first generation at session creation", async () => {
    const { recordFromMemorySession } = await import("./session-store.js");
    const rec = recordFromMemorySession({
      sessionId: "hydra_session_new",
      upstreamSessionId: "ses_first",
      agentId: "opencode",
      cwd: "/tmp/x",
      createdAt: "2026-08-01T00:00:00.000Z",
    });
    expect(rec.upstreamGenerations).toEqual([
      {
        upstreamSessionId: "ses_first",
        agentId: "opencode",
        startedAt: "2026-08-01T00:00:00.000Z",
        // A session at creation has spent nothing, so its first
        // generation's bill can be differenced from an exact zero.
        lifetimeCostAtStart: 0,
      },
    ]);
  });

  // An import-pending record uses upstreamSessionId="" as a sentinel; no
  // upstream exists yet, so there is no generation to record.
  it("records no generation for an import-pending record with no upstream", async () => {
    const { recordFromMemorySession } = await import("./session-store.js");
    const rec = recordFromMemorySession({
      sessionId: "hydra_session_imported",
      upstreamSessionId: "",
      agentId: "opencode",
      cwd: "/tmp/x",
    });
    expect(rec.upstreamGenerations).toEqual([]);
  });
});

// A resume hint naming an upstream the session has already rotated off
// used to win over disk, silently undoing the rotation. Compaction is
// where it bit: the daemon swapped to a compacted upstream, a restart
// resurrected on the client's pre-compaction hint, and the session came
// back at full context with no error and no rollback event.
describe("SessionManager.isRetiredGeneration", () => {
  async function writeRecord(
    sessionId: string,
    upstreamSessionId: string,
    generations: { upstreamSessionId: string; agentId: string; endedAt?: string }[],
  ): Promise<SessionManager> {
    const { SessionStore } = await import("./session-store.js");
    const store = new SessionStore();
    await store.write({
      sessionId,
      upstreamSessionId,
      agentId: "claude-code",
      cwd: WORK_CWD,
      createdAt: "2026-08-01T00:00:00.000Z",
      updatedAt: "2026-08-01T00:00:00.000Z",
      upstreamGenerations: generations,
      attentionFlags: [],
    });
    return new TrackedSessionManager(fakeRegistry([fakeRegistryAgent("claude-code")]), () => {
      throw new Error("no agent spawn expected");
    });
  }

  it("reports an upstream the session rotated off as retired", async () => {
    const sessionId = "hydra_" + "r".repeat(24);
    const mgr = await writeRecord(sessionId, "ses_compacted", [
      { upstreamSessionId: "ses_old", agentId: "claude-code", endedAt: "2026-08-02T00:00:00.000Z" },
      { upstreamSessionId: "ses_compacted", agentId: "claude-code" },
    ]);
    expect(await mgr.isRetiredGeneration(sessionId, "ses_old")).toBe(true);
  });

  it("does not report the current upstream as retired", async () => {
    const sessionId = "hydra_" + "s".repeat(24);
    const mgr = await writeRecord(sessionId, "ses_compacted", [
      { upstreamSessionId: "ses_old", agentId: "claude-code", endedAt: "2026-08-02T00:00:00.000Z" },
      { upstreamSessionId: "ses_compacted", agentId: "claude-code" },
    ]);
    expect(await mgr.isRetiredGeneration(sessionId, "ses_compacted")).toBe(false);
  });

  // An id that reappears later in the chain (a rollback returns to an
  // earlier upstream) is current, not retired, even though an EARLIER
  // entry for the same id carries an endedAt. Keying off endedAt alone
  // would misread it and drop a hint that is in fact correct.
  it("does not report a re-entered upstream as retired", async () => {
    const sessionId = "hydra_" + "t".repeat(24);
    const mgr = await writeRecord(sessionId, "ses_old", [
      { upstreamSessionId: "ses_old", agentId: "claude-code", endedAt: "2026-08-02T00:00:00.000Z" },
      { upstreamSessionId: "ses_compacted", agentId: "claude-code", endedAt: "2026-08-03T00:00:00.000Z" },
      { upstreamSessionId: "ses_old", agentId: "claude-code" },
    ]);
    expect(await mgr.isRetiredGeneration(sessionId, "ses_old")).toBe(false);
  });

  // The crash-before-flush case hints exist for: the daemon rotated but
  // died before persisting, so the client knows an id disk has never
  // seen. Unrecognized must stay trusted or the guard breaks the very
  // recovery path it sits in.
  it("does not report an upstream absent from the chain as retired", async () => {
    const sessionId = "hydra_" + "u".repeat(24);
    const mgr = await writeRecord(sessionId, "ses_old", [
      { upstreamSessionId: "ses_old", agentId: "claude-code" },
    ]);
    expect(await mgr.isRetiredGeneration(sessionId, "ses_never_persisted")).toBe(false);
  });

  it("reports false when no record exists", async () => {
    const mgr = await writeRecord("hydra_" + "v".repeat(24), "ses_x", []);
    expect(await mgr.isRetiredGeneration("hydra_" + "z".repeat(24), "ses_x")).toBe(false);
  });
});

afterAll(() => {
  rmSync(WORK_CWD, { recursive: true, force: true });
  rmSync(W_CWD, { recursive: true, force: true });
});

describe("matchesCwdFilter", () => {
  const plain = { cwd: "/home/u/proj" };
  const isolated = {
    // An isolated session's cwd is its workspace, which lives OUTSIDE
    // the source tree and shares no path prefix with it.
    cwd: "/home/u/.hydra-acp/workspaces/ab12/feature",
    workspace: { sourceCwd: "/home/u/proj" },
  };

  it("returns everything when no filter is given", () => {
    expect(matchesCwdFilter(undefined, plain)).toBe(true);
    expect(matchesCwdFilter(undefined, isolated)).toBe(true);
    expect(matchesCwdFilter("", isolated)).toBe(true);
  });

  it("matches a plain session by its own cwd", () => {
    expect(matchesCwdFilter("/home/u/proj", plain)).toBe(true);
    expect(matchesCwdFilter("/home/u/other", plain)).toBe(false);
  });

  it("finds an isolated session by the tree it derives from", () => {
    // The regression that matters. Without this, asking "what is running
    // in /home/u/proj" reports nothing while N agents are editing it.
    expect(matchesCwdFilter("/home/u/proj", isolated)).toBe(true);
  });

  it("matches an isolated session by its workspace path too", () => {
    expect(matchesCwdFilter("/home/u/.hydra-acp/workspaces/ab12/feature", isolated)).toBe(true);
  });

  it("is asymmetric: a workspace query does not return the repo's other sessions", () => {
    expect(matchesCwdFilter("/home/u/.hydra-acp/workspaces/ab12/feature", plain)).toBe(false);
  });

  it("does not match by path prefix", () => {
    // Guards the design decision that workspaces live outside the repo.
    // A prefix implementation would both miss real matches and invent
    // false ones; assert the false-positive direction explicitly.
    expect(matchesCwdFilter("/home/u", plain)).toBe(false);
    expect(matchesCwdFilter("/home/u", isolated)).toBe(false);
    expect(matchesCwdFilter("/home/u/pro", plain)).toBe(false);
  });

  it("matches the same Windows directory however it is spelled", async () => {
    const { onPlatform } = await import("./platform-stub.js");
    await onPlatform("win32", () => {
      const session = { cwd: "C:\\Users\\Sam\\proj" };
      for (const want of ["c:\\users\\sam\\proj", "C:/Users/Sam/proj", "C:\\Users\\Sam\\proj\\"]) {
        expect(matchesCwdFilter(want, session)).toBe(true);
      }
      expect(matchesCwdFilter("C:\\Users\\Sam\\proj2", session)).toBe(false);
      expect(matchesCwdFilter("D:\\Users\\Sam\\proj", session)).toBe(false);
    });
  });

  it("tolerates a trailing separator on the query", () => {
    // A near-miss returns an empty list, which reads exactly like
    // "nothing is running here".
    expect(matchesCwdFilter("/home/u/proj/", plain)).toBe(true);
    expect(matchesCwdFilter("/home/u/proj/", isolated)).toBe(true);
  });

  it("does not treat a workspace-less session as derived from anywhere", () => {
    expect(matchesCwdFilter("/anything", { cwd: "/x", workspace: undefined })).toBe(false);
  });
});

describe("SessionManager.syncFromAgent store-keyed dedupe", () => {
  // Two agent ids that derive from the same base read the same agent-side
  // session store, so `session/list` returns identical entries for both.
  // Dedupe has to collapse them or each import re-mints the whole store.
  function derivedAgent(id: string, chain: string[]): RegistryAgent {
    return {
      id,
      name: id,
      distribution: { npx: { package: "claude-code" } },
      extendsChain: chain,
    } as RegistryAgent;
  }

  const AGENTS: RegistryAgent[] = [
    derivedAgent("claude-code", ["claude-code"]),
    derivedAgent("claude-code-dev", ["claude-code-dev", "claude-code"]),
    derivedAgent("unrelated", ["unrelated"]),
  ];

  function syncManagerFor(
    agentId: string,
    sessions: Array<{ sessionId: string; cwd: string }>,
  ): SessionManager {
    const mock = makeMockAgent({ agentId, cwd: WORK_CWD });
    const requestMock = mock.agent.connection.request as ReturnType<typeof vi.fn>;
    requestMock.mockResolvedValueOnce({
      protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { list: {} } },
    });
    requestMock.mockResolvedValueOnce({ sessions });
    return new TrackedSessionManager(fakeRegistry(AGENTS), () => mock.agent);
  }

  async function seedRecord(agentId: string, upstreamSessionId: string): Promise<void> {
    const { SessionStore } = await import("./session-store.js");
    await new SessionStore().write({
      sessionId: `hydra_session_${agentId}_${upstreamSessionId}`,
      cwd: "/projects/a",
      agentId,
      upstreamSessionId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      attentionFlags: [],
    });
  }

  it("skips a session the base agent already imported", async () => {
    await seedRecord("claude-code", "u_one");
    const manager = syncManagerFor("claude-code-dev", [
      { sessionId: "u_one", cwd: "/projects/a" },
      { sessionId: "u_new", cwd: "/projects/b" },
    ]);
    const { synced, skipped } = await manager.syncFromAgent("claude-code-dev");
    expect(skipped).toBe(1);
    expect(synced.map((r) => r.upstreamSessionId)).toEqual(["u_new"]);
  });

  it("skips a session a DERIVED agent already imported, syncing the base", async () => {
    // The order that a walk-up-only fix would miss: the base's chain never
    // mentions its descendants, so normalizing both sides is what makes
    // this symmetric.
    await seedRecord("claude-code-dev", "u_one");
    const manager = syncManagerFor("claude-code", [
      { sessionId: "u_one", cwd: "/projects/a" },
      { sessionId: "u_new", cwd: "/projects/b" },
    ]);
    const { synced, skipped } = await manager.syncFromAgent("claude-code");
    expect(skipped).toBe(1);
    expect(synced.map((r) => r.upstreamSessionId)).toEqual(["u_new"]);
  });

  it("still imports when an unrelated agent holds the same upstream id", async () => {
    // Different store, so a colliding id is a genuinely different session.
    await seedRecord("unrelated", "u_one");
    const manager = syncManagerFor("claude-code", [
      { sessionId: "u_one", cwd: "/projects/a" },
    ]);
    const { synced, skipped } = await manager.syncFromAgent("claude-code");
    expect(skipped).toBe(0);
    expect(synced.map((r) => r.upstreamSessionId)).toEqual(["u_one"]);
  });

  it("records the real agentId, not the store key, so resurrect spawns the right agent", async () => {
    const manager = syncManagerFor("claude-code-dev", [
      { sessionId: "u_only", cwd: "/projects/a" },
    ]);
    const { synced } = await manager.syncFromAgent("claude-code-dev");
    expect(synced[0]?.agentId).toBe("claude-code-dev");
  });
});

describe("isClaudeAcpFamily", () => {
  it("matches the base agent and prefixed renames", () => {
    expect(isClaudeAcpFamily({ id: "claude-acp" })).toBe(true);
    expect(isClaudeAcpFamily({ id: "claude-acp-dev" })).toBe(true);
    expect(isClaudeAcpFamily({ id: "opencode" })).toBe(false);
  });

  it("matches an unrelated id whose extends chain reaches claude-acp", () => {
    // The kOyaw60HrZlG841X regression: `claude-personal` extends claude-acp
    // but the old id-prefix check missed it, so the session never subscribed
    // to the background-task level and a finished task stayed armed forever.
    expect(
      isClaudeAcpFamily({
        id: "claude-personal",
        extendsChain: ["claude-personal", "claude-acp"],
      }),
    ).toBe(true);
  });

  it("does not match a chain that never touches claude-acp", () => {
    expect(
      isClaudeAcpFamily({
        id: "pi-local",
        extendsChain: ["pi-local", "pi-dev", "pi-acp"],
      }),
    ).toBe(false);
  });
});
