import { describe, expect, it } from "vitest";
import { SIDEBAR_CARRY_MAX_AGE_MS, SidebarCarryCache } from "./carry.js";

const data = {
  git: null,
  processOutputs: new Map([["cmd", "out"]]),
  resources: [{ label: "agent", rssBytes: 1, cpuFraction: 0.5, processes: 1 }],
};

describe("SidebarCarryCache", () => {
  it("returns what a session left behind until it ages out", () => {
    const cache = new SidebarCarryCache();
    cache.save("a", data, 1_000);
    expect(cache.load("a", 1_000 + SIDEBAR_CARRY_MAX_AGE_MS)).toEqual(data);
    expect(cache.load("a", 1_001 + SIDEBAR_CARRY_MAX_AGE_MS)).toBeUndefined();
  });

  it("keeps sessions apart", () => {
    const cache = new SidebarCarryCache();
    cache.save("a", data, 0);
    expect(cache.load("b", 0)).toBeUndefined();
  });
});
