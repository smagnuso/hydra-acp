import { describe, it, expect } from "vitest";
import {
  HYDRA_COMMANDS,
} from "./hydra-commands.js";

describe("HYDRA_COMMANDS", () => {
  it('includes a "compact" entry', () => {
    const compact = HYDRA_COMMANDS.find((c) => c.verb === "compact");
    expect(compact).toBeDefined();
    expect(compact!.name).toBe("hydra compact");
    expect(compact!.description).toContain("Compact this session's history");
    expect(compact!.description).toContain("/hydra compact status");
  });

  it('places "compact" after "restart"', () => {
    const verbs = HYDRA_COMMANDS.map((c) => c.verb);
    const restartIdx = verbs.indexOf("restart");
    const compactIdx = verbs.indexOf("compact");
    expect(compactIdx).toBe(restartIdx + 1);
  });
});
