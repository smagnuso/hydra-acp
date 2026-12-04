import { EventEmitter, PassThrough, Readable } from "node:stream";
import fs from "node:fs/promises";
import { writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  readClipboard,
  readPrimarySelection,
  setClipboardDefaults,
  writeClipboard,
  type SpawnLike,
} from "./clipboard.js";

// A spawn fake that walks through a queue of pre-staged outcomes. Each
// outcome models a single child process: stdout bytes, optional stderr,
// and an exit code. Tests push outcomes in the order calls will happen.
interface SpawnOutcome {
  cmd: string;
  args: string[];
  stdout?: Buffer;
  code: number;
  // If set, the file at this path is written before exit. Used to
  // simulate osascript dropping a PNG into the temp file we passed it.
  writeFile?: { path: string; bytes: Buffer };
  // If set, bytes piped to stdin are appended here so writer tests
  // can assert what was forwarded to pbcopy / wl-copy / xclip.
  stdinSink?: Buffer[];
}

function makeSpawnFake(outcomes: SpawnOutcome[]): {
  spawn: SpawnLike;
  calls: Array<{ cmd: string; args: string[]; options?: { stdio?: Array<"pipe" | "ignore"> } }>;
} {
  const calls: Array<{
    cmd: string;
    args: string[];
    options?: { stdio?: Array<"pipe" | "ignore"> };
  }> = [];
  let i = 0;
  const spawn: SpawnLike = (
    cmd: string,
    args: string[],
    options?: { stdio?: Array<"pipe" | "ignore"> },
  ) => {
    calls.push({ cmd, args, options });
    const outcome = outcomes[i++];
    if (!outcome) {
      throw new Error(`unexpected spawn(${cmd} ${args.join(" ")})`);
    }
    if (outcome.cmd !== cmd) {
      throw new Error(`expected spawn(${outcome.cmd}) got ${cmd}`);
    }
    const emitter = new EventEmitter();
    const stdout = Readable.from([outcome.stdout ?? Buffer.alloc(0)]);
    const stderr = Readable.from([Buffer.alloc(0)]);
    const proc = emitter as unknown as ReturnType<SpawnLike> & EventEmitter;
    (proc as unknown as { stdout: Readable }).stdout = stdout;
    (proc as unknown as { stderr: Readable }).stderr = stderr;
    const stdin = new PassThrough();
    if (outcome.stdinSink) {
      const sink = outcome.stdinSink;
      stdin.on("data", (chunk: Buffer) => {
        sink.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
    } else {
      stdin.on("data", () => undefined);
    }
    (proc as unknown as { stdin: PassThrough }).stdin = stdin;
    queueMicrotask(async () => {
      if (outcome.writeFile) {
        await fs.writeFile(outcome.writeFile.path, outcome.writeFile.bytes);
      }
      emitter.emit("close", outcome.code);
    });
    return proc;
  };
  return { spawn, calls };
}

const tmpRoots: string[] = [];
async function freshTmpdir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hydra-clipboard-test-"));
  tmpRoots.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tmpRoots.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

// Wrap a fake spawn so we can capture the temp path osascript was told
// to write to, and stage a PNG into that path before close fires.
function withOsascriptCapture(
  inner: SpawnLike,
  png: Buffer | null,
): SpawnLike {
  return (cmd, args) => {
    // Write the file synchronously before inner() queues the close
    // microtask — otherwise close fires before the async write lands.
    if (png) {
      for (const a of args) {
        const m = a.match(/POSIX file "([^"]+)"/);
        if (m?.[1]) {
          writeFileSync(m[1], png);
          break;
        }
      }
    }
    return inner(cmd, args);
  };
}

describe("readClipboard — macOS", () => {
  it("returns an image when osascript writes a PNG", async () => {
    const tmp = await freshTmpdir();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const { spawn } = makeSpawnFake([
      { cmd: "osascript", args: [], code: 0 },
    ]);
    const wrapped = withOsascriptCapture(spawn, png);
    const result = await readClipboard({
      platform: "darwin",
      env: {},
      spawn: wrapped,
      tmpdir: () => tmp,
    });
    expect(result.ok).toBe(true);
    if (result.ok && result.kind === "image") {
      expect(result.attachment.mimeType).toBe("image/png");
      expect(result.attachment.sizeBytes).toBe(png.length);
      expect(Buffer.from(result.attachment.data, "base64")).toEqual(png);
    } else {
      throw new Error("expected image result");
    }
  });

  it("falls back to pbpaste when osascript exits non-zero", async () => {
    const tmp = await freshTmpdir();
    const text = Buffer.from("clipboard text content");
    const { spawn, calls } = makeSpawnFake([
      { cmd: "osascript", args: [], code: 1 },
      { cmd: "pbpaste", args: [], code: 0, stdout: text },
    ]);
    const result = await readClipboard({
      platform: "darwin",
      env: {},
      spawn,
      tmpdir: () => tmp,
    });
    expect(result.ok).toBe(true);
    if (result.ok && result.kind === "text") {
      expect(result.text).toBe("clipboard text content");
    } else {
      throw new Error("expected text result");
    }
    expect(calls.map((c) => c.cmd)).toEqual(["osascript", "pbpaste"]);
  });

  it("normalizes Windows line endings in pasted text", async () => {
    const tmp = await freshTmpdir();
    const text = Buffer.from("line1\r\nline2\rline3");
    const { spawn } = makeSpawnFake([
      { cmd: "osascript", args: [], code: 1 },
      { cmd: "pbpaste", args: [], code: 0, stdout: text },
    ]);
    const result = await readClipboard({
      platform: "darwin",
      env: {},
      spawn,
      tmpdir: () => tmp,
    });
    expect(result.ok && result.kind === "text" && result.text).toBe(
      "line1\nline2\nline3",
    );
  });

  it("returns clipboard-empty when neither image nor text is available", async () => {
    const tmp = await freshTmpdir();
    const { spawn } = makeSpawnFake([
      { cmd: "osascript", args: [], code: 1 },
      { cmd: "pbpaste", args: [], code: 0, stdout: Buffer.alloc(0) },
    ]);
    const result = await readClipboard({
      platform: "darwin",
      env: {},
      spawn,
      tmpdir: () => tmp,
    });
    expect(result).toEqual({ ok: false, reason: "clipboard is empty" });
  });
});

describe("readClipboard — Linux", () => {
  it("returns an image when wl-paste advertises and delivers PNG bytes", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const { spawn, calls } = makeSpawnFake([
      { cmd: "which", args: ["wl-paste"], code: 0 },
      {
        cmd: "wl-paste",
        args: ["--list-types"],
        code: 0,
        stdout: Buffer.from("image/png\ntext/plain\n"),
      },
      { cmd: "wl-paste", args: ["-t", "image/png"], code: 0, stdout: png },
    ]);
    const result = await readClipboard({
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-0" },
      spawn,
      tmpdir: () => "/tmp",
    });
    expect(result.ok && result.kind).toBe("image");
    if (result.ok && result.kind === "image") {
      expect(result.attachment.mimeType).toBe("image/png");
      expect(Buffer.from(result.attachment.data, "base64")).toEqual(png);
    }
    expect(calls.map((c) => c.cmd)).toEqual([
      "which",
      "wl-paste",
      "wl-paste",
    ]);
  });

  it("skips the image fetch when no image target is advertised", async () => {
    const text = Buffer.from("hello\nworld");
    const { spawn, calls } = makeSpawnFake([
      { cmd: "which", args: ["wl-paste"], code: 0 },
      {
        cmd: "wl-paste",
        args: ["--list-types"],
        code: 0,
        stdout: Buffer.from("text/plain;charset=utf-8\nUTF8_STRING\n"),
      },
      { cmd: "wl-paste", args: ["-n"], code: 0, stdout: text },
    ]);
    const result = await readClipboard({
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-0" },
      spawn,
      tmpdir: () => "/tmp",
    });
    expect(result.ok && result.kind === "text" && result.text).toBe(
      "hello\nworld",
    );
    expect(calls.map((c) => c.args.join(" "))).toEqual([
      "wl-paste",
      "--list-types",
      "-n",
    ]);
  });

  it("falls back to text when the image fetch fails after being listed", async () => {
    const text = Buffer.from("text-only clipboard");
    const { spawn } = makeSpawnFake([
      { cmd: "which", args: ["wl-paste"], code: 0 },
      {
        cmd: "wl-paste",
        args: ["--list-types"],
        code: 0,
        stdout: Buffer.from("image/png\n"),
      },
      { cmd: "wl-paste", args: ["-t", "image/png"], code: 1 },
      { cmd: "wl-paste", args: ["-n"], code: 0, stdout: text },
    ]);
    const result = await readClipboard({
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-0" },
      spawn,
      tmpdir: () => "/tmp",
    });
    expect(result.ok && result.kind === "text" && result.text).toBe(
      "text-only clipboard",
    );
  });

  it.each([
    { DISPLAY: ":0" },
    { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" },
  ])("uses xclip for image paste with %j", async (env) => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const { spawn, calls } = makeSpawnFake([
      { cmd: "which", args: ["xclip"], code: 0 },
      {
        cmd: "xclip",
        args: ["-selection", "clipboard", "-t", "TARGETS", "-o"],
        code: 0,
        stdout: Buffer.from("TARGETS\nimage/png\ntext/plain\n"),
      },
      {
        cmd: "xclip",
        args: ["-selection", "clipboard", "-t", "image/png", "-o"],
        code: 0,
        stdout: png,
      },
    ]);
    const result = await readClipboard({
      platform: "linux",
      env,
      spawn,
      tmpdir: () => "/tmp",
    });
    expect(result.ok && result.kind).toBe("image");
    expect(calls.map((c) => c.cmd)).toEqual(["which", "xclip", "xclip"]);
  });

  // Regression: xclip exits 0 and dumps text when asked for `-t image/png`
  // on a text-only clipboard. The TARGETS probe must gate the image fetch
  // so this text never reaches the attachment path.
  it("treats text-only xclip clipboards as text, not an image", async () => {
    const text = Buffer.from("plain pasted text");
    const { spawn, calls } = makeSpawnFake([
      { cmd: "which", args: ["xclip"], code: 0 },
      {
        cmd: "xclip",
        args: ["-selection", "clipboard", "-t", "TARGETS", "-o"],
        code: 0,
        stdout: Buffer.from(
          "TARGETS\nUTF8_STRING\ntext/plain;charset=utf-8\ntext/plain\nSTRING\n",
        ),
      },
      {
        cmd: "xclip",
        args: ["-selection", "clipboard", "-o"],
        code: 0,
        stdout: text,
      },
    ]);
    const result = await readClipboard({
      platform: "linux",
      env: { DISPLAY: ":0" },
      spawn,
      tmpdir: () => "/tmp",
    });
    expect(result.ok && result.kind === "text" && result.text).toBe(
      "plain pasted text",
    );
    expect(calls.map((c) => c.cmd)).toEqual(["which", "xclip", "xclip"]);
  });

  it("returns image/jpeg when JPEG is the only image target offered", async () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    const { spawn } = makeSpawnFake([
      { cmd: "which", args: ["wl-paste"], code: 0 },
      {
        cmd: "wl-paste",
        args: ["--list-types"],
        code: 0,
        stdout: Buffer.from("image/jpeg\ntext/plain\n"),
      },
      { cmd: "wl-paste", args: ["-t", "image/jpeg"], code: 0, stdout: jpeg },
    ]);
    const result = await readClipboard({
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-0" },
      spawn,
      tmpdir: () => "/tmp",
    });
    expect(result.ok && result.kind).toBe("image");
    if (result.ok && result.kind === "image") {
      expect(result.attachment.mimeType).toBe("image/jpeg");
      expect(Buffer.from(result.attachment.data, "base64")).toEqual(jpeg);
    }
  });

  it("prefers PNG over JPEG when both are advertised", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const { spawn, calls } = makeSpawnFake([
      { cmd: "which", args: ["wl-paste"], code: 0 },
      {
        cmd: "wl-paste",
        args: ["--list-types"],
        code: 0,
        stdout: Buffer.from("image/jpeg\nimage/png\ntext/plain\n"),
      },
      { cmd: "wl-paste", args: ["-t", "image/png"], code: 0, stdout: png },
    ]);
    const result = await readClipboard({
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-0" },
      spawn,
      tmpdir: () => "/tmp",
    });
    expect(result.ok && result.kind).toBe("image");
    if (result.ok && result.kind === "image") {
      expect(result.attachment.mimeType).toBe("image/png");
    }
    expect(calls.at(-1)?.args).toEqual(["-t", "image/png"]);
  });

  it("returns install hint when neither tool is available", async () => {
    const { spawn } = makeSpawnFake([]);
    const result = await readClipboard({
      platform: "linux",
      env: {},
      spawn,
      tmpdir: () => "/tmp",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toMatch(/wl-clipboard.*xclip/);
    }
  });

  it("returns clipboard-empty when no image is advertised and text is empty", async () => {
    const { spawn } = makeSpawnFake([
      { cmd: "which", args: ["wl-paste"], code: 0 },
      {
        cmd: "wl-paste",
        args: ["--list-types"],
        code: 0,
        stdout: Buffer.alloc(0),
      },
      { cmd: "wl-paste", args: ["-n"], code: 0, stdout: Buffer.alloc(0) },
    ]);
    const result = await readClipboard({
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-0" },
      spawn,
      tmpdir: () => "/tmp",
    });
    expect(result).toEqual({ ok: false, reason: "clipboard is empty" });
  });
});

