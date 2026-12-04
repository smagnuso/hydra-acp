// General-purpose system clipboard reader. ctrl-v in the TUI dispatches
// an `attachment-request` effect that lands here; the result is either
// an image (becomes an Attachment chip) or text (gets inserted into
// the prompt buffer as if pasted). Image is tried first because most
// terminals already deliver text on Cmd+V via bracketed paste — the
// reason to provide ctrl-v at all is so an image on the clipboard
// reaches us, and falling back to text means one binding does both.
//
// Platform strategy:
//   - macOS: shell out to `osascript` with «class PNGf» (writes to
//     temp PNG); if that fails, run `pbpaste` for text. The coercion
//     converts JPEG/TIFF/PDF clipboard images to PNG transparently.
//   - Linux: per selection, `wl-paste` / `wl-copy` when the Wayland
//     compositor's data-control covers it (wayland-data-control.ts), with
//     `xclip` as the fallback if that fails; otherwise `xclip`
//     (X11/XWayland), and wl-clipboard only when xclip is unavailable.
//     Without data-control wl-clipboard maps a surface to get focus, which
//     flickers focus away from the terminal; with it, xclip is the worse
//     choice, because compositors may ignore selections owned by an
//     unfocused X client. First ask
//     the tool which mimes the clipboard advertises, pick a supported
//     image type (png > jpeg > gif > webp), and only then fetch. This
//     matters because xclip, asked for `-t image/png` on a text-only
//     clipboard, exits 0 and dumps the *text* — so we must gate the
//     image fetch on an explicit advertisement to avoid base64-ing
//     plain text into a fake PNG attachment.
//   - Windows: writes through `clip.exe`; reads through Windows PowerShell
//     (image first, via System.Windows.Forms, then text). Neither needs
//     the terminal's cooperation, so they work in the classic console
//     host, which ignores OSC 52.
//
// The spawn fn is injectable so tests can mock platform tools without
// touching the real process tree.

import { spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  type DataControlSupport,
  waylandDataControl,
} from "./wayland-data-control.js";
import {
  MAX_ATTACHMENT_BYTES,
  formatSize,
  mimeFromExtension,
} from "./attachments.js";
import type { Attachment } from "./input.js";

export type ClipboardReadResult =
  | { ok: true; kind: "image"; attachment: Attachment }
  | { ok: true; kind: "text"; text: string }
  | { ok: false; reason: string };

// Minimal subset of child_process.spawn we depend on. Letting tests
// substitute a fake keeps platform branches hermetic.
export interface SpawnLike {
  (
    cmd: string,
    args: string[],
    options?: { stdio?: Array<"pipe" | "ignore"> },
  ): {
    stdout: NodeJS.ReadableStream | null;
    stderr: NodeJS.ReadableStream | null;
    // Optional stdin sink. Writers (pbcopy / wl-copy / xclip) need to
    // pipe the payload in; readers don't touch it. Marked optional so
    // existing readers and test fakes that omit it still typecheck.
    stdin?: NodeJS.WritableStream | null;
    on(event: "error", cb: (err: Error) => void): void;
    on(event: "close", cb: (code: number | null) => void): void;
  };
}

export interface ClipboardEnv {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  spawn: SpawnLike;
  tmpdir: () => string;
  // OSC 52 sink for the SSH-remote path. When set, write() receives a
  // ready-to-emit escape sequence; return value indicates whether the
  // write was accepted (i.e., the sink is a usable TTY). Defaults to
  // probing process.stderr / process.stdout for a TTY at call time.
  ttyWrite?: (data: string) => boolean;
  // Which selections the Wayland compositor exposes through data-control.
  // Defaults to asking the compositor (waylandDataControl).
  waylandDataControl?: (env: NodeJS.ProcessEnv) => Promise<DataControlSupport>;
}

const defaultEnv: ClipboardEnv = {
  platform: process.platform,
  env: process.env,
  spawn: nodeSpawn as unknown as SpawnLike,
  tmpdir: os.tmpdir,
};

