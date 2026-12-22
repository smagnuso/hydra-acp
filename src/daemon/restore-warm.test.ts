import { describe, expect, it, vi } from "vitest";
import type { Session } from "../core/session.js";
import type { ResurrectParams } from "../core/session-manager.js";
import {
  takeWarmSessions,
  writeWarmSessions,
  type WarmSession,
} from "../core/warm-sessions.js";
import { startWarmRestore, type WarmRestoreOptions } from "./restore-warm.js";

const HOUR = 3_600_000;

function setup(overrides: Partial<WarmRestoreOptions> = {}) {
  const resurrected: ResurrectParams[] = [];
  const live: WarmSession[] = [];
  const opts: WarmRestoreOptions = {
    enabled: true,
    idleTimeoutMs: HOUR,
    manager: {
      get: () => undefined,
      loadFromDisk: async (sessionId) => ({
        hydraSessionId: sessionId,
        upstreamSessionId: `u_${sessionId}`,
        agentId: "claude-code",
        cwd: process.cwd(),
      }),
      warmSnapshot: () => live,
    },
    resurrect: async (params) => {
      resurrected.push(params);
      return {} as Session;
    },
    ready: () => true,
    settleMs: 0,
    ...overrides,
  };
  return { opts, resurrected, live };
}

describe("startWarmRestore", () => {
  it("resurrects recorded sessions with their old idle clock", async () => {
    const lastActivityAt = Date.now() - 60_000;
    await writeWarmSessions([{ sessionId: "a", lastActivityAt }]);
    const { opts, resurrected } = setup();

    await startWarmRestore(opts).done;

    expect(resurrected).toMatchObject([{ hydraSessionId: "a", lastActivityAt }]);
    expect(await takeWarmSessions()).toEqual([]);
  });

  it("leaves sessions past the idle timeout cold", async () => {
    await writeWarmSessions([
      { sessionId: "old", lastActivityAt: Date.now() - 2 * HOUR },
    ]);
    const { opts, resurrected } = setup();

    await startWarmRestore(opts).done;

    expect(resurrected).toEqual([]);
  });

  it("skips a session whose cwd is gone", async () => {
    await writeWarmSessions([{ sessionId: "a", lastActivityAt: Date.now() }]);
    const { opts, resurrected } = setup();
    opts.manager.loadFromDisk = async () => ({
      hydraSessionId: "a",
      upstreamSessionId: "u_a",
      agentId: "claude-code",
      cwd: "/no/such/dir/for/warm/restore",
    });

    await startWarmRestore(opts).done;

    expect(resurrected).toEqual([]);
  });

  it("carries on after one session fails", async () => {
    await writeWarmSessions([
      { sessionId: "bad", lastActivityAt: Date.now() },
      { sessionId: "good", lastActivityAt: Date.now() },
    ]);
    const resurrect = vi.fn(async (params: ResurrectParams) => {
      if (params.hydraSessionId === "bad") {
        throw new Error("boom");
      }
      return {} as Session;
    });
    const { opts } = setup({ resurrect });

    await startWarmRestore(opts).done;

    expect(resurrect).toHaveBeenCalledTimes(2);
  });

  it("keeps not-yet-restored sessions when stopped early", async () => {
    const lastActivityAt = Date.now();
    await writeWarmSessions([{ sessionId: "waiting", lastActivityAt }]);
    const { opts, resurrected, live } = setup({ ready: () => false });
    live.push({ sessionId: "new", lastActivityAt });

    const restore = startWarmRestore(opts);
    await new Promise((r) => setTimeout(r, 20));
    await restore.stop();

    expect(resurrected).toEqual([]);
    expect((await takeWarmSessions()).map((s) => s.sessionId)).toEqual([
      "new",
      "waiting",
    ]);
  });

  it("neither restores nor records when disabled", async () => {
    await writeWarmSessions([{ sessionId: "a", lastActivityAt: Date.now() }]);
    const { opts, resurrected, live } = setup({ enabled: false });
    live.push({ sessionId: "b", lastActivityAt: Date.now() });

    const restore = startWarmRestore(opts);
    await restore.done;
    await restore.stop();

    expect(resurrected).toEqual([]);
    expect(await takeWarmSessions()).toEqual([]);
  });
});