describe("readClipboard — oversized Linux image", () => {
  const big = Buffer.alloc(11 * 1024 * 1024, 1);

  async function run(resizeTool: string | null, resized: Buffer) {
    const tmp = await freshTmpdir();
    const inner = makeSpawnFake([
      { cmd: "which", args: ["wl-paste"], code: 0 },
      { cmd: "wl-paste", args: ["--list-types"], code: 0, stdout: Buffer.from("image/png\n") },
      { cmd: "wl-paste", args: ["-t", "image/png"], code: 0, stdout: big },
    ]);
    const calls: string[] = [];
    let primed = 0;
    const spawn: SpawnLike = (cmd, args, options) => {
      if (primed < 3) {
        primed++;
        return inner.spawn(cmd, args, options);
      }
      calls.push(cmd);
      const found = cmd === "which" && args[0] === resizeTool;
      const { spawn: one } = makeSpawnFake([
        {
          cmd,
          args,
          code: cmd === "which" ? (found ? 0 : 1) : 0,
          writeFile:
            cmd === resizeTool ? { path: args[args.length - 1] as string, bytes: resized } : undefined,
        },
      ]);
      return one(cmd, args, options);
    };
    const result = await readClipboard({
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-0" },
      spawn,
      tmpdir: () => tmp,
    });
    return { result, calls };
  }

  it("downscales through ImageMagick when over the cap", async () => {
    const small = Buffer.from([1, 2, 3, 4]);
    const { result, calls } = await run("magick", small);
    expect(result.ok).toBe(true);
    if (result.ok && result.kind === "image") {
      expect(result.attachment.sizeBytes).toBe(4);
      expect(result.attachment.mimeType).toBe("image/png");
    }
    expect(calls).toContain("magick");
  });

  it("keeps the size error and hints at tools when none is installed", async () => {
    const { result } = await run(null, Buffer.alloc(0));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toMatch(/max 10.*install ImageMagick or ffmpeg/);
    }
  });
});

