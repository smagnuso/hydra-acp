import { describe, expect, it } from "vitest";
import { HydraConfig, isHotkeySpec } from "../core/config.js";
import {
  buildChordTable,
  ChordMatcher,
  rawKeyName,
  RAW_KEY_CHORD_TABLE,
  withUserChords,
} from "./chord.js";

function matcher(now?: () => number): ChordMatcher<string> {
  const table = buildChordTable([["ctrl-x", "ctrl-e", "ctrl-x-ctrl-e"]], 1000);
  return new ChordMatcher(table, now);
}

describe("ChordMatcher", () => {
  it("passes through a token that isn't a registered prefix", () => {
    const m = matcher();
    expect(m.feed("ctrl-a")).toEqual({ kind: "pass", token: "ctrl-a" });
    expect(m.isArmed).toBe(false);
  });

  it("arms on a prefix and resolves on its completion", () => {
    const m = matcher();
    expect(m.feed("ctrl-x")).toEqual({ kind: "armed" });
    expect(m.isArmed).toBe(true);
    expect(m.feed("ctrl-e")).toEqual({
      kind: "pass",
      token: "ctrl-x-ctrl-e",
    });
    expect(m.isArmed).toBe(false);
  });

  it("aborts on a non-matching completion, dropping both keys", () => {
    const m = matcher();
    m.feed("ctrl-x");
    expect(m.feed("ctrl-a")).toEqual({ kind: "aborted" });
    expect(m.isArmed).toBe(false);
    // The matcher is unarmed again — the next token is evaluated fresh.
    expect(m.feed("ctrl-e")).toEqual({ kind: "pass", token: "ctrl-e" });
  });

  it("aborts a stale chord once the timeout has elapsed", () => {
    let t = 0;
    const m = matcher(() => t);
    m.feed("ctrl-x");
    t = 5000;
    expect(m.feed("ctrl-e")).toEqual({ kind: "aborted" });
  });

  it("clear() drops a pending prefix without emitting anything", () => {
    const m = matcher();
    m.feed("ctrl-x");
    m.clear();
    expect(m.isArmed).toBe(false);
    expect(m.feed("ctrl-e")).toEqual({ kind: "pass", token: "ctrl-e" });
  });
});

describe("user chords", () => {
  const raw = (specs: string[]) =>
    new ChordMatcher(
      withUserChords(RAW_KEY_CHORD_TABLE, specs, rawKeyName),
    );

  it("resolves a configured chord to its spec", () => {
    const m = raw(["ctrl-o p"]);
    expect(m.feed("CTRL_O")).toEqual({ kind: "armed" });
    expect(m.completes("p")).toBe(true);
    expect(m.feed("p")).toEqual({ kind: "pass", token: "ctrl-o p" });
  });

  it("does not claim a character that completes nothing", () => {
    const m = raw(["ctrl-x e"]);
    expect(m.completes("e")).toBe(false);
    m.feed("CTRL_X");
    expect(m.completes("q")).toBe(false);
  });

  it("keeps the built-in chord beside a user one on the same prefix", () => {
    const m = raw(["ctrl-x e"]);
    m.feed("CTRL_X");
    expect(m.feed("CTRL_E")).toEqual({
      kind: "pass",
      token: "CTRL_X_CTRL_E",
    });
  });

  it("lets a user chord replace a built-in one", () => {
    const m = raw(["ctrl-x ctrl-e"]);
    m.feed("CTRL_X");
    expect(m.feed("CTRL_E")).toEqual({
      kind: "pass",
      token: "ctrl-x ctrl-e",
    });
  });

  it("stops claiming the character once the chord times out", () => {
    let now = 0;
    const m = new ChordMatcher(
      withUserChords(buildChordTable<string>([], 10), ["ctrl-o p"]),
      () => now,
    );
    m.feed("ctrl-o");
    now = 11;
    expect(m.completes("p")).toBe(false);
  });

  it("accepts key names and ctrl/alt prefixed chords only", () => {
    for (const ok of ["ctrl-y", "ctrl-x e", "ctrl-o p", "alt-b ctrl-e"]) {
      expect(isHotkeySpec(ok), ok).toBe(true);
    }
    for (const bad of [
      "nope",
      "tab e",
      "ctrl-x  e",
      "ctrl-x e f",
      "ctrl-x ee",
      "ctrl-underscore e",
    ]) {
      expect(isHotkeySpec(bad), bad).toBe(false);
    }
  });
});

describe("tui.hotkeys entries", () => {
  const parse = (hotkey: unknown) =>
    HydraConfig.shape.tui.safeParse({ hotkeys: { "ctrl-o ctrl-o": hotkey } });

  it("takes exactly one of command or action", () => {
    expect(parse({ command: "true" }).success).toBe(true);
    expect(parse({ action: "toggle-options" }).success).toBe(true);
    expect(parse({}).success).toBe(false);
    expect(parse({ command: "true", action: "show-help" }).success).toBe(false);
    expect(parse({ action: "send" }).success).toBe(false);
  });
});

describe("a prefix pressed twice", () => {
  const twice = (specs: string[]) => {
    const m = new ChordMatcher(
      withUserChords(RAW_KEY_CHORD_TABLE, specs, rawKeyName),
    );
    m.feed("CTRL_O");
    return m.feed("CTRL_O");
  };

  it("resolves to the key itself", () => {
    expect(twice(["ctrl-o p"])).toEqual({ kind: "pass", token: "CTRL_O" });
  });

  it("yields to an explicit entry in either order", () => {
    for (const specs of [
      ["ctrl-o ctrl-o", "ctrl-o p"],
      ["ctrl-o p", "ctrl-o ctrl-o"],
    ]) {
      expect(twice(specs)).toEqual({ kind: "pass", token: "ctrl-o ctrl-o" });
    }
  });
});
