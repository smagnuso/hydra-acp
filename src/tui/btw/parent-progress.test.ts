import { describe, expect, it } from "vitest";
import { loadParentProgress } from "./parent-progress.js";

const target = { baseUrl: "http://daemon", token: "t" } as Parameters<typeof loadParentProgress>[0];

const entry = (seq: number, update: object) => ({ method: "session/update", params: { update }, seq });

const entries = [
  entry(1, { sessionUpdate: "prompt_received", prompt: [{ type: "text", text: "OLD" }] }),
  entry(2, { sessionUpdate: "turn_complete" }),
  entry(3, { sessionUpdate: "prompt_received", prompt: [{ type: "text", text: "NEW" }] }),
];

const fetchImpl = (async (url: string) =>
  new Response(
    JSON.stringify(url.includes("/history/page") ? { entries } : { side: { contextThroughSeq: 2 } }),
  )) as unknown as typeof fetch;

describe("loadParentProgress", () => {
  it("starts from the fork point when nothing has been sent yet", async () => {
    const progress = await loadParentProgress(target, "parent", "side", undefined, fetchImpl);
    expect(progress?.context).toContain("User: NEW");
    expect(progress?.context).not.toContain("OLD");
    expect(progress?.throughSeq).toBe(3);
  });

  it("is empty once the agent has seen everything", async () => {
    expect(await loadParentProgress(target, "parent", "side", 3, fetchImpl)).toBeUndefined();
  });
});