let defaultOverrides: Partial<ClipboardEnv> = {};

// Replaces the defaults every clipboard call starts from (a call's own
// arguments still win) and returns the previous overrides. The test
// setup uses it to keep the suite off the developer's real clipboard.
export function setClipboardDefaults(
  overrides: Partial<ClipboardEnv>,
): Partial<ClipboardEnv> {
  const previous = defaultOverrides;
  defaultOverrides = overrides;
  return previous;
}

function resolveEnv(envIn: Partial<ClipboardEnv>): ClipboardEnv {
  return { ...defaultEnv, ...defaultOverrides, ...envIn };
}

export async function readClipboard(
  envIn: Partial<ClipboardEnv> = {},
): Promise<ClipboardReadResult> {
  const env = resolveEnv(envIn);
  if (env.platform === "darwin") {
    return readMacOS(env);
  }
  if (env.platform === "linux") {
    return readLinux(env);
  }
  if (env.platform === "win32") {
    return readWindows(env, false);
  }
  return {
    ok: false,
    reason: `clipboard paste is not supported on ${env.platform}`,
  };
}

// Read the PRIMARY selection (the middle-click paste buffer) as text.
// Text-only by design: PRIMARY never carries images, and middle-click
// paste mirrors a terminal's select-to-paste. macOS has no PRIMARY, so
// it falls back to the regular clipboard (pbpaste).
export async function readPrimarySelection(
  envIn: Partial<ClipboardEnv> = {},
): Promise<ClipboardReadResult> {
  const env = resolveEnv(envIn);
  if (env.platform === "win32") {
    return readWindows(env, true);
  }
  let buf: Buffer;
  if (env.platform === "darwin") {
    try {
      buf = await runCapture(env.spawn, "pbpaste", []);
    } catch {
      return { ok: false, reason: "selection read failed" };
    }
  } else if (env.platform === "linux") {
    const read = await tryLinuxTools(env, "primary", "wl-paste", whichMemo(env), (tool) =>
      runCapture(
        env.spawn,
        tool,
        tool === "xclip" ? ["-selection", "primary", "-o"] : ["--primary", "-n"],
      ),
    );
    if (!read.ok) {
      return {
        ok: false,
        reason:
          read.tried.length === 0
            ? "install wl-clipboard (Wayland) or xclip (X11) to paste the selection"
            : "selection read failed",
      };
    }
    buf = read.value;
  } else {
    return {
      ok: false,
      reason: `selection paste is not supported on ${env.platform}`,
    };
  }
  if (buf.length === 0) {
    return { ok: false, reason: "selection is empty" };
  }
  return { ok: true, kind: "text", text: normalizeText(buf.toString("utf-8")) };
}

export type ClipboardWriteMethod =
  | "pbcopy"
  | "wl-copy"
  | "xclip"
  | "clip"
  | "osc52";

export type ClipboardWriteResult =
  | { ok: true; method: ClipboardWriteMethod }
  | { ok: false; reason: string };

// Which selection buffer(s) a copy targets. "both" writes the CLIPBOARD
// (Ctrl/Cmd+V) and the PRIMARY selection (middle-click paste); the others
// write just one. macOS has no PRIMARY, so all values behave as
// "clipboard" there.
export type ClipboardTarget = "primary" | "clipboard" | "both";

// OSC 52 payload size cap. xterm's documented limit is 100000 bytes of
// base64; many terminals enforce smaller. We pick a conservative cap
// so a giant selection doesn't silently truncate in the terminal.
const OSC52_MAX_BYTES = 74994;