describe("writeClipboard", () => {
  it("pipes text to pbcopy on macOS", async () => {
    const sink: Buffer[] = [];
    const { spawn, calls } = makeSpawnFake([
      { cmd: "pbcopy", args: [], code: 0, stdinSink: sink },
    ]);
    const result = await writeClipboard("hello mac", {
      platform: "darwin",
      env: {},
      spawn,
      tmpdir: () => "/tmp",
    });
    expect(result).toEqual({ ok: true, method: "pbcopy" });
    expect(calls[0]?.cmd).toBe("pbcopy");
    expect(Buffer.concat(sink).toString("utf-8")).toBe("hello mac");
  });

  it("falls back to OSC 52 when pbcopy exits non-zero and a TTY is available", async () => {
    const { spawn } = makeSpawnFake([
      { cmd: "pbcopy", args: [], code: 1 },
    ]);
    let captured = "";
    const result = await writeClipboard("payload", {
      platform: "darwin",
      env: {},
      spawn,
      tmpdir: () => "/tmp",
      ttyWrite: (d) => {
        captured = d;
        return true;
      },
    });
    expect(result).toEqual({ ok: true, method: "osc52" });
    const expected = Buffer.from("payload", "utf-8").toString("base64");
    // Default target is "both" → CLIPBOARD + PRIMARY selection codes.
    expect(captured).toBe(`\x1b]52;cp;${expected}\x07`);
  });

  it("pipes text to wl-copy on Wayland Linux, mirroring into PRIMARY", async () => {
    const sink: Buffer[] = [];
    const primarySink: Buffer[] = [];
    const { spawn, calls } = makeSpawnFake([
      { cmd: "which", args: ["wl-copy"], code: 0 },
      {
        cmd: "wl-copy",
        args: ["--type", "text/plain;charset=utf-8"],
        code: 0,
        stdinSink: sink,
      },
      {
        cmd: "wl-copy",
        args: ["--primary", "--type", "text/plain;charset=utf-8"],
        code: 0,
        stdinSink: primarySink,
      },
    ]);
    const result = await writeClipboard("wayland-text", {
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-0" },
      spawn,
      tmpdir: () => "/tmp",
    });
    expect(result).toEqual({ ok: true, method: "wl-copy" });
    expect(calls.map((c) => c.cmd)).toEqual(["which", "wl-copy", "wl-copy"]);
    expect(calls[2]?.args).toEqual(["--primary", "--type", "text/plain;charset=utf-8"]);
    expect(Buffer.concat(sink).toString("utf-8")).toBe("wayland-text");
    expect(Buffer.concat(primarySink).toString("utf-8")).toBe("wayland-text");
  });

  it.each([
    { DISPLAY: ":0" },
    { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" },
  ])("copies to both xclip selections with %j", async (env) => {
    const sink: Buffer[] = [];
    const primarySink: Buffer[] = [];
    const { spawn, calls } = makeSpawnFake([
      { cmd: "which", args: ["xclip"], code: 0 },
      {
        cmd: "xclip",
        args: ["-selection", "clipboard", "-t", "UTF8_STRING", "-i"],
        code: 0,
        stdinSink: sink,
      },
      {
        cmd: "xclip",
        args: ["-selection", "primary", "-t", "UTF8_STRING", "-i"],
        code: 0,
        stdinSink: primarySink,
      },
    ]);
    const result = await writeClipboard("x11-text", {
      platform: "linux",
      env,
      spawn,
      tmpdir: () => "/tmp",
    });
    expect(result).toEqual({ ok: true, method: "xclip" });
    expect(Buffer.concat(sink).toString("utf-8")).toBe("x11-text");
    expect(Buffer.concat(primarySink).toString("utf-8")).toBe("x11-text");
    // Writers must ignore stdout/stderr: xclip/wl-copy daemonize to serve
    // the selection, and piping their stdio makes node's "close" wait for
    // the daemon to die — serializing writes and lagging PRIMARY a full
    // selection behind (the off-by-one paste bug).
    const xclipCalls = calls.filter((c) => c.cmd === "xclip");
    expect(xclipCalls.length).toBe(2);
    for (const c of xclipCalls) {
      expect(c.options?.stdio).toEqual(["pipe", "ignore", "ignore"]);
    }
  });

  it("still succeeds when the PRIMARY mirror write fails (best-effort)", async () => {
    const sink: Buffer[] = [];
    const { spawn, calls } = makeSpawnFake([
      { cmd: "which", args: ["xclip"], code: 0 },
      {
        cmd: "xclip",
        args: ["-selection", "clipboard", "-t", "UTF8_STRING", "-i"],
        code: 0,
        stdinSink: sink,
      },
      { cmd: "xclip", args: ["-selection", "primary", "-t", "UTF8_STRING", "-i"], code: 1 },
    ]);
    const result = await writeClipboard("x11-text", {
      platform: "linux",
      env: { DISPLAY: ":0" },
      spawn,
      tmpdir: () => "/tmp",
    });
    expect(result).toEqual({ ok: true, method: "xclip" });
    expect(calls.map((c) => c.cmd)).toEqual(["which", "xclip", "xclip"]);
    expect(Buffer.concat(sink).toString("utf-8")).toBe("x11-text");
  });

  it("target 'clipboard' writes only the CLIPBOARD selection (no PRIMARY)", async () => {
    const sink: Buffer[] = [];
    const { spawn, calls } = makeSpawnFake([
      { cmd: "which", args: ["xclip"], code: 0 },
      {
        cmd: "xclip",
        args: ["-selection", "clipboard", "-t", "UTF8_STRING", "-i"],
        code: 0,
        stdinSink: sink,
      },
    ]);
    const result = await writeClipboard("only-clip", {
      target: "clipboard",
      platform: "linux",
      env: { DISPLAY: ":0" },
      spawn,
      tmpdir: () => "/tmp",
    });
    expect(result).toEqual({ ok: true, method: "xclip" });
    expect(calls.map((c) => c.cmd)).toEqual(["which", "xclip"]);
    expect(calls[1]?.args).toEqual(["-selection", "clipboard", "-t", "UTF8_STRING", "-i"]);
    expect(Buffer.concat(sink).toString("utf-8")).toBe("only-clip");
  });

  it("target 'primary' writes only the PRIMARY selection", async () => {
    const sink: Buffer[] = [];
    const { spawn, calls } = makeSpawnFake([
      { cmd: "which", args: ["xclip"], code: 0 },
      {
        cmd: "xclip",
        args: ["-selection", "primary", "-t", "UTF8_STRING", "-i"],
        code: 0,
        stdinSink: sink,
      },
    ]);
    const result = await writeClipboard("only-prim", {
      target: "primary",
      platform: "linux",
      env: { DISPLAY: ":0" },
      spawn,
      tmpdir: () => "/tmp",
    });
    expect(result).toEqual({ ok: true, method: "xclip" });
    expect(calls.map((c) => c.cmd)).toEqual(["which", "xclip"]);
    expect(calls[1]?.args).toEqual(["-selection", "primary", "-t", "UTF8_STRING", "-i"]);
    expect(Buffer.concat(sink).toString("utf-8")).toBe("only-prim");
  });

  it("uses OSC 52 on Linux with no display and no tools, when a TTY is available", async () => {
    const { spawn } = makeSpawnFake([]);
    let captured = "";
    const result = await writeClipboard("remote payload", {
      platform: "linux",
      env: {},
      spawn,
      tmpdir: () => "/tmp",
      ttyWrite: (d) => {
        captured = d;
        return true;
      },
    });
    expect(result).toEqual({ ok: true, method: "osc52" });
    expect(captured.startsWith("\x1b]52;cp;")).toBe(true);
    expect(captured.endsWith("\x07")).toBe(true);
    const b64 = captured.slice("\x1b]52;cp;".length, -1);
    expect(Buffer.from(b64, "base64").toString("utf-8")).toBe("remote payload");
  });

  it("wraps OSC 52 in tmux passthrough when TMUX is set", async () => {
    const { spawn } = makeSpawnFake([]);
    let captured = "";
    const result = await writeClipboard("tmuxed", {
      platform: "linux",
      env: { TMUX: "/tmp/tmux-1000/default,1234,0" },
      spawn,
      tmpdir: () => "/tmp",
      ttyWrite: (d) => {
        captured = d;
        return true;
      },
    });
    expect(result.ok).toBe(true);
    expect(captured.startsWith("\x1bPtmux;\x1b\x1b]52;cp;")).toBe(true);
    expect(captured.endsWith("\x1b\\")).toBe(true);
  });

  it("returns the native platform reason when both native and OSC 52 are unavailable", async () => {
    const { spawn } = makeSpawnFake([]);
    const result = await writeClipboard("x", {
      platform: "linux",
      env: {},
      spawn,
      tmpdir: () => "/tmp",
      ttyWrite: () => false,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toMatch(/wl-clipboard.*xclip/);
    }
  });

  it("writes through clip.exe on Windows as UTF-16LE with a BOM", async () => {
    // clip.exe decodes stdin in the OEM code page, so UTF-8 comes out as
    // mojibake. The BOM is what makes it treat the payload as Unicode.
    const sink: Buffer[] = [];
    const { spawn } = makeSpawnFake([
      { cmd: "clip.exe", args: [], code: 0, stdinSink: sink },
    ]);
    const text = "h\u00e9llo \u2713 \u65e5\u672c \u{1F642}\nsecond";
    const result = await writeClipboard(text, {
      platform: "win32",
      env: {},
      spawn,
      tmpdir: () => "/tmp",
      ttyWrite: () => false,
    });
    expect(result.ok && result.method).toBe("clip");
    const sent = Buffer.concat(sink);
    expect([...sent.subarray(0, 2)]).toEqual([0xff, 0xfe]);
    expect(sent.subarray(2).toString("utf16le")).toBe(text);
  });

  it("falls back to OSC 52 on Windows when clip.exe fails", async () => {
    const { spawn } = makeSpawnFake([{ cmd: "clip.exe", args: [], code: 1 }]);
    let captured = "";
    const result = await writeClipboard("fallback", {
      platform: "win32",
      env: {},
      spawn,
      tmpdir: () => "/tmp",
      ttyWrite: (d) => {
        captured = d;
        return true;
      },
    });
    expect(result.ok && result.method).toBe("osc52");
    expect(captured).toContain(Buffer.from("fallback").toString("base64"));
  });

  it("reports clip.exe as the failure on Windows when nothing else can copy", async () => {
    const { spawn } = makeSpawnFake([{ cmd: "clip.exe", args: [], code: 1 }]);
    const result = await writeClipboard("x", {
      platform: "win32",
      env: {},
      spawn,
      tmpdir: () => "/tmp",
      ttyWrite: () => false,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toMatch(/clip\.exe/);
    }
  });

  it("uses OSC 52 on Windows when a capable terminal TTY is available", async () => {
    const { spawn } = makeSpawnFake([]);
    let captured = "";
    const result = await writeClipboard("winpayload", {
      platform: "win32",
      env: {},
      spawn,
      tmpdir: () => "/tmp",
      ttyWrite: (d) => {
        captured = d;
        return true;
      },
    });
    expect(result.ok && result.method).toBe("osc52");
    expect(captured).toContain(
      Buffer.from("winpayload", "utf-8").toString("base64"),
    );
  });

  it("rejects payloads too large for OSC 52", async () => {
    const { spawn } = makeSpawnFake([]);
    const huge = "a".repeat(100000);
    const result = await writeClipboard(huge, {
      platform: "win32",
      env: {},
      spawn,
      tmpdir: () => "/tmp",
      ttyWrite: () => true,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toMatch(/too large/);
    }
  });
});

describe("readClipboard — unsupported platforms", () => {
  it("returns a structured error on an unknown platform", async () => {
    const { spawn } = makeSpawnFake([]);
    const result = await readClipboard({
      platform: "freebsd",
      env: {},
      spawn,
      tmpdir: () => "/tmp",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toMatch(/freebsd/);
    }
  });
});

describe("readClipboard — Windows", () => {
  const win = (spawn: SpawnLike, tmp: string) => ({
    platform: "win32" as const,
    env: {},
    spawn,
    tmpdir: () => tmp,
  });

  it("reads text through PowerShell in an STA, normalizing CRLF", async () => {
    const { spawn, calls } = makeSpawnFake([
      {
        cmd: "powershell.exe",
        args: [],
        code: 0,
        stdout: Buffer.from("h\u00e9llo\r\nsecond \u65e5\u672c", "utf-8"),
      },
    ]);
    const result = await readClipboard(win(spawn, "/tmp"));
    expect(result).toEqual({
      ok: true,
      kind: "text",
      text: "h\u00e9llo\nsecond \u65e5\u672c",
    });
    expect(calls[0]!.args).toContain("-STA");
    expect(calls[0]!.args).toContain("-NoProfile");
  });

  it("returns an image attachment when PowerShell saved a PNG", async () => {
    const dir = await freshTmpdir();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const { spawn } = makeSpawnFake([{ cmd: "powershell.exe", args: [], code: 10 }]);
    const staged: SpawnLike = (cmd, args, options) => {
      const script = args[args.length - 1] ?? "";
      const m = script.match(/\.Save\('([^']+)'/);
      if (m?.[1]) {
        writeFileSync(m[1], png);
      }
      return spawn(cmd, args, options);
    };
    const result = await readClipboard(win(staged, dir));
    expect(result.ok).toBe(true);
    if (result.ok && result.kind === "image") {
      expect(result.attachment.mimeType).toBe("image/png");
      expect(Buffer.from(result.attachment.data, "base64")).toEqual(png);
    } else {
      throw new Error("expected an image");
    }
  });

  it("finds PowerShell and clip.exe through SystemRoot, not PATH", async () => {
    const ps = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    const clip = "C:\\Windows\\System32\\clip.exe";
    const read = makeSpawnFake([{ cmd: ps, args: [], code: 0, stdout: Buffer.from("x") }]);
    await readClipboard({
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      spawn: read.spawn,
      tmpdir: () => "/tmp",
    });
    expect(read.calls[0]!.cmd).toBe(ps);
    const write = makeSpawnFake([{ cmd: clip, args: [], code: 0 }]);
    const result = await writeClipboard("x", {
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      spawn: write.spawn,
      tmpdir: () => "/tmp",
      ttyWrite: () => false,
    });
    expect(result.ok && result.method).toBe("clip");
    expect(write.calls[0]!.cmd).toBe(clip);
  });

  it("reports an empty clipboard", async () => {
    const { spawn } = makeSpawnFake([{ cmd: "powershell.exe", args: [], code: 11 }]);
    const result = await readClipboard(win(spawn, "/tmp"));
    expect(result).toEqual({ ok: false, reason: "clipboard is empty" });
  });

  it("reports a failed read when PowerShell exits non-zero", async () => {
    const { spawn } = makeSpawnFake([{ cmd: "powershell.exe", args: [], code: 1 }]);
    const result = await readClipboard(win(spawn, "/tmp"));
    expect(result).toEqual({ ok: false, reason: "clipboard read failed" });
  });

  it("does not look for an image when pasting the selection", async () => {
    const { spawn, calls } = makeSpawnFake([
      { cmd: "powershell.exe", args: [], code: 0, stdout: Buffer.from("sel") },
    ]);
    const result = await readPrimarySelection(win(spawn, "/tmp"));
    expect(result).toEqual({ ok: true, kind: "text", text: "sel" });
    expect(calls[0]!.args[calls[0]!.args.length - 1]).not.toContain("GetImage");
  });
});

describe("readPrimarySelection", () => {
  it.each([
    { DISPLAY: ":0" },
    { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" },
  ])("reads the PRIMARY selection via xclip with %j", async (env) => {
    const { spawn, calls } = makeSpawnFake([
      { cmd: "which", args: ["xclip"], code: 0 },
      {
        cmd: "xclip",
        args: ["-selection", "primary", "-o"],
        code: 0,
        stdout: Buffer.from("primary text", "utf-8"),
      },
    ]);
    const result = await readPrimarySelection({
      platform: "linux",
      env,
      spawn,
      tmpdir: () => "/tmp",
    });
    expect(result).toEqual({ ok: true, kind: "text", text: "primary text" });
    expect(calls.map((c) => c.cmd)).toEqual(["which", "xclip"]);
    expect(calls[1]?.args).toEqual(["-selection", "primary", "-o"]);
  });

  it("reports empty when the PRIMARY selection has no content", async () => {
    const { spawn } = makeSpawnFake([
      { cmd: "which", args: ["xclip"], code: 0 },
      { cmd: "xclip", args: ["-selection", "primary", "-o"], code: 0 },
    ]);
    const result = await readPrimarySelection({
      platform: "linux",
      env: { DISPLAY: ":0" },
      spawn,
      tmpdir: () => "/tmp",
    });
    expect(result.ok).toBe(false);
  });
});

describe("Linux clipboard backend fallback", () => {
  const env = { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" };

  it("uses wl-copy when xclip is not installed", async () => {
    const { spawn, calls } = makeSpawnFake([
      { cmd: "which", args: ["xclip"], code: 1 },
      { cmd: "which", args: ["wl-copy"], code: 0 },
      { cmd: "wl-copy", args: [], code: 0 },
      { cmd: "wl-copy", args: ["--primary"], code: 0 },
    ]);
    const result = await writeClipboard("text", { platform: "linux", env, spawn });
    expect(result).toEqual({ ok: true, method: "wl-copy" });
    expect(calls.map((call) => [call.cmd, call.args])).toEqual([
      ["which", ["xclip"]],
      ["which", ["wl-copy"]],
      ["wl-copy", ["--type", "text/plain;charset=utf-8"]],
      ["wl-copy", ["--primary", "--type", "text/plain;charset=utf-8"]],
    ]);
  });

  it("uses wl-paste when xclip is not installed", async () => {
    const { spawn, calls } = makeSpawnFake([
      { cmd: "which", args: ["xclip"], code: 1 },
      { cmd: "which", args: ["wl-paste"], code: 0 },
      { cmd: "wl-paste", args: ["--list-types"], code: 0 },
      { cmd: "wl-paste", args: ["-n"], code: 0, stdout: Buffer.from("text") },
    ]);
    const result = await readClipboard({ platform: "linux", env, spawn });
    expect(result).toEqual({ ok: true, kind: "text", text: "text" });
    expect(calls.map((call) => [call.cmd, call.args])).toEqual([
      ["which", ["xclip"]],
      ["which", ["wl-paste"]],
      ["wl-paste", ["--list-types"]],
      ["wl-paste", ["-n"]],
    ]);
  });

  it("uses wl-paste for PRIMARY when xclip is not installed", async () => {
    const { spawn, calls } = makeSpawnFake([
      { cmd: "which", args: ["xclip"], code: 1 },
      { cmd: "which", args: ["wl-paste"], code: 0 },
      { cmd: "wl-paste", args: ["--primary", "-n"], code: 0, stdout: Buffer.from("text") },
    ]);
    const result = await readPrimarySelection({ platform: "linux", env, spawn });
    expect(result).toEqual({ ok: true, kind: "text", text: "text" });
    expect(calls.at(-1)?.args).toEqual(["--primary", "-n"]);
  });
});

describe("Linux clipboard with Wayland data-control", () => {
  const env = { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" };
  const dataControl = async () => ({ clipboard: true, primary: true });
  const clipboardOnly = async () => ({ clipboard: true, primary: false });
  const noDataControl = async () => ({ clipboard: false, primary: false });

  it("writes with wl-copy before xclip when the compositor offers data-control", async () => {
    const { spawn, calls } = makeSpawnFake([
      { cmd: "which", args: ["wl-copy"], code: 0 },
      { cmd: "wl-copy", args: [], code: 0 },
      { cmd: "wl-copy", args: ["--primary"], code: 0 },
    ]);
    const result = await writeClipboard("text", {
      platform: "linux",
      env,
      spawn,
      waylandDataControl: dataControl,
    });
    expect(result).toEqual({ ok: true, method: "wl-copy" });
    expect(calls.map((call) => [call.cmd, call.args])).toEqual([
      ["which", ["wl-copy"]],
      ["wl-copy", ["--type", "text/plain;charset=utf-8"]],
      ["wl-copy", ["--primary", "--type", "text/plain;charset=utf-8"]],
    ]);
  });

  it("keeps xclip first without data-control", async () => {
    const { spawn, calls } = makeSpawnFake([
      { cmd: "which", args: ["xclip"], code: 0 },
      { cmd: "xclip", args: [], code: 0 },
      { cmd: "xclip", args: [], code: 0 },
    ]);
    const result = await writeClipboard("text", {
      platform: "linux",
      env,
      spawn,
      waylandDataControl: noDataControl,
    });
    expect(result).toEqual({ ok: true, method: "xclip" });
    expect(calls[0]).toMatchObject({ cmd: "which", args: ["xclip"] });
  });

  it("falls back to xclip when data-control is offered but wl-copy is missing", async () => {
    const { spawn, calls } = makeSpawnFake([
      { cmd: "which", args: ["wl-copy"], code: 1 },
      { cmd: "which", args: ["xclip"], code: 0 },
      { cmd: "xclip", args: [], code: 0 },
      { cmd: "xclip", args: [], code: 0 },
    ]);
    const result = await writeClipboard("text", {
      platform: "linux",
      env,
      spawn,
      waylandDataControl: dataControl,
    });
    expect(result).toEqual({ ok: true, method: "xclip" });
    expect(calls.map((call) => call.cmd)).toEqual(["which", "which", "xclip", "xclip"]);
  });

  it("reads the clipboard with wl-paste before xclip when the compositor offers data-control", async () => {
    const { spawn, calls } = makeSpawnFake([
      { cmd: "which", args: ["wl-paste"], code: 0 },
      { cmd: "wl-paste", args: ["--list-types"], code: 0, stdout: Buffer.from("text/plain\n") },
      { cmd: "wl-paste", args: ["-n"], code: 0, stdout: Buffer.from("text") },
    ]);
    const result = await readClipboard({
      platform: "linux",
      env,
      spawn,
      waylandDataControl: dataControl,
    });
    expect(result).toEqual({ ok: true, kind: "text", text: "text" });
    expect(calls.map((call) => [call.cmd, call.args])).toEqual([
      ["which", ["wl-paste"]],
      ["wl-paste", ["--list-types"]],
      ["wl-paste", ["-n"]],
    ]);
  });

  it("reads PRIMARY with wl-paste before xclip when the compositor offers data-control", async () => {
    const { spawn, calls } = makeSpawnFake([
      { cmd: "which", args: ["wl-paste"], code: 0 },
      { cmd: "wl-paste", args: ["--primary", "-n"], code: 0, stdout: Buffer.from("sel") },
    ]);
    const result = await readPrimarySelection({
      platform: "linux",
      env,
      spawn,
      waylandDataControl: dataControl,
    });
    expect(result).toEqual({ ok: true, kind: "text", text: "sel" });
    expect(calls.map((call) => call.cmd)).toEqual(["which", "wl-paste"]);
  });

  it("does not probe the compositor outside a Wayland session", async () => {
    let probed = false;
    const { spawn } = makeSpawnFake([
      { cmd: "which", args: ["xclip"], code: 0 },
      { cmd: "xclip", args: [], code: 0 },
      { cmd: "xclip", args: [], code: 0 },
    ]);
    await writeClipboard("text", {
      platform: "linux",
      env: { DISPLAY: ":0" },
      spawn,
      waylandDataControl: async () => {
        probed = true;
        return { clipboard: true, primary: true };
      },
    });
    expect(probed).toBe(false);
  });

  it("writes PRIMARY with xclip when data-control covers only the clipboard", async () => {
    const { spawn, calls } = makeSpawnFake([
      { cmd: "which", args: ["wl-copy"], code: 0 },
      { cmd: "wl-copy", args: [], code: 0 },
      { cmd: "which", args: ["xclip"], code: 0 },
      { cmd: "xclip", args: [], code: 0 },
    ]);
    const result = await writeClipboard("text", {
      platform: "linux",
      env,
      spawn,
      waylandDataControl: clipboardOnly,
    });
    expect(result).toEqual({ ok: true, method: "wl-copy" });
    expect(calls.map((call) => [call.cmd, call.args])).toEqual([
      ["which", ["wl-copy"]],
      ["wl-copy", ["--type", "text/plain;charset=utf-8"]],
      ["which", ["xclip"]],
      ["xclip", ["-selection", "primary", "-t", "UTF8_STRING", "-i"]],
    ]);
  });

  it("reads PRIMARY with xclip when data-control covers only the clipboard", async () => {
    const { spawn, calls } = makeSpawnFake([
      { cmd: "which", args: ["xclip"], code: 0 },
      { cmd: "xclip", args: ["-selection", "primary", "-o"], code: 0, stdout: Buffer.from("sel") },
    ]);
    const result = await readPrimarySelection({
      platform: "linux",
      env,
      spawn,
      waylandDataControl: clipboardOnly,
    });
    expect(result).toEqual({ ok: true, kind: "text", text: "sel" });
    expect(calls.map((call) => call.cmd)).toEqual(["which", "xclip"]);
  });

  it("falls back to xclip when wl-copy fails under data-control", async () => {
    const { spawn, calls } = makeSpawnFake([
      { cmd: "which", args: ["wl-copy"], code: 0 },
      { cmd: "wl-copy", args: [], code: 1 },
      { cmd: "which", args: ["xclip"], code: 0 },
      { cmd: "xclip", args: [], code: 0 },
    ]);
    const result = await writeClipboard("text", {
      platform: "linux",
      env,
      spawn,
      target: "clipboard",
      waylandDataControl: dataControl,
    });
    expect(result).toEqual({ ok: true, method: "xclip" });
    expect(calls.map((call) => call.cmd)).toEqual(["which", "wl-copy", "which", "xclip"]);
  });

  it("falls back to xclip when wl-paste fails under data-control", async () => {
    const { spawn } = makeSpawnFake([
      { cmd: "which", args: ["wl-paste"], code: 0 },
      { cmd: "wl-paste", args: ["--primary", "-n"], code: 1 },
      { cmd: "which", args: ["xclip"], code: 0 },
      { cmd: "xclip", args: ["-selection", "primary", "-o"], code: 0, stdout: Buffer.from("sel") },
    ]);
    const result = await readPrimarySelection({
      platform: "linux",
      env,
      spawn,
      waylandDataControl: dataControl,
    });
    expect(result).toEqual({ ok: true, kind: "text", text: "sel" });
  });

  it("falls back to xclip when the wl-paste clipboard read fails under data-control", async () => {
    const { spawn } = makeSpawnFake([
      { cmd: "which", args: ["wl-paste"], code: 0 },
      { cmd: "wl-paste", args: ["--list-types"], code: 1 },
      { cmd: "wl-paste", args: ["-n"], code: 1 },
      { cmd: "which", args: ["xclip"], code: 0 },
      { cmd: "xclip", args: [], code: 0, stdout: Buffer.from("text/plain\n") },
      { cmd: "xclip", args: [], code: 0, stdout: Buffer.from("text") },
    ]);
    const result = await readClipboard({
      platform: "linux",
      env,
      spawn,
      waylandDataControl: dataControl,
    });
    expect(result).toEqual({ ok: true, kind: "text", text: "text" });
  });

  it("does not retry with wl-copy when xclip fails without data-control", async () => {
    const { spawn, calls } = makeSpawnFake([
      { cmd: "which", args: ["xclip"], code: 0 },
      { cmd: "xclip", args: [], code: 1 },
    ]);
    const result = await writeNativeOnly("text", spawn, noDataControl);
    expect(result).toEqual({ ok: false, reason: "xclip failed" });
    expect(calls.map((call) => call.cmd)).toEqual(["which", "xclip"]);
  });

  it("looks each tool up once when none is installed", async () => {
    const { spawn, calls } = makeSpawnFake([
      { cmd: "which", args: ["wl-copy"], code: 1 },
      { cmd: "which", args: ["xclip"], code: 1 },
    ]);
    const result = await writeNativeOnly("text", spawn, dataControl);
    expect(result.ok).toBe(false);
    expect(calls.map((call) => call.args)).toEqual([["wl-copy"], ["xclip"]]);
  });

  function writeNativeOnly(
    text: string,
    spawn: SpawnLike,
    probe: () => Promise<{ clipboard: boolean; primary: boolean }>,
  ) {
    return writeClipboard(text, {
      platform: "linux",
      env,
      spawn,
      target: "clipboard",
      waylandDataControl: probe,
      ttyWrite: () => false,
    });
  }
});

describe("clipboard defaults under the test setup", () => {
  it("installs a spawn that refuses every clipboard tool", () => {
    const current = setClipboardDefaults({});
    setClipboardDefaults(current);
    for (const cmd of ["xclip", "wl-copy", "pbcopy", "clip.exe"]) {
      expect(() => current.spawn?.(cmd, [])).toThrow();
    }
    expect(current.ttyWrite?.("x")).toBe(false);
  });

  for (const platform of ["linux", "darwin", "win32"] as const) {
    it(`never reaches the real clipboard on ${platform}`, async () => {
      const result = await writeClipboard("fixture", {
        platform,
        env: { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" },
      });
      expect(result.ok).toBe(false);
    });
  }
});
