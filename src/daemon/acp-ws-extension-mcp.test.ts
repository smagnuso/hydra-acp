import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as os from "node:os";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { startDaemon, type DaemonHandle } from "./server.js";
import type { HydraConfig } from "../core/config.js";

const TEST_TOKEN = "hydra_token_0123456789abcdef0123456789abcdef";

function testConfig(): HydraConfig {
  return {
    daemon: {
      host: "127.0.0.1",
      port: 0,
      logLevel: "warn",
      sessionIdleTimeoutSeconds: 30,
      nonInteractiveOrphanTimeoutSeconds: 30,
      sessionHistoryMaxEntries: 1000,
      sessionHistoryArchiveMaxBytes: 10_000_000,
      sessionHistoryArchiveTiers: 10,
      agentStderrTailBytes: 4096,
      agentSyncIntervalMinutes: 0,
      scrubEnv: [],
      sessionGcIntervalMinutes: 0,
      sessionGcMaxAgeDays: 2,
    },
    registry: {
      url: "http://127.0.0.1:65535/never-reached",
      ttlHours: 24,
      pinned: false,
    },
    defaultAgent: "claude-acp",
    sessionDefaults: {},
    defaultCwd: os.homedir(),
    compressToolContent: true,
    sessionListColdLimit: 20,
    agents: {},
    agentOverrides: {},
    mcpServers: {},
    extensions: {},
    transformers: {},
    defaultTransformers: [],
    tui: {
      composer: {
        top: { left: ["status"], right: ["usage"] },
        bottom: { left: [], right: ["helpHint"] },
        hintTurns: 3,
      },
      sessionbar: { left: ["cwd", "title"], right: ["agentModel"] },
      scriptRefreshMs: 5_000,
      readIdleSeconds: 180,
      repaintThrottleMs: 1000,
      maxScrollbackLines: 10_000,
      mouse: false,
      logMaxBytes: 5 * 1024 * 1024,
      cwdColumnMaxWidth: 24,
      progressIndicator: true,
      terminalHost: true,
      launcherModeWhenHosted: false,
      skipPermissions: false,
      defaultEnterAction: "amend" as const,
      defaultHost: "local",
      showThoughts: true,
      ambiguousWidth: "narrow",
      toolContent: "inline",
      diffContextLines: 3,
      promptHistoryMaxEntries: 2_000,
      parkedSessionsMax: 20,
      maxToolItems: 5,
      maxPlanItems: 5,
      showFileUpdates: "none" as const,
      selectionClipboard: "both" as const,
      sidebar: { enabled: false, border: "frame" as const, gadgets: [] },
      hotkeys: {},
    },
    compaction: {
      tailK: 0,
      maxIterations: 1,
      contextFraction: 0.5,
      hardCeilingFraction: 0.85,
      absoluteFallback: 120_000,
      idleBeforePromptMs: 300_000,
      modelContextWindows: {},
    },
  };
}

function port(handle: DaemonHandle): number {
  const addr = handle.app.server.address() as AddressInfo | string | null;
  if (!addr || typeof addr === "string") {
    throw new Error("server has no bound port");
  }
  return addr.port;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string;
  result?: unknown;
  error?: { code: number; message: string };
}

