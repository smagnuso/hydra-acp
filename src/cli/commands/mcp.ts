import {
  McpServerConfig,
  loadGlobalConfig,
  setMcpServer,
  type HydraConfig,
} from "../../core/config.js";
import { RESERVED_MCP_PREFIX } from "../../core/mcp-config.js";

export const MCP_USAGE = `Usage:
  hydra-acp mcp add <name> <url> [--header K=V]... [--sse] [--agent <id>]
  hydra-acp mcp add <name> [--env K=V]... [--agent <id>] -- <command> [args...]
  hydra-acp mcp list [--agent <id>]
  hydra-acp mcp remove <name> [--agent <id>]
  hydra-acp agent mcp add|list|remove <id> ...   Same as --agent <id>

Servers are given to every agent Hydra starts, or with --agent to that agent
(and agents that extend it). \${VAR} expands from the daemon's environment.
A running session picks up a change after /hydra restart.
`;

export class McpUsageError extends Error {}

export interface McpArgs {
  positional: string[];
  // Everything after `--`, untouched.
  command: string[];
  headers: Record<string, string>;
  env: Record<string, string>;
  agentId?: string;
  sse: boolean;
  help: boolean;
}

export function parseMcpArgs(argv: string[]): McpArgs {
  const out: McpArgs = {
    positional: [],
    command: [],
    headers: {},
    env: {},
    sse: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--") {
      out.command = argv.slice(i + 1);
      break;
    }
    if (!token.startsWith("-")) {
      out.positional.push(token);
      continue;
    }
    if (token === "--help" || token === "-h") {
      out.help = true;
      continue;
    }
    if (token === "--sse") {
      out.sse = true;
      continue;
    }
    const eq = token.indexOf("=");
    const flag = eq === -1 ? token : token.slice(0, eq);
    if (flag !== "--header" && flag !== "--env" && flag !== "--agent") {
      throw new McpUsageError(`unknown flag ${flag}`);
    }
    const value = eq === -1 ? argv[++i] : token.slice(eq + 1);
    if (value === undefined || value === "") {
      throw new McpUsageError(`${flag} needs a value`);
    }
    if (flag === "--agent") {
      out.agentId = value;
      continue;
    }
    const split = value.indexOf("=");
    if (split < 1) {
      throw new McpUsageError(`${flag} takes K=V, got '${value}'`);
    }
    const target = flag === "--header" ? out.headers : out.env;
    target[value.slice(0, split)] = value.slice(split + 1);
  }
  return out;
}

