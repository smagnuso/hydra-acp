// Shared HTTP plumbing for the per-session MCP routes (stdin, recall,
// schedule). Each route resolves the bearer to a McpTokenRegistry entry,
// lazily builds one McpServer + StreamableHTTPServerTransport pair per
// token on the first request and reuses it for the session's lifetime so
// the agent's MCP state (initialize, list tools, in-flight long-polls)
// survives across requests. Cleanup runs via a disposer registered with
// the token registry: when the session ends, the transport + server
// close and the lazy-cache entry drops.
//
// `skipAuth: true` bypasses the daemon's bearer-token middleware because
// these tokens belong to a different trust domain — each is a per-session
// capability scoped to one McpServer.

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Session } from "../../core/session.js";
import { extractBearer } from "./bearer.js";
import { disposeBuiltPair, isStaleReinitialize } from "./helpers.js";
import type { McpTokenRegistry, TokenEntry } from "./token-registry.js";

interface BuiltPair {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
}

// Bound on how long to wait for a reservation's session to be completed.
// Covers the window where the token has been embedded in the agent's
// mcpServers but manager.create() hasn't returned yet. Agent spawn +
// initialize is well under a second in practice; 10s is conservative.
const SESSION_READY_TIMEOUT_MS = 10_000;

export async function awaitSession(
  entry: TokenEntry,
): Promise<Session | undefined> {
  if (entry.session !== undefined) {
    return entry.session;
  }
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), SESSION_READY_TIMEOUT_MS);
  });
  const resolved = await Promise.race([
    entry.sessionReady.catch(() => undefined),
    timeout,
  ]);
  if (timer !== undefined) {
    clearTimeout(timer);
  }
  return resolved;
}

export type SessionMcpBuilder =
  // The server needs the live Session at build time; the route waits for
  // it on every request and replies 503 when the reservation never
  // completes.
  | { kind: "session"; build: (session: Session) => McpServer }
  // The server resolves the Session per tool call via the getter, and the
  // route must NOT block on sessionReady: a resurrecting agent probes its
  // MCP servers before its Session can exist (Session construction needs
  // loadResult; loadResult is the session/load response), so a
  // request-time wait deadlocks every resurrect. The getter throws
  // "<label>: session not ready" instead.
  | { kind: "lazy"; build: (getSession: () => Promise<Session>) => McpServer };

export function registerSessionMcpRoute(
  app: FastifyInstance,
  tokenRegistry: McpTokenRegistry,
  spec: { path: string; label: string; builder: SessionMcpBuilder },
): void {
  // Per-registration lazy build cache. Lives for the lifetime of the
  // route registration (i.e. the daemon process). Tests get a fresh cache
  // per harness because they re-register.
  const builtPerToken = new Map<string, BuiltPair>();
  const building = new Map<string, Promise<BuiltPair>>();
  const disposerRegistered = new Set<string>();

  async function buildPair(
    token: string,
    makeServer: () => McpServer,
  ): Promise<BuiltPair> {
    const server = makeServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
    });
    await server.connect(transport);
    const pair: BuiltPair = { server, transport };
    builtPerToken.set(token, pair);
    if (!disposerRegistered.has(token)) {
      disposerRegistered.add(token);
      tokenRegistry.addDisposer(token, async () => {
        disposerRegistered.delete(token);
        const current = builtPerToken.get(token);
        builtPerToken.delete(token);
        if (current !== undefined) {
          await disposeBuiltPair(current);
        }
      });
    }
    return pair;
  }

  async function ensureTransport(
    token: string,
    makeServer: () => McpServer,
  ): Promise<StreamableHTTPServerTransport> {
    const existing = builtPerToken.get(token);
    if (existing !== undefined) {
      return existing.transport;
    }
    // Share one in-flight build so concurrent initializes can't leak a pair.
    let pending = building.get(token);
    if (pending === undefined) {
      pending = buildPair(token, makeServer).finally(() => {
        building.delete(token);
      });
      building.set(token, pending);
    }
    return (await pending).transport;
  }

  async function handle(
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    const token = extractBearer(req);
    if (token === undefined) {
      reply.code(401).send({ error: "missing bearer token" });
      return;
    }
    const entry = tokenRegistry.lookup(token);
    if (entry === undefined) {
      reply.code(404).send({ error: `unknown ${spec.label} token` });
      return;
    }
    const builder = spec.builder;
    let makeServer: () => McpServer;
    if (builder.kind === "session") {
      const session = await awaitSession(entry);
      if (session === undefined) {
        reply.code(503).send({ error: "session not ready" });
        return;
      }
      makeServer = () => builder.build(session);
    } else {
      const getSession = async (): Promise<Session> => {
        const session = await awaitSession(entry);
        if (session === undefined) {
          throw new Error(`${spec.label}: session not ready`);
        }
        return session;
      };
      makeServer = () => builder.build(getSession);
    }
    const stale = builtPerToken.get(token);
    if (stale !== undefined && isStaleReinitialize(req, stale)) {
      builtPerToken.delete(token);
      void disposeBuiltPair(stale);
    }
    const transport = await ensureTransport(token, makeServer);
    reply.hijack();
    await transport.handleRequest(req.raw, reply.raw, req.body);
  }

  const opts = { config: { skipAuth: true } };
  app.post(spec.path, opts, handle);
  app.get(spec.path, opts, handle);
  app.delete(spec.path, opts, handle);
}