// Open a WS subprotocol-authenticated connection on behalf of an
// extension named `name`, complete initialize, then return the open
// socket + a small helper that round-trips a JSON-RPC request.
async function openExtensionWs(
  wsUrl: string,
  handle: DaemonHandle,
  name: string,
): Promise<{
  ws: WebSocket;
  request: (method: string, params: unknown) => Promise<JsonRpcResponse>;
}> {
  const extToken = handle.processRegistry.mint(name, "extension");
  const ws = new WebSocket(wsUrl, [
    "acp.v1",
    `hydra-acp-token.${extToken}`,
  ]);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  let nextId = 1;
  const inflight = new Map<number, (msg: JsonRpcResponse) => void>();
  ws.on("message", (data) => {
    const msg = JSON.parse(data.toString("utf8")) as JsonRpcResponse;
    if (typeof msg.id === "number") {
      const resolver = inflight.get(msg.id);
      if (resolver !== undefined) {
        inflight.delete(msg.id);
        resolver(msg);
      }
    }
  });

  const request = (
    method: string,
    params: unknown,
  ): Promise<JsonRpcResponse> => {
    const id = nextId++;
    return new Promise((resolve) => {
      inflight.set(id, resolve);
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  };

  // initialize is required before any other handler is exposed; the
  // process kind is also recorded here.
  const init = await request("initialize", {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name, version: "0.0.1" },
  });
  if (init.error !== undefined) {
    throw new Error(`initialize failed: ${init.error.message}`);
  }

  return { ws, request };
}

describe("acp-ws: register_mcp_tools", () => {
  let tmpHome: string;
  let handle: DaemonHandle | null = null;
  let wsUrl: string;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(
      path.join(os.tmpdir(), "hydra-acp-extmcp-test-"),
    );
    process.env.HYDRA_ACP_HOME = tmpHome;
    handle = await startDaemon(testConfig(), TEST_TOKEN);
    wsUrl = `ws://127.0.0.1:${port(handle)}/acp`;
  });

  afterEach(async () => {
    if (handle) {
      await handle.shutdown().catch(() => undefined);
      handle = null;
    }
    await fs.rm(tmpHome, { recursive: true, force: true }).catch(
      () => undefined,
    );
  });

  it("populates extensionMcp with a successful registration", async () => {
    const { ws, request } = await openExtensionWs(wsUrl, handle!, "memory");
    try {
      const resp = await request("hydra-acp/mcp_tools/register", {
        instructions: "memory help",
        tools: [
          {
            name: "search",
            description: "find stuff",
            inputSchema: {
              type: "object",
              properties: { query: { type: "string" } },
              required: ["query"],
            },
          },
        ],
      });
      expect(resp.error).toBeUndefined();
      expect(resp.result).toEqual({ ok: true, registered: 1 });

      const entry = handle!.extensionMcp.lookup("memory");
      expect(entry).toBeDefined();
      expect(entry!.instructions).toBe("memory help");
      expect(entry!.tools.map((t) => t.name)).toEqual(["search"]);
      expect(handle!.extensionMcp.list()).toEqual(["memory"]);
    } finally {
      ws.close();
    }
  });

  it("re-registration overwrites tools and instructions", async () => {
    const { ws, request } = await openExtensionWs(wsUrl, handle!, "memory");
    try {
      await request("hydra-acp/mcp_tools/register", {
        instructions: "v1",
        tools: [
          {
            name: "old",
            description: "",
            inputSchema: { type: "object" },
          },
        ],
      });
      await request("hydra-acp/mcp_tools/register", {
        instructions: "v2",
        tools: [
          {
            name: "new",
            description: "",
            inputSchema: { type: "object" },
          },
        ],
      });
      const entry = handle!.extensionMcp.lookup("memory");
      expect(entry!.instructions).toBe("v2");
      expect(entry!.tools.map((t) => t.name)).toEqual(["new"]);
    } finally {
      ws.close();
    }
  });

  it("rejects payload with an empty tools list", async () => {
    const { ws, request } = await openExtensionWs(wsUrl, handle!, "memory");
    try {
      const resp = await request("hydra-acp/mcp_tools/register", {
        tools: [],
      });
      expect(resp.error).toBeDefined();
      expect(handle!.extensionMcp.lookup("memory")).toBeUndefined();
    } finally {
      ws.close();
    }
  });

  it("rejects tools missing required fields (silently drops them, errors if all dropped)", async () => {
    const { ws, request } = await openExtensionWs(wsUrl, handle!, "memory");
    try {
      // No name → dropped; inputSchema not an object → dropped; nothing
      // valid remains → handler treats as empty list and rejects.
      const resp = await request("hydra-acp/mcp_tools/register", {
        tools: [
          { description: "missing name", inputSchema: { type: "object" } },
          { name: "bad-schema", description: "", inputSchema: "string" },
        ],
      });
      expect(resp.error).toBeDefined();
    } finally {
      ws.close();
    }
  });

  it("optional outputSchema is preserved", async () => {
    const { ws, request } = await openExtensionWs(wsUrl, handle!, "memory");
    try {
      await request("hydra-acp/mcp_tools/register", {
        tools: [
          {
            name: "ping",
            description: "",
            inputSchema: { type: "object" },
            outputSchema: { type: "object", properties: { ok: { type: "boolean" } } },
          },
        ],
      });
      const entry = handle!.extensionMcp.lookup("memory");
      expect(entry!.tools[0]!.outputSchema).toEqual({
        type: "object",
        properties: { ok: { type: "boolean" } },
      });
    } finally {
      ws.close();
    }
  });

  it("clearing the registry happens on connection close", async () => {
    const { ws, request } = await openExtensionWs(wsUrl, handle!, "memory");
    await request("hydra-acp/mcp_tools/register", {
      tools: [
        { name: "t", description: "", inputSchema: { type: "object" } },
      ],
    });
    expect(handle!.extensionMcp.lookup("memory")).toBeDefined();
    ws.close();
    // Give the close event a tick to fire the registry clear handler.
    await new Promise((r) => setTimeout(r, 50));
    expect(handle!.extensionMcp.lookup("memory")).toBeUndefined();
  });

  it("two different extensions register under their own names", async () => {
    const a = await openExtensionWs(wsUrl, handle!, "memory");
    const b = await openExtensionWs(wsUrl, handle!, "notifier");
    try {
      await a.request("hydra-acp/mcp_tools/register", {
        tools: [
          { name: "search", description: "", inputSchema: { type: "object" } },
        ],
      });
      await b.request("hydra-acp/mcp_tools/register", {
        tools: [
          { name: "notify", description: "", inputSchema: { type: "object" } },
        ],
      });
      const names = handle!.extensionMcp.list().sort();
      expect(names).toEqual(["memory", "notifier"]);
      expect(handle!.extensionMcp.lookup("memory")!.tools[0]!.name).toBe("search");
      expect(handle!.extensionMcp.lookup("notifier")!.tools[0]!.name).toBe("notify");
    } finally {
      a.ws.close();
      b.ws.close();
    }
  });
});

