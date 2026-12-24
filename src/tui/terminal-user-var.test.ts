import { describe, expect, it, afterEach, beforeEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  __resetTtyCacheForTests,
  clearActiveHydraSession,
  publishActiveHydraSession,
  readStickyHydraSession,
} from "./terminal-user-var.js";

describe("terminal-user-var", () => {
  const originalWrite = process.stdout.write.bind(process.stdout);
  const originalPane = process.env.TMUX_PANE;
  const originalHome = process.env.HYDRA_ACP_HOME;
  const originalIsTTY = (process.stdin as { isTTY?: boolean }).isTTY;
  let chunks: string[] = [];
  let tmpHome: string;

  beforeEach(() => {
    chunks = [];
    process.stdout.write = ((buf: string | Uint8Array): boolean => {
      chunks.push(typeof buf === "string" ? buf : Buffer.from(buf).toString());
      return true;
    }) as typeof process.stdout.write;
    delete process.env.TMUX_PANE;
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "hydra-tty-test-"));
    process.env.HYDRA_ACP_HOME = tmpHome;
    (process.stdin as { isTTY?: boolean }).isTTY = false;
    __resetTtyCacheForTests();
  });

  afterEach(() => {
    process.stdout.write = originalWrite;
    if (originalPane === undefined) {
      delete process.env.TMUX_PANE;
    } else {
      process.env.TMUX_PANE = originalPane;
    }
    if (originalHome === undefined) {
      delete process.env.HYDRA_ACP_HOME;
    } else {
      process.env.HYDRA_ACP_HOME = originalHome;
    }
    (process.stdin as { isTTY?: boolean }).isTTY = originalIsTTY;
    fs.rmSync(tmpHome, { recursive: true, force: true });
    __resetTtyCacheForTests();
  });

  it("emits OSC 1337 SetUserVar on publish", () => {
    publishActiveHydraSession("hydra_session_abc");
    expect(chunks[0]).toBe(
      `\x1b]1337;SetUserVar=hydra_session=${Buffer.from(
        "hydra_session_abc",
      ).toString("base64")}\x07`,
    );
  });

  it("clearActiveHydraSession emits the clear OSC", () => {
    clearActiveHydraSession();
    expect(chunks[0]).toBe("\x1b]1337;SetUserVar=hydra_session=\x07");
  });

  it("does not write a sticky file when stdin isn't a TTY", () => {
    publishActiveHydraSession("hydra_session_abc");
    expect(fs.existsSync(path.join(tmpHome, "tty"))).toBe(false);
    expect(readStickyHydraSession()).toBeNull();
  });
});
