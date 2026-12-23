import type { HydraConfig, McpServerConfig } from "./config.js";
import { mergeInheritedAgentValues, type AgentChainRef } from "./registry.js";

export interface McpConfigView {
  mcpServers: HydraConfig["mcpServers"];
  agentOverrides: HydraConfig["agentOverrides"];
  reservedNames?: readonly string[];
}

export const RESERVED_MCP_PREFIX = "hydra-acp-";

type Pair = { name: string; value: string };

export type AcpMcpServer =
  | { type: "http" | "sse"; name: string; url: string; headers: Pair[] }
  | { name: string; command: string; args: string[]; env: Pair[] };

// The configured servers for one agent: the top-level list, then each
// agentOverrides entry along the extends chain, base first. Later wins by name.
export function configuredMcpServers(
  config: McpConfigView,
  agent: AgentChainRef,
): Record<string, McpServerConfig> {
  const perAgent: Record<string, Record<string, McpServerConfig>> = {};
  for (const [id, override] of Object.entries(config.agentOverrides)) {
    if (override.mcpServers) {
      perAgent[id] = override.mcpServers;
    }
  }
  return {
    ...config.mcpServers,
    ...mergeInheritedAgentValues(perAgent, agent)?.value,
  };
}

function toAcpServer(
  name: string,
  server: McpServerConfig,
  env: NodeJS.ProcessEnv,
): { server: AcpMcpServer } | { missing: string[] } {
  const missing = new Set<string>();
  const expand = (value: string): string =>
    value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, key: string) => {
      const found = env[key];
      if (found === undefined) {
        missing.add(key);
        return "";
      }
      return found;
    });
  const pairs = (map: Record<string, string> | undefined): Pair[] =>
    Object.entries(map ?? {}).map(([key, value]) => ({ name: key, value: expand(value) }));

  const out: AcpMcpServer =
    server.url !== undefined
      ? {
          type: server.type === "sse" ? "sse" : "http",
          name,
          url: expand(server.url),
          headers: pairs(server.headers),
        }
      : {
          name,
          command: server.command!,
          args: (server.args ?? []).map(expand),
          env: pairs(server.env),
        };
  return missing.size > 0 ? { missing: [...missing] } : { server: out };
}

export function resolveMcpServers(opts: {
  config: McpConfigView;
  agent: AgentChainRef;
  env: NodeJS.ProcessEnv;
  // agentCapabilities.mcpCapabilities from initialize.
  capabilities?: unknown;
  // Client-sent and daemon-minted servers, which win over config entries.
  taken?: readonly unknown[];
}): { servers: AcpMcpServer[]; warnings: string[] } {
  const takenNames = new Set(
    (opts.taken ?? []).map((s) => (s as { name?: unknown } | null)?.name),
  );
  const reserved = new Set(opts.config.reservedNames ?? []);
  const caps = (opts.capabilities ?? {}) as { http?: boolean; sse?: boolean };
  const servers: AcpMcpServer[] = [];
  const warnings: string[] = [];
  for (const [name, entry] of Object.entries(configuredMcpServers(opts.config, opts.agent))) {
    if (name.startsWith(RESERVED_MCP_PREFIX) || reserved.has(name)) {
      warnings.push(`skipping "${name}": the name is reserved by hydra or an extension`);
      continue;
    }
    if (takenNames.has(name)) {
      continue;
    }
    const result = toAcpServer(name, entry, opts.env);
    if ("missing" in result) {
      warnings.push(`skipping "${name}": unset environment variable ${result.missing.join(", ")}`);
      continue;
    }
    const { server } = result;
    if ("type" in server && caps[server.type] !== true) {
      warnings.push(`skipping "${name}": the agent does not advertise ${server.type} MCP support`);
      continue;
    }
    servers.push(server);
  }
  return { servers, warnings };
}
