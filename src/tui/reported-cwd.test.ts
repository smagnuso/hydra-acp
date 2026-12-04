import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fileUriForCwd } from "./format.js";
import {
  conemuCwdReportingHost,
  itermMachineIdToken,
  publishReportedCwd,
  restoreReportedCwd,
} from "./terminal-user-var.js";
import { onPlatform } from "../core/platform-stub.js";

// Capture raw stdout so the assertions are on the actual escape bytes a
// host multiplexer would parse, not on an abstraction over them.
function captureStdout(fn: () => void): string {
  const original = process.stdout.write.bind(process.stdout);
  // The emitters are TTY-guarded on purpose (see publishReportedCwd), so a
  // spec has to look like a terminal.
  const originalIsTTY = process.stdout.isTTY;
  process.stdout.isTTY = true;
  const chunks: string[] = [];
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
    chunks.push(typeof chunk === "string" ? chunk : (chunk as Buffer).toString("utf8"));
    void rest;
    return true;
  }) as typeof process.stdout.write;
  try {
    fn();
  } finally {
    process.stdout.write = original;
    process.stdout.isTTY = originalIsTTY;
  }
  return chunks.join("");
}

// Run from inside iTerm2 on a Mac, the emitter would append its machineID
// token to every report. The byte-exact specs below are about the plain
// form, so take the developer's terminal out of the picture.
const savedTermProgram = process.env["TERM_PROGRAM"];
beforeEach(() => {
  delete process.env["TERM_PROGRAM"];
});

afterEach(() => {
  if (savedTermProgram === undefined) {
    delete process.env["TERM_PROGRAM"];
  } else {
    process.env["TERM_PROGRAM"] = savedTermProgram;
  }
  // captureStdout restores in its own finally; this is belt-and-braces so a
  // throwing spec can't leave stdout patched for the rest of the file.
  expect(typeof process.stdout.write).toBe("function");
});

describe("fileUriForCwd", () => {
  // An empty host means "local". Consumers commonly accept only an empty
  // host or "localhost" and reject anything else outright, so emitting this
  // machine's real hostname would be silently dropped.
  it("emits an empty host rather than a hostname", () => {
    expect(fileUriForCwd("/home/me/dev")).toBe("file:///home/me/dev");
  });

  it("percent-encodes spaces", () => {
    expect(fileUriForCwd("/tmp/my repo")).toBe("file:///tmp/my%20repo");
  });

  // A directory named `foo#bar` must be encoded, not treated as a URI
  // fragment — otherwise the path silently truncates at the '#'. This is
  // the reason this helper exists separately from fileUrlForPath, which
  // deliberately preserves a trailing `#L42` for OSC 8 hyperlinks.
  it("encodes '#' instead of treating it as a fragment", () => {
    expect(fileUriForCwd("/tmp/foo#bar")).toBe("file:///tmp/foo%23bar");
  });

  it("encodes '?' instead of treating it as a query", () => {
    expect(fileUriForCwd("/tmp/foo?bar")).toBe("file:///tmp/foo%3Fbar");
  });

  it("leaves path separators unencoded", () => {
    expect(fileUriForCwd("/a/b/c")).toBe("file:///a/b/c");
  });

  it("encodes non-ascii", () => {
    expect(fileUriForCwd("/tmp/café")).toBe("file:///tmp/caf%C3%A9");
  });
});

