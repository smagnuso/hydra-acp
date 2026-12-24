// HTTP route + MCP server factory for compaction-recall tools.
//
// The agent connects to /mcp/hydra-acp-recall with `Authorization:
// Bearer <token>` where the token was minted at session/new time (and
// re-minted on compaction swap) and embedded in the agent's
// `mcpServers` entry. Mirrors the stdin-server.ts pattern: lookup token
// in McpTokenRegistry → recover Session → lazily build McpServer +
// transport on first request → cache per token → tear down on session
// close via tokenRegistry.addDisposer.
//
// Tool set is gated: search / range / tool_calls
// register only when session.summarizedThroughEntry > 0. Sessions that
// have never been compacted see an empty tool list from this server —
// the route still answers initialize / list_tools cleanly so the agent
// doesn't error, it just gets nothing useful. Once compaction runs and
// the swap mints a fresh token, the next request hits cache-miss and
// the rebuild registers the tools.
//
// History scope: recall tools consume session.getRecallHistorySnapshot(),
// which returns every spilled history.jsonl.N archive (gunzipped
// transparently) concatenated with the live history.jsonl. So the agent
// can reach turns that were trimmed off the live working set long ago,
// as long as the archives haven't rolled off the tier ring. Entry
// indices in this view are ephemeral: stable within one MCP session,
// but a tier eviction between calls can shift them. Not a concern in
// practice — tier evictions require hundreds of MB of write pressure —
// but callers should not persist entry ids across sessions.
//
// Why a separate route from /mcp/hydra-acp-stdin: recall tools are
// available to every session (TUI, cat, future clients); stdin tools
// are only minted for hydra cat. Bundling them would either leak
// stdin-only tools (tail/head/read/grep/info/wait_for_more) into TUI
// sessions or leave recall unreachable for non-cat sessions. Keeping
// them separate lets each route apply its own minting policy.
//
// Bypass the daemon's bearer-token middleware via `skipAuth: true` —
// this route's token is per-session capability scoped to one McpServer,
// different trust domain than the daemon's service tokens.

import type { FastifyInstance } from "fastify";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Session } from "../../core/session.js";
import {
  RECALL_SEARCH_LIMIT_MAX,
  RECALL_TOOL_CALLS_LIMIT_MAX,
  recallRange,
  recallSearch,
  recallToolCalls,
  sessionSource,
} from "../../core/recall-ops.js";
import { mcpJsonResult } from "./helpers.js";
import { registerSessionMcpRoute } from "./session-route.js";
import type { McpTokenRegistry } from "./token-registry.js";

