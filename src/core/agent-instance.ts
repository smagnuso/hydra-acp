import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { ndjsonStreamFromStdio } from "../acp/framing.js";
import { JsonRpcConnection } from "../acp/connection.js";
import { paths } from "./paths.js";
import { scrubInheritedEnv } from "./scrub-env.js";
import { resolveSpawnTarget } from "./windows-command.js";
import type { SpawnPlan } from "./registry.js";
import type { AuthMethod } from "../acp/types-capabilities.js";

export interface AgentInstanceOptions {
  agentId: string;
  cwd: string;
  plan: SpawnPlan;
  extraEnv?: Record<string, string>;
  // Bytes of trailing stderr buffered for diagnostic dumps on spawn
  // failure. Defaults to 4096 — just enough to surface a typical
  // auth complaint or ENOENT without unbounded growth.
  stderrTailBytes?: number;
  // Grace period (ms) between SIGTERM and SIGKILL in kill(). Exposed
  // mainly so tests can shorten the default 2s wait.
  killEscalationMs?: number;
  // Pino-style logger for diagnostic output. The daemon's stderr is
  // wired to /dev/null (spawnDaemonDetached), so raw process.stderr
  // writes are invisible — route stderr lines and unexpected exits
  // through here to land in daemon.log.
  logger?: AgentLogger;
}

export interface AgentLogger {
  info: (msg: string) => void;
  warn: (msg: string) => void;
}

const DEFAULT_STDERR_TAIL_BYTES = 4096;

