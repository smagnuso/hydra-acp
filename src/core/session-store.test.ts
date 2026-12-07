import { describe, it, expect, beforeEach } from "vitest";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { SessionStore, recordFromMemorySession } from "./session-store.js";

describe("SessionStore", () => {
  let tmpHome: string;

  beforeEach(() => {
    tmpHome = process.env.HYDRA_ACP_HOME!;
  });

  it("writes a session record and reads it back", async () => {
    const store = new SessionStore();
    await store.write(
      recordFromMemorySession({
        sessionId: "hydra_session_abc",
        upstreamSessionId: "u_xyz",
        agentId: "claude-acp",
        cwd: "/work",
        title: "feature-X",
        agentArgs: ["-c", "x"],
      }),
    );
    const r = await store.read("hydra_session_abc");
    expect(r).toMatchObject({
      version: 1,
      sessionId: "hydra_session_abc",
      upstreamSessionId: "u_xyz",
      agentId: "claude-acp",
      cwd: "/work",
      title: "feature-X",
      agentArgs: ["-c", "x"],
    });
    expect(typeof r?.createdAt).toBe("string");
    expect(typeof r?.updatedAt).toBe("string");
  });

  it("returns undefined for missing sessions", async () => {
    const store = new SessionStore();
    expect(await store.read("hydra_session_does_not_exist")).toBeUndefined();
  });

  it("returns undefined for malformed JSON instead of throwing", async () => {
    const store = new SessionStore();
    await fs.mkdir(path.join(tmpHome, "sessions", "hydra_session_bad"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(tmpHome, "sessions", "hydra_session_bad", "meta.json"),
      "not json",
    );
    expect(await store.read("hydra_session_bad")).toBeUndefined();
  });

  it("delete is idempotent for missing files", async () => {
    const store = new SessionStore();
    await expect(store.delete("hydra_session_missing")).resolves.toBeUndefined();
  });

  it("rejects unsafe ids on write", async () => {
    const store = new SessionStore();
    await expect(
      store.write(
        recordFromMemorySession({
          sessionId: "../etc/passwd",
          upstreamSessionId: "u",
          agentId: "a",
          cwd: "/",
        }),
      ),
    ).rejects.toThrow(/unsafe/);
  });

  it("round-trips a currentUsage block", async () => {
    const store = new SessionStore();
    await store.write(
      recordFromMemorySession({
        sessionId: "hydra_session_usage",
        upstreamSessionId: "u",
        agentId: "claude-acp",
        cwd: "/w",
        currentUsage: {
          used: 1234,
          size: 200000,
          costAmount: 0.42,
          costCurrency: "USD",
        },
      }),
    );
    const r = await store.read("hydra_session_usage");
    expect(r?.currentUsage).toEqual({
      used: 1234,
      size: 200000,
      costAmount: 0.42,
      costCurrency: "USD",
    });
  });

  it("round-trips a compactionState block", async () => {
    const store = new SessionStore();
    const compactionState = {
      status: "running" as const,
      requestedAt: 1700000000000,
      iter: 2,
      worker: { upstreamSessionId: "upstream_abc", pid: 12345 },
    };
    await store.write(
      recordFromMemorySession({
        sessionId: "hydra_session_compaction",
        upstreamSessionId: "u",
        agentId: "claude-acp",
        cwd: "/w",
        compactionState,
      }),
    );
    const r = await store.read("hydra_session_compaction");
    expect(r?.compactionState).toEqual(compactionState);
  });

  it("list returns all valid records", async () => {
    const store = new SessionStore();
    for (const id of ["hydra_session_a", "hydra_session_b"]) {
      await store.write(
        recordFromMemorySession({
          sessionId: id,
          upstreamSessionId: `u_${id}`,
          agentId: "claude-acp",
          cwd: "/w",
        }),
      );
    }
    const records = await store.list();
    expect(records.map((r) => r.sessionId).sort()).toEqual([
      "hydra_session_a",
      "hydra_session_b",
    ]);
  });

  it("round-trips a single attention flag", async () => {
    const store = new SessionStore();
    await store.write(
      recordFromMemorySession({
        sessionId: "hydra_session_flag",
        upstreamSessionId: "u",
        agentId: "claude-acp",
        cwd: "/w",
        attentionFlags: [
          { source: "daemon", reason: "permission_request", raisedAt: 1700000000000, payload: { tool: "read_file" } },
        ],
      }),
    );
    const r = await store.read("hydra_session_flag");
    expect(r?.attentionFlags).toEqual([
      { source: "daemon", reason: "permission_request", raisedAt: 1700000000000, payload: { tool: "read_file" } },
    ]);
  });

  it("round-trips multiple flags with different sources and reasons", async () => {
    const store = new SessionStore();
    const flags = [
      { source: "daemon", reason: "perm_a", raisedAt: 1700000000000, payload: {} },
      { source: "extension-x", reason: "input_needed", raisedAt: 1700000001000, payload: { type: "confirm" } },
      { source: "daemon", reason: "perm_b", raisedAt: 1700000002000, payload: { tool: "write_file" } },
    ];
    await store.write(
      recordFromMemorySession({
        sessionId: "hydra_session_multi_flag",
        upstreamSessionId: "u",
        agentId: "claude-acp",
        cwd: "/w",
        attentionFlags: flags,
      }),
    );
    const r = await store.read("hydra_session_multi_flag");
    expect(r?.attentionFlags).toEqual(flags);
  });

  it("round-trips an empty attention flags array", async () => {
    const store = new SessionStore();
    await store.write(
      recordFromMemorySession({
        sessionId: "hydra_session_empty_flag",
        upstreamSessionId: "u",
        agentId: "claude-acp",
        cwd: "/w",
        attentionFlags: [],
      }),
    );
    const r = await store.read("hydra_session_empty_flag");
    expect(r?.attentionFlags).toEqual([]);
  });

  it("round-trips an isolated session's workspace binding", async () => {
    const store = new SessionStore();
    await store.write(
      recordFromMemorySession({
        sessionId: "hydra_session_ws",
        upstreamSessionId: "u",
        agentId: "claude-acp",
        // cwd is the WORKSPACE, not the source tree: it is where the
        // agent actually runs.
        cwd: "/home/u/.hydra-acp/workspaces/ab12/feature",
        workspace: {
          path: "/home/u/.hydra-acp/workspaces/ab12/feature",
          sourceCwd: "/home/u/proj",
          label: "feature",
          provider: "git",
          snapshot: "0e78d0d",
          vcs: { kind: "git", branch: "hydra/feature" },
        },
      }),
    );
    const r = await store.read("hydra_session_ws");
    expect(r?.workspace?.sourceCwd).toBe("/home/u/proj");
    expect(r?.workspace?.path).toBe(r?.cwd);
    expect(r?.workspace?.provider).toBe("git");
    // The recorded edge is the ONLY link between the two: a workspace
    // lives outside its source, so they share no path prefix and nothing
    // may relate them by prefix matching.
    expect(r?.cwd.startsWith("/home/u/proj/")).toBe(false);
  });

  it("loads a pre-workspace record unchanged, so no migration is needed", async () => {
    // The field is optional, which is the entire migration story. A
    // meta.json written before workspaces existed must still parse, or
    // every existing session on disk breaks on upgrade.
    const store = new SessionStore();
    const dir = path.join(tmpHome, "sessions", "hydra_session_legacy");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, "meta.json"),
      JSON.stringify({
        version: 1,
        sessionId: "hydra_session_legacy",
        upstreamSessionId: "u",
        agentId: "claude-acp",
        cwd: "/work",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    const r = await store.read("hydra_session_legacy");
    expect(r?.sessionId).toBe("hydra_session_legacy");
    expect(r?.workspace).toBeUndefined();
  });

  it("keeps an unknown provider's workspace record intact", async () => {
    // Providers are pluggable, so the store must not assume it knows
    // every kind. A perforce/svn/whatever record has to survive a
    // read-modify-write by a daemon that has never heard of it.
    const store = new SessionStore();
    await store.write(
      recordFromMemorySession({
        sessionId: "hydra_session_future",
        upstreamSessionId: "u",
        agentId: "claude-acp",
        cwd: "/somewhere/else",
        workspace: {
          path: "/somewhere/else",
          sourceCwd: "/depot/proj",
          label: "cl-4471",
          provider: "perforce",
          snapshot: "4471",
        },
      }),
    );
    const r = await store.read("hydra_session_future");
    expect(r?.workspace?.provider).toBe("perforce");
    expect(r?.workspace?.snapshot).toBe("4471");
    expect(r?.workspace?.vcs).toBeUndefined();
  });
});

describe("SessionStore change index", () => {
  const record = (id: string) =>
    recordFromMemorySession({
      sessionId: id,
      upstreamSessionId: `u_${id}`,
      agentId: "claude-acp",
      cwd: "/w",
    });
  // Consecutive writes get distinct mtimes on every filesystem this runs
  // on, but a few ms of slack keeps the boundary assertions honest.
  const settle = () => new Promise((r) => setTimeout(r, 5));

  it("seeds from disk, so records written before the index existed are visible", async () => {
    const writer = new SessionStore();
    await writer.write(record("hydra_session_a"));
    await writer.write(record("hydra_session_b"));
    const store = new SessionStore();
    const cursor = await store.cursor();
    expect(cursor).toBeGreaterThan(0);
    const all = await store.listChangedSince(0);
    expect(all.records.map((r) => r.sessionId).sort()).toEqual([
      "hydra_session_a",
      "hydra_session_b",
    ]);
    expect(all.removed).toEqual([]);
    expect(all.cursor).toBe(cursor);
  });

  it("returns only records written at or after the cursor", async () => {
    const store = new SessionStore();
    await store.write(record("hydra_session_old"));
    await settle();
    const c0 = await store.cursor();
    await settle();
    await store.write(record("hydra_session_new"));
    const delta = await store.listChangedSince(c0);
    const ids = delta.records.map((r) => r.sessionId);
    expect(ids).toContain("hydra_session_new");
    // `>=`: the row stamped exactly at the cursor is re-sent, nothing older is.
    expect(ids).toContain("hydra_session_old");
    expect(delta.cursor).toBeGreaterThan(c0);
    const quiet = await store.listChangedSince(delta.cursor + 1);
    expect(quiet.records).toEqual([]);
    expect(quiet.removed).toEqual([]);
  });

  it("reports deletions after the cursor, and stops reporting older ones", async () => {
    const store = new SessionStore();
    await store.write(record("hydra_session_keep"));
    await store.write(record("hydra_session_drop"));
    await settle();
    const c0 = await store.cursor();
    await settle();
    await store.delete("hydra_session_drop");
    const delta = await store.listChangedSince(c0);
    expect(delta.removed).toEqual(["hydra_session_drop"]);
    expect(delta.records.map((r) => r.sessionId)).not.toContain(
      "hydra_session_drop",
    );
    const later = await store.listChangedSince(delta.cursor + 1);
    expect(later.removed).toEqual([]);
  });

  it("touch advances a record's cursor position without rewriting it", async () => {
    const store = new SessionStore();
    await store.write(record("hydra_session_touch"));
    const before = await store.read("hydra_session_touch");
    await settle();
    const c0 = await store.cursor();
    await settle();
    await store.touch("hydra_session_touch");
    const delta = await store.listChangedSince(c0 + 1);
    expect(delta.records.map((r) => r.sessionId)).toEqual(["hydra_session_touch"]);
    expect(await store.read("hydra_session_touch")).toEqual(before);
    await expect(store.touch("hydra_session_missing")).resolves.toBeUndefined();
  });

  it("returns everything for a cursor issued before a restart, then deltas", async () => {
    const before = new SessionStore();
    await before.write(record("hydra_session_idle"));
    const stale = await before.cursor();
    await new Promise((r) => setTimeout(r, 50));
    const after = new SessionStore();
    const first = await after.listChangedSince(stale + 1);
    expect(first.records.map((r) => r.sessionId)).toEqual(["hydra_session_idle"]);
    const next = await after.listChangedSince(first.cursor);
    expect(next.records).toEqual([]);
  });

  it("markDeleted seeds a past deletion but never overrides a live row", async () => {
    const store = new SessionStore();
    await store.write(record("hydra_session_live"));
    const at = Date.now();
    await store.markDeleted("hydra_session_gone", at);
    await store.markDeleted("hydra_session_live", at + 1000);
    const delta = await store.listChangedSince(0);
    expect(delta.removed).toEqual(["hydra_session_gone"]);
    expect(delta.records.map((r) => r.sessionId)).toEqual(["hydra_session_live"]);
  });
});
