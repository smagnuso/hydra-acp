// Brings back the sessions that were live when the daemon last shut down.

import * as fsp from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { Session } from "../core/session.js";
import type { ResurrectParams, SessionManager } from "../core/session-manager.js";
import {
  takeWarmSessions,
  writeWarmSessions,
  type WarmSession,
} from "../core/warm-sessions.js";

// How long to wait for extensions and transformers to connect, so restored
// agents get their MCP tools and transformer chain.
const READY_TIMEOUT_MS = 15_000;
// Registrations follow the connection by a few messages.
const SETTLE_MS = 1_000;
// Shutdown is force-killed at 10s, so do not wait long on a slow agent.
const STOP_WAIT_MS = 3_000;

export interface WarmRestoreOptions {
  enabled: boolean;
  idleTimeoutMs: number;
  manager: Pick<SessionManager, "get" | "loadFromDisk" | "warmSnapshot">;
  resurrect: (params: ResurrectParams) => Promise<Session>;
  ready: () => boolean;
  logger?: { info(msg: string): void; warn(msg: string): void };
  readyTimeoutMs?: number;
  settleMs?: number;
}

export interface WarmRestore {
  done: Promise<void>;
  // Halts the restore and records what to bring back next boot. Call before
  // the sessions are closed.
  stop(): Promise<void>;
}

export function startWarmRestore(opts: WarmRestoreOptions): WarmRestore {
  const stopping = new AbortController();
  let pending: WarmSession[] = [];
  const expired = (s: WarmSession): boolean =>
    opts.idleTimeoutMs > 0 && Date.now() - s.lastActivityAt >= opts.idleTimeoutMs;

  const restore = async (entry: WarmSession): Promise<void> => {
    if (expired(entry) || opts.manager.get(entry.sessionId)) {
      return;
    }
    const params = await opts.manager.loadFromDisk(entry.sessionId);
    // Without an upstream session or its cwd, resurrect replays the history
    // into a fresh agent, which spends tokens nobody asked for.
    if (!params || params.upstreamSessionId === "") {
      return;
    }
    if (!(await fsp.stat(params.cwd).then((s) => s.isDirectory(), () => false))) {
      return;
    }
    await opts.resurrect({ ...params, lastActivityAt: entry.lastActivityAt });
    opts.logger?.info(`warm restore: resurrected ${entry.sessionId}`);
  };

  const run = async (): Promise<void> => {
    const taken = await takeWarmSessions();
    if (!opts.enabled) {
      return;
    }
    pending = taken.filter((s) => !expired(s));
    if (pending.length === 0) {
      return;
    }
    const deadline = Date.now() + (opts.readyTimeoutMs ?? READY_TIMEOUT_MS);
    while (!opts.ready() && Date.now() < deadline && !stopping.signal.aborted) {
      await sleep(100);
    }
    await sleep(opts.settleMs ?? SETTLE_MS, undefined, {
      signal: stopping.signal,
    }).catch(() => undefined);
    // One at a time, so a restart does not spawn every agent at once.
    while (pending.length > 0 && !stopping.signal.aborted) {
      const entry = pending[0]!;
      try {
        await restore(entry);
      } catch (err) {
        opts.logger?.warn(
          `warm restore: failed to resurrect ${entry.sessionId}: ${(err as Error).message}`,
        );
      }
      pending.shift();
    }
  };

  const done = run().catch((err: unknown) => {
    opts.logger?.warn(`warm restore failed: ${(err as Error).message}`);
  });

  return {
    done,
    async stop() {
      stopping.abort();
      const timer = new AbortController();
      await Promise.race([
        done,
        sleep(STOP_WAIT_MS, undefined, { signal: timer.signal }),
      ]);
      timer.abort();
      if (!opts.enabled) {
        return;
      }
      const warm = opts.manager.warmSnapshot();
      const live = new Set(warm.map((s) => s.sessionId));
      await writeWarmSessions([
        ...warm,
        ...pending.filter((s) => !live.has(s.sessionId)),
      ]);
    },
  };
}
