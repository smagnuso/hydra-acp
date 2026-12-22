import { resolveDirectorySessionDefaults } from "../core/directory-config.js";
import { expandHome } from "../core/config.js";
import type { ExtensionCommandRegistry } from "../core/extension-commands.js";
import {
  ScheduledSession,
  SchedulerHost,
  TargetGoneError,
} from "../core/schedule/scheduler.js";
import type { Schedule, ScheduleOwner } from "../core/schedule/types.js";
import type { Session } from "../core/session.js";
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
    const spec = "new" in schedule.target ? schedule.target.new : {};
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
      throw new TargetGoneError(`target session ${sessionId} no longer exists`);
    }
    return resurrectFromDisk(acp, fromDisk);
  };

  return {
    async openSession(schedule, runId): Promise<ScheduledSession> {
      const session =
        "sessionId" in schedule.target
          ? await resume(schedule.target.sessionId)
          : await create(schedule, runId);
      return {
        sessionId: session.sessionId,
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