describe("acp-ws: session/extension_state", () => {
  // WS-level integration tests for the extension-state surface.
  // Verifies the four handlers work end-to-end AND that namespacing is
  // enforced by the daemon based on the caller's process identity —
  // an extension physically cannot read or write another extension's
  // bucket via this API. Storage-layer semantics (size cap, cleanup,
  // persistence across cold reload) are covered separately in
  // session-manager.test.ts; here we focus on the wire surface.
  let tmpHome: string;
  let handle: DaemonHandle | null = null;
  let wsUrl: string;
  let sessionId: string;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(
      path.join(os.tmpdir(), "hydra-acp-extstate-test-"),
    );
    process.env.HYDRA_ACP_HOME = tmpHome;
    handle = await startDaemon(testConfig(), TEST_TOKEN);
    wsUrl = `ws://127.0.0.1:${port(handle)}/acp`;
    // Write a minimal SessionRecord to disk directly. The
    // extension_state handlers read/write the on-disk record via the
    // manager's store; they don't need a live agent or a full
    // manager.create() (which would go through registry lookup and
    // fail in this test's zero-network config). Reaching in via a
    // type cast is deliberately ugly to signal "test-only path."
    sessionId = "hydra_session_extstate_" + Math.random().toString(36).slice(2, 10);
    const store = (handle!.manager as unknown as {
      store: import("../core/session-store.js").SessionStore;
    }).store;
    const now = new Date().toISOString();
    await store.write({
      sessionId,
      upstreamSessionId: "",
      agentId: "claude-acp",
      cwd: os.homedir(),
      createdAt: now,
      updatedAt: now,
    });
  });

  afterEach(async () => {
    if (handle) {
      await handle.shutdown().catch(() => undefined);
      handle = null;
    }
    await fs.rm(tmpHome, { recursive: true, force: true }).catch(
      () => undefined,
    );
  });

  it("set + get + list + delete roundtrip for one extension", async () => {
    const { ws, request } = await openExtensionWs(wsUrl, handle!, "memory");
    try {
      const setResp = await request("hydra-acp/session/extension_state/set", {
        sessionId,
        key: "flag",
        value: true,
      });
      expect(setResp.error).toBeUndefined();
      expect(setResp.result).toEqual({ ok: true });

      const getResp = await request("hydra-acp/session/extension_state/get", {
        sessionId,
        key: "flag",
      });
      expect(getResp.error).toBeUndefined();
      expect(getResp.result).toEqual({ value: true });

      const listResp = await request("hydra-acp/session/extension_state/list", {
        sessionId,
      });
      expect(listResp.error).toBeUndefined();
      expect(listResp.result).toEqual({ state: { flag: true } });

      const delResp = await request(
        "hydra-acp/session/extension_state/delete",
        { sessionId, key: "flag" },
      );
      expect(delResp.error).toBeUndefined();
      expect(delResp.result).toEqual({ ok: true });

      const getAfterDelete = await request(
        "hydra-acp/session/extension_state/get",
        { sessionId, key: "flag" },
      );
      expect(getAfterDelete.result).toEqual({ value: null });
    } finally {
      ws.close();
    }
  });

  it("extensions cannot read each other's buckets — daemon enforces namespacing by bearer", async () => {
    const a = await openExtensionWs(wsUrl, handle!, "memory");
    const b = await openExtensionWs(wsUrl, handle!, "notifier");
    try {
      await a.request("hydra-acp/session/extension_state/set", {
        sessionId,
        key: "secret",
        value: "memory-only",
      });
      // notifier reads the SAME sessionId + SAME key — must see null
      // because its bearer resolves to a different extension name and
      // the daemon uses that identity, not any caller-supplied name,
      // to scope the read.
      const otherGet = await b.request(
        "hydra-acp/session/extension_state/get",
        { sessionId, key: "secret" },
      );
      expect(otherGet.result).toEqual({ value: null });
      // Same for list — notifier sees an empty bucket, not memory's.
      const otherList = await b.request(
        "hydra-acp/session/extension_state/list",
        { sessionId },
      );
      expect(otherList.result).toEqual({ state: {} });
    } finally {
      a.ws.close();
      b.ws.close();
    }
  });

  it("extensions cannot overwrite each other's keys via a coincident name", async () => {
    const a = await openExtensionWs(wsUrl, handle!, "memory");
    const b = await openExtensionWs(wsUrl, handle!, "notifier");
    try {
      await a.request("hydra-acp/session/extension_state/set", {
        sessionId,
        key: "shared_name",
        value: "from-memory",
      });
      // notifier writes under the SAME key name. This must NOT
      // overwrite memory's value — the daemon namespaces by extension.
      await b.request("hydra-acp/session/extension_state/set", {
        sessionId,
        key: "shared_name",
        value: "from-notifier",
      });
      const memoryRead = await a.request(
        "hydra-acp/session/extension_state/get",
        { sessionId, key: "shared_name" },
      );
      expect(memoryRead.result).toEqual({ value: "from-memory" });
    } finally {
      a.ws.close();
      b.ws.close();
    }
  });

  it("extensions cannot delete each other's keys", async () => {
    const a = await openExtensionWs(wsUrl, handle!, "memory");
    const b = await openExtensionWs(wsUrl, handle!, "notifier");
    try {
      await a.request("hydra-acp/session/extension_state/set", {
        sessionId,
        key: "target",
        value: 1,
      });
      // notifier tries to delete — no-op in its own bucket.
      await b.request("hydra-acp/session/extension_state/delete", {
        sessionId,
        key: "target",
      });
      const memoryRead = await a.request(
        "hydra-acp/session/extension_state/get",
        { sessionId, key: "target" },
      );
      expect(memoryRead.result).toEqual({ value: 1 });
    } finally {
      a.ws.close();
      b.ws.close();
    }
  });

  it("rejects requests missing sessionId or key", async () => {
    const { ws, request } = await openExtensionWs(wsUrl, handle!, "memory");
    try {
      const noSession = await request(
        "hydra-acp/session/extension_state/get",
        { key: "x" },
      );
      expect(noSession.error).toBeDefined();
      expect(noSession.error!.message).toMatch(/sessionId/);

      const noKey = await request("hydra-acp/session/extension_state/set", {
        sessionId,
        value: 1,
      });
      expect(noKey.error).toBeDefined();
      expect(noKey.error!.message).toMatch(/key/);
    } finally {
      ws.close();
    }
  });

  it("rejects set with no value (use delete to remove)", async () => {
    const { ws, request } = await openExtensionWs(wsUrl, handle!, "memory");
    try {
      const resp = await request("hydra-acp/session/extension_state/set", {
        sessionId,
        key: "k",
      });
      expect(resp.error).toBeDefined();
      expect(resp.error!.message).toMatch(/value/i);
    } finally {
      ws.close();
    }
  });

  it("surfaces the size-cap message as an error the caller can act on", async () => {
    const { ws, request } = await openExtensionWs(wsUrl, handle!, "memory");
    try {
      const huge = "x".repeat(70 * 1024);
      const resp = await request("hydra-acp/session/extension_state/set", {
        sessionId,
        key: "blob",
        value: huge,
      });
      expect(resp.error).toBeDefined();
      expect(resp.error!.message).toMatch(/cap is/);
    } finally {
      ws.close();
    }
  });
});

