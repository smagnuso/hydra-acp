import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RUNNING_COMMAND_DELAY_MS, RunningCommands } from "./running-commands.js";

describe("RunningCommands", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("lists a slow command until it ends, and never a quick one", () => {
    const changed = vi.fn();
    const running = new RunningCommands<string>(changed);
    running.start("quick", "/hydra tag x");
    running.end("quick");
    running.start("slow", "/hydra summarizer");
    expect(running.rows()).toEqual([]);
    vi.advanceTimersByTime(RUNNING_COMMAND_DELAY_MS);
    expect(running.rows()).toEqual(["/hydra summarizer"]);
    expect(changed).toHaveBeenCalledTimes(1);
    running.end("slow");
    expect(running.rows()).toEqual([]);
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("drops commands that ended while disconnected and adopts new ones", () => {
    const running = new RunningCommands<string>(() => undefined);
    running.start("gone", "a");
    running.start("kept", "b");
    vi.advanceTimersByTime(RUNNING_COMMAND_DELAY_MS);
    running.start("gone-early", "c");
    running.reset(new Map([["kept", "b"], ["new", "d"]]));
    vi.advanceTimersByTime(RUNNING_COMMAND_DELAY_MS);
    expect(running.rows()).toEqual(["b", "d"]);
  });
});
