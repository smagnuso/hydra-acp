import { resolveDirectorySessionDefaults } from "../core/directory-config.js";
import { expandHome } from "../core/config.js";
import type { ExtensionCommandRegistry } from "../core/extension-commands.js";
import {
  ScheduledSession,
  SchedulerHost,
  TargetGoneError,
} from "../core/schedule/scheduler.js";
import {
  reusableSession,
  type Schedule,
  type ScheduleOwner,
} from "../core/schedule/types.js";
import { stripHydraSessionPrefix, type Session } from "../core/session.js";
import {
  AcpWsDeps,
  broadcastSessionStarting,
  resurrectFromDisk,
} from "./acp-ws.js";
import {
  buildMintMcpServersForSwap,
  mintExtensionMcpDescriptors,
} from "./extension-mcp-mint.js";
import type { ProcessConnections } from "./process-connections.js";

interface ProcessLookup {
  get(name: string): { enabled: boolean } | undefined;
}

export interface ScheduleHostDeps {
  acp: AcpWsDeps;
  extensions: ProcessLookup;
  transformers: ProcessLookup;
  extensionCommands: ExtensionCommandRegistry;
  connections: ProcessConnections;
  // Read per firing so a config reload is picked up.
  defaults: () => { agentId: string; cwd: string };
}

export function createScheduleHost(deps: ScheduleHostDeps): SchedulerHost {
  const { acp } = deps;

  const create = async (schedule: Schedule, runId: string): Promise<Session> => {
    const spec = schedule.target.new;
    const defaults = deps.defaults();
    const cwd = expandHome(spec.cwd ?? defaults.cwd);
    const directory = await resolveDirectorySessionDefaults(cwd);
    const mcp = mintExtensionMcpDescriptors(acp);
    const mintForSwap = buildMintMcpServersForSwap({
      baselineMcpServers: undefined,
      stdinEnabled: false,
      deps: acp,
    });
    let session: Session;
    try {
      session = await acp.manager.create({
        cwd,
        agentId: spec.agentId ?? directory.agentId ?? defaults.agentId,
        mcpServers: mcp?.descriptors,
        title: schedule.title,
        scheduledBy: { scheduleId: schedule.id, runId },
        ...(spec.model !== undefined ? { model: spec.model } : {}),
        ...(spec.config !== undefined ? { configDefaults: spec.config } : {}),
        ...(schedule.ancillary ? { interactive: false } : {}),
        transformChain:
          acp.transformers?.resolveChain(acp.manager.defaultTransformers) ?? [],
        ...(mintForSwap ? { mintMcpServersForSwap: mintForSwap } : {}),
      });
    } catch (err) {
      mcp?.abandon(err instanceof Error ? err : undefined);
      throw err;
    }
    mcp?.bindToSession(session);
    broadcastSessionStarting(session.sessionId, acp);
    return session;
  };

  const resume = async (sessionId: string): Promise<Session> => {
    const live = acp.manager.get(sessionId);
    if (live) {
      return live;
    }
    const fromDisk = await acp.manager.loadFromDisk(sessionId);
    if (!fromDisk) {
      throw new TargetGoneError(`target session ${stripHydraSessionPrefix(sessionId)} no longer exists`);
    }
    return resurrectFromDisk(acp, fromDisk);
  };

  // The session to continue. Undefined means start one.
  const previous = async (schedule: Schedule): Promise<Session | undefined> => {
    const sessionId = reusableSession(schedule);
    if (sessionId === undefined) {
      return undefined;
    }
    try {
      return await resume(sessionId);
    } catch (err) {
      if (err instanceof TargetGoneError && !schedule.sessions!.at(-1)!.adopted) {
        return undefined;
      }
      throw err;
    }
  };

  return {
    async describeSession(sessionId) {
      const found = acp.manager.get(sessionId) ?? (await acp.manager.loadFromDisk(sessionId));
      if (!found) {
        return undefined;
      }
      return {
        agentId: found.agentId,
        cwd: found.cwd,
        ...(found.currentModel !== undefined ? { model: found.currentModel } : {}),
      };
    },

    async openSession(schedule, runId): Promise<ScheduledSession> {
      // Read first, since the target may be edited while the session starts.
      const spec = structuredClone(schedule.target.new);
      const kept = await previous(schedule);
      const session = kept ?? (await create(schedule, runId));
      // Values as written where the target gave them, so they compare equal later.
      const created = kept
        ? undefined
        : {
            agentId: session.agentId,
            cwd: session.cwd,
            ...(session.currentModel !== undefined ? { model: session.currentModel } : {}),
            ...spec,
          };
      return {
        sessionId: session.sessionId,
        ...(created ? { created } : {}),
        run: (prompt, opts) => session.runScheduledPrompt(prompt, opts),
      };
    },

    ownerState(schedule) {
      const owner = schedule.owner;
      if (owner.kind !== "extension" && owner.kind !== "transformer") {
        return "ready";
      }
      const processes =
        owner.kind === "extension" ? deps.extensions : deps.transformers;
      if (!processes.get(owner.name)?.enabled) {
        return "gone";
      }
      if (!deps.connections.isConnected(owner.name)) {
        return "waiting";
      }
      return awaitsOwnCommand(schedule.prompt, owner) &&
        !deps.extensionCommands.has(owner.name)
        ? "waiting"
        : "ready";
    },

    notifyOwner(owner, change) {
      if (owner.kind === "extension" || owner.kind === "transformer") {
        deps.connections.notify(
          owner.name,
          "hydra-acp/schedule/run_changed",
          change,
        );
      }
    },
  };
}

// Whether the prompt is a command the owner has to have registered first.
function awaitsOwnCommand(prompt: string, owner: ScheduleOwner): boolean {
  if (owner.kind !== "extension" && owner.kind !== "transformer") {
    return false;
  }
  const match = /^\/hydra\s+(\S+)/.exec(prompt);
  if (!match) {
    return false;
  }
  const name = match[1]!;
  return [name, `hydra-acp-${name}`, `hydra-${name}`].includes(owner.name);
}
