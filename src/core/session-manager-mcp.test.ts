import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Registry } from "./registry.js";
import type { McpConfigView } from "./mcp-config.js";
import { makeMockAgent } from "../__tests__/test-utils.js";
import { TrackedSessionManager, settleTracked } from "../__tests__/tracked.js";

afterEach(settleTracked);

const CWD = mkdtempSync(path.join(os.tmpdir(), "hydra-test-mcp-"));

const registry = {
  async getAgent(id: string) {
    return { id, name: id, distribution: { npx: { package: id } } };
  },
  async load() {
    return { version: "0", agents: [] };
  },
} as unknown as Registry;

const clientServer = { type: "http", name: "client", url: "http://client", headers: [] };

function setup() {
  const config: McpConfigView = {
    mcpServers: { files: { command: "files" }, web: { url: "http://web" } },
    agentOverrides: {},
  };
  const sent: Array<{ method: string; names: string[] }> = [];
  let count = 0;
  const manager = new TrackedSessionManager(
    registry,
    () => {
      const m = makeMockAgent({ agentId: "a", cwd: CWD });
      const request = m.agent.connection.request as ReturnType<typeof vi.fn>;
      request.mockImplementation(async (method: string, params: unknown) => {
        const servers = (params as { mcpServers?: Array<{ name: string }> }).mcpServers;
        if (servers) {
          sent.push({ method, names: servers.map((s) => s.name) });
        }
        count += 1;
        // No mcpCapabilities: URL servers from config must be left out.
        return method === "initialize" ? { protocolVersion: 1 } : { sessionId: `u_${count}` };
      });
      return m.agent;
    },
    undefined,
    { mcpConfig: () => config },
  );
  return { manager, sent, config };
}

describe("configured MCP servers at agent spawn", () => {
  it("adds them on create, keeping the caller's, and rereads config on restart", async () => {
    const { manager, sent, config } = setup();
    const session = await manager.create({
      cwd: CWD,
      agentId: "a",
      mcpServers: [clientServer],
    });
    expect(sent).toEqual([{ method: "session/new", names: ["files", "client"] }]);

    config.mcpServers = { other: { command: "other" } };
    const internals = session as unknown as {
      spawnReplacementAgent: (p: unknown) => Promise<unknown>;
      loadExistingAgentSession: (id: string, p: unknown) => Promise<unknown>;
    };
    const params = { agentId: "a", cwd: CWD, mcpServers: [clientServer] };
    await internals.spawnReplacementAgent(params);
    await internals.loadExistingAgentSession("u_old", params);
    expect(sent.slice(1)).toEqual([
      { method: "session/new", names: ["other", "client"] },
      { method: "session/load", names: ["other", "client"] },
    ]);
  });

  it("adds them on resurrect", async () => {
    const { manager, sent } = setup();
    await manager.resurrect({
      hydraSessionId: "hydra_session_mcp",
      upstreamSessionId: "u_prev",
      agentId: "a",
      cwd: CWD,
    });
    expect(sent).toEqual([{ method: "session/load", names: ["files"] }]);
  });
});
