import { describe, expect, it } from "vitest";
import type { Terminal } from "terminal-kit";
import type { InputDispatcher, KeyEvent } from "./input.js";
import { Screen } from "./screen.js";

function press(hotkeys: string[], keys: string[]): KeyEvent[] {
  const handler: ProxyHandler<(...args: unknown[]) => unknown> = {
    apply: () => term,
    get(_target, prop) {
      if (prop === "width" || prop === "height") {
        return 10;
      }
      return new Proxy(() => term, handler);
    },
  };
  const term = new Proxy(
    function noop() {} as (...args: unknown[]) => unknown,
    handler,
  ) as unknown as Terminal;
  const events: KeyEvent[] = [];
  const screen = new Screen({
    term,
    dispatcher: {} as InputDispatcher,
    onKey: (batch) => events.push(...batch),
    hotkeys,
  });
  const { handleKey } = screen as unknown as {
    handleKey: (name: string, data: { isCharacter?: boolean }) => void;
  };
  for (const name of keys) {
    handleKey.call(screen, name, { isCharacter: name.length === 1 });
  }
  return events;
}

describe("Screen user chords", () => {
  it("turns a configured chord into one hotkey event", () => {
    expect(press(["ctrl-x e"], ["CTRL_X", "e"])).toEqual([
      { type: "hotkey", name: "ctrl-x e" },
    ]);
  });

  it("takes over a bound key used as a prefix", () => {
    expect(press(["ctrl-o p"], ["CTRL_O", "p"])).toEqual([
      { type: "hotkey", name: "ctrl-o p" },
    ]);
  });

  it("types a character that completes no chord", () => {
    expect(press(["ctrl-x e"], ["CTRL_X", "q", "e"])).toEqual([
      { type: "char", ch: "q" },
      { type: "char", ch: "e" },
    ]);
  });

  it("leaves an unconfigured key alone", () => {
    expect(press([], ["CTRL_O", "p"])).toEqual([
      { type: "key", name: "ctrl-o" },
      { type: "char", ch: "p" },
    ]);
  });
});
