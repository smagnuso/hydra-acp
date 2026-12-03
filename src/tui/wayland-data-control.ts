// Detects whether the Wayland compositor offers a data-control protocol
// (`ext_data_control_manager_v1` or the older
// `zwlr_data_control_manager_v1`). wl-copy / wl-paste use it to reach the
// clipboard without a window; without it they map a small surface to get
// keyboard focus, which flickers focus away from the terminal. So the
// clipboard code prefers wl-clipboard only when this says yes, and falls
// back to xclip (through XWayland) otherwise.
//
// The check speaks just enough of the Wayland wire protocol to list the
// registry: wl_display.get_registry, then wl_display.sync, collecting
// wl_registry.global events until the sync callback fires. Any failure
// (no socket, refused, garbage, timeout) answers false, which keeps the
// xclip-first behavior. Results are cached per socket path.

import net from "node:net";
import os from "node:os";
import path from "node:path";

const DATA_CONTROL_GLOBALS = new Set([
  "ext_data_control_manager_v1",
  "zwlr_data_control_manager_v1",
]);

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

const cache = new Map<string, Promise<boolean>>();

export function hasWaylandDataControl(
  env: NodeJS.ProcessEnv,
  opts: { timeoutMs?: number } = {},
): Promise<boolean> {
  const socketPath = waylandSocketPath(env);
  if (!socketPath) {
    return Promise.resolve(false);
  }
  let pending = cache.get(socketPath);
  if (!pending) {
    pending = probe(socketPath, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    cache.set(socketPath, pending);
  }
  return pending;
}

// Test hook: forget cached answers.
export function resetWaylandDataControlCache(): void {
  cache.clear();
}

function probe(socketPath: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let found = false;
    let pending = Buffer.alloc(0);
    const sock = net.createConnection(socketPath);
    const finish = (result: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();

    sock.on("error", () => finish(false));
    sock.on("close", () => finish(found));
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
          finish(false);
          return;
        }
        if (pending.length < size) {
          return;
        }
        const body = pending.subarray(8, size);
        pending = pending.subarray(size);
        if (sender === REGISTRY_ID && opcode === 0) {
          const iface = globalInterface(body);
          if (iface !== null && DATA_CONTROL_GLOBALS.has(iface)) {
            found = true;
          }
        } else if (sender === CALLBACK_ID && opcode === 0) {
          finish(found); // wl_callback.done: every global has been sent
          return;
        } else if (sender === DISPLAY_ID && opcode === 0) {
          finish(false); // wl_display.error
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
function globalInterface(body: Buffer): string | null {
  if (body.length < 8) {
    return null;
  }
  const len = readU32(body, 4);
  if (len === 0 || 8 + len > body.length) {
    return null;
  }
  return body.subarray(8, 8 + len - 1).toString("utf-8");
}