export async function writeClipboard(
  text: string,
  opts: { target?: ClipboardTarget } & Partial<ClipboardEnv> = {},
): Promise<ClipboardWriteResult> {
  const { target = "both", ...envIn } = opts;
  const env = resolveEnv(envIn);
  // Try the native tool first — it's the most reliable and works for
  // local sessions. OSC 52 is the SSH-remote fallback: when the user
  // is on a remote host with no DISPLAY/WAYLAND_DISPLAY and no pbcopy,
  // the only way to reach the user's actual clipboard is through the
  // terminal emulator they're sitting in front of.
  const native = await writeNative(env, text, target);
  if (native.ok) {
    return native;
  }
  const osc = writeOsc52(env, text, target);
  if (osc.ok) {
    return osc;
  }
  // OSC 52's "no TTY" reason is rarely the real story when the native
  // path also failed (the user probably wanted pbcopy / wl-copy /
  // xclip). Other OSC 52 reasons (e.g. payload too large) are specific
  // and should win — those tell the user something actionable about
  // the only fallback path that exists.
  if (osc.reason !== NO_TTY_REASON) {
    return osc;
  }
  return native;
}

const NO_TTY_REASON = "no TTY available for OSC 52 clipboard write";

async function writeNative(
  env: ClipboardEnv,
  text: string,
  target: ClipboardTarget,
): Promise<ClipboardWriteResult> {
  const buf = Buffer.from(text, "utf-8");
  if (env.platform === "darwin") {
    // macOS has a single clipboard and no PRIMARY selection, so every
    // target collapses to pbcopy.
    try {
      await runWithStdin(env.spawn, "pbcopy", [], buf);
      return { ok: true, method: "pbcopy" };
    } catch {
      return { ok: false, reason: "pbcopy failed" };
    }
  }
  if (env.platform === "linux") {
    const wantClip = target === "clipboard" || target === "both";
    const wantPrim = target === "primary" || target === "both";
    return writeLinuxSelections(env, buf, wantClip, wantPrim);
  }
  if (env.platform === "win32") {
    // clip.exe reads stdin in the console's OEM code page, so UTF-8 comes
    // out as mojibake. UTF-16LE with a BOM is the encoding it honors.
    const payload = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(text, "utf16le"),
    ]);
    try {
      await runWithStdin(
        env.spawn,
        windowsSystemTool(env, "clip.exe"),
        [],
        payload,
      );
      return { ok: true, method: "clip" };
    } catch {
      return { ok: false, reason: "clip.exe failed" };
    }
  }
  return {
    ok: false,
    reason: `clipboard copy is not supported on ${env.platform}`,
  };
}

// Write the requested X11/Wayland selections, choosing the tool for each
// selection separately (tryLinuxTools). When CLIPBOARD is wanted it is the
// required write (its failure fails the copy) and PRIMARY is mirrored
// best-effort; when only PRIMARY is wanted, PRIMARY is the required write.
async function writeLinuxSelections(
  env: ClipboardEnv,
  buf: Buffer,
  wantClip: boolean,
  wantPrim: boolean,
): Promise<ClipboardWriteResult> {
  const has = whichMemo(env);
  const write = (selection: LinuxSelection) =>
    tryLinuxTools(env, selection, "wl-copy", has, (tool) => {
      const args =
        tool === "xclip"
          ? ["-selection", selection, "-t", "UTF8_STRING", "-i"]
          : selection === "primary"
            ? ["--primary", "--type", "text/plain;charset=utf-8"]
            : ["--type", "text/plain;charset=utf-8"];
      return runWithStdin(env.spawn, tool, args, buf);
    });
  const required = await write(wantClip ? "clipboard" : "primary");
  if (!required.ok) {
    return {
      ok: false,
      reason:
        required.tried.length === 0
          ? "install wl-clipboard (Wayland) or xclip (X11) to copy to the clipboard"
          : `${required.tried.join(" and ")} failed`,
    };
  }
  if (wantClip && wantPrim) {
    await write("primary");
  }
  return { ok: true, method: required.tool };
}

