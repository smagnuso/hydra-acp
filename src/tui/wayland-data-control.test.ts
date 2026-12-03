import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  hasWaylandDataControl,
  resetWaylandDataControlCache,
  waylandSocketPath,
} from "./wayland-data-control.js";

const le = os.endianness() === "LE";

function u32(value: number): Buffer {
  const b = Buffer.alloc(4);
  if (le) {
    b.writeUInt32LE(value >>> 0);
  } else {
    b.writeUInt32BE(value >>> 0);
  }
  return b;
}

function wlString(s: string): Buffer {
  const bytes = Buffer.from(`${s}\0`, "utf-8");
  const padded = Buffer.alloc(Math.ceil(bytes.length / 4) * 4);
  bytes.copy(padded);
  return Buffer.concat([u32(bytes.length), padded]);
}

function event(sender: number, opcode: number, body: Buffer): Buffer {
  return Buffer.concat([u32(sender), u32(((8 + body.length) << 16) | opcode), body]);
}

function registryGlobals(globals: string[]): Buffer {
  return Buffer.concat(
    globals.map((iface, i) =>
      event(2, 0, Buffer.concat([u32(i + 1), wlString(iface), u32(1)])),
    ),
  );
}

const callbackDone = event(3, 0, u32(1));

interface FakeCompositor {
  socketPath: string;
  dir: string;
  connections: () => number;
  requests: Buffer[];
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  resetWaylandDataControlCache();
  for (const c of cleanups.splice(0)) {
    await c();
  }
});

// A Unix-socket server that answers the probe's get_registry + sync with
// the given reply bytes, in one write or byte by byte.
async function fakeCompositor(
  reply: Buffer | null,
  opts: { byteByByte?: boolean } = {},
): Promise<FakeCompositor> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hydra-wl-probe-"));
  const socketPath = path.join(dir, "wayland-test");
  let connections = 0;
  const requests: Buffer[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    connections++;
    sockets.add(sock);
    sock.on("error", () => undefined);
    let got = Buffer.alloc(0);
    sock.on("data", async (chunk: Buffer) => {
      got = Buffer.concat([got, chunk]);
      if (got.length < 24 || reply === null) {
        return;
      }
      requests.push(got);
      if (opts.byteByByte) {
        for (const byte of reply) {
          sock.write(Buffer.from([byte]));
          await new Promise((r) => setImmediate(r));
        }
      } else {
        sock.write(reply);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  cleanups.push(async () => {
    for (const s of sockets) {
      s.destroy();
    }
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { socketPath, dir, connections: () => connections, requests };
}

function envFor(fake: FakeCompositor): NodeJS.ProcessEnv {
  return { WAYLAND_DISPLAY: "wayland-test", XDG_RUNTIME_DIR: fake.dir };
}

describe("waylandSocketPath", () => {
  it("joins a relative WAYLAND_DISPLAY onto XDG_RUNTIME_DIR", () => {
    expect(
      waylandSocketPath({ WAYLAND_DISPLAY: "wayland-1", XDG_RUNTIME_DIR: "/run/user/1000" }),
    ).toBe("/run/user/1000/wayland-1");
  });

  it("uses an absolute WAYLAND_DISPLAY as is", () => {
    expect(waylandSocketPath({ WAYLAND_DISPLAY: "/tmp/wl.sock" })).toBe("/tmp/wl.sock");
  });

  it("returns null without WAYLAND_DISPLAY or a runtime dir", () => {
    expect(waylandSocketPath({})).toBeNull();
    expect(waylandSocketPath({ WAYLAND_DISPLAY: "wayland-0" })).toBeNull();
  });
});

// The fake compositor listens on a filesystem Unix socket path, which
// Node on Windows treats as a named pipe name and refuses (EACCES).
describe.skipIf(process.platform === "win32")("hasWaylandDataControl", () => {
  it("is true when the compositor advertises ext_data_control_manager_v1", async () => {
    const fake = await fakeCompositor(
      Buffer.concat([
        registryGlobals(["wl_compositor", "ext_data_control_manager_v1", "wl_seat"]),
        callbackDone,
      ]),
    );
    await expect(hasWaylandDataControl(envFor(fake))).resolves.toBe(true);
  });

  it("is true for the wlroots zwlr_data_control_manager_v1", async () => {
    const fake = await fakeCompositor(
      Buffer.concat([registryGlobals(["zwlr_data_control_manager_v1"]), callbackDone]),
    );
    await expect(hasWaylandDataControl(envFor(fake))).resolves.toBe(true);
  });

  it("is false when no data-control global is advertised", async () => {
    const fake = await fakeCompositor(
      Buffer.concat([registryGlobals(["wl_compositor", "wl_seat", "wl_data_device_manager"]), callbackDone]),
    );
    await expect(hasWaylandDataControl(envFor(fake))).resolves.toBe(false);
  });

  it("sends wl_display.get_registry then wl_display.sync", async () => {
    const fake = await fakeCompositor(Buffer.concat([registryGlobals([]), callbackDone]));
    await hasWaylandDataControl(envFor(fake));
    expect(fake.requests[0]).toEqual(
      Buffer.concat([
        u32(1), u32((12 << 16) | 1), u32(2),
        u32(1), u32((12 << 16) | 0), u32(3),
      ]),
    );
  });

  it("parses events that arrive split across reads", async () => {
    const fake = await fakeCompositor(
      Buffer.concat([registryGlobals(["wl_shm", "ext_data_control_manager_v1"]), callbackDone]),
      { byteByByte: true },
    );
    await expect(hasWaylandDataControl(envFor(fake))).resolves.toBe(true);
  });

  it("is false on a wl_display.error", async () => {
    const fake = await fakeCompositor(
      event(1, 0, Buffer.concat([u32(1), u32(0), wlString("bad request")])),
    );
    await expect(hasWaylandDataControl(envFor(fake))).resolves.toBe(false);
  });

  it("is false when the compositor never answers", async () => {
    const fake = await fakeCompositor(null);
    await expect(hasWaylandDataControl(envFor(fake), { timeoutMs: 50 })).resolves.toBe(false);
  });

  it("is false when there is no socket", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hydra-wl-probe-"));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    await expect(
      hasWaylandDataControl({ WAYLAND_DISPLAY: "wayland-missing", XDG_RUNTIME_DIR: dir }),
    ).resolves.toBe(false);
  });

  it("asks the compositor once per socket", async () => {
    const fake = await fakeCompositor(
      Buffer.concat([registryGlobals(["ext_data_control_manager_v1"]), callbackDone]),
    );
    await hasWaylandDataControl(envFor(fake));
    await hasWaylandDataControl(envFor(fake));
    expect(fake.connections()).toBe(1);
  });
});
