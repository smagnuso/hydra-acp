import { describe, it, expect } from "vitest";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { AgentInstance } from "./agent-instance.js";
import { paths } from "./paths.js";
import type { SpawnPlan } from "./registry.js";
import type { AuthMethod } from "../acp/types-capabilities.js";

function nodeScript(script: string): SpawnPlan {
  return {
    command: process.execPath,
    args: ["-e", script],
    env: {},
    version: "test",
  };
}

async function settled(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (err) {
    return err as Error;
  }
  throw new Error("expected promise to reject");
}

describe("AgentInstance: spawn-level failures", () => {
  it("rejects pending requests when the binary doesn't exist (no daemon crash)", async () => {
    const agent = AgentInstance.spawn({
      agentId: "ghost-binary",
      cwd: process.cwd(),
      plan: {
        command: "definitely-not-a-real-binary-xyz-12345",
        args: [],
        env: {},
        version: "test",
      },
    });
    const err = await settled(agent.connection.request("initialize", {}));
    expect(err.message).toMatch(/ENOENT|EPIPE|closed|spawn|definitely-not-a-real-binary-xyz/i);
  });

  it("kill() returns at once when the process never started", async () => {
    const plan: SpawnPlan = {
      command: "/nonexistent/definitely-not-a-real-binary-xyz",
      args: [],
      env: {},
      version: "test",
    };
    const agent = AgentInstance.spawn({
      agentId: "never-started",
      cwd: os.tmpdir(),
      plan,
      killEscalationMs: 60_000,
    });
    await agent.connection.request("initialize", {}).catch(() => undefined);

    await agent.kill();

    expect(agent.isAlive()).toBe(false);
  });

  it("rejects pending requests when the cwd doesn't exist", async () => {
    const badCwd = path.join(
      os.tmpdir(),
      `agent-instance-test-nope-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    const agent = AgentInstance.spawn({
      agentId: "bad-cwd",
      cwd: badCwd,
      plan: nodeScript("setTimeout(() => {}, 60000);"),
    });
    const err = await settled(agent.connection.request("initialize", {}));
    expect(err.message).toMatch(/ENOENT|EPIPE|closed|spawn/i);
  });

  it("rejects pending requests when the agent exits before responding", async () => {
    const agent = AgentInstance.spawn({
      agentId: "early-exit",
      cwd: process.cwd(),
      plan: nodeScript(
        "process.stderr.write('metatron-auth-failure-tag'); process.exit(1);",
      ),
    });
    const err = await settled(agent.connection.request("initialize", {}));
    // Four-way race: stderr-tagged exit error, stdout 'end' closing the
    // connection, the exit event landing first, or the connection's
    // write() to a stdin the child already closed (EPIPE). The
    // important invariant is that the daemon doesn't crash — the request
    // rejects either way.
    expect(err.message).toMatch(
      /metatron-auth-failure-tag|exited before responding|closed|EPIPE/i,
    );
  });

  it("surfaces npm install failures (npx exits non-zero with EACCES) via stderr context", async () => {
    // Models `npx -y <pkg>` on a system npm that requires sudo for the
    // global cache: npx spawns fine, the install fails with EACCES, and
    // npx exits non-zero. The user sees the EACCES line, not silence.
    const agent = AgentInstance.spawn({
      agentId: "npx-eacces",
      cwd: process.cwd(),
      plan: nodeScript(
        "process.stderr.write(\"npm ERR! code EACCES\\nnpm ERR! syscall mkdir\\nnpm ERR! path /usr/lib/node_modules/foo\\n\"); process.exit(243);",
      ),
    });
    const err = await settled(agent.connection.request("initialize", {}));
    expect(err.message).toMatch(/EACCES|exited before responding|closed|EPIPE/i);
  });

  it("respects stderrTailBytes when buffering for the failure diagnostic", async () => {
    // 2 KB of filler followed by a distinct trailing marker. With a 64-byte
    // tail cap, the last slice retained should fit in 64 bytes and still
    // include the marker — confirming the override is applied.
    const agent = AgentInstance.spawn({
      agentId: "verbose-stderr",
      cwd: process.cwd(),
      plan: nodeScript(
        "process.stderr.write('A'.repeat(2000)); process.stderr.write('TAILMARK!'); process.exit(1);",
      ),
      stderrTailBytes: 64,
    });
    const err = await settled(agent.connection.request("initialize", {}));
    // Three possible shapes depending on which event won the race:
    //   "agent ... exited before responding ...\nstderr: <tail>"
    //   "connection closed" (if stdout end fired first; no tail surfaced)
    //   "write EPIPE" (if the request's stdin write raced with the child closing)
    const tail = err.message.match(/stderr: ([\s\S]+)$/)?.[1];
    if (tail !== undefined) {
      expect(tail.length).toBeLessThanOrEqual(64);
      expect(tail).toContain("TAILMARK!");
    } else {
      expect(err.message).toMatch(/closed|exited|EPIPE/i);
    }
  });

  it("writes spawn header, stderr lines, and exit footer to the per-agent log file", async () => {
    const agent = AgentInstance.spawn({
      agentId: "log-writer",
      cwd: process.cwd(),
      plan: nodeScript(
        "process.stderr.write('metatron-style-line\\n'); process.exit(7);",
      ),
    });
    await settled(agent.connection.request("initialize", {}));
    // Streams flush on 'end'; give the writer a tick.
    await new Promise((r) => setTimeout(r, 50));
    const contents = await fs.readFile(paths.agentLogFile("log-writer"), "utf8");
    expect(contents).toMatch(/--- spawn pid=\d+ /);
    expect(contents).toContain("metatron-style-line");
    expect(contents).toMatch(/--- exit code=7 signal=null/);
  });

  it("kill() closes the connection without surfacing an exit-before-responding error", async () => {
    const agent = AgentInstance.spawn({
      agentId: "long-lived",
      cwd: process.cwd(),
      plan: nodeScript("setInterval(() => {}, 1000);"),
    });
    await new Promise((r) => setTimeout(r, 50));
    const pending = agent.connection
      .request("initialize", {})
      .catch((e) => e as Error);
    await agent.kill();
    const err = (await pending) as Error;
    expect(err.message).not.toMatch(/exited before responding/);
    expect(err.message).toMatch(/closed/i);
  });

  it("exposes a mutable authMethods field that callers can populate after initialize", async () => {
    const agent = AgentInstance.spawn({
      agentId: "auth-methods",
      cwd: process.cwd(),
      plan: nodeScript("setInterval(() => {}, 1000);"),
    });
    expect(agent.authMethods).toBeUndefined();
    const methods: AuthMethod[] = [
      { id: "claude-login", description: "Browser OAuth", type: "agent" },
      { id: "api-key", description: "ANTHROPIC_API_KEY", type: "terminal" },
    ];
    agent.authMethods = methods;
    expect(agent.authMethods).toEqual(methods);
    await agent.kill();
  });

  it("kill() escalates to SIGKILL when the agent ignores SIGTERM", async () => {
    // Agent ignores SIGTERM and never exits on its own. Without the
    // SIGKILL escalation in kill(), this would hang the daemon's sync
    // path and leak the process to systemd.
    const agent = AgentInstance.spawn({
      agentId: "ignores-sigterm",
      cwd: process.cwd(),
      plan: nodeScript(
        "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);",
      ),
      killEscalationMs: 100,
    });
    await new Promise((r) => setTimeout(r, 50));
    await agent.kill();
    expect(agent.isAlive()).toBe(false);
  });
});

// The daemon inherits its environment from whatever shell started it and
// then outlives that shell, so pane-scoped variables it passes on are
// stale at best and — once the multiplexer reuses the id — name a
// different, innocent pane. Verified end-to-end through a real spawn
// rather than against the helper, because the bug this prevents was a
// missing call at exactly this seam.
describe("AgentInstance: inherited environment", () => {
  async function envOfSpawnedAgent(
    plan: Partial<SpawnPlan> = {},
  ): Promise<Record<string, string>> {
    const out = path.join(
      await fs.mkdtemp(path.join(os.tmpdir(), "agent-env-")),
      "env.json",
    );
    const script = `require("fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.env)); setTimeout(() => {}, 60000);`;
    const agent = AgentInstance.spawn({
      agentId: "env-probe",
      cwd: process.cwd(),
      plan: { ...nodeScript(script), ...plan },
    });
    for (let i = 0; i < 100; i += 1) {
      try {
        return JSON.parse(await fs.readFile(out, "utf8")) as Record<string, string>;
      } catch {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    agent.kill();
    throw new Error("agent never wrote its environment");
  }

  it("strips pane-scoped variables from what the agent inherits", async () => {
    process.env.TMUX_PANE = "%3";
    process.env.ZELLIJ_PANE_ID = "1";
    try {
      const env = await envOfSpawnedAgent();
      expect(env.TMUX_PANE).toBeUndefined();
      expect(env.ZELLIJ_PANE_ID).toBeUndefined();
      // Sanity: inheritance still works at all.
      expect(env.PATH).toBeDefined();
    } finally {
      delete process.env.TMUX_PANE;
      delete process.env.ZELLIJ_PANE_ID;
    }
  }, 20_000);

  it("lets an explicit plan env win over the scrub", async () => {
    process.env.TMUX_PANE = "%3";
    try {
      const env = await envOfSpawnedAgent({ env: { TMUX_PANE: "%chosen" } });
      expect(env.TMUX_PANE).toBe("%chosen");
    } finally {
      delete process.env.TMUX_PANE;
    }
  }, 20_000);
});
