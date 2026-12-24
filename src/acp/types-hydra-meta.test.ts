// The rules for what extractHydraMeta keeps out of a malformed envelope.
import { describe, it, expect } from "vitest";
import { extractHydraMeta } from "./types-hydra-meta.js";

const parse = (fields: Record<string, unknown>) =>
  extractHydraMeta({ "hydra-acp": fields });

describe("extractHydraMeta", () => {
  it("drops a bad field without leaving an undefined key or losing the rest", () => {
    expect(parse({ cwd: 1, title: "t", dripSpeed: 0, unknown: true })).toStrictEqual({
      title: "t",
    });
  });

  it("keeps zero where zero means something", () => {
    expect(parse({ armedTasks: 0, historyLimit: 0, turnStartedAt: 0 })).toStrictEqual({
      armedTasks: 0,
      historyLimit: 0,
    });
  });

  it("drops bad list items one at a time", () => {
    expect(
      parse({
        availableModes: [null, { id: 1 }, { id: "a", name: 2, description: "d" }],
        armedTaskList: [{ label: "x" }, { label: "y", since: 1, endUnobservable: "yes" }],
      }),
    ).toStrictEqual({
      availableModes: [{ id: "a", description: "d" }],
      armedTaskList: [{ label: "y", since: 1 }],
    });
  });

  it("keeps an empty armed list but omits other lists that end up empty", () => {
    expect(
      parse({ armedTaskList: [], availableCommands: [], availableModels: [{}], queue: [1] }),
    ).toStrictEqual({ armedTaskList: [] });
  });

  it("takes env, agentArgs and transformers whole or not at all", () => {
    expect(parse({ env: { A: "1", B: 2 }, agentArgs: ["a", 1], transformers: "t" })).toStrictEqual({});
    expect(parse({ env: { "": "1" } })).toStrictEqual({});
    expect(parse({ env: {} })).toStrictEqual({ env: {} });
  });

  it("only turns on workspace switches for an exact true", () => {
    expect(parse({ workspace: { required: 1, adopt: "true", ref: "" } })).toStrictEqual({
      workspace: {},
    });
  });

  it("drops workspaceInfo unless all four required fields are there", () => {
    const info = { path: "/p", sourceCwd: "/s", label: "l", provider: "git" };
    expect(parse({ workspaceInfo: { ...info, label: 1 } })).toStrictEqual({});
    expect(parse({ workspaceInfo: { ...info, vcs: { branch: "b", n: 1 } } })).toStrictEqual({
      workspaceInfo: { ...info, vcs: { branch: "b" } },
    });
  });
});
