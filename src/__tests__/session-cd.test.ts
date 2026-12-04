// `/hydra cd`: moving a live session to another directory in place.
//
// Same session id, a replacement agent spawned in the target, the record
// rewritten, and a terminal `moved` phase so clients stop resolving paths
// against the tree the session left.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { SessionManager } from "../core/session-manager.js";
import {
  drainSnapshots,
  makeGitRepo,
  makeIsolationManager,
  makeTempDir,
  registerTempRootCleanup,
} from "./workspace-isolation-harness.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

registerTempRootCleanup();

describe("/hydra cd", () => {
  let manager: SessionManager;
  let spawnedCwd: string | undefined;

  beforeEach(() => {
    spawnedCwd = undefined;
    manager = makeIsolationManager((cwd) => {
      spawnedCwd = cwd;
    });
  });

  afterEach(async () => {
    await drainSnapshots(manager);
  });

  function watchPhases(session: { onBroadcast?: (fn: (msg: { params?: unknown }) => void) => void }) {
    const seen: Array<Record<string, unknown>> = [];
    session.onBroadcast?.((msg) => {
      const update = (msg.params as { update?: Record<string, unknown> } | undefined)?.update;
      if (update?.sessionUpdate === "_hydra_workspace") {
        seen.push(update);
      }
    });
    return seen;
  }

  it("respawns the agent in the target and keeps the session", async () => {
    const from = await makeTempDir("hydra-cd-from-");
    const to = await makeTempDir("hydra-cd-to-");
    const session = await manager.create({ agentId: "claude-code", cwd: from });
    const seen = watchPhases(session);

    const msg = await manager.changeDirectory(session.sessionId, to);

    expect(msg).toContain("Moved");
    expect(session.cwd).toBe(to);
    expect(spawnedCwd).toBe(to);
    expect(manager.get(session.sessionId)).toBe(session);
    const phases = seen.map((u) => u.phase);
    expect(phases).toEqual(["moving", "moved"]);
    expect(seen[1]).toMatchObject({ cwd: to, previousCwd: from });

    const store = (manager as unknown as { store: { read(id: string): Promise<{ cwd: string }> } })
      .store;
    expect((await store.read(session.sessionId)).cwd).toBe(to);

    const request = session.agent.connection.request as ReturnType<typeof vi.fn>;
    // Read the text itself: JSON-encoding would double a Windows path's
    // backslashes and the raw path would never match.
    const seed = request.mock.calls
      .filter(([method]) => method === "session/prompt")
      .flatMap(([, params]) => (params as { prompt: Array<{ text?: string }> }).prompt)
      .map((block) => block.text ?? "")
      .join("\n");
    expect(seed).toContain(`[Situation] The user moved this session from ${from} to ${to}`);
  });

  it("resolves a relative target against the current directory", async () => {
    const from = await makeTempDir("hydra-cd-rel-");
    await fs.mkdir(path.join(from, "sub"));
    const session = await manager.create({ agentId: "claude-code", cwd: from });

    await manager.changeDirectory(session.sessionId, "sub");

    expect(session.cwd).toBe(path.join(from, "sub"));
  });

  it("refuses a missing directory or a file without touching the agent", async () => {
    const from = await makeTempDir("hydra-cd-bad-");
    await fs.writeFile(path.join(from, "file.txt"), "x");
    const session = await manager.create({ agentId: "claude-code", cwd: from });
    const swap = vi.spyOn(session, "swapIntoDirectory");

    await expect(manager.changeDirectory(session.sessionId, "nope")).rejects.toThrow(
      /does not exist/,
    );
    await expect(manager.changeDirectory(session.sessionId, "file.txt")).rejects.toThrow(
      /not a directory/,
    );
    expect(swap).not.toHaveBeenCalled();
    expect(session.cwd).toBe(from);
  });

  it("is a no-op for the directory it is already in", async () => {
    const from = await makeTempDir("hydra-cd-same-");
    const session = await manager.create({ agentId: "claude-code", cwd: from });
    const swap = vi.spyOn(session, "swapIntoDirectory");

    expect(await manager.changeDirectory(session.sessionId, ".")).toContain("Already");
    expect(swap).not.toHaveBeenCalled();
  });

  it("refuses while the agent is busy, before announcing anything", async () => {
    const from = await makeTempDir("hydra-cd-busy-");
    const to = await makeTempDir("hydra-cd-busy-to-");
    const session = await manager.create({ agentId: "claude-code", cwd: from });
    const seen = watchPhases(session);
    vi.spyOn(session, "quiesceBlocker").mockResolvedValue("the agent is still working");

    await expect(manager.changeDirectory(session.sessionId, to)).rejects.toThrow(/still working/);
    expect(seen).toEqual([]);
    expect(session.cwd).toBe(from);
  });

  it("announces failure and stays put when the swap fails", async () => {
    const from = await makeTempDir("hydra-cd-fail-");
    const to = await makeTempDir("hydra-cd-fail-to-");
    const session = await manager.create({ agentId: "claude-code", cwd: from });
    const seen = watchPhases(session);
    vi.spyOn(session, "swapIntoDirectory").mockRejectedValue(new Error("respawn failed"));

    await expect(manager.changeDirectory(session.sessionId, to)).rejects.toThrow(/respawn failed/);
    expect(seen.map((u) => u.phase)).toEqual(["moving", "failed"]);
    expect(session.cwd).toBe(from);
  });

  it("refuses from an isolated workspace, since leaving one needs an exit", async () => {
    const repo = await makeGitRepo();
    const to = await makeTempDir("hydra-cd-iso-to-");
    const session = await manager.create({ agentId: "claude-code", cwd: repo });
    await manager.runWorkspaceAction(session.sessionId, "start", "iso");
    const wsPath = session.cwd;

    await expect(manager.changeDirectory(session.sessionId, to)).rejects.toThrow(
      /workspace stop/,
    );
    expect(session.cwd).toBe(wsPath);
  });
});
