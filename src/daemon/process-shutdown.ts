// The daemon process's exit sequence, shared by the detached entry
// (daemon-entry.ts) and `hydra daemon start --foreground`, which used to carry
// one copy each. Both reach it from a signal or, since Windows has no usable
// SIGTERM, from POST /v1/daemon/shutdown.

import type { HydraConfig } from "../core/config.js";
import { startDaemon, type DaemonHandle } from "./server.js";

const SHUTDOWN_HARD_TIMEOUT_MS = 10_000;

export interface ProcessShutdownDeps {
  exit: (code: number) => never;
  out: (text: string) => void;
  err: (text: string) => void;
  hardTimeoutMs?: number;
}

const realDeps: ProcessShutdownDeps = {
  exit: (code) => process.exit(code),
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
};

let shuttingDown = false;

// For tests: shutdownDaemonProcess keeps its in-progress flag at module scope,
// as a signal handler has no other place to put it.
export function resetProcessShutdownForTests(): void {
  shuttingDown = false;
}

export async function shutdownDaemonProcess(
  handle: Pick<DaemonHandle, "shutdown">,
  deps: ProcessShutdownDeps = realDeps,
): Promise<void> {
  // A second request while a graceful shutdown is in flight means the
  // operator gave up waiting: exit now so they can recover without SIGKILL.
  if (shuttingDown) {
    deps.err("Second signal received; exiting immediately.\n");
    deps.exit(1);
  }
  shuttingDown = true;
  deps.out("Shutting down...\n");
  // If a step hangs (an extension child ignoring SIGTERM, a lingering
  // WebSocket keeping app.close() pending) force-exit so a restart does not
  // strand the operator with a half-dead daemon.
  const limit = deps.hardTimeoutMs ?? SHUTDOWN_HARD_TIMEOUT_MS;
  const killer = setTimeout(() => {
    deps.err(`Graceful shutdown did not complete within ${limit}ms; forcing exit.\n`);
    deps.exit(1);
  }, limit);
  killer.unref();
  try {
    await handle.shutdown();
  } catch (err) {
    deps.err(`shutdown failed: ${err instanceof Error ? err.message : String(err)}\n`);
  }
  clearTimeout(killer);
  deps.exit(0);
}

// Become the long-lived daemon in this process, shared by the same two
// callers as the exit sequence above. Renames the process so `killall
// hydra-acp-daemon` finds the real daemon and `killall hydra-tui` leaves
// it alone, starts the server, announces the port, and wires the exit
// sequence to the signals. The API route and the signals reach the same
// stop; the handle exists only once startDaemon returns, so the route
// reaches it through the slot.
export async function becomeDaemonProcess(
  config: HydraConfig,
  serviceToken: string,
): Promise<void> {
  process.title = "hydra-acp-daemon";
  let handle: DaemonHandle | undefined;
  const stop = (): void => {
    if (handle) {
      void shutdownDaemonProcess(handle);
    }
  };
  handle = await startDaemon(config, serviceToken, { requestShutdown: stop });
  process.stdout.write(
    `hydra-acp daemon listening on ${config.daemon.host}:${config.daemon.port}\n`,
  );
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  // Ignore SIGHUP: the daemon must survive terminal closes. Terminal
  // emulators (e.g. iTerm2) send SIGHUP to all descendant processes when
  // a window closes, even across session boundaries; Node.js's default
  // SIGHUP action is to terminate, which would orphan every live agent.
  process.on("SIGHUP", () => undefined);
}
