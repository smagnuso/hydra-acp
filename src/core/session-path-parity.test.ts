// Behaviour that several code paths must agree on.
import { describe, it, expect, vi, afterEach } from "vitest";
import { Session } from "./session.js";
import { HistoryStore } from "./history-store.js";
import type { SessionManagerOptions } from "./session-manager.js";
import type { Registry } from "./registry.js";
import type { TransformerRef } from "./transformer-manager.js";
import { makeMockAgent } from "../__tests__/test-utils.js";
import { TrackedSessionManager, settleTracked } from "../__tests__/tracked.js";

afterEach(settleTracked);
afterEach(() => vi.useRealTimers());

function makeManager(options: SessionManagerOptions = {}) {
  const agent = { id: "claude-code", name: "claude-code", distribution: { npx: { package: "x" } } };
  const registry = { getAgent: async () => agent } as unknown as Registry;
  return new TrackedSessionManager(
    registry,
    () => {
      const m = makeMockAgent({ agentId: "claude-code", cwd: process.cwd() });
      (m.agent.connection.request as ReturnType<typeof vi.fn>).mockImplementation(
        async (method: string) => (method === "initialize" ? { protocolVersion: 1 } : { sessionId: "u" }),
      );
      return m.agent;
    },
    undefined,
    options,
  );
}

function resurrectParams(id: string, upstreamSessionId: string) {
  return { hydraSessionId: id, upstreamSessionId, agentId: "claude-code", cwd: process.cwd() };
}

describe("resurrect", () => {
  it.each([
    ["session/load", "u"],
    ["import reseed", ""],
  ])("keeps the configured idle event timeout (%s)", async (label, upstream) => {
    const manager = makeManager({ idleEventTimeoutMs: 1234 });
    const session = await manager.resurrect(resurrectParams(`sess_idle_${label.length}`, upstream));
    expect((session as unknown as { idleEventTimeoutMs: number }).idleEventTimeoutMs).toBe(1234);
  });
});

describe("live session list rows", () => {
  it("agree between list(), getOne() and liveListEntry()", async () => {
    const manager = makeManager();
    const session = await manager.resurrect({ ...resurrectParams("sess_rows", "u"), title: "t" });
    session.setPriority(3);
    session.setTags(["a"]);

    const [listed] = await manager.list({ includeNonInteractive: true });
    const one = await manager.getOne("sess_rows");
    const attached = manager.liveListEntry(session);

    expect(one).toStrictEqual(listed);
    expect(Object.keys(attached).sort()).toStrictEqual(Object.keys(listed!).sort());
  });
});

describe("/hydra restart", () => {
  it("gives the replacement agent freshly minted mcpServers", async () => {
    const old = makeMockAgent({ agentId: "a1", cwd: "/w" });
    const next = makeMockAgent({ agentId: "a1", cwd: "/w" });
    const spawn = vi.fn().mockResolvedValue({ agent: next.agent, upstreamSessionId: "u2" });
    const session = new Session({
      sessionId: "sess_restart",
      cwd: "/w",
      agentId: "a1",
      agent: old.agent,
      upstreamSessionId: "u1",
      historyStore: new HistoryStore(),
      spawnReplacementAgent: spawn,
      mintMcpServersForSwap: async () => [{ name: "minted" }],
    });

    await (session as unknown as { respawnAgent(): Promise<void> }).respawnAgent();

    expect(spawn.mock.calls[0]![0].mcpServers).toStrictEqual([{ name: "minted" }]);
  });
});

describe("keepAliveClaim on a response-side claim", () => {
  it("resumes the chain for the method that was claimed", async () => {
    let token = "";
    const first = vi.fn(async (_m: string, p: { token: string }) => {
      token = p.token;
      return { action: "processing" };
    });
    const second = vi.fn(async (_m: string, _p: unknown) => ({ action: "continue" }));
    const ref = (name: string, request: unknown): TransformerRef => ({
      name,
      intercepts: new Set(["response:custom/method"]),
      connection: { request, notify: vi.fn(async () => undefined) } as unknown as TransformerRef["connection"],
    });
    const session = new Session({
      sessionId: "sess_claim",
      cwd: "/w",
      agentId: "a1",
      agent: makeMockAgent({ agentId: "a1", cwd: "/w" }).agent,
      upstreamSessionId: "u1",
      historyStore: new HistoryStore(),
      transformChain: [ref("first", first), ref("second", second)],
    });
    vi.useFakeTimers();

    const chain = (
      session as unknown as {
        runResponseChain(p: unknown, o: Set<string>, i: number, m: string): Promise<void>;
      }
    ).runResponseChain({}, new Set(), 0, "custom/method");
    await vi.advanceTimersByTimeAsync(0);
    session.keepAliveClaim(token, 1000);
    await vi.advanceTimersByTimeAsync(1500);
    await chain;

    expect(second).toHaveBeenCalledTimes(1);
  });
});
