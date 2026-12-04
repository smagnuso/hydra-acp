// Detects which selections the Wayland compositor exposes through a
// data-control protocol (`ext_data_control_manager_v1` or the older
// `zwlr_data_control_manager_v1`). wl-copy / wl-paste use it to reach a
// selection without a window; without it they map a small surface to get
// keyboard focus, which flickers focus away from the terminal. So the
// clipboard code prefers wl-clipboard for a selection only when this says
// it is covered, and uses xclip (through XWayland) otherwise. PRIMARY is
// reported separately because zwlr only gained it in version 2.
//
// The check speaks just enough of the Wayland wire protocol to list the
// registry: wl_display.get_registry, then wl_display.sync, collecting
// wl_registry.global events until the sync callback fires. Any failure
// (no socket, refused, garbage, timeout) answers "none", which keeps the
// xclip-first behavior. Only a complete answer from the compositor is
// cached (per socket path); a timeout or connection error is retried on
// the next call.

import net from "node:net";
import os from "node:os";
import path from "node:path";

export interface DataControlSupport {
  clipboard: boolean;
  primary: boolean;
}

export const NO_DATA_CONTROL: DataControlSupport = Object.freeze({
  clipboard: false,
  primary: false,
});

// The lowest version of each global that supports the PRIMARY selection.
const PRIMARY_SINCE: Record<string, number> = {
  ext_data_control_manager_v1: 1,
  zwlr_data_control_manager_v1: 2,
};

const DEFAULT_TIMEOUT_MS = 500;

// Object ids this probe allocates. wl_display is always 1.
const DISPLAY_ID = 1;
const REGISTRY_ID = 2;
const CALLBACK_ID = 3;

export function waylandSocketPath(env: NodeJS.ProcessEnv): string | null {
  const display = env.WAYLAND_DISPLAY;
  if (!display) {
    return null;
  }
  if (path.posix.isAbsolute(display)) {
    return display;
  }
  const runtimeDir = env.XDG_RUNTIME_DIR;
  if (!runtimeDir) {
    return null;
  }
  return path.posix.join(runtimeDir, display);
}

interface ProbeResult {
  support: DataControlSupport;
  definitive: boolean;
}

const cache = new Map<string, Promise<ProbeResult>>();

export async function waylandDataControl(
  env: NodeJS.ProcessEnv,
  opts: { timeoutMs?: number } = {},
): Promise<DataControlSupport> {
  const socketPath = waylandSocketPath(env);
  if (!socketPath) {
    return NO_DATA_CONTROL;
  }
  let pending = cache.get(socketPath);
  if (!pending) {
    const started = probe(socketPath, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    pending = started;
    cache.set(socketPath, started);
    void started.then((result) => {
      if (!result.definitive && cache.get(socketPath) === started) {
        cache.delete(socketPath);
      }
    });
  }
  return (await pending).support;
}

export function resetWaylandDataControlCache(): void {
  cache.clear();
}

function probe(socketPath: string, timeoutMs: number): Promise<ProbeResult> {
  return new Promise((resolve) => {
    let settled = false;
    const support = { clipboard: false, primary: false };
    let pending = Buffer.alloc(0);
    const sock = net.createConnection(socketPath);
    const finish = (result: DataControlSupport, definitive: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve({ support: result, definitive });
    };
    const timer = setTimeout(() => finish(NO_DATA_CONTROL, false), timeoutMs);
    timer.unref?.();

    sock.on("error", () => finish(NO_DATA_CONTROL, false));
    sock.on("close", () => finish(NO_DATA_CONTROL, false));
    sock.on("connect", () => {
      sock.write(
        Buffer.concat([
          request(DISPLAY_ID, 1, REGISTRY_ID), // wl_display.get_registry
          request(DISPLAY_ID, 0, CALLBACK_ID), // wl_display.sync
        ]),
      );
    });
    sock.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        if (pending.length < 8) {
          return;
        }
        const sender = readU32(pending, 0);
        const word = readU32(pending, 4);
        const size = word >>> 16;
        const opcode = word & 0xffff;
        if (size < 8) {
          finish(NO_DATA_CONTROL, false);
          return;
        }
        if (pending.length < size) {
          return;
        }
        const body = pending.subarray(8, size);
        pending = pending.subarray(size);
        if (sender === REGISTRY_ID && opcode === 0) {
          const global = parseGlobal(body);
          const primarySince = global ? PRIMARY_SINCE[global.iface] : undefined;
          if (global && primarySince !== undefined) {
            support.clipboard = true;
            if (global.version >= primarySince) {
              support.primary = true;
            }
          }
        } else if (sender === CALLBACK_ID && opcode === 0) {
          finish(support, true); // wl_callback.done: every global has been sent
          return;
        } else if (sender === DISPLAY_ID && opcode === 0) {
          finish(NO_DATA_CONTROL, true); // wl_display.error
          return;
        }
      }
    });
  });
}

const littleEndian = os.endianness() === "LE";

function readU32(buf: Buffer, offset: number): number {
  return littleEndian ? buf.readUInt32LE(offset) : buf.readUInt32BE(offset);
}

function writeU32(buf: Buffer, value: number, offset: number): void {
  if (littleEndian) {
    buf.writeUInt32LE(value >>> 0, offset);
  } else {
    buf.writeUInt32BE(value >>> 0, offset);
  }
}

// A request whose only argument is a new_id (both requests sent here).
function request(objectId: number, opcode: number, newId: number): Buffer {
  const buf = Buffer.alloc(12);
  writeU32(buf, objectId, 0);
  writeU32(buf, (12 << 16) | opcode, 4);
  writeU32(buf, newId, 8);
  return buf;
}

// wl_registry.global(name: uint, interface: string, version: uint). A
// Wayland string is a u32 length (including the NUL) followed by the
// bytes, padded to 4.
function parseGlobal(body: Buffer): { iface: string; version: number } | null {
  if (body.length < 8) {
    return null;
  }
  const len = readU32(body, 4);
  const versionAt = 8 + Math.ceil(len / 4) * 4;
  if (len === 0 || versionAt + 4 > body.length) {
    return null;
  }
  return {
    iface: body.subarray(8, 8 + len - 1).toString("utf-8"),
    version: readU32(body, versionAt),
  };
}