describe("publishReportedCwd", () => {
  it("writes nothing when stdout is not a terminal", () => {
    const original = process.stdout.write.bind(process.stdout);
    const originalIsTTY = process.stdout.isTTY;
    process.stdout.isTTY = false;
    const chunks: string[] = [];
    process.stdout.write = ((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      publishReportedCwd("/tmp");
    } finally {
      process.stdout.write = original;
      process.stdout.isTTY = originalIsTTY;
    }
    expect(chunks.join("")).toBe("");
  });

  it("writes a complete OSC 7 sequence terminated by ST", () => {
    const out = captureStdout(() => publishReportedCwd("/home/me/dev"));
    expect(out).toBe("\x1b]7;file:///home/me/dev\x1b\\");
  });

  // Consumers validate that the path is absolute and a real directory. A
  // relative path would just be discarded, so don't put it on the wire.
  it("ignores a relative path", () => {
    const out = captureStdout(() => publishReportedCwd("relative/dir"));
    expect(out).toBe("");
  });

  it("ignores an empty path", () => {
    const out = captureStdout(() => publishReportedCwd(""));
    expect(out).toBe("");
  });

  it("cannot be broken out of by a hostile directory name", () => {
    // encodeURIComponent escapes ESC and BEL, so a crafted path can't
    // terminate the sequence early and inject further escapes.
    const out = captureStdout(() => publishReportedCwd("/tmp/\x1b]0;pwned\x07"));
    expect(out).toBe("\x1b]7;file:///tmp/%1B%5D0%3Bpwned%07\x1b\\");
    // Exactly one OSC introducer and one terminator.
    expect(out.split("\x1b]").length - 1).toBe(1);
    expect(out.split("\x1b\\").length - 1).toBe(1);
  });
});

describe("iTerm2 machineID token", () => {
  // Known vector: HMAC-SHA256("iterm2-osc7-machine-id", uuid), computed the
  // way iTerm2's own zsh integration does (openssl dgst -sha256 -hmac).
  const uuid = "00000000-1111-2222-3333-444444444444";
  const expected = "1:6c1d3e0091faf19fbe0f490779b12223dbfb6696e7a121dbc608273726cda137";

  it("is only produced for iTerm2 on darwin", () => {
    const id = () => uuid;
    expect(itermMachineIdToken({ TERM_PROGRAM: "iTerm.app" }, "darwin", id)).toMatch(
      /^1:[0-9a-f]{64}$/,
    );
    expect(itermMachineIdToken({ TERM_PROGRAM: "iTerm.app" }, "linux", id)).toBeNull();
    // Inside tmux TERM_PROGRAM is "tmux" even when iTerm2 is outside it.
    expect(
      itermMachineIdToken({ TERM_PROGRAM: "tmux", LC_TERMINAL: "iTerm2" }, "darwin", id),
    ).toBeNull();
    expect(itermMachineIdToken({ TERM_PROGRAM: "WezTerm" }, "darwin", id)).toBeNull();
  });

  it("matches iTerm2's HMAC construction", () => {
    const tok = itermMachineIdToken({ TERM_PROGRAM: "iTerm.app" }, "darwin", () => uuid);
    expect(tok).toBe(expected);
  });

  it("is omitted when the boot session id is unavailable", () => {
    expect(itermMachineIdToken({ TERM_PROGRAM: "iTerm.app" }, "darwin", () => null)).toBeNull();
  });

  it("is omitted over ssh, where this kernel is not the terminal's", () => {
    const id = () => uuid;
    expect(
      itermMachineIdToken({ TERM_PROGRAM: "iTerm.app", SSH_CONNECTION: "1 2 3 4" }, "darwin", id),
    ).toBeNull();
    expect(
      itermMachineIdToken({ TERM_PROGRAM: "iTerm.app", SSH_TTY: "/dev/ttys001" }, "darwin", id),
    ).toBeNull();
  });

  it("is attached to a local session's report but not a remote one's", async () => {
    process.env["TERM_PROGRAM"] = "iTerm.app";
    delete process.env["SSH_CONNECTION"];
    delete process.env["SSH_TTY"];
    const bootSessionUuid = () => uuid;
    const local = await onPlatform("darwin", () =>
      captureStdout(() => publishReportedCwd("/Users/me/proj", { bootSessionUuid })),
    );
    const remote = await onPlatform("darwin", () =>
      captureStdout(() => publishReportedCwd("/Users/me/proj", { remote: true, bootSessionUuid })),
    );
    expect(local).toBe(`\x1b]7;file:///Users/me/proj?machineID=${expected}\x1b\\`);
    expect(remote).toBe("\x1b]7;file:///Users/me/proj\x1b\\");
  });
});

describe("restoreReportedCwd", () => {
  it("reports this process's real directory", () => {
    const out = captureStdout(() => restoreReportedCwd());
    expect(out).toBe(`\x1b]7;${fileUriForCwd(process.cwd())}\x1b\\`);
  });
});

describe("OSC 9;9 cwd for Windows Terminal", () => {
  const savedWt = process.env["WT_SESSION"];
  const savedConEmu = process.env["ConEmuPID"];
  afterEach(() => {
    for (const [k, v] of [["WT_SESSION", savedWt], ["ConEmuPID", savedConEmu]] as const) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
  });

  it("is spoken only by Windows Terminal and ConEmu on win32", () => {
    expect(conemuCwdReportingHost({ WT_SESSION: "abc" }, "win32")).toBe(true);
    expect(conemuCwdReportingHost({ ConEmuPID: "123" }, "win32")).toBe(true);
    expect(conemuCwdReportingHost({}, "win32")).toBe(false);
    expect(conemuCwdReportingHost({ WT_SESSION: "" }, "win32")).toBe(false);
    // OSC 9 is a notification code elsewhere: never off Windows.
    expect(conemuCwdReportingHost({ WT_SESSION: "abc" }, "linux")).toBe(false);
  });

  it("writes OSC 7 and then a quoted OSC 9;9", async () => {
    process.env["WT_SESSION"] = "abc";
    delete process.env["ConEmuPID"];
    const out = await onPlatform("win32", () =>
      captureStdout(() => publishReportedCwd("C:\\Users\\Sam\\my proj")),
    );
    expect(out).toBe(
      "\x1b]7;file:///C:/Users/Sam/my%20proj\x1b\\" + '\x1b]9;9;"C:\\Users\\Sam\\my proj"\x1b\\',
    );
  });

  it("writes only OSC 7 outside those hosts", async () => {
    delete process.env["WT_SESSION"];
    delete process.env["ConEmuPID"];
    const out = await onPlatform("win32", () =>
      captureStdout(() => publishReportedCwd("C:\\Users\\Sam")),
    );
    expect(out).toBe("\x1b]7;file:///C:/Users/Sam\x1b\\");
  });

  it("skips OSC 9;9 for a path that would break out of the quoting", async () => {
    process.env["WT_SESSION"] = "abc";
    const out = await onPlatform("win32", () =>
      captureStdout(() => publishReportedCwd('C:\\a"b')),
    );
    expect(out).not.toContain("\x1b]9;9");
  });
});