export class AgentInstance {
  readonly agentId: string;
  // Version this process was spawned from — used by the registry-fetch
  // prune sweep to skip install dirs belonging to a live agent.
  readonly version: string;
  // Identity this agent's install dir is keyed on. Differs from agentId
  // only for agents derived via config.agents `extends` that share their
  // base's install; the prune sweep matches on this, not on agentId.
  readonly installId: string;
  readonly cwd: string;
  readonly connection: JsonRpcConnection;
  // Child agent's advertised authMethods from its initialize response.
  // Populated by the caller that drives the initialize exchange (see
  // session-manager) once the result arrives; left undefined if the
  // child omitted the field. Mutable by design — AgentInstance.spawn
  // returns before initialize runs, so the field is filled in after
  // construction rather than via the constructor signature.
  authMethods?: AuthMethod[];
  // Whether this agent process advertised the pre-standard `_session/
  // steering` extension via `_meta.steering.supported` on its initialize
  // response. Same fill-in-after-construction rationale as authMethods.
  steeringSupported?: boolean;
  private child: ChildProcess;
  // Diagnostic: pid of the child process. Undefined until the OS assigns
  // one, which happens synchronously at spawn time in practice.
  get pid(): number | undefined {
    return this.child.pid;
  }
  private exited = false;
  private killed = false;
  private stderrTail = "";
  private stderrTailBytes: number;
  private killEscalationMs: number;
  private logger?: AgentLogger;
  private fileLog?: fs.WriteStream;
  private exitHandlers: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];

  private constructor(opts: AgentInstanceOptions, child: ChildProcess) {
    this.agentId = opts.agentId;
    this.version = opts.plan.version;
    this.installId = opts.plan.installId ?? opts.agentId;
    this.cwd = opts.cwd;
    this.child = child;
    this.stderrTailBytes = opts.stderrTailBytes ?? DEFAULT_STDERR_TAIL_BYTES;
    this.killEscalationMs = opts.killEscalationMs ?? DEFAULT_KILL_ESCALATION_MS;
    this.logger = opts.logger;
    this.fileLog = openAgentLog(opts.agentId);
    this.writeLog(
      `--- spawn pid=${child.pid} version=${opts.plan.version} cwd=${opts.cwd} cmd=${opts.plan.command} args=${JSON.stringify(opts.plan.args)} time=${new Date().toISOString()} ---\n`,
    );

    if (!child.stdout || !child.stdin) {
      throw new Error("agent subprocess missing stdio");
    }
    const stream = ndjsonStreamFromStdio(child.stdout, child.stdin);
    this.connection = new JsonRpcConnection(stream);

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-this.stderrTailBytes);
      this.writeLog(chunk);
      // The daemon's stderr is redirected to /dev/null, so route agent
      // stderr through the pino logger instead — otherwise debugging an
      // agent that's misbehaving is impossible.
      if (this.logger) {
        for (const line of chunk.split(/\r?\n/)) {
          if (line.length > 0) {
            this.logger.info(`[${opts.agentId}] ${line}`);
          }
        }
      } else {
        process.stderr.write(`[${opts.agentId}] ${chunk}`);
      }
    });

    // Without this listener, a spawn-level failure (cwd ENOENT,
    // executable not on PATH, etc.) is emitted as an unhandled
    // EventEmitter 'error' and crashes the daemon. Funnel it through
    // the connection so the pending request rejects with context.
    child.on("error", (err) => {
      const msg = this.formatFailure(err.message);
      this.writeLog(
        `--- spawn error: ${err.message} time=${new Date().toISOString()} ---\n`,
      );
      // A child that never started may never emit "exit", which is what closes the log.
      if (child.pid === undefined) {
        // Nothing to reap, so kill() must not wait for an exit.
        this.exited = true;
        this.fileLog?.end();
        this.fileLog = undefined;
      }
      this.connection.fail(new Error(msg));
    });

    child.on("exit", (code, signal) => {
      this.exited = true;
      this.writeLog(
        `--- exit code=${code} signal=${signal} ${this.killed ? "(after kill) " : ""}time=${new Date().toISOString()} ---\n`,
      );
      this.fileLog?.end();
      this.fileLog = undefined;
      if (this.killed) {
        // Intentional shutdown (session close, idle timeout, agent
        // switch). Logged at info so the close path leaves a trail.
        this.logger?.info(
          `agent ${opts.agentId} pid=${child.pid} exited after kill code=${code} signal=${signal}`,
        );
      } else {
        const reason = `agent ${opts.agentId} exited before responding (code=${code} signal=${signal})`;
        this.connection.fail(new Error(this.formatFailure(reason)));
        this.logger?.warn(
          `agent ${opts.agentId} pid=${child.pid} exited unexpectedly code=${code} signal=${signal}`,
        );
      }
      for (const handler of this.exitHandlers) {
        handler(code, signal);
      }
    });
  }

  private writeLog(line: string): void {
    if (!this.fileLog) {
      return;
    }
    try {
      this.fileLog.write(line);
    } catch {
      void 0;
    }
  }

  private formatFailure(reason: string): string {
    const tail = this.stderrTail.trim();
    return tail ? `${reason}\nstderr: ${tail}` : reason;
  }

  // Trailing stderr captured from the agent process, trimmed (empty when
  // it printed nothing). The exit handler attaches this to its failure
  // reason, but a lost stdout pipe rejects an in-flight initialize with a
  // bare "connection closed" before that fires — so callers expose this
  // to enrich such errors with what the agent actually said on the way out.
  stderrTailText(): string {
    return this.stderrTail.trim();
  }

  static spawn(opts: AgentInstanceOptions): AgentInstance {
    // Inherited env is scrubbed of pane-scoped variables (see
    // scrub-env.ts); the plan's own env and extraEnv are layered on top
    // and are never scrubbed, so an explicit setting always wins.
    const env = {
      ...scrubInheritedEnv(),
      ...opts.plan.env,
      ...(opts.extraEnv ?? {}),
    };
    // On Windows the plan's command is routinely an npm bin shim with no
    // extension (`node_modules/.bin/<agent>`), which is a POSIX sh script
    // there; the launchable sibling is `<agent>.cmd`, and a .cmd needs a
    // shell. Identity on every other platform.
    const target = resolveSpawnTarget(opts.plan.command, opts.plan.args);
    const child = spawn(target.command, target.args, {
      cwd: opts.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: target.shell,
      windowsHide: true,
      // setsid the agent into its own session/process group. The daemon
      // already runs in its own setsid'd session, but macOS terminals
      // (iTerm2, Terminal.app) sometimes still reach inherited child
      // processes when the user closes a window — putting the agent
      // one more session-boundary away keeps it alive across terminal
      // restarts. The daemon still owns the pipes, so this.kill()
      // continues to terminate it cleanly on idle/close.
      //
      // Not on Windows: there `detached` means DETACHED_PROCESS, and Windows
      // ignores CREATE_NO_WINDOW when that is set, so windowsHide above did
      // nothing and a .cmd agent shim opened a visible console window for
      // cmd.exe, which needs one because the daemon has none.
      detached: process.platform !== "win32",
    });
    // detached:true alone makes Node's event loop wait for the child. We
    // own the lifecycle explicitly via kill() and the connection's stdio,
    // so unref the handle: a stuck or leaked agent must not pin the
    // daemon (or a test runner) alive past its own exit.
    child.unref();
    return new AgentInstance(opts, child);
  }

  onExit(handler: (code: number | null, signal: NodeJS.Signals | null) => void): void {
    this.exitHandlers.push(handler);
  }

  isAlive(): boolean {
    return !this.exited;
  }

  async kill(signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
    if (this.exited) {
      return;
    }
    this.killed = true;
    this.writeLog(
      `--- kill requested signal=${signal} time=${new Date().toISOString()} ---\n`,
    );
    this.logger?.info(
      `agent ${this.agentId} pid=${this.child.pid} kill requested signal=${signal}`,
    );
    await this.connection.close().catch(() => undefined);
    this.signalProcessGroup(signal);
    // Escalate to SIGKILL if the agent ignores the graceful signal. Without
    // this, agents that don't handle SIGTERM (codex-acp is the known
    // offender) linger after the daemon stops tracking them and get
    // reparented to systemd --user — a per-sync leak that accumulates
    // forever.
    await this.waitForExit(this.killEscalationMs);
    if (this.exited) {
      return;
    }
    this.writeLog(
      `--- kill escalating signal=SIGKILL time=${new Date().toISOString()} ---\n`,
    );
    this.logger?.warn(
      `agent ${this.agentId} pid=${this.child.pid} did not exit after ${signal}; sending SIGKILL`,
    );
    this.signalProcessGroup("SIGKILL");
    // NOT the escalation budget. That number answers "how long do we
    // wait for an agent that may be handling the signal gracefully",
    // which is a question about the agent's cooperation. SIGKILL cannot
    // be caught or ignored, so there is nothing left to be patient with:
    // this wait is just reaping, and the only way `exit` fails to arrive
    // is an uninterruptible-sleep or zombie case that no timeout fixes.
    //
    // Sharing the escalation number made `await kill()` resolve with the
    // process still alive whenever the OS reap lost a race with a 100ms
    // timer — which is a lie to every caller that treats a resolved
    // kill() as "it's dead", and showed up as a flaky test under
    // full-suite CPU contention.
    await this.waitForExit(REAP_AFTER_SIGKILL_MS);
    if (!this.exited) {
      // Bounded rather than infinite so one stuck process cannot hang a
      // daemon shutdown, but say so: at this point the process is
      // unkillable by any normal means and that is worth knowing.
      this.logger?.warn(
        `agent ${this.agentId} pid=${this.child.pid} still has not exited ` +
          `${REAP_AFTER_SIGKILL_MS}ms after SIGKILL; giving up on the reap`,
      );
    }
  }

  // Spawned with detached:true, so the child is the leader of its own
  // process group. Signal the group (negative pid) so any helper
  // processes the agent forked off die with it; fall back to a direct
  // pid kill if the group send fails (e.g. group already empty).
  private signalProcessGroup(signal: NodeJS.Signals): void {
    const pid = this.child.pid;
    if (pid === undefined) {
      return;
    }
    // Windows has no process groups, so a negative pid means nothing and
    // child.kill() is a bare TerminateProcess on the direct child only.
    // That direct child is frequently a cmd.exe shim (see spawn above),
    // which would leave the actual agent running and reparented. taskkill
    // /T is the only tree-wide teardown available without a native
    // Job Object binding; it is always a hard kill, so the SIGTERM ->
    // SIGKILL escalation collapses into one step here.
    if (process.platform === "win32") {
      try {
        spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
      } catch {
        try {
          this.child.kill();
        } catch {
          void 0;
        }
      }
      return;
    }
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        this.child.kill(signal);
      } catch {
        void 0;
      }
    }
  }

  private waitForExit(timeoutMs: number): Promise<void> {
    if (this.exited) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.child.off("exit", onExit);
        resolve();
      }, timeoutMs);
      const onExit = (): void => {
        clearTimeout(timer);
        resolve();
      };
      this.child.once("exit", onExit);
    });
  }
}

const DEFAULT_KILL_ESCALATION_MS = 2_000;
// How long to wait for the OS to reap a SIGKILLed child. Generous on
// purpose: this is not patience with the agent (SIGKILL is not
// negotiable), it is only absorbing scheduler delay, so it should never
// be the reason kill() reports a live process as dead.
const REAP_AFTER_SIGKILL_MS = 5_000;

function openAgentLog(agentId: string): fs.WriteStream | undefined {
  try {
    const logPath = paths.agentLogFile(agentId);
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const stream = fs.createWriteStream(logPath, { flags: "a" });
    stream.on("error", () => undefined);
    return stream;
  } catch {
    return undefined;
  }
}