// OSC 52 ("manipulate selection data") is the only way a process can
// poke the *user's* clipboard when it lives on the other side of an
// SSH connection. Most modern terminals (iTerm2, kitty, WezTerm,
// Alacritty, foot, recent xterm) honor it; tmux requires an extra
// passthrough wrap and `set -g set-clipboard on` to forward it.
function writeOsc52(
  env: ClipboardEnv,
  text: string,
  target: ClipboardTarget,
): ClipboardWriteResult {
  const b64 = Buffer.from(text, "utf-8").toString("base64");
  if (b64.length > OSC52_MAX_BYTES) {
    return {
      ok: false,
      reason: `selection is too large for terminal clipboard escape (${b64.length} > ${OSC52_MAX_BYTES} bytes)`,
    };
  }
  // OSC 52 selection codes: "c" = CLIPBOARD, "p" = PRIMARY. Emit one per
  // requested buffer. BEL terminator is more widely accepted than ST.
  const codes = target === "both" ? "cp" : target === "primary" ? "p" : "c";
  let seq = `\x1b]52;${codes};${b64}\x07`;
  if (env.env.TMUX) {
    // tmux passthrough: wrap in DCS tmux; ... ST. Inner ESC bytes
    // must be doubled so tmux forwards the literal escape to the
    // outer terminal instead of consuming it as its own command.
    seq = `\x1bPtmux;${seq.replace(/\x1b/g, "\x1b\x1b")}\x1b\\`;
  }
  const writer = env.ttyWrite ?? defaultTtyWrite;
  if (writer(seq)) {
    return { ok: true, method: "osc52" };
  }
  return { ok: false, reason: NO_TTY_REASON };
}

function defaultTtyWrite(data: string): boolean {
  // Prefer stderr so we don't pollute stdout pipelines; fall back to
  // stdout. The terminal multiplexes both, so either works for OSC 52.
  const streams = [process.stderr, process.stdout] as const;
  for (const s of streams) {
    if (s && (s as NodeJS.WriteStream).isTTY) {
      try {
        (s as NodeJS.WriteStream).write(data);
        return true;
      } catch {
        // try next
      }
    }
  }
  return false;
}

async function readMacOS(env: ClipboardEnv): Promise<ClipboardReadResult> {
  // Image-first: write «class PNGf» to a tmp file, read it back. If
  // the clipboard has no PNG, osascript exits non-zero — fall through
  // to text. Caller code paths that rely on the file existing must
  // not run when this branch fails, so we delete on both success and
  // failure.
  const tmpPath = path.join(
    env.tmpdir(),
    `hydra-clipboard-${Date.now()}-${process.pid}.png`,
  );
  const script = [
    "set png_data to the clipboard as «class PNGf»",
    `set out_file to (open for access (POSIX file "${tmpPath}") with write permission)`,
    "write png_data to out_file",
    "close access out_file",
  ];
  const args: string[] = [];
  for (const line of script) {
    args.push("-e", line);
  }
  try {
    await run(env.spawn, "osascript", args);
    const img = await readFileAsAttachment(tmpPath, true);
    if (img.ok) {
      return img;
    }
    // File was empty / oversized — explicit oversized error wins so
    // the user sees the cap. Otherwise fall through to text.
    if (img.reason.startsWith("clipboard image is")) {
      return img;
    }
  } catch {
    await fs.unlink(tmpPath).catch(() => undefined);
  }
  // Text fallback via pbpaste.
  try {
    const buf = await runCapture(env.spawn, "pbpaste", []);
    if (buf.length === 0) {
      return { ok: false, reason: "clipboard is empty" };
    }
    return { ok: true, kind: "text", text: normalizeText(buf.toString("utf-8")) };
  } catch {
    return { ok: false, reason: "clipboard read failed" };
  }
}

// A system tool by absolute path, so a user PATH that omits System32 or the
// PowerShell directory (some Git Bash and MSYS setups) does not break copy
// and paste. Falls back to the bare name when SystemRoot is not set.
function windowsSystemTool(env: ClipboardEnv, ...rel: string[]): string {
  const root = env.env.SystemRoot ?? env.env.windir;
  if (!root) {
    return rel[rel.length - 1] as string;
  }
  return path.win32.join(root, "System32", ...rel);
}