describe("acp-ws: attention/set and attention/clear", () => {
  let tmpHome: string;
  let handle: DaemonHandle | null = null;
  let wsUrl: string;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(
      path.join(os.tmpdir(), "hydra-acp-attention-test-"),
    );
    process.env.HYDRA_ACP_HOME = tmpHome;
    handle = await startDaemon(testConfig(), TEST_TOKEN);
    wsUrl = `ws://127.0.0.1:${port(handle)}/acp`;
  });

  afterEach(async () => {
    if (handle) {
      await handle.shutdown().catch(() => undefined);
      handle = null;
    }
    await fs.rm(tmpHome, { recursive: true, force: true }).catch(
      () => undefined,
    );
  });

  // Open a WS connection on behalf of a transformer named `name`,
  // complete initialize + transformer/initialize, then return the open
  // socket + a small helper that round-trips a JSON-RPC request.
  async function openTransformerWs(
    wsUrl: string,
    handle: DaemonHandle,
    name: string,
  ): Promise<{
    ws: WebSocket;
    request: (method: string, params: unknown) => Promise<JsonRpcResponse>;
  }> {
    const extToken = handle.processRegistry.mint(name, "transformer");
    const ws = new WebSocket(wsUrl, [
      "acp.v1",
      `hydra-acp-token.${extToken}`,
    ]);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    let nextId = 1;
    const inflight = new Map<number, (msg: JsonRpcResponse) => void>();
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString("utf8")) as JsonRpcResponse;
      if (typeof msg.id === "number") {
        const resolver = inflight.get(msg.id);
        if (resolver !== undefined) {
          inflight.delete(msg.id);
          resolver(msg);
        }
      }
    });

    const request = (
      method: string,
      params: unknown,
    ): Promise<JsonRpcResponse> => {
      const id = nextId++;
      return new Promise((resolve) => {
        inflight.set(id, resolve);
        ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      });
    };

    // initialize is required before any other handler is exposed.
    const init = await request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name, version: "0.0.1" },
    });
    if (init.error !== undefined) {
      throw new Error(`initialize failed: ${init.error.message}`);
    }

    // Complete transformer initialization so the transformer is registered.
    const initResp = await request("hydra-acp/transformer/initialize", {});
    if (initResp.error !== undefined) {
      throw new Error(`transformer/initialize failed: ${initResp.error.message}`);
    }

    return { ws, request };
  }

  it("rejects non-transformer connection with MethodNotFound for attention/set", async () => {
    const ext = await openExtensionWs(wsUrl, handle!, "memory");
    try {
      const resp = await ext.request("hydra-acp/attention/set", {
        sessionId: "x",
        reason: "r",
        payload: {},
      });
      expect(resp.error).toBeDefined();
      expect(resp.error!.code).toBe(-32601); // MethodNotFound
    } finally {
      ext.ws.close();
    }
  });

  it("rejects non-transformer connection with MethodNotFound for attention/clear", async () => {
    const ext = await openExtensionWs(wsUrl, handle!, "memory");
    try {
      const resp = await ext.request("hydra-acp/attention/clear", {
        sessionId: "x",
        reason: "r",
      });
      expect(resp.error).toBeDefined();
      expect(resp.error!.code).toBe(-32601); // MethodNotFound
    } finally {
      ext.ws.close();
    }
  });

  it("rejects attention/set with InvalidParams when sessionId is missing", async () => {
    const transformer = await openTransformerWs(wsUrl, handle!, "hydra-acp-planner");
    try {
      const resp = await transformer.request("hydra-acp/attention/set", {
        reason: "r",
        payload: {},
      });
      expect(resp.error).toBeDefined();
      expect(resp.error!.code).toBe(-32602); // InvalidParams
    } finally {
      transformer.ws.close();
    }
  });

  it("rejects attention/clear with InvalidParams when sessionId is missing", async () => {
    const transformer = await openTransformerWs(wsUrl, handle!, "hydra-acp-planner");
    try {
      const resp = await transformer.request("hydra-acp/attention/clear", {
        reason: "r",
      });
      expect(resp.error).toBeDefined();
      expect(resp.error!.code).toBe(-32602); // InvalidParams
    } finally {
      transformer.ws.close();
    }
  });

  it("rejects attention/set with SessionNotFound for unknown session", async () => {
    const transformer = await openTransformerWs(wsUrl, handle!, "hydra-acp-planner");
    try {
      const resp = await transformer.request("hydra-acp/attention/set", {
        sessionId: "nonexistent-session-id",
        reason: "r",
        payload: {},
      });
      expect(resp.error).toBeDefined();
      expect(resp.error!.code).toBe(-32001); // SessionNotFound
    } finally {
      transformer.ws.close();
    }
  });

  it("rejects attention/clear with SessionNotFound for unknown session", async () => {
    const transformer = await openTransformerWs(wsUrl, handle!, "hydra-acp-planner");
    try {
      const resp = await transformer.request("hydra-acp/attention/clear", {
        sessionId: "nonexistent-session-id",
        reason: "r",
      });
      expect(resp.error).toBeDefined();
      expect(resp.error!.code).toBe(-32001); // SessionNotFound
    } finally {
      transformer.ws.close();
    }
  });

  // These tests require a live session, which needs an agent binary to spawn.
  // They are integration-level and depend on the test environment having a
  // valid agent (claude-acp, opencode, etc.) available. When run in an env
  // with agents, these confirm end-to-end flag set+clear + persistence.
  describe("end-to-end flag lifecycle (requires agent)", () => {
    it.skip("transformer can set attention flag", async () => {
      const transformer = await openTransformerWs(wsUrl, handle!, "hydra-acp-planner");
      try {
        const newResp = await transformer.request("session/new", { cwd: os.homedir() });
        expect(newResp.error).toBeUndefined();
        const sessionId = (newResp.result as { sessionId: string }).sessionId;

        const setResp = await transformer.request("hydra-acp/attention/set", {
          sessionId,
          reason: "waiting-for-input",
          payload: { type: "planner" },
        });
        expect(setResp.error).toBeUndefined();
        expect(setResp.result).toEqual({ ok: true });
      } finally {
        transformer.ws.close();
      }
    });

    it.skip("transformer can clear attention flag set by itself", async () => {
      const transformer = await openTransformerWs(wsUrl, handle!, "hydra-acp-planner");
      try {
        const newResp = await transformer.request("session/new", { cwd: os.homedir() });
        expect(newResp.error).toBeUndefined();
        const sessionId = (newResp.result as { sessionId: string }).sessionId;

        const setResp = await transformer.request("hydra-acp/attention/set", {
          sessionId,
          reason: "waiting-for-input",
          payload: { type: "planner" },
        });
        expect(setResp.error).toBeUndefined();

        const clearResp = await transformer.request("hydra-acp/attention/clear", {
          sessionId,
          reason: "waiting-for-input",
        });
        expect(clearResp.error).toBeUndefined();
        expect(clearResp.result).toEqual({ ok: true });
      } finally {
        transformer.ws.close();
      }
    });

    it.skip("attention flag source is the transformer name, not a caller-supplied source", async () => {
      const transformer = await openTransformerWs(wsUrl, handle!, "hydra-acp-planner");
      try {
        const newResp = await transformer.request("session/new", { cwd: os.homedir() });
        expect(newResp.error).toBeUndefined();
        const sessionId = (newResp.result as { sessionId: string }).sessionId;

        const setResp = await transformer.request("hydra-acp/attention/set", {
          sessionId,
          reason: "test-source-attribution",
          payload: {},
          source: "should-be-ignored",
        });
        expect(setResp.error).toBeUndefined();

        const attachResp = await transformer.request("session/attach", { sessionId });
        expect(attachResp.error).toBeUndefined();

        const metaPath = path.join(tmpHome, "sessions", sessionId, "meta.json");
        const metaRaw = await fs.readFile(metaPath, "utf8");
        const meta = JSON.parse(metaRaw) as { attentionFlags?: Array<{ source: string; reason: string }> };
        expect(meta.attentionFlags).toBeDefined();
        expect(meta.attentionFlags!.length).toBe(1);
        expect(meta.attentionFlags![0]!.source).toBe("hydra-acp-planner");
        expect(meta.attentionFlags![0]!.reason).toBe("test-source-attribution");
      } finally {
        transformer.ws.close();
      }
    });

    it.skip("rejects attention/set with InvalidParams when reason is missing", async () => {
      const transformer = await openTransformerWs(wsUrl, handle!, "hydra-acp-planner");
      try {
        const newResp = await transformer.request("session/new", { cwd: os.homedir() });
        expect(newResp.error).toBeUndefined();
        const sessionId = (newResp.result as { sessionId: string }).sessionId;

        const resp = await transformer.request("hydra-acp/attention/set", {
          sessionId,
          payload: {},
        });
        expect(resp.error).toBeDefined();
        expect(resp.error!.code).toBe(-32602); // InvalidParams
      } finally {
        transformer.ws.close();
      }
    });

    it.skip("rejects attention/clear with InvalidParams when reason is missing", async () => {
      const transformer = await openTransformerWs(wsUrl, handle!, "hydra-acp-planner");
      try {
        const newResp = await transformer.request("session/new", { cwd: os.homedir() });
        expect(newResp.error).toBeUndefined();
        const sessionId = (newResp.result as { sessionId: string }).sessionId;

        const resp = await transformer.request("hydra-acp/attention/clear", {
          sessionId,
        });
        expect(resp.error).toBeDefined();
        expect(resp.error!.code).toBe(-32602); // InvalidParams
      } finally {
        transformer.ws.close();
      }
    });
  });
});