// getSession resolves to the Session at tool-call time. The route binds
// this lazily so initialize / tools/list responses don't wait on the
// reservation — only actual tool invocations do. This breaks the
// resurrect deadlock where the agent's session/load probes MCP servers
// before the Session object can exist (Session needs loadResult,
// loadResult requires session/load to return). See registerRecallMcpRoutes
// for the binding.
export function buildRecallMcpServer(
  getSession: () => Promise<Session>,
): McpServer {
  const server = new McpServer(
    { name: "hydra-acp-recall", version: "1.0.0" },
    {
      instructions:
        "Search and retrieve detail from this session's pre-compaction history. " +
        "After a compaction summary replaces earlier conversation in working memory, these tools let you page back specifics on demand. " +
        "Use `search` to find entries by keyword, `range` to pull a contiguous slice verbatim, and `tool_calls` to enumerate prior tool invocations. " +
        "These tools only return results once the session has been compacted at least once.",
    },
  );

  // Always register the three recall tools so the MCP server's
  // tools/list handler is wired (the SDK only attaches the handler
  // when at least one tool is registered, so an "empty if uncompacted"
  // build-time gate would make the server respond with "Method not
  // found" to list_tools — agents can't gracefully handle that).
  // Behavior is gated at CALL time: when summarizedThroughEntry === 0,
  // the tools return a short "no compacted history yet" result instead
  // of doing the work. After compaction, the swap path mints a fresh
  // token; the cache-miss rebuilds with the same shape, and the
  // gate-by-call now reports real results.
  {
    server.registerTool(
      "search",
      {
        description:
          "Search this session's prior conversation history (the part that was compacted out of your working memory) by keyword. Covers assistant and user messages, the arguments of every tool call including full shell commands, and what those calls printed. Returns matching entry ids with short snippets so you can decide which to pull in full via `range`. Use this when the compaction summary mentions something but you need the verbatim detail.",
        inputSchema: {
          query: z.string().min(1).describe("Case-insensitive substring to search for."),
          limit: z
            .number()
            .int()
            .min(1)
            .max(RECALL_SEARCH_LIMIT_MAX)
            .optional()
            .describe("Maximum number of matches to return (default 10, max 50)."),
          include_tool_calls: z
            .boolean()
            .optional()
            .describe("Whether to include tool_call entries in the search (default true)."),
        },
      },
      async ({ query, limit, include_tool_calls }) => {
        const session = await getSession();
        if (!session.summarizedThroughEntry || session.summarizedThroughEntry === 0) {
          return mcpJsonResult({
            matches: [],
            total_matched: 0,
            truncated: false,
            note: "This session has no compacted history. `search` retrieves detail from entries that were summarized out of the working conversation; nothing has been summarized yet.",
          });
        }
        return mcpJsonResult(
          await recallSearch(sessionSource(session), {
            query,
            ...(limit !== undefined ? { limit } : {}),
            ...(include_tool_calls !== undefined ? { includeToolCalls: include_tool_calls } : {}),
          }),
        );
      },
    );

    server.registerTool(
      "range",
      {
        description:
          "Pull a contiguous range of prior conversation entries verbatim from this session's pre-compaction history, including each tool call's arguments and what it printed. Use after `search` narrows in on what you need. Capped at 50 entries per call.",
        inputSchema: {
          from_entry: z
            .number()
            .int()
            .min(0)
            .describe("Zero-based index of the first entry to include (inclusive)."),
          to_entry: z
            .number()
            .int()
            .min(0)
            .describe("Zero-based index of the last entry to include (inclusive)."),
        },
      },
      async ({ from_entry, to_entry }) => {
        const session = await getSession();
        if (!session.summarizedThroughEntry || session.summarizedThroughEntry === 0) {
          return mcpJsonResult({
            text: "",
            entry_count: 0,
            truncated: false,
            note: "This session has no compacted history. `range` retrieves verbatim entries from the pre-compaction transcript; nothing has been compacted yet.",
          });
        }
        const result = await recallRange(sessionSource(session), from_entry, to_entry);
        return {
          content: [{ type: "text" as const, text: result.text }],
          structuredContent: result,
        };
      },
    );

    server.registerTool(
      "tool_calls",
      {
        description:
          "Search this session's prior tool invocations by tool name, ACP kind, and/or file path. Returns when each tool was called, its arguments (including the full shell command), the result status, and what the call printed. Use this to recall which files were read/edited, what shell commands ran, and what they output.",
        inputSchema: {
          tool_name: z
            .string()
            .optional()
            .describe(
              "Case-insensitive substring of the tool name. Names vary by agent for the same tool (Bash, Terminal, bash), so prefer `kind` when you want every shell invocation.",
            ),
          kind: z
            .string()
            .optional()
            .describe(
              "ACP tool kind: execute (shell), read, edit, think, other. Agent-independent, unlike tool_name.",
            ),
          file_path: z.string().optional(),
          limit: z.number().int().min(1).max(RECALL_TOOL_CALLS_LIMIT_MAX).optional(),
          include_output: z
            .boolean()
            .optional()
            .describe(
              "Include what each call printed (default true). Set false when you only need the commands and not their results.",
            ),
        },
      },
      async (args) => {
        const session = await getSession();
        if (!session.summarizedThroughEntry || session.summarizedThroughEntry === 0) {
          return mcpJsonResult({
            calls: [],
            truncated: false,
            note: "This session has no compacted history. `tool_calls` retrieves tool invocations from the pre-compaction transcript; nothing has been compacted yet.",
          });
        }
        return mcpJsonResult(await recallToolCalls(sessionSource(session), args));
      },
    );
  }

  return server;
}

export function registerRecallMcpRoutes(
  app: FastifyInstance,
  tokenRegistry: McpTokenRegistry,
): void {
  registerSessionMcpRoute(app, tokenRegistry, {
    path: "/mcp/hydra-acp-recall",
    label: "recall",
    builder: { kind: "lazy", build: buildRecallMcpServer },
  });
}