const WIN_EXIT_IMAGE = 10;
const WIN_EXIT_EMPTY = 11;

// Image first (saved as PNG to a temp file), then text, in one PowerShell
// start-up: it costs far more than the work. -STA is required because the
// Clipboard class refuses to run on a multi-threaded apartment. Text goes
// out as UTF-8 without a BOM so the bytes decode the same way as the other
// platforms.
function windowsReadScript(tmpPath: string, textOnly: boolean): string {
  const quoted = tmpPath.replace(/'/g, "''");
  const image = textOnly
    ? ""
    : `$i=[System.Windows.Forms.Clipboard]::GetImage();` +
      `if($i){$i.Save('${quoted}',[System.Drawing.Imaging.ImageFormat]::Png);exit ${WIN_EXIT_IMAGE}};`;
  return (
    `Add-Type -AssemblyName System.Windows.Forms,System.Drawing;${image}` +
    `$t=[System.Windows.Forms.Clipboard]::GetText([System.Windows.Forms.TextDataFormat]::UnicodeText);` +
    `if([string]::IsNullOrEmpty($t)){exit ${WIN_EXIT_EMPTY}};` +
    `[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false);` +
    `[Console]::Out.Write($t)`
  );
}

async function readWindows(
  env: ClipboardEnv,
  textOnly: boolean,
): Promise<ClipboardReadResult> {
  const tmpPath = path.join(
    env.tmpdir(),
    `hydra-clipboard-${Date.now()}-${process.pid}.png`,
  );
  let result: { code: number; out: Buffer };
  try {
    result = await runCaptureResult(
      env.spawn,
      windowsSystemTool(env, "WindowsPowerShell", "v1.0", "powershell.exe"),
      [
        "-NoProfile",
        "-NonInteractive",
        "-STA",
        "-Command",
        windowsReadScript(tmpPath, textOnly),
      ],
    );
  } catch {
    return { ok: false, reason: "clipboard read failed" };
  }
  if (result.code === WIN_EXIT_IMAGE) {
    return readFileAsAttachment(tmpPath, true);
  }
  if (result.code === WIN_EXIT_EMPTY) {
    return {
      ok: false,
      reason: textOnly ? "selection is empty" : "clipboard is empty",
    };
  }
  if (result.code !== 0) {
    return { ok: false, reason: "clipboard read failed" };
  }
  return {
    ok: true,
    kind: "text",
    text: normalizeText(result.out.toString("utf-8")),
  };
}

const DOWNSCALE_MAX_EDGE = 2048;

// Best-effort resize of an oversized clipboard image via an external tool.
// Tries PNG first (keeps text crisp), then JPEG; null when nothing fits.
async function downscaleImage(
  env: ClipboardEnv,
  buf: Buffer,
  mimeType: string,
): Promise<{ mimeType: string; buf: Buffer } | null> {
  const edge = DOWNSCALE_MAX_EDGE;
  const ffScale = `scale=w=if(gt(iw\\,ih)\\,min(${edge}\\,iw)\\,-2):h=if(gt(iw\\,ih)\\,-2\\,min(${edge}\\,ih))`;
  const tools: Array<{ cmd: string; args: (i: string, o: string) => string[] }> = [
    { cmd: "magick", args: (i, o) => [i, "-resize", `${edge}x${edge}>`, o] },
    { cmd: "convert", args: (i, o) => [i, "-resize", `${edge}x${edge}>`, o] },
    { cmd: "ffmpeg", args: (i, o) => ["-v", "error", "-y", "-i", i, "-vf", ffScale, o] },
  ];
  let tool: (typeof tools)[number] | null = null;
  for (const t of tools) {
    if (await which(env, t.cmd)) {
      tool = t;
      break;
    }
  }
  if (!tool) {
    return null;
  }
  const inExt = mimeType === "image/jpeg" ? ".jpg" : mimeType === "image/gif" ? ".gif" : mimeType === "image/webp" ? ".webp" : ".png";
  const base = path.join(env.tmpdir(), `hydra-resize-${Date.now()}-${process.pid}`);
  const inPath = `${base}-in${inExt}`;
  const outputs: Array<{ ext: string; mime: string }> = [
    { ext: ".png", mime: "image/png" },
    { ext: ".jpg", mime: "image/jpeg" },
  ];
  try {
    await fs.writeFile(inPath, buf);
    for (const o of outputs) {
      const outPath = `${base}-out${o.ext}`;
      try {
        await run(env.spawn, tool.cmd, tool.args(inPath, outPath));
        const res = await fs.readFile(outPath);
        if (res.length > 0 && res.length <= MAX_ATTACHMENT_BYTES) {
          return { mimeType: o.mime, buf: res };
        }
      } catch {
        // try the next output format
      } finally {
        await fs.unlink(outPath).catch(() => undefined);
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    await fs.unlink(inPath).catch(() => undefined);
  }
}

async function readLinux(env: ClipboardEnv): Promise<ClipboardReadResult> {
  const read = await tryLinuxTools(env, "clipboard", "wl-paste", whichMemo(env), (tool) =>
    readLinuxWith(env, LINUX_PASTE_TOOLS[tool]),
  );
  if (read.ok) {
    return read.value;
  }
  return {
    ok: false,
    reason:
      read.tried.length === 0
        ? "install wl-clipboard (Wayland) or xclip (X11) to paste from the clipboard"
        : "clipboard read failed",
  };
}

// Throws when the text read fails, so tryLinuxTools can fall back to the
// next tool.
async function readLinuxWith(
  env: ClipboardEnv,
  tool: LinuxTool,
): Promise<ClipboardReadResult> {
  const targets = await listTargets(env, tool);
  const imageMime = pickImageTarget(targets);
  if (imageMime) {
    try {
      const buf = await runCapture(
        env.spawn,
        tool.cmd,
        tool.imageArgs(imageMime),
      );
      if (buf.length > 0) {
        let out = { mimeType: imageMime, buf };
        if (buf.length > MAX_ATTACHMENT_BYTES) {
          const scaled = await downscaleImage(env, buf, imageMime);
          if (!scaled) {
            return {
              ok: false,
              reason: `clipboard image is ${formatSize(buf.length)}, max ${formatSize(MAX_ATTACHMENT_BYTES)} (install ImageMagick or ffmpeg to auto-resize)`,
            };
          }
          out = scaled;
        }
        return {
          ok: true,
          kind: "image",
          attachment: {
            mimeType: out.mimeType,
            data: out.buf.toString("base64"),
            sizeBytes: out.buf.length,
          },
        };
      }
    } catch {
      // Listed but fetch failed — fall through to text.
    }
  }
  const buf = await runCapture(env.spawn, tool.cmd, tool.textArgs);
  if (buf.length === 0) {
    return { ok: false, reason: "clipboard is empty" };
  }
  return {
    ok: true,
    kind: "text",
    text: normalizeText(buf.toString("utf-8")),
  };
}

interface LinuxTool {
  cmd: string;
  listTargetsArgs: string[];
  imageArgs: (mime: string) => string[];
  textArgs: string[];
}

const LINUX_PASTE_TOOLS: Record<"wl-paste" | "xclip", LinuxTool> = {
  "wl-paste": {
    cmd: "wl-paste",
    listTargetsArgs: ["--list-types"],
    imageArgs: (mime) => ["-t", mime],
    // -n: drop trailing newline wl-paste adds by default. We further
    // normalize line endings below, but this avoids a spurious
    // empty trailing row from a single-line clipboard text.
    textArgs: ["-n"],
  },
  xclip: {
    cmd: "xclip",
    listTargetsArgs: ["-selection", "clipboard", "-t", "TARGETS", "-o"],
    imageArgs: (mime) => ["-selection", "clipboard", "-t", mime, "-o"],
    textArgs: ["-selection", "clipboard", "-o"],
  },
};

type LinuxSelection = "clipboard" | "primary";

type LinuxToolOutcome<T, W> =
  | { ok: true; tool: W | "xclip"; value: T }
  | { ok: false; tried: Array<W | "xclip"> };

// Run `attempt` with each usable tool for `selection` until one does not
// throw. wl-clipboard leads only when the compositor's data-control covers
// the selection, with xclip as its fallback. Otherwise wl-clipboard would
// map a focus-stealing surface, so it is used only when xclip is
// unavailable, never as a retry after xclip fails. An empty `tried` means
// no tool is installed. The probe runs before `which`, so a "no" costs no
// extra spawn.
async function tryLinuxTools<T, W extends "wl-copy" | "wl-paste">(
  env: ClipboardEnv,
  selection: LinuxSelection,
  wl: W,
  has: (cmd: string) => Promise<boolean>,
  attempt: (tool: W | "xclip") => Promise<T>,
): Promise<LinuxToolOutcome<T, W>> {
  const tried: Array<W | "xclip"> = [];
  const run = async (tool: W | "xclip"): Promise<LinuxToolOutcome<T, W> | null> => {
    tried.push(tool);
    try {
      return { ok: true, tool, value: await attempt(tool) };
    } catch {
      return null;
    }
  };
  if (env.env.WAYLAND_DISPLAY) {
    const probe = env.waylandDataControl ?? waylandDataControl;
    if ((await probe(env.env))[selection] && (await has(wl))) {
      const done = await run(wl);
      if (done) {
        return done;
      }
    }
  }
  if (env.env.DISPLAY && (await has("xclip"))) {
    const done = await run("xclip");
    if (done) {
      return done;
    }
  } else if (tried.length === 0 && env.env.WAYLAND_DISPLAY && (await has(wl))) {
    const done = await run(wl);
    if (done) {
      return done;
    }
  }
  return { ok: false, tried };
}

// `which` with answers remembered for one clipboard operation, so a tool
// ruled out for one selection is not looked up again for the next.
function whichMemo(env: ClipboardEnv): (cmd: string) => Promise<boolean> {
  const seen = new Map<string, Promise<boolean>>();
  return (cmd) => {
    let found = seen.get(cmd);
    if (!found) {
      found = which(env, cmd);
      seen.set(cmd, found);
    }
    return found;
  };
}

// Preference order matters: PNG is lossless and the format every agent
// definitely accepts, so we'd rather take it when the source offered
// multiple representations. JPEG/GIF/WEBP only come through when PNG
// isn't on offer.
const SUPPORTED_IMAGE_MIMES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
] as const;

function pickImageTarget(targets: string[]): string | null {
  const offered = new Set(targets.map((t) => t.toLowerCase()));
  for (const mime of SUPPORTED_IMAGE_MIMES) {
    if (offered.has(mime)) {
      return mime;
    }
  }
  return null;
}

async function listTargets(
  env: ClipboardEnv,
  tool: LinuxTool,
): Promise<string[]> {
  try {
    const buf = await runCapture(env.spawn, tool.cmd, tool.listTargetsArgs);
    return buf
      .toString("utf-8")
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  } catch {
    return [];
  }
}

// Match the bracketed-paste handler in screen.ts: collapse \r\n / \r
// to \n so a Windows-origin clipboard text doesn't insert literal
// carriage returns into the prompt buffer.
function normalizeText(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

async function which(env: ClipboardEnv, cmd: string): Promise<boolean> {
  try {
    await run(env.spawn, "which", [cmd]);
    return true;
  } catch {
    return false;
  }
}

async function readFileAsAttachment(
  p: string,
  unlinkAfter: boolean,
): Promise<ClipboardReadResult> {
  try {
    const buf = await fs.readFile(p);
    if (unlinkAfter) {
      await fs.unlink(p).catch(() => undefined);
    }
    if (buf.length === 0) {
      return { ok: false, reason: "no image on clipboard" };
    }
    if (buf.length > MAX_ATTACHMENT_BYTES) {
      return {
        ok: false,
        reason: `clipboard image is ${formatSize(buf.length)}, max ${formatSize(MAX_ATTACHMENT_BYTES)}`,
      };
    }
    const mimeType = mimeFromExtension(p) ?? "image/png";
    return {
      ok: true,
      kind: "image",
      attachment: {
        mimeType,
        data: buf.toString("base64"),
        sizeBytes: buf.length,
      },
    };
  } catch {
    return { ok: false, reason: "failed to read clipboard image" };
  }
}

// Spawn-and-await with stdout discarded. Used for fire-and-forget
// (osascript writing to temp file) and `which` probes.
function run(spawn: SpawnLike, cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args);
    proc.stdout?.on("data", () => undefined);
    proc.stderr?.on("data", () => undefined);
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${cmd} exited ${code}`));
      }
    });
  });
}

// Spawn-and-await with a payload piped to stdin. Used by the writers
// (pbcopy / wl-copy / xclip) — each reads the clipboard content from
// stdin and exits 0 on success.
//
// stdout/stderr are IGNORED rather than piped: xclip and wl-copy fork a
// daemon to keep serving the X/Wayland selection, and that child inherits
// the stdio pipes. If we pipe them, node's "close" event waits for the
// daemon to die (i.e. until the *next* copy displaces it), so the await
// hangs and serializes writes — making the PRIMARY mirror lag a full
// selection behind. With stdio ignored, the foreground process exits as
// soon as it has acquired the selection (~ms) and "close" fires promptly.
function runWithStdin(
  spawn: SpawnLike,
  cmd: string,
  args: string[],
  payload: Buffer,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ["pipe", "ignore", "ignore"] });
    proc.stdout?.on("data", () => undefined);
    proc.stderr?.on("data", () => undefined);
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${cmd} exited ${code}`));
      }
    });
    const stdin = proc.stdin;
    if (!stdin) {
      reject(new Error(`${cmd} has no stdin`));
      return;
    }
    stdin.on("error", reject);
    stdin.end(payload);
  });
}

