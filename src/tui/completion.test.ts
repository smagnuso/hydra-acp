import { describe, expect, it } from "vitest";
import {
  computeTabCompletion,
  longestCommonPrefix,
  matchCommands,
} from "./completion.js";

describe("longestCommonPrefix", () => {
  it("returns '' for an empty list", () => {
    expect(longestCommonPrefix([])).toBe("");
  });

  it("returns the only entry when there is one", () => {
    expect(longestCommonPrefix(["/foo"])).toBe("/foo");
  });

  it("returns the shared leading characters", () => {
    expect(longestCommonPrefix(["/emacsclient", "/emacsserver"])).toBe(
      "/emacs",
    );
  });

  it("returns '' when nothing is shared", () => {
    expect(longestCommonPrefix(["/foo", "bar"])).toBe("");
  });
});

describe("computeTabCompletion", () => {
  it("returns null when there are no matches", () => {
    expect(computeTabCompletion({ matches: [], firstLine: "/em" })).toBe(null);
  });

  it("commits the full name with a trailing space on a single match", () => {
    expect(
      computeTabCompletion({ matches: ["/emacsclient"], firstLine: "/em" }),
    ).toBe("/emacsclient ");
  });

  it("preserves an existing argument tail when committing a single match", () => {
    expect(
      computeTabCompletion({
        matches: ["/emacsclient"],
        firstLine: "/em foo",
        col: 3,
      }),
    ).toBe("/emacsclient foo");
  });

  it("extends to the longest common prefix on multiple matches", () => {
    expect(
      computeTabCompletion({
        matches: ["/emacsclient", "/emacsserver"],
        firstLine: "/em",
      }),
    ).toBe("/emacs");
  });

  it("returns null when already at the divergence point", () => {
    expect(
      computeTabCompletion({
        matches: ["/emacsclient", "/emacsserver"],
        firstLine: "/emacs",
      }),
    ).toBe(null);
  });

  it("does not commit when typed prefix already equals common prefix", () => {
    expect(
      computeTabCompletion({
        matches: ["/foo", "/foobar"],
        firstLine: "/foo",
      }),
    ).toBe(null);
  });

  it("disambiguates after the user types past the divergence", () => {
    expect(
      computeTabCompletion({
        matches: ["/emacsclient"],
        firstLine: "/emacsc",
      }),
    ).toBe("/emacsclient ");
  });
});

describe("commands with argument hints", () => {
  const commands = [
    { name: "/cd <dir>" },
    { name: "/hydra cd <dir>" },
    { name: "/hydra compact" },
    { name: "/hydra tag [<tag...>]" },
  ];
  const names = (head: string): string[] =>
    matchCommands(commands, head).map((c) => c.name);

  it("never inserts the hint", () => {
    expect(computeTabCompletion({ matches: names("/c"), firstLine: "/c" })).toBe("/cd ");
  });

  it("stops matching once the arguments start", () => {
    expect(names("/cd ")).toEqual([]);
    expect(names("/cd ~/dev/ma")).toEqual([]);
    expect(names("/hydra cd ~/dev/ma")).toEqual([]);
  });

  it("completes multi-word commands past the first space", () => {
    expect(
      computeTabCompletion({ matches: names("/hydra t"), firstLine: "/hydra t" }),
    ).toBe("/hydra tag ");
  });
});