function buildServer(args: McpArgs): McpServerConfig {
  const url = args.positional[2];
  const [command, ...rest] = args.command;
  if (args.positional.length > 3 || (url === undefined) === (command === undefined)) {
    throw new McpUsageError("give either a <url> or `-- <command> [args...]`");
  }
  if (url !== undefined) {
    if (!/^(https?:\/\/|\$\{)/.test(url)) {
      throw new McpUsageError(`'${url}' is not an http(s) URL (a command goes after --)`);
    }
    if (Object.keys(args.env).length > 0) {
      throw new McpUsageError("--env applies to a command; use --header with a URL");
    }
    return McpServerConfig.parse({
      ...(args.sse ? { type: "sse" } : {}),
      url,
      ...(Object.keys(args.headers).length > 0 ? { headers: args.headers } : {}),
    });
  }
  if (args.sse || Object.keys(args.headers).length > 0) {
    throw new McpUsageError("--header and --sse apply to a URL; use --env with a command");
  }
  return McpServerConfig.parse({
    command,
    ...(rest.length > 0 ? { args: rest } : {}),
    ...(Object.keys(args.env).length > 0 ? { env: args.env } : {}),
  });
}

// The agent and everything it extends, most specific first.
function configChain(config: HydraConfig, agentId: string): string[] {
  const chain = [agentId];
  let next = config.agents[agentId]?.extends;
  while (next !== undefined && !chain.includes(next)) {
    chain.push(next);
    next = config.agents[next]?.extends;
  }
  return chain;
}

function formatServer(name: string, server: McpServerConfig, scope: string): string {
  const target =
    server.url !== undefined ? server.url : [server.command, ...(server.args ?? [])].join(" ");
  // Keys only: a literal token may be sitting in the value.
  const keys = Object.keys((server.url !== undefined ? server.headers : server.env) ?? {});
  const extra =
    keys.length > 0
      ? `  (${server.url !== undefined ? "headers" : "env"}: ${keys.join(", ")})`
      : "";
  return `${name}  [${scope}]  ${target}${extra}\n`;
}

function listLines(config: HydraConfig, agentId: string | undefined): string[] {
  const ids =
    agentId === undefined
      ? Object.keys(config.agentOverrides).sort()
      : configChain(config, agentId).reverse();
  const rows = Object.entries(config.mcpServers).map(([name, server]) => ({
    name,
    server,
    scope: "all agents",
  }));
  for (const id of ids) {
    for (const [name, server] of Object.entries(config.agentOverrides[id]?.mcpServers ?? {})) {
      rows.push({ name, server, scope: id });
    }
  }
  // With --agent, show what that agent gets: a later entry replaces an earlier one.
  const shown =
    agentId === undefined ? rows : [...new Map(rows.map((r) => [r.name, r])).values()];
  return shown.map((r) => formatServer(r.name, r.server, r.scope));
}

async function runAdd(args: McpArgs): Promise<void> {
  const name = args.positional[1];
  if (name === undefined || !/^[A-Za-z0-9._-]+$/.test(name)) {
    throw new McpUsageError("add needs a <name> matching [A-Za-z0-9._-]+");
  }
  const server = buildServer(args);
  const config = await loadGlobalConfig();
  if (name.startsWith(RESERVED_MCP_PREFIX) || Object.hasOwn(config.extensions, name)) {
    throw new McpUsageError(`'${name}' is reserved by hydra or an extension`);
  }
  if (
    args.agentId !== undefined &&
    configChain(config, args.agentId).includes("pi-acp")
  ) {
    process.stderr.write(
      "Warning: pi-acp currently ignores MCP servers, so this agent will not see it.\n",
    );
  }
  const existed = await setMcpServer(name, server, args.agentId);
  const scope = args.agentId ?? "all agents";
  process.stdout.write(
    `${existed ? "Updated" : "Added"} MCP server ${name} for ${scope}. Running sessions pick it up after /hydra restart.\n`,
  );
}

async function runRemove(args: McpArgs): Promise<void> {
  const name = args.positional[1];
  if (name === undefined) {
    throw new McpUsageError("remove needs a <name>");
  }
  const scope = args.agentId ?? "all agents";
  if (!(await setMcpServer(name, undefined, args.agentId))) {
    process.stderr.write(`No MCP server ${name} for ${scope}. See \`hydra-acp mcp list\`.\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`Removed MCP server ${name} for ${scope}.\n`);
}

export async function runMcp(argv: string[]): Promise<void> {
  try {
    const args = parseMcpArgs(argv);
    const verb = args.positional[0] ?? "list";
    if (args.help) {
      process.stdout.write(MCP_USAGE);
      return;
    }
    if (verb === "add") {
      await runAdd(args);
      return;
    }
    if (verb === "remove" || verb === "rm") {
      await runRemove(args);
      return;
    }
    if (verb !== "list") {
      throw new McpUsageError(`unknown subcommand '${verb}'`);
    }
    // Global, not the directory overlay: the daemon never reads the overlay.
    const lines = listLines(await loadGlobalConfig(), args.agentId);
    process.stdout.write(lines.length > 0 ? lines.join("") : "No MCP servers configured.\n");
  } catch (err) {
    if (!(err instanceof McpUsageError)) {
      throw err;
    }
    process.stderr.write(`hydra-acp mcp: ${err.message}\n${MCP_USAGE}`);
    process.exitCode = 2;
  }
}

// `agent mcp <verb> <id> ...` is `mcp <verb> ... --agent <id>`.
export async function runAgentMcp(argv: string[]): Promise<void> {
  const [verb = "list", id, ...rest] = argv;
  if (id !== undefined && !id.startsWith("-")) {
    // Ahead of `rest`, which may hold a `--` that ends flag parsing.
    await runMcp([verb, "--agent", id, ...rest]);
    return;
  }
  const wantsHelp = argv.includes("--help") || argv.includes("-h");
  if (wantsHelp || (verb === "list" && argv.length <= 1)) {
    await runMcp(argv);
    return;
  }
  process.stderr.write(`hydra-acp agent mcp: ${verb} needs an agent <id>\n${MCP_USAGE}`);
  process.exitCode = 2;
}