// Spawn-and-await with stdout captured as a Buffer. Used for the
// Linux tools that emit image bytes to stdout. Resolves only after
// both the process close event AND the stdout end event have fired
// — without that, a fast-closing process can race ahead of the
// stdout drain and lose trailing bytes.
function runCaptureResult(
  spawn: SpawnLike,
  cmd: string,
  args: string[],
): Promise<{ code: number; out: Buffer }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args);
    const chunks: Buffer[] = [];
    let stdoutEnded = proc.stdout === null;
    let closedCode: number | null = null;
    let settled = false;

    const settle = () => {
      if (settled || !stdoutEnded || closedCode === null) {
        return;
      }
      settled = true;
      resolve({ code: closedCode, out: Buffer.concat(chunks) });
    };

    proc.stdout?.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    proc.stdout?.on("end", () => {
      stdoutEnded = true;
      settle();
    });
    proc.stderr?.on("data", () => undefined);
    proc.on("error", (err) => {
      if (settled) {
        return;
      }
      settled = true;
      reject(err);
    });
    proc.on("close", (code) => {
      closedCode = code ?? 0;
      settle();
    });
  });
}

// runCaptureResult, rejecting on a non-zero exit.
async function runCapture(
  spawn: SpawnLike,
  cmd: string,
  args: string[],
): Promise<Buffer> {
  const { code, out } = await runCaptureResult(spawn, cmd, args);
  if (code !== 0) {
    throw new Error(`${cmd} exited ${code}`);
  }
  return out;
}
