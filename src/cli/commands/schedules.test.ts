import { afterEach, describe, expect, it, vi } from "vitest";
import { runSchedules } from "./schedules.js";
import { daemonFetch } from "./_shared.js";

vi.mock("./_shared.js", () => ({
  daemonFetch: vi.fn(async () => ({ body: { id: "sched_x" } })),
}));

describe("hydra schedule add", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("starts its own session inside an agent unless --session says otherwise", async () => {
    vi.stubEnv("HYDRA_ACP_SESSION", "hydra_session_me");
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const bodyOf = async (flags: Record<string, string | boolean>) => {
      await runSchedules(["schedule", "add", "report"], flags);
      return vi.mocked(daemonFetch).mock.lastCall![1]!.body as Record<string, unknown>;
    };

    const own = await bodyOf({ reuse: true });
    expect(own.target).toMatchObject({ reuse: true });
    expect(own).not.toHaveProperty("continueSession");
    expect(own.createdBySession).toBe("hydra_session_me");
    expect(await bodyOf({ session: "abc" })).toMatchObject({ continueSession: "abc" });
  });
});

describe("hydra schedule list", () => {
  it("shows the session the next run goes to", async () => {
    const base = { owner: { kind: "user" }, triggers: [], runs: [], enabled: true };
    const sessions = [{ sessionId: "hydra_session_kept", createdAt: "", spec: {} }];
    vi.mocked(daemonFetch).mockResolvedValueOnce({
      body: {
        schedules: [
          { ...base, id: "sched_a", title: "fresh", target: { new: {} }, sessions },
          { ...base, id: "sched_b", title: "same", target: { new: {}, reuse: true }, sessions },
          { ...base, id: "sched_c", title: "unstarted", target: { new: {}, reuse: true } },
          {
            ...base,
            id: "sched_d",
            title: "owned",
            owner: { kind: "session", sessionId: "hydra_session_kept" },
            target: { new: {}, reuse: true },
            sessions,
          },
          {
            ...base,
            id: "sched_e",
            title: "asked",
            createdBySession: "hydra_session_kept",
            target: { new: {}, reuse: true },
            sessions,
          },
        ],
      },
    } as never);
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await runSchedules(["schedule", "list"], {});
    const column = String(out.mock.lastCall![0]).split("\n").map((line) => line.split(/ {2,}/)[2]);
    expect(column.slice(0, 6)).toEqual(["SESSION", "new", "kept", "-", "reuse", "reuse"]);
    out.mockRestore();
  });
});
