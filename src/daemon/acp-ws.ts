import { ownEntries } from "../core/side-context.js";
import type { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import { nanoid } from "nanoid";
import { JsonRpcConnection } from "../acp/connection.js";
import type { ProcessConnections } from "./process-connections.js";
import { collapseUsage } from "../core/usage-collapse.js";
import { wsToMessageStream } from "../acp/ws-stream.js";
import {
  SessionManager,
  enrichAuthRequired,
  type ResurrectParams,
} from "../core/session-manager.js";
import { resolveModelId } from "../core/model-resolve.js";
import { HYDRA_SESSION_PREFIX, Session, type AttachedClient } from "../core/session.js";
import {
  AmendPromptParams,
  CancelPromptParams,
  InitializeParams,
  SessionAttachParams,
  SessionCancelParams,
  SessionDetachParams,
  SessionListParams,
  SessionNewParams,
  SessionPresenceParams,
  SessionPromptParams,
  SteeringParams,
  UpdatePromptParams,
  extractHydraMeta,
  HYDRA_META_KEY,
  mergeMeta,
  withFrameSeq,
  withRecordedAt,
  sessionListEntryToWire,
  buildHydraSessionMeta,
  type WarmSessionMetaExtras,
  type SessionListEntry,
  type SessionResumeHints,
  type InitializeResult,
  type SessionListResult,
  JsonRpcErrorCodes,
  ACP_PROTOCOL_VERSION,
  AGENT_INSTALL_PROGRESS_METHOD,
  type AgentInstallProgressParams,
} from "../acp/types.js";
import {
  listAgents,
  lookupInheritedAgentValue,
  type AgentInstallProgress,
  type Registry,
} from "../core/registry.js";
import { resolveDirectorySessionDefaults } from "../core/directory-config.js";
import {
  tokenFromUpgradeRequest,
  type TokenValidator,
  type ProcessTokenRegistry,
  type ProcessIdentity,
} from "./auth.js";
import {
  AWAIT_CHILD_DEFAULT_TIMEOUT_MS,
  AWAIT_CHILD_MAX_TIMEOUT_MS,
  REPLAY_DRIP_MAX_GAP_MS,
  REPLAY_FLUSH_EVERY,
} from "./constants.js";
import type { TransformerManager, TransformerRef } from "../core/transformer-manager.js";
import type {
  ExtensionCommandRegistry,
  ExtensionCommandSpec,
} from "../core/extension-commands.js";
import type {
  ExtensionMcpRegistry,
  ExtensionMcpToolSpec,
} from "../core/extension-mcp.js";
import { HYDRA_CAT_CLIENT_NAME, HYDRA_VERSION } from "../core/hydra-version.js";
import { randomBytes } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import type { McpTokenRegistry } from "./mcp/token-registry.js";
import { mintExtensionMcpDescriptors, buildMintMcpServersForSwap } from "./extension-mcp-mint.js";
import { normalizeSentBy } from "./sent-by.js";
import { PhaseTimer } from "../core/phase-timer.js";
import {
  MAX_MESSAGE_DEPTH,
  registerBlockingEdge,
  wouldDeadlock,
} from "./message-guard.js";
import {
  wrapStreamForForwarding,
  type ForeignSessionRegistry,
} from "./acp-forward.js";

interface ClientState {
  clientId: string;
  processIdentity: ProcessIdentity | undefined;
  // clientInfo from the connection's initialize call. Threaded into
  // manager.create on session/new so the originating process is
  // persisted with the session (used by list-view filters).
  clientInfo?: { name: string; version?: string };
  // clientCapabilities.elicitation.form advertised on initialize.
  elicitationForm?: boolean;
  attached: Map<
    string,
    {
      sessionId: string;
      clientId: string;
      // When true, this attachment was made with SessionAttachParams.readonly.
      // Mutating JSON-RPC methods (session/prompt, session/cancel, etc.)
      // sent for this sessionId from this connection are rejected with
      // PermissionDenied (-32011).
      readonly: boolean;
    }
  >;
}

export interface AcpWsDeps {
  validator: TokenValidator;
  manager: SessionManager;
  defaultAgent: string;
  // When provided, used to resolve per-process identity (name, kind) from
  // the connection token. Enables kind-based method gating and version
  // reporting back to extension/transformer managers.
  processRegistry?: ProcessTokenRegistry;
  // Offer every session the daemon's schedule tools.
  scheduleMcp?: boolean;
  // Tracks extension and transformer connections for daemon notifications.
  processConnections?: ProcessConnections;
  // Callbacks for version reporting after a process calls initialize with
  // clientInfo.version. Called at most once per connection.
  onExtensionVersion?: (name: string, version: string) => void;
  onTransformerVersion?: (name: string, version: string) => void;
  // TransformerManager for registering transformer connections after
  // hydra-acp/transformer/initialize completes.
  transformers?: TransformerManager;
  // Daemon-wide registry of process-name → registered command list.
  // The hydra-acp/commands/register handler binds the connection here so
  // Session.handleSlashCommand can later route "/hydra <name> <verb>"
  // calls back to the originating extension/transformer.
  extensionCommands?: ExtensionCommandRegistry;
  // Shared per-session MCP bearer-token registry. Used by stdin streaming
  // (`hydra cat --stream`, when `_meta.hydra-acp.mcpStdin: true`) and the
  // extension MCP plug-point.
  mcpTokenRegistry?: McpTokenRegistry;
  // Daemon-wide registry of extension-contributed MCP servers. The
  // hydra-acp/mcp_tools/register handler binds the registration here so
  // /mcp/<extension-name> resolves to the right connection.
  extensionMcp?: ExtensionMcpRegistry;
  // Control surface for the extension-MCP HTTP routes. Currently
  // exposes notifyToolListChanged, called by the
  // hydra-acp/mcp_tools/refresh_session handler so an extension can
  // force one session's agent to re-list tools without disturbing
  // any other session and without dropping the transport.
  extensionMcpControls?: {
    notifyToolListChanged(sessionId: string, extName: string): Promise<void>;
  };
  // Lazy getter for the daemon's externally-reachable origin (scheme +
  // host + port). Lazy because the bound port isn't known until after
  // `app.listen` returns, which happens after this registration runs.
  getDaemonOrigin?: () => string;
  // Agent registry, exposed over ACP via `hydra-acp/agents/list` so a
  // protocol-only client can enumerate selectable agents without the
  // REST `GET /v1/agents` endpoint.
  registry?: Registry;
  // When provided, session/{attach,detach,prompt,cancel} addressed at
  // a federated ("name:localId") session id are diverted to this
  // registry instead of the local handlers below — see acp-forward.ts.
  foreignSessions?: ForeignSessionRegistry;
}

// JSON-RPC error helper: synthesizes an Error with the `code` (and
// optional `data`) properties the connection layer reads off the
// thrown value when serializing the error frame.
function rpcError(
  code: number,
  message: string,
  data?: unknown,
): Error & { code: number; data?: unknown } {
  const err = new Error(message) as Error & { code: number; data?: unknown };
  err.code = code;
  if (data !== undefined) {
    err.data = data;
  }
  return err;
}

// Resolve a live Session by id, or throw SessionNotFound. Used by the
// many JSON-RPC handlers whose first step is "look up the session,
// reject if it isn't live" — does NOT consult disk, so handlers that
// want to resurrect a cold session must still call manager.get/
// loadFromDisk themselves.
// Approximate the serialized JSON length of a session-broadcast entry
// without paying for a full JSON.stringify on the hot path. Walks the
// well-known payload-bearing string fields on an ACP session_update
// (content text/data, toolCall raw input/output, embedded content
// blocks) and adds a fixed envelope overhead. Errs on the high side
// so the byte cap stays effective; MAX_ENTRIES backstops exotic shapes.
function estimateBroadcastSize(entry: unknown): number {
  const ENVELOPE = 512;
  if (!entry || typeof entry !== "object") {
    return ENVELOPE;
  }
  const e = entry as { params?: { update?: Record<string, unknown> } };
  const upd = e.params?.update;
  if (!upd) {
    return ENVELOPE;
  }
  let n = ENVELOPE;
  const content = upd.content as unknown;
  if (typeof content === "string") {
    n += content.length;
  } else if (content && typeof content === "object") {
    const c = content as { text?: unknown; data?: unknown };
    if (typeof c.text === "string") {
      n += c.text.length;
    }
    if (typeof c.data === "string") {
      n += c.data.length;
    }
  }
  const tc = upd.toolCall as
    | {
        rawInput?: unknown;
        rawOutput?: unknown;
        content?: unknown;
      }
    | undefined;
  if (tc) {
    if (typeof tc.rawInput === "string") {
      n += tc.rawInput.length;
    } else if (tc.rawInput && typeof tc.rawInput === "object") {
      n += 256;
    }
    if (typeof tc.rawOutput === "string") {
      n += tc.rawOutput.length;
    } else if (tc.rawOutput && typeof tc.rawOutput === "object") {
      n += 256;
    }
    if (Array.isArray(tc.content)) {
      for (const block of tc.content) {
        if (!block || typeof block !== "object") {
          continue;
        }
        const b = block as { text?: unknown; content?: unknown };
        if (typeof b.text === "string") {
          n += b.text.length;
        }
        if (b.content && typeof b.content === "object") {
          const inner = b.content as { text?: unknown };
          if (typeof inner.text === "string") {
            n += inner.text.length;
          }
        }
      }
    }
  }
  return n;
}

function requireLiveSession(
  manager: { get(sessionId: string): Session | undefined },
  sessionId: string,
  message?: string,
): Session {
  const session = manager.get(sessionId);
  if (!session) {
    throw rpcError(
      JsonRpcErrorCodes.SessionNotFound,
      message ?? `session ${sessionId} not found`,
    );
  }
  return session;
}

// Shared "cold session resurrection" sequence: mint extension MCP
// descriptors (if any), call manager.resurrect with mcpServers wired
// in, abandon the mint on failure, bind it to the session on success,
// then wire default transformers. Callers pass any per-site resurrect
// extras (e.g. onInstallProgress) merged into resurrectParams.
export async function resurrectFromDisk(
  deps: AcpWsDeps,
  resurrectParams: ResurrectParams,
): Promise<Session> {
  const extMcpMint = mintExtensionMcpDescriptors(deps);
  // Mint a fresh recall MCP token + descriptor ONLY for sessions that
  // have already been compacted (summarizedThroughEntry > 0). For
  // never-compacted sessions, recall_* would always return "no
  // compacted history yet" so injecting their tool descriptions into
  // the agent's tool registry is pure context tax (~600 tokens/turn).
  // The compaction swap callback (buildMintMcpServersForSwap) will mint
  // recall unconditionally on the first compaction, so once a session
  // crosses the watermark its agent gains the tools live.
  //
  // Reserve before manager.resurrect so the agent's first probe of the
  // recall route (which can fire mid-load when the upstream eagerly
  // initializes MCP servers) finds a valid token even before the
  // Session object is bound to it. Same pattern as session/new — see
  // the stdin/recall reserve→complete dance in the create handler above.
  let recallToken: string | undefined;
  let recallReservation:
    | { complete: (s: Session) => void; abandon: (e?: Error) => void }
    | undefined;
  let recallDescriptor: unknown | undefined;
  const alreadyCompacted =
    typeof resurrectParams.summarizedThroughEntry === "number" &&
    resurrectParams.summarizedThroughEntry > 0;
  if (
    alreadyCompacted &&
    deps.mcpTokenRegistry !== undefined &&
    deps.getDaemonOrigin !== undefined
  ) {
    recallToken = randomBytes(32).toString("hex");
    recallReservation = deps.mcpTokenRegistry.reserve(recallToken);
    recallDescriptor = {
      name: "hydra-acp-recall",
      type: "http",
      url: `${deps.getDaemonOrigin()}/mcp/hydra-acp-recall`,
      headers: [{ name: "Authorization", value: `Bearer ${recallToken}` }],
    };
  }
  const baselineMcpServers: unknown[] = [
    ...(extMcpMint?.descriptors ?? []),
    ...(recallDescriptor !== undefined ? [recallDescriptor] : []),
  ];
  // The swap callback re-mints whatever this resurrect minted, in the
  // same shapes, so a post-compaction-swap agent gets a fresh recall
  // token whose route-cache miss re-evaluates the
  // summarizedThroughEntry gate.
  const mintForSwap = buildMintMcpServersForSwap({
    baselineMcpServers: undefined,
    stdinEnabled: false,
    deps,
  });
  let session: Session;
  try {
    session = await deps.manager.resurrect({
      ...resurrectParams,
      mcpServers: baselineMcpServers,
      ...(mintForSwap ? { mintMcpServersForSwap: mintForSwap } : {}),
    });
  } catch (err) {
    if (extMcpMint !== undefined) {
      extMcpMint.abandon(err instanceof Error ? err : undefined);
    }
    if (recallReservation !== undefined) {
      recallReservation.abandon(err instanceof Error ? err : undefined);
    }
    throw err;
  }
  if (extMcpMint !== undefined) {
    extMcpMint.bindToSession(session);
  }
  if (
    recallToken !== undefined &&
    recallReservation !== undefined &&
    deps.mcpTokenRegistry !== undefined
  ) {
    const token = recallToken;
    const registry = deps.mcpTokenRegistry;
    recallReservation.complete(session);
    session.onClose(() => {
      void registry.unbind(token);
    });
  }
  wireDefaultTransformers(session, deps);
  broadcastSessionStarting(session.sessionId, deps);
  return session;
}

export function registerAcpWsEndpoint(
  app: FastifyInstance,
  deps: AcpWsDeps,
): void {
  app.get("/acp", { websocket: true }, async (socket: WebSocket, request) => {
    const token = tokenFromUpgradeRequest({
      headers: request.headers as NodeJS.Dict<string | string[]>,
      url: request.url,
    });
    if (!token || !(await deps.validator.validate(token))) {
      socket.close(4401, "Unauthorized");
      return;
    }

    const processIdentity = deps.processRegistry?.resolve(token);
    const clientId = `hydra_client_${nanoid(12)}`;

    const rawStream = wsToMessageStream(socket);
    // `targetBox.connection` is filled in immediately below — the
    // wrapper needs to hand the JsonRpcConnection back to the registry
    // as the relay target for a foreign session's future traffic, but
    // that connection doesn't exist until it's built from this very
    // stream. Safe because message delivery is async; nothing can flow
    // through the wrapper before the assignment on the next line runs.
    const targetBox: { connection?: JsonRpcConnection } = {};
    const stream = deps.foreignSessions
      ? wrapStreamForForwarding(rawStream, deps.foreignSessions, targetBox, clientId)
      : rawStream;
    const connection = new JsonRpcConnection(stream);
    targetBox.connection = connection;
    if (processIdentity && processIdentity.kind !== "script") {
      deps.processConnections?.add(processIdentity.name, connection);
    }
    const state: ClientState = {
      clientId,
      processIdentity,
      attached: new Map(),
    };

    // session/attach accepts a prefix-stripped id (what pickers and
    // hydra:// links show) but keys the attachment by the canonical one,
    // so every later call must be addressed the same way or it misses.
    connection.setParamsRewriter((params) => {
      if (params === null || typeof params !== "object") {
        return params;
      }
      const sessionId = (params as { sessionId?: unknown }).sessionId;
      if (typeof sessionId !== "string" || state.attached.has(sessionId)) {
        return params;
      }
      const canonical = HYDRA_SESSION_PREFIX + sessionId;
      if (!state.attached.has(canonical)) {
        return params;
      }
      return { ...params, sessionId: canonical };
    });

    connection.onClose(() => {
      for (const att of state.attached.values()) {
        const session = deps.manager.get(att.sessionId);
        // Viewer attachments have no Session in manager.sessions — the
        // get() returns undefined and detach is a no-op. Only live and
        // resurrected sessions actually need the detach call.
        session?.detach(att.clientId);
      }
      state.attached.clear();
      deps.foreignSessions?.detachClient(clientId);
      // NB: we deliberately do NOT reap on raw WS close. `cat` always
      // closes its socket on exit but only sends session/detach when not
      // --detach (cat.ts), so reaping here would tear down --detach
      // sessions too. Reaping lives in the session/detach handler, which
      // only non-detach cat reaches — matching cat's documented
      // "closed pipe takes the session with it; --detach keeps it."
    });

    // Refuse mutating JSON-RPC methods on a read-only attachment.
    // Caller passes the sessionId from the request params; the
    // per-attachment readonly bit (set during session/attach) decides.
    // No-op for connections that haven't attached to that session, or
    // attached non-readonly — existing checks downstream handle those.
    const denyIfReadonly = (sessionId: string, method: string): void => {
      const att = state.attached.get(sessionId);
      if (att?.readonly) {
        throw rpcError(
          JsonRpcErrorCodes.PermissionDenied,
          `${method} not permitted on a read-only attachment`,
        );
      }
    };

    connection.onRequest("initialize", async (raw) => {
      const params = InitializeParams.parse(raw ?? {});
      // Capture clientInfo so a later session/new on this connection can
      // tag the session with its originating process. Hydra-internal CLI
      // commands (and clients like hydra-acp-cat) set clientInfo.name on
      // initialize; the picker / `sessions list` use it to hide
      // ancillary sessions by default.
      if (params.clientInfo?.name) {
        state.clientInfo = {
          name: params.clientInfo.name,
          ...(params.clientInfo.version !== undefined
            ? { version: params.clientInfo.version }
            : {}),
        };
      }
      const elicitation = params.clientCapabilities?.elicitation as
        | { form?: unknown }
        | null
        | undefined;
      state.elicitationForm =
        elicitation !== null &&
        typeof elicitation === "object" &&
        elicitation.form !== undefined &&
        elicitation.form !== null;
      // If the connecting process reported a version and the daemon knows its
      // identity, push the version back to the appropriate manager.
      const version = params.clientInfo?.version;
      if (version && processIdentity) {
        if (processIdentity.kind === "extension") {
          deps.onExtensionVersion?.(processIdentity.name, version);
        } else {
          deps.onTransformerVersion?.(processIdentity.name, version);
        }
      }
      return buildInitializeResult();
    });

    // Extensions and transformers register slash-command verbs they handle
    // via this method. Once registered, "/hydra <process-name> <verb>"
    // typed in any session routes to this connection as a
    // hydra-acp/commands/invoke request. Registrations drop on
    // disconnect — Session sees the entry vanish from the registry.
    // Re-calling overwrites the prior registration for this name.
    if (processIdentity && deps.extensionCommands) {
      const registry = deps.extensionCommands;
      connection.onRequest("hydra-acp/commands/register", async (raw) => {
        const params = (raw ?? {}) as { commands?: unknown };
        const commands = Array.isArray(params.commands)
          ? (params.commands
              .map((c): ExtensionCommandSpec | undefined => {
                if (!c || typeof c !== "object") {
                  return undefined;
                }
                const obj = c as {
                  verb?: unknown;
                  argsHint?: unknown;
                  description?: unknown;
                };
                // An empty `verb` is allowed: it lets an extension opt
                // into bare `/hydra <name>` invocation (no following
                // word). The session-side dispatcher validates against
                // the registered set, so the empty verb only routes
                // when the extension actually advertised it.
                if (typeof obj.verb !== "string") {
                  return undefined;
                }
                const spec: ExtensionCommandSpec = { verb: obj.verb };
                if (typeof obj.argsHint === "string") {
                  spec.argsHint = obj.argsHint;
                }
                if (typeof obj.description === "string") {
                  spec.description = obj.description;
                }
                return spec;
              })
              .filter((s): s is ExtensionCommandSpec => s !== undefined))
          : [];
        registry.register(processIdentity.name, connection, commands);
        return { ok: true, registered: commands.length };
      });
      connection.onClose(() => {
        registry.clear(processIdentity.name);
      });
    }

    // Extensions and transformers register MCP tools they handle via this
    // method. Once registered, /mcp/<process-name> routes inbound MCP
    // requests back to this connection as hydra-acp/mcp_tools/invoke.
    // Registrations drop on disconnect — the route's onChange listener
    // evicts any cached transports built against the old spec. Re-calling
    // overwrites the prior tools/instructions for this name.
    if (processIdentity && deps.extensionMcp) {
      const mcpRegistry = deps.extensionMcp;
      connection.onRequest("hydra-acp/mcp_tools/register", async (raw) => {
        const params = (raw ?? {}) as {
          instructions?: unknown;
          tools?: unknown;
        };
        const instructions =
          typeof params.instructions === "string"
            ? params.instructions
            : undefined;
        const tools = Array.isArray(params.tools)
          ? (params.tools
              .map((t): ExtensionMcpToolSpec | undefined => {
                if (!t || typeof t !== "object") {
                  return undefined;
                }
                const obj = t as {
                  name?: unknown;
                  description?: unknown;
                  inputSchema?: unknown;
                  outputSchema?: unknown;
                };
                if (typeof obj.name !== "string" || obj.name.length === 0) {
                  return undefined;
                }
                if (typeof obj.description !== "string") {
                  return undefined;
                }
                if (
                  obj.inputSchema === null ||
                  typeof obj.inputSchema !== "object"
                ) {
                  return undefined;
                }
                const spec: ExtensionMcpToolSpec = {
                  name: obj.name,
                  description: obj.description,
                  inputSchema: obj.inputSchema as object,
                };
                if (
                  obj.outputSchema !== null &&
                  typeof obj.outputSchema === "object"
                ) {
                  spec.outputSchema = obj.outputSchema as object;
                }
                return spec;
              })
              .filter((s): s is ExtensionMcpToolSpec => s !== undefined))
          : [];
        if (tools.length === 0) {
          throw new Error("register_mcp_tools requires at least one tool");
        }
        mcpRegistry.register(
          processIdentity.name,
          connection,
          instructions,
          tools,
        );
        return { ok: true, registered: tools.length };
      });

      // Per-extension, per-session key-value state. Extensions call
      // these to persist small pieces of state (activation flags,
      // policy decisions, spend carryover, etc.) alongside a session's
      // meta.json. Namespaced by processIdentity.name — extensions can
      // only read/write their own bucket, never another extension's.
      // The daemon core has no way to resolve a caller-supplied
      // "extName" from these handlers; the identity comes from the
      // connection itself, so cross-extension access is a physical
      // impossibility, not a policy.
      const requireSessionId = (raw: unknown): string => {
        const params = (raw ?? {}) as { sessionId?: unknown };
        if (typeof params.sessionId !== "string" || params.sessionId.length === 0) {
          throw rpcError(
            JsonRpcErrorCodes.InvalidParams,
            "sessionId is required",
          );
        }
        return params.sessionId;
      };
      connection.onRequest(
        "hydra-acp/session/extension_state/get",
        async (raw) => {
          const sessionId = requireSessionId(raw);
          const params = (raw ?? {}) as { key?: unknown };
          if (typeof params.key !== "string" || params.key.length === 0) {
            throw rpcError(JsonRpcErrorCodes.InvalidParams, "key is required");
          }
          if (!deps.manager) {
            throw rpcError(JsonRpcErrorCodes.InternalError, "manager not wired");
          }
          const value = await deps.manager.getExtensionStateKey(
            sessionId,
            processIdentity.name,
            params.key,
          );
          return { value: value ?? null };
        },
      );
      connection.onRequest(
        "hydra-acp/session/extension_state/list",
        async (raw) => {
          const sessionId = requireSessionId(raw);
          if (!deps.manager) {
            throw rpcError(JsonRpcErrorCodes.InternalError, "manager not wired");
          }
          const state = await deps.manager.getExtensionState(
            sessionId,
            processIdentity.name,
          );
          return { state };
        },
      );
      connection.onRequest(
        "hydra-acp/session/extension_state/set",
        async (raw) => {
          const sessionId = requireSessionId(raw);
          const params = (raw ?? {}) as { key?: unknown; value?: unknown };
          if (typeof params.key !== "string" || params.key.length === 0) {
            throw rpcError(JsonRpcErrorCodes.InvalidParams, "key is required");
          }
          if (params.value === undefined) {
            throw rpcError(
              JsonRpcErrorCodes.InvalidParams,
              "value is required (use extension_state/delete to remove)",
            );
          }
          if (!deps.manager) {
            throw rpcError(JsonRpcErrorCodes.InternalError, "manager not wired");
          }
          try {
            await deps.manager.setExtensionStateKey(
              sessionId,
              processIdentity.name,
              params.key,
              params.value,
            );
          } catch (err) {
            // Surface the size-cap message as a spec-shape error so
            // the caller sees the actual cap in bytes and can trim.
            throw rpcError(
              JsonRpcErrorCodes.InvalidParams,
              (err as Error).message,
            );
          }
          return { ok: true };
        },
      );
      connection.onRequest(
        "hydra-acp/session/extension_state/delete",
        async (raw) => {
          const sessionId = requireSessionId(raw);
          const params = (raw ?? {}) as { key?: unknown };
          if (typeof params.key !== "string" || params.key.length === 0) {
            throw rpcError(JsonRpcErrorCodes.InvalidParams, "key is required");
          }
          if (!deps.manager) {
            throw rpcError(JsonRpcErrorCodes.InternalError, "manager not wired");
          }
          await deps.manager.deleteExtensionStateKey(
            sessionId,
            processIdentity.name,
            params.key,
          );
          return { ok: true };
        },
      );

      // Per-session tool-list refresh. Extensions that expose
      // different tools to different sessions (e.g. the planner's
      // conservative-then-activate pattern) call this after mutating
      // their per-session state. The daemon sends
      // `notifications/tools/list_changed` on the affected session's
      // MCP transport, which prompts the agent's MCP client to
      // re-fetch tools/list over the same connection — that re-fetch
      // is answered dynamically by the extension via its
      // hydra-acp/mcp_tools/list_tools handler. No transport close,
      // no in-flight request interruption. Silently no-ops when no
      // matching transport exists.
      if (deps.extensionMcpControls) {
        const controls = deps.extensionMcpControls;
        connection.onRequest(
          "hydra-acp/mcp_tools/refresh_session",
          async (raw) => {
            const params = (raw ?? {}) as { sessionId?: unknown };
            if (typeof params.sessionId !== "string" || params.sessionId.length === 0) {
              throw rpcError(
                JsonRpcErrorCodes.InvalidParams,
                "refresh_session requires sessionId",
              );
            }
            await controls.notifyToolListChanged(
              params.sessionId,
              processIdentity.name,
            );
            return { ok: true };
          },
        );
      }
      connection.onClose(() => {
        mcpRegistry.clear(processIdentity.name);
      });
    }

    // hydra-acp/transformer/initialize is only registered for transformer connections.
    // Extension and client connections receive MethodNotFound if they attempt
    // to call it, enforcing the kind boundary at the method-registration layer.
    if (processIdentity?.kind === "transformer") {
      connection.onRequest("hydra-acp/transformer/initialize", async (raw) => {
        const params = (raw ?? {}) as {
          intercepts?: unknown;
          transformerConfig?: unknown;
        };
        const intercepts = Array.isArray(params.intercepts)
          ? (params.intercepts as unknown[]).filter(
              (v): v is string => typeof v === "string",
            )
          : [];
        if (deps.transformers) {
          deps.transformers.registerConnection(
            processIdentity.name,
            connection,
            intercepts,
          );
          // Retroactively wire into live sessions that use this transformer
          // by default. Covers sessions that opened before the transformer
          // process was ready (daemon restart, transformer crash+recovery).
          if (deps.manager?.defaultTransformers.includes(processIdentity.name)) {
            const ref = deps.transformers.resolveChain([processIdentity.name])[0];
            if (ref) {
              for (const session of deps.manager.liveSessions()) {
                session.addTransformer(ref);
              }
            }
          }
        }
        return { ack: true };
      });

      connection.onClose(() => {
        deps.transformers?.deregisterConnection(processIdentity.name);
      });

      // Outbox: transformer emits an ACP message back into the system.
      connection.onRequest("hydra-acp/message/emit", async (raw) => {
        const params = (raw ?? {}) as {
          sessionId?: unknown;
          method?: unknown;
          envelope?: unknown;
          route?: unknown;
          respondsTo?: unknown;
        };
        const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
        const method = typeof params.method === "string" ? params.method : undefined;
        const envelope = params.envelope;
        const route = params.route;

        if (!sessionId) {
          throw rpcError(-32602, "emit_message requires sessionId");
        }
        if (!method && route !== "client_broadcast") {
          throw rpcError(-32602, "emit_message requires method");
        }

        const session = requireLiveSession(deps.manager, sessionId);

        // respondsTo discharges an outstanding processing claim regardless of
        // route. The result is delivered to the original requester.
        const respondsTo = typeof params.respondsTo === "string"
          ? params.respondsTo
          : undefined;
        if (respondsTo) {
          session.dischargeClaim(respondsTo, envelope);
          return { ok: true };
        }

        if (route === "chain") {
          const response = await session.emitToChain(processIdentity.name, method as string, envelope);
          // Surface the agent's response (for request methods) so the
          // transformer can use it — typically to discharge a parked
          // processing claim with the modified prompt's actual result.
          // `undefined` for session/update notifications.
          return { ok: true, response };
        }

        // route: "queue" — used by transformers that want to ORIGINATE
        // a fresh user-equivalent turn on the session (planner spawning
        // a worker, planner re-prompting an orchestrator). Goes through
        // Session.emitToQueue → enqueueing as a real
        // UserPromptQueueEntry, so the full lifecycle fires:
        // broadcastPromptReceived, turnStartedAt, prompt_queue_*,
        // broadcastTurnComplete. The emitting transformer is skipped
        // on the chain to avoid loop-on-self when it also intercepts
        // request:session/prompt. Only session/prompt is supported —
        // there's no notion of "queue a session/cancel."
        if (route === "queue") {
          if (method !== "session/prompt") {
            throw rpcError(
              -32602,
              'route "queue" only supports method "session/prompt"',
            );
          }
          const response = await session.emitToQueue(processIdentity.name, envelope);
          return { ok: true, response };
        }

        if (route === "daemon") {
          const response = await session.emitToChain(processIdentity.name, method as string, envelope);
          return { ok: true, response };
        }

        // Push an ephemeral session/update notification to every client
        // attached to the session. Not recorded in history, not routed
        // through the transformer chain — for UI signals like
        // "clarifier_question_asked" that the user-facing TUI should
        // react to. `envelope` is the full update payload, including its
        // `sessionUpdate: "..."` discriminator.
        if (route === "client_broadcast") {
          if (!envelope || typeof envelope !== "object") {
            throw rpcError(-32602, "client_broadcast requires an envelope object");
          }
          session.broadcastClientUpdate(envelope as Record<string, unknown>);
          return { ok: true };
        }

        throw rpcError(-32602, `unsupported route: ${JSON.stringify(route)}`);
      });

      // Broadcast a session/request_permission to a session's attached
      // user-facing clients and resolve with the winning client's pick.
      // Used by transformers (e.g. the planner) that need to surface a
      // permission prompt on a session OTHER than the one whose agent
      // originated the request — typical case: a worker session's
      // agent asks for permission, but the worker has no human-facing
      // client; the planner forwards to the orchestrator session
      // where the user is attached, and routes the answer back to the
      // worker.
      //
      // Same shape as the agent's own session/request_permission:
      // params.sessionId targets the session whose clients should
      // vote; the rest of params (toolCall, options, …) is the
      // standard ACP permission payload.
      connection.onRequest("hydra-acp/session/request_permission", async (raw) => {
        const params = (raw ?? {}) as { sessionId?: unknown };
        const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
        if (!sessionId) {
          throw rpcError(
            -32602,
            "hydra-acp/session/request_permission requires sessionId",
          );
        }
        const session = requireLiveSession(deps.manager, sessionId);
        // Delegate to the same broadcast-and-await logic the agent's
        // own session/request_permission goes through.
        return session.requestPermissionFromClients(params);
      });

      // Attach the calling transformer to an existing session's chain.
      // Mirror of the `transformers` field in `session/new`'s _meta, but
      // as a runtime call. Lets transformers self-install when their
      // slash command fires on a session that wasn't configured to
      // include them in defaultTransformers — the invocation itself is
      // the opt-in.
      //
      // A transformer can ONLY attach itself. The ref is resolved from
      // processIdentity.name (set at connection time), not from any
      // field in the request — so a transformer cannot inject a
      // different transformer into a session's chain via this method.
      //
      // Idempotent: addTransformer checks for existing entries by name
      // and updates rather than duplicating.
      connection.onRequest("hydra-acp/transformer/attach", async (raw) =>
        handleTransformerAttach(raw, processIdentity.name, deps),
      );

      // Spawn a child session on behalf of the transformer. Returns the new
      // session's hydra id so the transformer can await or close it later.
      connection.onRequest("hydra-acp/child_session/spawn", async (raw) => {
        const params = (raw ?? {}) as {
          agentId?: unknown;
          cwd?: unknown;
          parentSessionId?: unknown;
          interactive?: unknown;
          _meta?: unknown;
        };
        const explicitAgentId = typeof params.agentId === "string"
          ? params.agentId
          : undefined;
        let cwd = typeof params.cwd === "string"
          ? params.cwd
          : undefined;
        const parentSessionId = typeof params.parentSessionId === "string"
          ? params.parentSessionId
          : undefined;
        // Parsed the same way session/new parses its _meta["hydra-acp"]
        // block, so title/model/workspace all get the same validation
        // (a malformed workspace block degrades to "no isolation
        // requested" rather than reaching the provider as junk).
        const hydraMeta = extractHydraMeta(
          (params._meta ?? undefined) as Record<string, unknown> | undefined,
        );
        // Optional title under _meta["hydra-acp"].title — mirrors the
        // shape used by session/new so transformers don't have to
        // post-spawn emit a session_info_update to label their
        // children. Pre-seeds Session.title before the first prompt
        // lands; the daemon's "first user prompt becomes the title"
        // heuristic respects this seed via _firstPromptSeeded.
        const title = hydraMeta.title;
        // Optional starting model under _meta["hydra-acp"].model — mirrors
        // session/new so a transformer (e.g. the planner) can spawn a
        // worker directly on a configured floor model instead of the
        // agent's default. Avoids a post-spawn set_model round-trip and
        // closes the window where the session briefly exists on the
        // wrong model.
        const explicitModel = hydraMeta.model;
        // Optional isolation request under _meta["hydra-acp"].workspace —
        // mirrors session/new so a transformer (e.g. the planner) can spawn
        // a worker into its own workspace instead of the parent's cwd.
        const workspaceRequest = hydraMeta.workspace;

        // Inherit cwd from the parent when omitted. The common transformer
        // pattern is "spawn a child in the same place as my parent"; the
        // alternative forces the transformer to fetch the parent's cwd
        // through a separate round-trip just to echo it back.
        if (!cwd && parentSessionId) {
          const parent = deps.manager.get(parentSessionId);
          if (parent) {
            cwd = parent.cwd;
          }
        }

        if (!cwd) {
          throw rpcError(
            -32602,
            "child_session/spawn requires cwd (or a parentSessionId pointing at a live session whose cwd we can inherit)",
          );
        }

        // agentId/model resolution needs the finalized cwd (explicit or
        // inherited from the parent above), so a `.hydra-acp.json` for the
        // child's actual directory is what gets consulted, not one for a
        // cwd it never ends up running in.
        const directoryDefaults = await resolveDirectorySessionDefaults(cwd);
        const agentId =
          explicitAgentId ?? directoryDefaults.agentId ?? deps.defaultAgent;
        const agentChain = await deps.registry?.getAgent(agentId);
        const directoryConfig = lookupInheritedAgentValue(
          directoryDefaults.configDefaults,
          agentChain ?? { id: agentId },
        )?.value;
        const model = explicitModel ?? directoryConfig?.model;

        // Children spawned by transformers are non-interactive by default:
        // they exist to do automated work driven by the transformer, not
        // to host a human at a composer. This keeps them out of the
        // default `hydra-acp session` listing (visible only via --all).
        // The transformer can override via the `interactive` param if it
        // wants the child to be promotable to a normal session.
        const interactive =
          typeof params.interactive === "boolean"
            ? params.interactive
            : false;
        const child = await deps.manager.create({
          agentId,
          cwd,
          parentSessionId,
          interactive,
          transformChain: [], // children start with no chain by default
          title,
          model,
          configDefaults: directoryConfig,
          ...(workspaceRequest !== undefined ? { workspace: workspaceRequest } : {}),
        });
        return {
          childSessionId: child.sessionId,
          // Echo workspace outcome the same way session/new does, so a
          // transformer that requested isolation can observe the resolved
          // path or fallback reason without a follow-up session/list call.
          // Deliberately NOT routed through buildResponseMeta: that helper
          // pulls in live-only extras (queue snapshot, modes, capabilities)
          // that make no sense for a non-interactive spawned child.
          ...(child.workspace !== undefined || child.workspaceError !== undefined
            ? {
                _meta: {
                  [HYDRA_META_KEY]: {
                    ...(child.workspace !== undefined
                      ? { workspaceInfo: child.workspace }
                      : {}),
                    ...(child.workspaceError !== undefined
                      ? { workspaceError: child.workspaceError }
                      : {}),
                  },
                },
              }
            : {}),
        };
      });
    }

    // Branch a local session into a new one that shares context up to
    // the chosen turn boundary. forkAt defaults to the latest
    // turn_complete; agentId defaults to the source's agent; cwd
    // defaults to the source's cwd. The new session is written with
    // upstreamSessionId="" so the resurrect below triggers seedFromImport
    // (same wire shape as an imported session).
    const forkAndAttach = async (raw: unknown, side: boolean): Promise<Record<string, unknown>> => {
      const params = (raw ?? {}) as {
        sessionId?: unknown;
        forkAt?: unknown;
        cwd?: unknown;
        agentId?: unknown;
        mode?: unknown;
        model?: unknown;
        selection?: unknown;
      };
      if (typeof params.sessionId !== "string") {
        throw rpcError(
          JsonRpcErrorCodes.InvalidParams,
          "fork_session requires sessionId",
        );
      }
      const forkAt = typeof params.forkAt === "string" ? params.forkAt : undefined;
      const cwd = typeof params.cwd === "string" ? params.cwd : undefined;
      const agentId = typeof params.agentId === "string" ? params.agentId : undefined;
      const mode = side ? undefined : (typeof params.mode === "string" && (params.mode === "verbatim" || params.mode === "synthesis"))
        ? params.mode
        : undefined;
      const model = typeof params.model === "string" && params.model.length > 0
        ? params.model
        : undefined;
      let sideInfo: { selection?: { text: string; responsePartId?: string } } | undefined;
      if (side) {
        const selection = params.selection as { text?: unknown; responsePartId?: unknown } | undefined;
        if (selection !== undefined && (typeof selection.text !== "string" || selection.text.length === 0)) {
          throw rpcError(JsonRpcErrorCodes.InvalidParams, "selection.text must be a non-empty string");
        }
        sideInfo = {
          ...(selection !== undefined
            ? {
                selection: {
                  text: selection.text as string,
                  ...(typeof selection.responsePartId === "string" ? { responsePartId: selection.responsePartId } : {}),
                },
              }
            : {}),
        };
      }
      const result = await deps.manager.forkSession(params.sessionId, {
        ...(sideInfo !== undefined ? { side: sideInfo } : {}),
        ...(forkAt !== undefined ? { forkAt } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
        ...(agentId !== undefined ? { agentId } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(model !== undefined ? { model } : {}),
      });
      // forkSession only persists a cold record — no live Session is
      // spawned. Bind this connection now (resurrect + attach, same as
      // session/load's cold path) so the fork is immediately promptable
      // instead of requiring a follow-up session/attach. Same fix as the
      // standard session/fork alias below — see that handler's comment.
      let session = deps.manager.get(result.sessionId);
      if (!session) {
        const fromDisk = await deps.manager.loadFromDisk(result.sessionId);
        if (!fromDisk) {
          throw rpcError(
            JsonRpcErrorCodes.InternalError,
            `fork ${result.sessionId} vanished before it could be attached`,
          );
        }
        session = await resurrectFromDisk(deps, {
          ...fromDisk,
          onInstallProgress: makeInstallProgressForwarder(connection),
        });
      }
      evictPriorAttachment(state, session, session.sessionId);
      const client = bindClientToSession(connection, session, state);
      const { entries: replay } = await session.attach(client, "full");
      state.attached.set(session.sessionId, {
        sessionId: session.sessionId,
        clientId: client.clientId,
        readonly: false,
      });
      for (const note of replay) {
        if (connection.isClosed()) {
          break;
        }
        await connection
          .notify(
            note.method,
            withFrameSeq(withRecordedAt(note.params, note.recordedAt), note.seq),
          )
          .catch(() => undefined);
      }
      return { ...result, sessionId: session.sessionId };
    };
    connection.onRequest("hydra-acp/session/fork", (raw) => forkAndAttach(raw, false));
    // Fork for an aside: the copied history is context for the agent and clients see only what comes after it.
    connection.onRequest("hydra-acp/session/side", (raw) => forkAndAttach(raw, true));

    // Edit-and-resend in place: same session id, every turn after the one
    // holding keepThrough dropped (null: all of them).
    connection.onRequest("hydra-acp/session/rewind", async (raw) => {
      const params = (raw ?? {}) as { sessionId?: unknown; keepThrough?: unknown };
      if (typeof params.sessionId !== "string") {
        throw rpcError(JsonRpcErrorCodes.InvalidParams, "hydra-acp/session/rewind requires sessionId");
      }
      const keepThrough = params.keepThrough;
      if (keepThrough !== null && (typeof keepThrough !== "string" || keepThrough.length === 0)) {
        throw rpcError(
          JsonRpcErrorCodes.InvalidParams,
          "keepThrough must be a non-empty messageId, or null to drop every turn",
        );
      }
      const id = (await deps.manager.resolveCanonicalId(params.sessionId)) ?? params.sessionId;
      try {
        return await deps.manager.rewindSession(id, keepThrough);
      } catch (err) {
        const e = err as Error & { code?: number };
        throw rpcError(e.code ?? JsonRpcErrorCodes.InternalError, e.message);
      }
    });

    // Speculative-compat alias for the still-Draft ACP RFD
    // https://agentclientprotocol.com/rfds/session-fork — accept the
    // standard verb and delegate to the hydra fork machinery so generic
    // ACP clients can fork without speaking hydra-acp/*. The RFD shape
    // is `{sessionId, cwd?, mcpServers?}`; extras (forkAt, agentId,
    // mode, model) remain hydra-only on the namespaced verb.
    //
    // Defaults intentionally conservative for standard callers: mode
    // defaults to "verbatim" (no surprise ephemeral-agent spend), and
    // fork happens at the source's latest turn boundary (RFD only
    // envisions tip-fork today). mcpServers is accepted but currently
    // ignored — forkSession inherits the source's servers; when the
    // RFD stabilizes and forkSession grows an mcpServers override, wire
    // it through here.
    connection.onRequest("session/fork", async (raw) => {
      const params = (raw ?? {}) as {
        sessionId?: unknown;
        cwd?: unknown;
        mcpServers?: unknown;
      };
      if (typeof params.sessionId !== "string") {
        throw rpcError(
          JsonRpcErrorCodes.InvalidParams,
          "session/fork requires sessionId",
        );
      }
      const cwd = typeof params.cwd === "string" ? params.cwd : undefined;
      const result = await deps.manager.forkSession(params.sessionId, {
        ...(cwd !== undefined ? { cwd } : {}),
        mode: "verbatim",
      });
      // forkSession only persists a cold record — no live Session is
      // spawned. In plain ACP a returned sessionId is immediately
      // usable, so bind this connection now (resurrect + attach, same
      // as session/load's cold path) instead of leaving the caller to
      // discover it needs a hydra-specific session/attach first.
      let session = deps.manager.get(result.sessionId);
      if (!session) {
        const fromDisk = await deps.manager.loadFromDisk(result.sessionId);
        if (!fromDisk) {
          throw rpcError(
            JsonRpcErrorCodes.InternalError,
            `fork ${result.sessionId} vanished before it could be attached`,
          );
        }
        session = await resurrectFromDisk(deps, {
          ...fromDisk,
          onInstallProgress: makeInstallProgressForwarder(connection),
        });
      }
      evictPriorAttachment(state, session, session.sessionId);
      const client = bindClientToSession(connection, session, state);
      const { entries: replay } = await session.attach(client, "full");
      state.attached.set(session.sessionId, {
        sessionId: session.sessionId,
        clientId: client.clientId,
        readonly: false,
      });
      for (const note of replay) {
        if (connection.isClosed()) {
          break;
        }
        await connection
          .notify(
            note.method,
            withFrameSeq(withRecordedAt(note.params, note.recordedAt), note.seq),
          )
          .catch(() => undefined);
      }
      return { sessionId: session.sessionId };
    });

    // Delete a session record (and, if live, close the agent first).
    // Mirror the HTTP DELETE /v1/sessions/:id route so ACP clients
    // (TUI, slack, future extensions) can purge a session without
    // dropping to the REST API. Persists a tombstone via
    // SessionManager so the periodic agent sync doesn't reimport the
    // upstream session under a fresh hydra id.
    // Shared handler for standard `session/delete` and the legacy
    // `hydra-acp/session/delete` alias. The standard method (ACP v1,
    // stabilized 2026-06-05) is the preferred entry point; the alias
    // stays for one release cycle so external clients pinned to the
    // hydra-prefixed name keep working. The standard-shaped variant
    // returns `{}` per spec and treats a missing session as silent
    // success ("SHOULD succeed silently"); the legacy alias preserves
    // hydra's older `{ deleted, sessionId }` return and hard-error on
    // missing to avoid changing behavior for existing callers.
    const deleteSession = async (
      raw: unknown,
      methodLabel: string,
    ): Promise<{ id: string; existed: boolean }> => {
      const params = (raw ?? {}) as { sessionId?: unknown };
      if (typeof params.sessionId !== "string") {
        throw rpcError(
          JsonRpcErrorCodes.InvalidParams,
          `${methodLabel} requires sessionId`,
        );
      }
      const id =
        (await deps.manager.resolveCanonicalId(params.sessionId)) ??
        params.sessionId;
      const live = deps.manager.get(id);
      if (live) {
        await live.close({
          deleteRecord: true,
          by: `session/delete ${state.clientId}`,
        });
        await deps.manager.waitForDeletion(id);
        // Safety net for the agent.onExit race — see DELETE /v1/sessions/:id.
        if (await deps.manager.hasRecord(id)) {
          await deps.manager.deleteRecord(id);
        }
        return { id, existed: true };
      }
      const removed = await deps.manager.deleteRecord(id);
      return { id, existed: removed };
    };
    connection.onRequest("session/delete", async (raw) => {
      await deleteSession(raw, "session/delete");
      return {};
    });

    // Standard session/close: cancel any ongoing work and free the
    // resources associated with the session, but keep the on-disk
    // record so session/list still shows it and session/resume can
    // reactivate it later. Distinct from session/delete (which
    // removes the record) and from hydra-acp/session/force_cancel
    // (which cancels the current turn but keeps the agent live).
    // See https://agentclientprotocol.com/protocol/v1/session-setup#closing-active-sessions.
    // Client intent: "I'm done with this session for now" — the
    // routine counterpart to the idle-timer auto-close hydra already
    // performs, converging on the same Session.close({deleteRecord:false})
    // path so the hydra-acp/session/closed notification fires
    // uniformly regardless of who initiated the close.
    connection.onRequest("session/close", async (raw) => {
      const params = (raw ?? {}) as { sessionId?: unknown };
      if (typeof params.sessionId !== "string") {
        throw rpcError(
          JsonRpcErrorCodes.InvalidParams,
          "session/close requires sessionId",
        );
      }
      denyIfReadonly(params.sessionId, "session/close");
      const id =
        (await deps.manager.resolveCanonicalId(params.sessionId)) ??
        params.sessionId;
      const live = deps.manager.get(id);
      if (live) {
        await live.close({
          deleteRecord: false,
          by: `session/close ${state.clientId}` +
            (state.processIdentity ? ` (${state.processIdentity.name})` : ""),
        });
        return {};
      }
      // Idempotent when the session exists in history but isn't live:
      // client asked us to free resources and there are none to free.
      // Only truly-unknown sessions surface as SessionNotFound.
      if (await deps.manager.hasRecord(id)) {
        return {};
      }
      throw rpcError(
        JsonRpcErrorCodes.SessionNotFound,
        `session ${id} not found`,
      );
    });
    connection.onRequest("hydra-acp/session/delete", async (raw) => {
      const { id, existed } = await deleteSession(
        raw,
        "hydra-acp/session/delete",
      );
      if (!existed) {
        throw rpcError(
          JsonRpcErrorCodes.SessionNotFound,
          `session ${id} not found`,
        );
      }
      return { deleted: true, sessionId: id };
    });

    // Transformer-only again: the session/* and hydra-acp/session/* methods above are for every client kind.
    if (processIdentity?.kind === "transformer") {
      connection.onRequest("hydra-acp/child_session/await", async (raw) => {
        const params = (raw ?? {}) as {
          childSessionId?: unknown;
          until?: unknown;
          timeoutMs?: unknown;
        };
        const childSessionId = typeof params.childSessionId === "string"
          ? params.childSessionId
          : undefined;
        const until = params.until === "idle" ? "idle" : "turn_complete";
        const timeoutMs = typeof params.timeoutMs === "number"
          ? Math.min(params.timeoutMs, AWAIT_CHILD_MAX_TIMEOUT_MS)
          : AWAIT_CHILD_DEFAULT_TIMEOUT_MS;

        if (!childSessionId) {
          throw rpcError(-32602, "await_child requires childSessionId");
        }
        const child = requireLiveSession(
          deps.manager,
          childSessionId,
          `child session ${childSessionId} not found`,
        );

        return new Promise((resolve) => {
          // Cap collected entries so a chatty child can't balloon the
          // response. Approximate the 1 MB serialized bound by tracking
          // running JSON length; drop oldest when either bound is hit
          // and flag truncated:true.
          const MAX_ENTRIES = 1000;
          const MAX_BYTES = 1 * 1024 * 1024;
          const entries: unknown[] = [];
          const sizes: number[] = [];
          let totalBytes = 0;
          let truncated = false;
          let unsubscribeBroadcast: (() => void) | undefined;
          let unsubscribeClose: (() => void) | undefined;
          let resolved = false;

          const finish = (): void => {
            if (resolved) {
              return;
            }
            resolved = true;
            clearTimeout(timer);
            unsubscribeBroadcast?.();
            unsubscribeClose?.();
            resolve(truncated ? { entries, truncated: true } : { entries });
          };

          // Collect recordable updates; resolve when the stop condition fires.
          unsubscribeBroadcast = child.onBroadcast((entry) => {
            // Cheap byte-cap estimate: sum lengths of the obvious
            // payload-bearing string fields on a session_update entry
            // plus a fixed envelope overhead. Avoids the per-broadcast
            // O(size) JSON.stringify on the hot path. The MAX_ENTRIES
            // cap remains an unconditional backstop, so a mis-estimate
            // on an exotic entry shape can't unbound the response.
            const entrySize = estimateBroadcastSize(entry);
            entries.push(entry);
            sizes.push(entrySize);
            totalBytes += entrySize;
            while (
              entries.length > 0 &&
              (entries.length > MAX_ENTRIES || totalBytes > MAX_BYTES)
            ) {
              entries.shift();
              totalBytes -= sizes.shift() ?? 0;
              truncated = true;
            }
            if (until === "turn_complete") {
              const upd = (entry.params as { update?: { sessionUpdate?: string } } | undefined)
                ?.update;
              if (upd?.sessionUpdate === "turn_complete") {
                finish();
              }
            }
          });

          // For "idle", the transformer will also receive session.idle via
          // hydra-acp/transformer/session_event on the child's chain. await_child with
          // until:"idle" times out if no activity and the child closes naturally.

          const timer = setTimeout(finish, timeoutMs);
          if (typeof timer.unref === "function") {
            timer.unref();
          }

          // Also resolve if the child session closes.
          unsubscribeClose = child.onClose(() => finish());
        });
      });

      connection.onRequest("hydra-acp/child_session/close", async (raw) => {
        const params = (raw ?? {}) as { childSessionId?: unknown };
        const childSessionId = typeof params.childSessionId === "string"
          ? params.childSessionId
          : undefined;
        if (!childSessionId) {
          throw rpcError(-32602, "close_child_session requires childSessionId");
        }
        const child = deps.manager.get(childSessionId);
        if (child) {
          await child.close({
            deleteRecord: false,
            by: `child_session/close ${state.clientId}`,
          });
        }
        return { ok: true };
      });

      // Set an attention flag on a session. Only transformers may call this;
      // non-transformer connections receive MethodNotFound via the default
      // handler. Source is resolved from processIdentity.name, not from any
      // field in the request payload.
      connection.onRequest("hydra-acp/attention/set", async (raw) =>
        handleAttentionSet(raw, processIdentity.name, deps),
      );

      // Clear an attention flag raised by this transformer. Same gate and
      // source resolution as attention/set.
      connection.onRequest("hydra-acp/attention/clear", async (raw) =>
        handleAttentionClear(raw, processIdentity.name, deps),
      );

      // Keep-alive: resets the abandonment timer for an outstanding processing claim.
      connection.onRequest("hydra-acp/connection/keep_alive", async (raw) => {
        const params = (raw ?? {}) as {
          token?: unknown;
          sessionId?: unknown;
          estimatedRemainingMs?: unknown;
        };
        const token = typeof params.token === "string" ? params.token : undefined;
        const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
        const estimatedRemainingMs = typeof params.estimatedRemainingMs === "number"
          ? params.estimatedRemainingMs
          : undefined;
        if (token && sessionId) {
          const session = deps.manager.get(sessionId);
          session?.keepAliveClaim(token, estimatedRemainingMs);
        }
        return { ok: true };
      });
    }

    // Fetch one externalized tool-content body by sha256 (the lean
    // `toolContent: "references"` fetch-on-expand path). Mirrors the REST
    // GET /v1/sessions/:id/tools/:hash but over the client's existing WS
    // connection, which is the channel the TUI has. Registered for every
    // client connection (not just transformers).
    connection.onRequest("hydra-acp/session/tool_content", async (raw) => {
      const params = (raw ?? {}) as { sessionId?: unknown; hash?: unknown };
      if (typeof params.sessionId !== "string" || typeof params.hash !== "string") {
        throw rpcError(
          JsonRpcErrorCodes.InvalidParams,
          "hydra-acp/session/tool_content requires sessionId and hash",
        );
      }
      const id =
        (await deps.manager.resolveCanonicalId(params.sessionId)) ??
        params.sessionId;
      const content = await deps.manager.loadToolBlob(id, params.hash);
      if (content === null) {
        throw rpcError(
          JsonRpcErrorCodes.SessionNotFound,
          "tool content not found",
        );
      }
      return { content };
    });

    connection.onRequest("authenticate", async (raw) =>
      handleAuthenticate(raw, deps),
    );

    connection.onRequest("logout", async (raw) => handleLogout(raw, deps));

    connection.onRequest("session/new", async (raw) => {
      const timer = new PhaseTimer();
      const params = SessionNewParams.parse(raw);
      const hydraMeta = extractHydraMeta(
        (raw as { _meta?: Record<string, unknown> } | undefined)?._meta,
      );
      // Resolve transformer chain: prefer names from the client's _meta,
      // fall back to the daemon's defaultTransformers config.
      const transformerNames =
        Array.isArray(hydraMeta.transformers) &&
        hydraMeta.transformers.every((t): t is string => typeof t === "string")
          ? (hydraMeta.transformers as string[])
          : (deps.manager.defaultTransformers ?? []);
      const transformChain = deps.transformers?.resolveChain(transformerNames) ?? [];
      // A `.hydra-acp.json` between params.cwd and $HOME can set
      // `defaultAgent` / `sessionDefaults`. Directory config used to be
      // resolved client-side only (the TUI picker), so every other client
      // (editor shims, `hydra launch`) always landed on the daemon's global
      // default instead. cwd is local to this machine, so the daemon can
      // safely do the same walk the TUI does.
      const directoryDefaults = await resolveDirectorySessionDefaults(
        params.cwd,
      );
      const resolvedAgentId =
        hydraMeta.agentId ?? directoryDefaults.agentId ?? deps.defaultAgent;
      // Mirrors resolveComposerAgent's model lookup: walk the resolved
      // agent's extends chain, most-specific first, so a derived agent
      // picks up a directory default set on its base. Falls back to
      // manager.create's own sessionDefaults[agentId] handling when this
      // cwd has no directory override.
      const agentChain = await deps.registry?.getAgent(resolvedAgentId);
      const directoryConfig = lookupInheritedAgentValue(
        directoryDefaults.configDefaults,
        agentChain ?? { id: resolvedAgentId },
      )?.value;
      // If the client requested in-memory stdin streaming, mint a bearer
      // token now and inject an HTTP MCP descriptor into the agent's
      // mcpServers so the agent sees a `hydra-acp-stdin` server with the
      // tail/read/wait/info tools.
      //
      // We must RESERVE the token in the registry BEFORE manager.create
      // returns: claude-acp eagerly initializes MCP servers during
      // session/new (inside manager.create), so the agent's first
      // request to /mcp/hydra-acp-stdin lands while we're still awaiting the
      // session. The route handler awaits the reservation's
      // sessionReady promise, which we resolve via complete() once the
      // session object exists.
      let stdinToken: string | undefined;
      let stdinReservation: { complete: (s: Session) => void; abandon: (e?: Error) => void } | undefined;
      let augmentedMcpServers = params.mcpServers;
      if (
        hydraMeta.mcpStdin === true &&
        deps.mcpTokenRegistry !== undefined &&
        deps.getDaemonOrigin !== undefined
      ) {
        stdinToken = randomBytes(32).toString("hex");
        stdinReservation = deps.mcpTokenRegistry.reserve(stdinToken);
        const url = `${deps.getDaemonOrigin()}/mcp/hydra-acp-stdin`;
        const descriptor = {
          name: "hydra-acp-stdin",
          type: "http",
          url,
          headers: [
            { name: "Authorization", value: `Bearer ${stdinToken}` },
          ],
        };
        augmentedMcpServers = [...(params.mcpServers ?? []), descriptor];
      }
      // Recall MCP descriptor is NOT minted at session/new. A brand-new
      // session has nothing to recall (summarizedThroughEntry === 0 by
      // definition). Injecting recall_* into the agent's tool registry
      // would waste ~600 tokens/turn describing tools that always
      // return "no compacted history yet". The compaction swap path
      // (mintMcpServersForSwap below) mints recall once the first
      // compaction crosses the watermark, so the agent picks it up live.
      let recallToken: string | undefined;
      let recallReservation:
        | { complete: (s: Session) => void; abandon: (e?: Error) => void }
        | undefined;
      // Mint one per-session token covering every currently-registered
      // extension MCP server, and append one descriptor per extension.
      // Same reserve→complete/abandon pattern as stdin: claude-acp eagerly
      // initializes mcpServers during session/new, so the agent's first
      // /mcp/<extname> request can land before manager.create returns.
      // Late-registered extensions are invisible to this session — same
      // posture as register_commands today. Resurrect paths use the same
      // helper so cold sessions regain MCP tools on wake.
      const extMcpMint = mintExtensionMcpDescriptors(deps);
      if (extMcpMint !== undefined) {
        augmentedMcpServers = [
          ...(augmentedMcpServers ?? []),
          ...extMcpMint.descriptors,
        ];
      }
      // Build the mintMcpServersForSwap callback. Captures the baseline
      // (caller-supplied) mcpServers and whether stdin streaming was
      // enabled, so the compaction swap can produce a fresh equivalent
      // with new tokens. Without this, the cached pre-compaction MCP
      // server build (keyed by token) is reused forever and recall_*
      // tools never appear on the post-swap agent.
      const mintForSwap = buildMintMcpServersForSwap({
        baselineMcpServers: params.mcpServers,
        stdinEnabled: hydraMeta.mcpStdin === true,
        deps,
      });
      timer.mark("ws.prepare");
      let session: Session;
      try {
        session = await deps.manager.create({
          timer,
          cwd: params.cwd,
          agentId: resolvedAgentId,
          mcpServers: augmentedMcpServers,
          title: hydraMeta.title,
          agentArgs: hydraMeta.agentArgs,
          model: hydraMeta.model ?? directoryConfig?.model,
          configDefaults: directoryConfig,
          onInstallProgress: makeInstallProgressForwarder(connection),
          transformChain,
          originatingClient: state.clientInfo,
          ...(hydraMeta.elicitationForms !== undefined
            ? { elicitationForms: hydraMeta.elicitationForms }
            : {}),
          ...(hydraMeta.interactive !== undefined
            ? { interactive: hydraMeta.interactive }
            : {}),
          ...(hydraMeta.env !== undefined
            ? { forwardedEnv: hydraMeta.env }
            : {}),
          // Isolation request. When honored, the session's effective cwd
          // becomes the workspace and `params.cwd` above is treated as
          // the source tree it derives from.
          ...(hydraMeta.workspace !== undefined
            ? { workspace: hydraMeta.workspace }
            : {}),
          ...(mintForSwap ? { mintMcpServersForSwap: mintForSwap } : {}),
        });
      } catch (err) {
        if (stdinReservation !== undefined) {
          stdinReservation.abandon(err instanceof Error ? err : undefined);
        }
        if (recallReservation !== undefined) {
          recallReservation.abandon(err instanceof Error ? err : undefined);
        }
        if (extMcpMint !== undefined) {
          extMcpMint.abandon(err instanceof Error ? err : undefined);
        }
        throw err;
      }
      if (
        stdinToken !== undefined &&
        stdinReservation !== undefined &&
        deps.mcpTokenRegistry !== undefined
      ) {
        const token = stdinToken;
        const registry = deps.mcpTokenRegistry;
        stdinReservation.complete(session);
        session.onClose(() => {
          void registry.unbind(token);
        });
      }
      if (
        recallToken !== undefined &&
        recallReservation !== undefined &&
        deps.mcpTokenRegistry !== undefined
      ) {
        const token = recallToken;
        const registry = deps.mcpTokenRegistry;
        recallReservation.complete(session);
        session.onClose(() => {
          void registry.unbind(token);
        });
      }
      if (extMcpMint !== undefined) {
        extMcpMint.bindToSession(session);
      }
      // Broadcast the "session is coming to life" hook to any
      // transformer that subscribed to lifecycle:session.starting.
      // Out-of-chain — transformers that aren't yet in this session's
      // chain get a chance to inspect the session and opt in (via
      // hydra-acp/transformer/attach) BEFORE the agent starts
      // producing events.
      timer.mark("ws.bind-mcp");
      broadcastSessionStarting(session.sessionId, deps);
      // From here on, the session is live and has bindings (stdin token,
      // extension MCP) wired to its onClose. If any of the remaining
      // attach/replay work throws, close the session so those disposers
      // run — otherwise the bindings linger on a session nobody
      // attached to.
      let client: ReturnType<typeof bindClientToSession>;
      let replay: Awaited<ReturnType<typeof session.attach>>["entries"];
      try {
        evictPriorAttachment(state, session, session.sessionId);
        client = bindClientToSession(connection, session, state);
        // No conversation history to replay on a fresh session, but
        // buildStateSnapshotReplay() still emits synthetic state snapshots
        // (at minimum the hydra verbs in available_commands_update) so a
        // protocol-only client sees the current command set right after
        // session/new — without depending on hydra's `_meta`.
        ({ entries: replay } = await session.attach(client, "full"));
      } catch (err) {
        await session.close({ deleteRecord: false, by: "session/new attach-failed" })
          .catch(() => undefined);
        throw err;
      }
      state.attached.set(session.sessionId, {
        sessionId: session.sessionId,
        clientId: client.clientId,
        readonly: false,
      });
      timer.mark("ws.attach");
      deps.manager.logInfo(
        `session/new timing agent=${resolvedAgentId} session=${session.sessionId} ${timer.summary()}`,
      );
      // Defer until after the response goes out. On session/new the
      // client only learns the new sessionId from the response, so
      // session/update notifications fired *before* the response would
      // refer to a session the client hasn't registered yet — well-behaved
      // JSON-RPC clients (agent-shell, Zed) drop those as "for unknown
      // session". setImmediate runs once the current request handler has
      // returned and the framework has flushed the response.
      setImmediate(() => {
        void (async () => {
          for (const note of replay) {
            // Bail if the client went away between schedule and now so
            // we don't push the rest of the history into a dead socket.
            if (connection.isClosed()) {
              break;
            }
            await connection
              .notify(
                note.method,
                withFrameSeq(withRecordedAt(note.params, note.recordedAt), note.seq),
              )
              .catch(() => undefined);
          }
        })();
      });
      const modesPayload = buildModesPayload(session);
      const modelsPayload = buildModelsPayload(session);
      return {
        sessionId: session.sessionId,
        ...(modesPayload ? { modes: modesPayload } : {}),
        ...(modelsPayload ? { models: modelsPayload } : {}),
        configOptions: session.buildConfigOptions(),
        // session/new is a core ACP spec method, so the per-attachment
        // clientId rides under _meta["hydra-acp"] rather than top-level.
        // Deferred-echo clients (TUI's queue work) read it from there to
        // recognize their own prompt_queue_added events.
        _meta: buildResponseMeta(deps.manager, session, {
          clientId: client.clientId,
        }),
      };
    });

    connection.onRequest("session/attach", async (raw) => {
      const params = SessionAttachParams.parse(raw);
      // Some extensions (slack, notifier) send clientInfo.version here rather
      // than in initialize — capture it either way.
      const attachVersion = (params as { clientInfo?: { version?: string } })
        .clientInfo?.version;
      if (attachVersion && processIdentity) {
        if (processIdentity.kind === "extension") {
          deps.onExtensionVersion?.(processIdentity.name, attachVersion);
        } else {
          deps.onTransformerVersion?.(processIdentity.name, attachVersion);
        }
      }
      // Hydra-specific attach options ride under _meta["hydra-acp"], not
      // top-level — session/attach exposes only RFD #533's own fields at
      // the top level.
      const hydraAttach = extractHydraMeta(params._meta);
      const hydraHints = hydraAttach.resume;
      const readonly = hydraAttach.readonly === true;
      const freshForwardedEnv = hydraAttach.env;
      app.log.info(
        `session/attach sessionId=${params.sessionId} hasResumeHints=${!!hydraHints} readonly=${readonly}`,
      );
      // Without explicit hydraHints (the shim's reconnect path provides
      // the canonical id), the session id may have been typed by a human
      // from `sessions list` — accept the prefix-stripped form by resolving
      // to whichever form actually exists.
      const lookupId = hydraHints
        ? params.sessionId
        : (await deps.manager.resolveCanonicalId(params.sessionId)) ??
          params.sessionId;
      let session = deps.manager.get(lookupId);
      // Read-only viewer path: cold session + readonly=true streams
      // history from disk without resurrecting an agent. The connection
      // gets a viewer attachment in state.attached (readonly=true) so
      // session/detach and onClose cleanup work uniformly, and so
      // denyIfReadonly is in effect for any subsequent mutating method.
      // No Session object is created in manager.sessions; the session
      // stays cold.
      if (!session && readonly) {
        const fromDisk = await deps.manager.loadFromDisk(lookupId);
        if (!fromDisk) {
          throw rpcError(
            JsonRpcErrorCodes.SessionNotFound,
            `session ${params.sessionId} not found`,
          );
        }
        const history = ownEntries(
          await deps.manager.loadHistory(lookupId, {
            ...(hydraAttach.historyLimit !== undefined
              ? { maxEntries: hydraAttach.historyLimit }
              : {}),
          }),
          fromDisk.side,
        );
        const viewerClientId = params.clientId ?? `cli_${nanoid(8)}`;
        state.attached.set(fromDisk.hydraSessionId, {
          sessionId: fromDisk.hydraSessionId,
          clientId: viewerClientId,
          readonly: true,
        });
        app.log.info(
          `session/attach OK (viewer) sessionId=${fromDisk.hydraSessionId} clientId=${viewerClientId} attachedCount=${state.attached.size} replayed=${history.length}`,
        );
        for (const entry of history) {
          await connection
            .notify(
              entry.method,
              withFrameSeq(withRecordedAt(entry.params, entry.recordedAt), entry.seq),
            )
            .catch(() => undefined);
        }
        return {
          sessionId: fromDisk.hydraSessionId,
          clientId: viewerClientId,
          connectedClients: [viewerClientId],
          // No Session.attach() ran, so no history policy was applied —
          // the viewer always gets full history. Report "full" so the
          // wire shape matches the normal attach response.
          historyPolicy: "full" as const,
          replayed: history.length,
          _meta: buildViewerResponseMeta(fromDisk),
        };
      }
      // Capture whether this attach is what wakes the session up — used
      // below to stamp `resurrected: true` onto the response _meta so
      // attach-time UX (e.g. the TUI's compaction prompt) fires once
      // per wake instead of on every re-attach to a hot session.
      const resurrectedByThisAttach = !session;
      if (!session) {
        // Always consult disk so the resurrected session has its full
        // persisted state (title, snapshot fields, createdAt). When
        // resume hints are present they override the freshest known
        // identity fields (upstream id / cwd / agent) — the originating
        // client's view is fresher than what was on disk last write.
        const fromDisk = await deps.manager.loadFromDisk(lookupId);
        const hintDecision = await decideResumeHint(
          lookupId,
          hydraHints,
          fromDisk?.upstreamSessionId,
          deps.manager,
        );
        if (hintDecision.kind === "ignore") {
          app.log.warn(hintDecision.logMessage);
        }
        let resurrectParams = fromDisk;
        if (hydraHints && hintDecision.kind === "honor") {
          // Identity fields come from the hints (they're fresher than disk);
          // snapshot fields (currentUsage, agentModes, agentModels, etc.) must
          // flow through from disk so cumulativeCost and other restored state
          // survive the resurrect.
          resurrectParams = {
            ...fromDisk,
            hydraSessionId: params.sessionId,
            upstreamSessionId: hydraHints.upstreamSessionId,
            agentId: hydraHints.agentId,
            // The recorded workspace WINS over a hint cwd.
            //
            // `workspace` flows through from disk while `cwd` is taken
            // from the hints, so a shim that reconnects reporting the
            // directory it was launched from — the SOURCE tree, typically
            // — would pair a source cwd with a live isolation binding.
            // The session would then edit the user's checkout while every
            // surface claimed it was isolated, and the recovery ladder
            // would not notice because that directory exists.
            //
            // A hint says where a client thinks it was; the binding says
            // where this session's edits are supposed to land. When they
            // disagree, the binding is the one that was persisted on
            // purpose.
            cwd: fromDisk?.workspace?.path ?? hydraHints.cwd,
            ...(hydraHints.title !== undefined ? { title: hydraHints.title } : {}),
            ...(hydraHints.agentArgs !== undefined
              ? { agentArgs: hydraHints.agentArgs }
              : {}),
          };
        }
        if (!resurrectParams) {
          throw rpcError(
            JsonRpcErrorCodes.SessionNotFound,
            `session ${params.sessionId} not found and no resume hints provided`,
          );
        }
        // Refuse to resurrect a user-deleted session. The picker's
        // delete writes a tombstone before unlinking meta.json (see
        // SessionManager.deleteRecord / attachManagerHooks), so any
        // racing session/attach — typically a TUI auto-reconnect that
        // fires off hydra-acp/session/closed — sees the tombstone and
        // bails instead of bringing the corpse back via hydraHints.
        if (
          await deps.manager.isTombstoned(
            resurrectParams.agentId,
            resurrectParams.upstreamSessionId,
          )
        ) {
          throw rpcError(
            JsonRpcErrorCodes.SessionNotFound,
            `session ${params.sessionId} was deleted`,
          );
        }
        // Backfill originatingClient from the attaching connection's
        // initialize when disk has none. Catches sessions created before
        // the shim started stamping clientInfo: the next attach through
        // a tagged connection promotes them out of the "anonymous" pool
        // instead of leaving them invisible in `sessions list` forever.
        const resurrectWithOriginator = resurrectParams.originatingClient
          ? resurrectParams
          : { ...resurrectParams, originatingClient: state.clientInfo };
        const resurrectWithEnv =
          freshForwardedEnv !== undefined
            ? { ...resurrectWithOriginator, forwardedEnv: freshForwardedEnv }
            : resurrectWithOriginator;
        session = await resurrectFromDisk(deps, {
          ...resurrectWithEnv,
          onInstallProgress: makeInstallProgressForwarder(connection),
        });
      }
      evictPriorAttachment(state, session, session.sessionId);
      const client = bindClientToSession(
        connection,
        session,
        state,
        params.clientInfo,
        params.clientId,
      );
      const drip = hydraAttach.replayMode === "drip";
      const { entries: replay, appliedPolicy } = await session.attach(
        client,
        params.historyPolicy,
        {
          afterMessageId: params.afterMessageId,
          afterSeq: params.afterSeq,
          raw: drip,
          ...(hydraAttach.historyLimit !== undefined
            ? { historyLimit: hydraAttach.historyLimit }
            : {}),
          // Lean clients opt into ref-form tool content via _meta; default
          // stays inline so existing/third-party clients are unaffected.
          ...(hydraAttach.toolContent !== undefined
            ? { toolContent: hydraAttach.toolContent }
            : {}),
        },
      );
      state.attached.set(session.sessionId, {
        sessionId: session.sessionId,
        clientId: client.clientId,
        readonly,
      });
      // Persist a fresh forwardedEnv overwrite (covers both the hot
      // re-attach case where doResurrect wasn't called and the cold
      // case where we want the persisted record to reflect the new
      // map immediately). undefined leaves the persisted value alone.
      if (freshForwardedEnv !== undefined) {
        await deps.manager
          .setForwardedEnv(session.sessionId, freshForwardedEnv)
          .catch(() => undefined);
      }
      app.log.info(
        `session/attach OK sessionId=${session.sessionId} clientId=${client.clientId} attachedCount=${state.attached.size} requestedPolicy=${params.historyPolicy} appliedPolicy=${appliedPolicy} replayed=${replay.length} readonly=${readonly}${drip ? " replayMode=drip" : ""}`,
      );
      if (drip) {
        // Decouple the emit from the response: a dripped replay can span
        // the full wall-clock duration of the original turn(s), so we
        // return immediately and stream the notifications afterward,
        // honoring each entry's recordedAt delta (scaled by dripSpeed,
        // capped so multi-minute idle gaps don't stall the playback).
        // Debug path only — set via _meta["hydra-acp"].replayMode.
        const speed =
          hydraAttach.dripSpeed && hydraAttach.dripSpeed > 0 ? hydraAttach.dripSpeed : 1;
        const MAX_GAP_MS = REPLAY_DRIP_MAX_GAP_MS;
        void (async () => {
          let prev: number | null = null;
          for (const note of replay) {
            const at = typeof note.recordedAt === "number" ? note.recordedAt : null;
            if (prev !== null && at !== null) {
              const gap = Math.min(MAX_GAP_MS, Math.max(0, (at - prev) / speed));
              if (gap > 0) {
                await new Promise((r) => setTimeout(r, gap));
              }
            }
            if (at !== null) {
              prev = at;
            }
            try {
              await connection.notify(
                note.method,
                withFrameSeq(withRecordedAt(note.params, at ?? undefined), note.seq),
              );
            } catch {
              // Client detached mid-drip — stop quietly.
              return;
            }
          }
        })();
      } else {
        // Fire the replay notifications in order without awaiting each one
        // (ws.send queues in call order, so ordering holds and the attach
        // response below still lands last). Awaiting per-entry serialized a
        // write-callback round-trip per notification, which on a long
        // session (thousands of entries) stalled the attach handshake for
        // seconds. We await only every REPLAY_FLUSH_EVERY entries to retain
        // coarse backpressure so a slow/remote client can't make us buffer
        // the whole replay in the ws send queue at once.
        for (let i = 0; i < replay.length; i++) {
          // Mirror the drip path: bail if the client went away mid-replay
          // so we don't push the rest of the history into a dead socket.
          if (connection.isClosed()) {
            break;
          }
          const note = replay[i]!;
          const pending = connection
            .notify(
              note.method,
              withFrameSeq(withRecordedAt(note.params, note.recordedAt), note.seq),
            )
            .catch(() => undefined);
          if ((i + 1) % REPLAY_FLUSH_EVERY === 0) {
            await pending;
          }
        }
      }
      session.replayPendingPermissions(client);
      const modesPayload = buildModesPayload(session);
      const modelsPayload = buildModelsPayload(session);
      return {
        sessionId: session.sessionId,
        clientId: client.clientId,
        connectedClients: session.connectedClients(client.clientId),
        // appliedPolicy surfaces whether after_message fell back to full
        // (because afterMessageId wasn't found in history) — RFD #533
        // says the response.historyPolicy should reflect what actually
        // ran, not what was asked for.
        historyPolicy: appliedPolicy,
        replayed: replay.length,
        ...(modesPayload ? { modes: modesPayload } : {}),
        ...(modelsPayload ? { models: modelsPayload } : {}),
        configOptions: session.buildConfigOptions(),
        _meta: buildResponseMeta(deps.manager, session, {
          resurrected: resurrectedByThisAttach,
        }),
      };
    });

    connection.onRequest("session/detach", async (raw) => {
      const params = SessionDetachParams.parse(raw);
      const att = state.attached.get(params.sessionId);
      if (!att) {
        throw rpcError(
          JsonRpcErrorCodes.SessionNotFound,
          "client not attached to that session",
        );
      }
      const session = deps.manager.get(params.sessionId);
      session?.detach(att.clientId);
      state.attached.delete(params.sessionId);
      // `cat` detaches explicitly on exit; reap the now-orphaned
      // non-interactive session so its agent doesn't linger.
      if (session) {
        void deps.manager.reapIfOrphanedNonInteractive(params.sessionId);
      }
      // session/detach is RFD-track; the detach outcome is a hydra
      // extension, so it rides under _meta["hydra-acp"].detachStatus
      // rather than a top-level `status` field.
      return {
        sessionId: params.sessionId,
        _meta: { [HYDRA_META_KEY]: { detachStatus: "detached" as const } },
      };
    });

    connection.onRequest("session/list", async (raw) => {
      // Ratified spec (https://agentclientprotocol.com/protocol/session-list):
      // request accepts optional `cwd` and `cursor`; response is
      // `{ sessions: SessionInfo[], nextCursor? }` where each entry is
      // `{ sessionId, cwd, title?, updatedAt?, _meta? }`. Hydra-specific
      // fields ride under `_meta["hydra-acp"]` per the Extensibility
      // convention. `cursor` is accepted for compliance; the daemon
      // returns all matches in one page so it's currently a no-op.
      const params = SessionListParams.parse(raw ?? {});
      const entries = await deps.manager.list({ cwd: params.cwd });
      // Drop sessions created by `hydra cat` — they're one-shot ancillary
      // sessions (export, ad-hoc prompt, etc.) and would clutter every
      // ACP client's list view. The CLI/picker already filter these out
      // client-side over /v1/sessions; mirror that here so spec-compliant
      // ACP clients get the same view without having to know about the
      // hydra-acp _meta tag.
      const visible = entries.filter(
        (e) => e.originatingClient?.name !== HYDRA_CAT_CLIENT_NAME,
      );
      const result: SessionListResult = {
        sessions: visible.map(sessionListEntryToWire),
      };
      return result;
    });

    // Enumerate the agents a client can select when creating a session
    // (via `_meta["hydra-acp"].agentId` on session/new). Mirror of the
    // REST `GET /v1/agents` endpoint — both call core listAgents() — so a
    // protocol-only ACP client can discover and pick agents without the
    // REST surface. Hydra-specific (no ACP spec equivalent yet); namespaced
    // under hydra-acp per the Extensibility convention.
    connection.onRequest("hydra-acp/agents/list", async () => {
      if (!deps.registry) {
        throw rpcError(
          JsonRpcErrorCodes.InternalError,
          "agent registry unavailable",
        );
      }
      return listAgents(deps.registry);
    });

    // Probe an agent's advertised authMethods without committing to a
    // session/new. Spawns the agent (or reuses a pending-auth instance),
    // runs initialize with hydra's full clientCapabilities so the agent
    // emits its terminal-auth methods, and returns the list verbatim.
    // Consumed by `hydra agent auth <id>` to drive the picker before the
    // user has done anything that would cause an AUTH_REQUIRED error.
    connection.onRequest("hydra-acp/agents/auth_methods", async (raw) => {
      const params = (raw ?? {}) as { agentId?: unknown };
      if (typeof params.agentId !== "string" || params.agentId.length === 0) {
        throw rpcError(
          JsonRpcErrorCodes.InvalidParams,
          "hydra-acp/agents/auth_methods requires a non-empty agentId string",
        );
      }
      const agent = await deps.manager.bootstrapAgentForAuth(params.agentId);
      return { authMethods: agent.authMethods ?? [] };
    });

    connection.onRequest("session/prompt", async (raw) => {
      const params = SessionPromptParams.parse(raw);
      denyIfReadonly(params.sessionId, "session/prompt");
      // Validate the sender's per-prompt provenance claim before it
      // reaches the queue. A claimed session id the daemon doesn't know
      // is dropped rather than forwarded, so a stale HYDRA_ACP_SESSION
      // shows up as no attribution instead of a wrong one.
      const sentBy = await normalizeSentBy(params, deps.manager, (claimed) => {
        app.log.warn(
          `session/prompt: dropping unknown sentBy.sessionId=${claimed} sessionId=${params.sessionId}`,
        );
      });
      // Two guards on agent-to-agent traffic, both no-ops for a prompt
      // a human typed (no fromSession, so no depth and no edge).
      if (sentBy?.fromSession !== undefined) {
        if ((sentBy.depth ?? 0) > MAX_MESSAGE_DEPTH) {
          app.log.warn(
            `session/prompt: refusing depth ${sentBy.depth} chain from ${sentBy.fromSession} to ${params.sessionId}`,
          );
          throw rpcError(
            JsonRpcErrorCodes.InvalidRequest,
            `message chain too deep (${sentBy.depth} hops, max ${MAX_MESSAGE_DEPTH}): refusing to continue a session-to-session loop`,
          );
        }
        if (
          sentBy.awaiting === true &&
          wouldDeadlock(sentBy.fromSession, params.sessionId)
        ) {
          app.log.warn(
            `session/prompt: refusing deadlock ${sentBy.fromSession} -> ${params.sessionId}`,
          );
          throw rpcError(
            JsonRpcErrorCodes.InvalidRequest,
            `would deadlock: ${params.sessionId} is already blocked waiting on ${sentBy.fromSession}. Send with --no-wait, or let the other turn finish first.`,
          );
        }
      }
      const att = state.attached.get(params.sessionId);
      if (!att) {
        app.log.warn(
          `session/prompt rejected: not attached sessionId=${params.sessionId} attachedKeys=[${[...state.attached.keys()].join(",")}]`,
        );
        throw rpcError(
          JsonRpcErrorCodes.SessionNotFound,
          "not attached to session",
        );
      }
      let session = deps.manager.get(params.sessionId);
      if (!session) {
        // Session was killed while this WS connection remained open — the
        // state.attached entry is stale. Resurrect from disk so the prompt
        // proceeds without requiring the client to re-attach explicitly.
        const fromDisk = await deps.manager.loadFromDisk(params.sessionId);
        if (!fromDisk) {
          throw rpcError(
            JsonRpcErrorCodes.SessionNotFound,
            `session ${params.sessionId} not found`,
          );
        }
        app.log.info(
          `session/prompt auto-resurrecting cold sessionId=${params.sessionId}`,
        );
        session = await resurrectFromDisk(deps, fromDisk);
        const client = bindClientToSession(
          connection,
          session,
          state,
          undefined,
          att.clientId,
        );
        await session.attach(client, "none");
      }
      // Hold the "sender is blocked on this turn" edge for exactly as
      // long as the daemon awaits the prompt, which is exactly as long
      // as the sender's cat is blocked. The finally is load-bearing: a
      // stranded edge would wedge the pair for the daemon's lifetime.
      const releaseEdge =
        sentBy?.awaiting === true && sentBy.fromSession !== undefined
          ? registerBlockingEdge(sentBy.fromSession, params.sessionId)
          : undefined;
      try {
        return await session.prompt(att.clientId, params, sentBy);
      } finally {
        releaseEdge?.();
      }
    });

    // session/cancel is a *notification* per the ACP spec — clients send it
    // without an id and don't expect a response. Register it as a
    // notification so messages from spec-compliant clients (Zed, agent-shell,
    // hydra-tui) actually land. Errors from cancel propagate to logs but
    // can't be surfaced to the client (notifications have no reply channel).
    const handleCancelParams = (raw: unknown): void => {
      let params;
      try {
        params = SessionCancelParams.parse(raw);
      } catch (err) {
        app.log.warn(
          `session/cancel: invalid params: ${(err as Error).message}`,
        );
        return;
      }
      const att = state.attached.get(params.sessionId);
      if (!att) {
        return;
      }
      if (att.readonly) {
        // Notifications have no reply channel — we can't surface the
        // PermissionDenied error to the client. Log and drop. The
        // request-shaped variant below does throw.
        app.log.warn(
          `session/cancel dropped (readonly attachment) sessionId=${params.sessionId}`,
        );
        return;
      }
      const session = deps.manager.get(params.sessionId);
      if (!session) {
        return;
      }
      session.cancel(att.clientId).catch((err: unknown) => {
        app.log.warn(
          `session/cancel for ${params.sessionId}: ${(err as Error).message}`,
        );
      });
    };
    connection.onNotification("session/cancel", handleCancelParams);
    // Some older clients (and hydra's own tests) sent it as a request before
    // the spec settled. Accept both shapes so we don't regress them; the
    // request form just gets a null response since cancel itself yields
    // nothing meaningful.
    connection.onRequest("session/cancel", async (raw) => {
      const params = SessionCancelParams.parse(raw);
      denyIfReadonly(params.sessionId, "session/cancel");
      handleCancelParams(raw);
      return null;
    });

    connection.onRequest("hydra-acp/prompt/cancel", async (raw) => {
      const params = CancelPromptParams.parse(raw);
      denyIfReadonly(params.sessionId, "hydra-acp/prompt/cancel");
      const session = requireLiveSession(deps.manager, params.sessionId);
      return session.cancelQueuedPrompt(params.messageId);
    });

    // Force-cancel escalation: when the agent ignores session/cancel, this
    // tears the subprocess down (aborting the stuck turn) and respawns it
    // with history restored. Request-shaped so the client gets a reply.
    connection.onRequest("hydra-acp/session/force_cancel", async (raw) => {
      const params = SessionCancelParams.parse(raw);
      denyIfReadonly(params.sessionId, "hydra-acp/session/force_cancel");
      const session = requireLiveSession(deps.manager, params.sessionId);
      return session.forceCancel();
    });

    connection.onRequest("hydra-acp/session/presence", async (raw) => {
      const params = SessionPresenceParams.parse(raw);
      const att = state.attached.get(params.sessionId);
      if (!att) {
        throw rpcError(JsonRpcErrorCodes.SessionNotFound, "not attached to session");
      }
      const session = requireLiveSession(deps.manager, params.sessionId);
      session.setClientPresence(att.clientId, params.presentForMs);
      return {};
    });

    connection.onRequest("hydra-acp/prompt/update", async (raw) => {
      const params = UpdatePromptParams.parse(raw);
      denyIfReadonly(params.sessionId, "hydra-acp/prompt/update");
      const session = requireLiveSession(deps.manager, params.sessionId);
      return session.updateQueuedPrompt(params.messageId, params.prompt);
    });

    connection.onRequest("hydra-acp/prompt/amend", async (raw) => {
      const params = AmendPromptParams.parse(raw);
      denyIfReadonly(params.sessionId, "hydra-acp/prompt/amend");
      const att = state.attached.get(params.sessionId);
      if (!att) {
        throw rpcError(
          JsonRpcErrorCodes.SessionNotFound,
          "not attached to session",
        );
      }
      const session = requireLiveSession(deps.manager, params.sessionId);
      return session.amendPrompt(att.clientId, params);
    });

    // _session/steering: the pre-standard mid-turn steering extension
    // (claude-agent-acp, codex-acp). Deliberately its own handler, NOT
    // routed through the default forwarder below (which would forward
    // verbatim regardless of session state) — Session.steer() decides
    // per-call whether to forward natively or fall back to hydra's own
    // amend/queue machinery, and that decision must never be skipped.
    connection.onRequest("_session/steering", async (raw) => {
      const params = SteeringParams.parse(raw);
      denyIfReadonly(params.sessionId, "_session/steering");
      const att = state.attached.get(params.sessionId);
      if (!att) {
        throw rpcError(
          JsonRpcErrorCodes.SessionNotFound,
          "not attached to session",
        );
      }
      let session = deps.manager.get(params.sessionId);
      if (!session) {
        // Mirror session/prompt's cold-resurrect: the session was killed
        // while this WS connection stayed attached. steer() already
        // falls through to a plain prompt() when no turn is in flight,
        // which is always true right after resurrection, so this turns a
        // steer into a dead session into a normal send instead of a
        // hard failure.
        const fromDisk = await deps.manager.loadFromDisk(params.sessionId);
        if (!fromDisk) {
          throw rpcError(
            JsonRpcErrorCodes.SessionNotFound,
            `session ${params.sessionId} not found`,
          );
        }
        session = await resurrectFromDisk(deps, fromDisk);
        const client = bindClientToSession(
          connection,
          session,
          state,
          undefined,
          att.clientId,
        );
        await session.attach(client, "none");
      }
      return session.steer(att.clientId, params);
    });

    // session/resume: attach without replaying prior turns. Same
    // request/response shape as session/load; the only difference is
    // that we don't stream the buffered `replay` notifications. Used
    // by clients (e.g. agent-shell with `restore-verbosity 'minimal`)
    // that want to reconnect without re-rendering history.
    connection.onRequest("session/resume", async (raw) => {
      const rawObj = (raw ?? {}) as Record<string, unknown>;
      const rawSessionId =
        typeof rawObj.sessionId === "string" ? rawObj.sessionId : undefined;
      if (!rawSessionId) {
        throw rpcError(
          JsonRpcErrorCodes.InvalidParams,
          "session/resume requires sessionId",
        );
      }
      const sessionId =
        (await deps.manager.resolveCanonicalId(rawSessionId)) ?? rawSessionId;
      let session = deps.manager.get(sessionId);
      if (!session) {
        const fromDisk = await deps.manager.loadFromDisk(sessionId);
        if (!fromDisk) {
          throw rpcError(
            JsonRpcErrorCodes.SessionNotFound,
            `session ${rawSessionId} not found in memory or on disk`,
          );
        }
        session = await resurrectFromDisk(deps, fromDisk);
      }
      evictPriorAttachment(state, session, session.sessionId);
      const client = bindClientToSession(connection, session, state);
      await session.attach(client, "pending_only");
      state.attached.set(session.sessionId, {
        sessionId: session.sessionId,
        clientId: client.clientId,
        readonly: false,
      });
      session.replayPendingPermissions(client);
      const modesPayload = buildModesPayload(session);
      const modelsPayload = buildModelsPayload(session);
      return {
        sessionId: session.sessionId,
        ...(modesPayload ? { modes: modesPayload } : {}),
        ...(modelsPayload ? { models: modelsPayload } : {}),
        configOptions: session.buildConfigOptions(),
        _meta: buildResponseMeta(deps.manager, session, {
          clientId: client.clientId,
        }),
      };
    });

    connection.onRequest("session/load", async (raw) => {
      const rawObj = (raw ?? {}) as Record<string, unknown>;
      const rawSessionId =
        typeof rawObj.sessionId === "string" ? rawObj.sessionId : undefined;
      if (!rawSessionId) {
        throw rpcError(
          JsonRpcErrorCodes.InvalidParams,
          "session/load requires sessionId",
        );
      }
      const sessionId =
        (await deps.manager.resolveCanonicalId(rawSessionId)) ?? rawSessionId;
      let session = deps.manager.get(sessionId);
      if (!session) {
        const fromDisk = await deps.manager.loadFromDisk(sessionId);
        if (!fromDisk) {
          throw rpcError(
            JsonRpcErrorCodes.SessionNotFound,
            `session ${rawSessionId} not found in memory or on disk`,
          );
        }
        session = await resurrectFromDisk(deps, fromDisk);
      }
      evictPriorAttachment(state, session, session.sessionId);
      const client = bindClientToSession(connection, session, state);
      const { entries: replay } = await session.attach(client, "full");
      state.attached.set(session.sessionId, {
        sessionId: session.sessionId,
        clientId: client.clientId,
        readonly: false,
      });
      for (const note of replay) {
        if (connection.isClosed()) {
          break;
        }
        await connection
          .notify(
            note.method,
            withFrameSeq(withRecordedAt(note.params, note.recordedAt), note.seq),
          )
          .catch(() => undefined);
      }
      session.replayPendingPermissions(client);
      const modesPayload = buildModesPayload(session);
      const modelsPayload = buildModelsPayload(session);
      return {
        sessionId: session.sessionId,
        ...(modesPayload ? { modes: modesPayload } : {}),
        ...(modelsPayload ? { models: modelsPayload } : {}),
        configOptions: session.buildConfigOptions(),
        // session/load is a core ACP spec method: clientId rides under
        // _meta["hydra-acp"] (not top-level), same as session/new. Lets
        // deferred-echo clients recognize their own broadcasts.
        _meta: buildResponseMeta(deps.manager, session, {
          clientId: client.clientId,
        }),
      };
    });

    // Validate session/set_model against the session's cached
    // availableModels before forwarding to the agent. Originally
    // this fell through to the default handler (transparent forward),
    // but that let cross-agent set_model requests through — e.g. an
    // emacs agent-shell client that thinks it's talking to claude-acp
    // would send `modelId: "claude-opus-4-7[1m]"` to an opencode
    // session, which opencode would silently accept as `{ providerID:
    // "claude-opus-4-7[1m]", modelID: "" }` and then return end_turn
    // instantly for every subsequent prompt (no agent_message_chunks,
    // no error — the worst possible failure mode). Validating against
    // the agent's own advertised list catches it cleanly and surfaces
    // an actionable JSON-RPC error.
    //
    // When the agent never advertised any models (availableModels
    // empty), we pass-through with a log line — better to defer to the
    // agent's own validation than block a model id we don't recognize.
    connection.onRequest("session/set_model", async (rawParams) => {
      const sessionIdField = (rawParams as { sessionId?: unknown } | undefined)
        ?.sessionId;
      if (typeof sessionIdField === "string") {
        denyIfReadonly(sessionIdField, "session/set_model");
      }
      const decision = decideSetModel(rawParams, deps.manager);
      if (decision.kind === "error") {
        app.log.warn(decision.logMessage);
        throw rpcError(decision.code, decision.message);
      }
      if (decision.kind === "no_op") {
        // Validation failed but the session has a current model — keep
        // the client transparent. Resync its local view with what the
        // session is actually on, then return success without forwarding.
        // Originating client gets the notification directly; other
        // attached clients aren't affected (their view never changed).
        app.log.warn(decision.logMessage);
        await connection
          .notify("session/update", {
            sessionId: decision.sessionId,
            update: {
              sessionUpdate: "_hydra_current_model_update",
              currentModel: decision.currentModel,
            },
          })
          .catch(() => undefined);
        return null;
      }
      app.log.info(decision.logMessage);
      const { modelId } = decision;
      // Forward the resolved modelId (may differ from the requested one
      // when a bare id resolved to a provider-prefixed advertised id).
      // forwardModelChange picks the verb the agent actually implements
      // (session/set_model vs session/set_config_option) — see
      // core/model-verb.ts.
      const result = await decision.session.forwardModelChange(
        modelId,
        rawParams as Record<string, unknown>,
      );
      // The reply carries the agent's other dimensions rebuilt for the new
      // model (claude-acp rebuilds effort per model and shows/hides Fast).
      // Apply before applyModelChange, whose broadcast would otherwise
      // carry the pre-switch set.
      decision.session.applyAgentConfigOptionResponse(result, "model");
      // Mirror set_mode: apply the change daemon-side so all attached clients
      // (including the originator) receive a current_model_update immediately,
      // regardless of whether the agent emits one on its own.
      decision.session.applyModelChange(modelId);
      return result;
    });

    // session/set_mode: forward to the agent then immediately apply the
    // mode change on the daemon-side Session. The agent does not emit a
    // current_mode_update notification after session/set_mode, so without
    // this intercept Session.currentMode would stay stale and meta.json
    // would never be updated — meaning the mode reverts to "default" on
    // every daemon restart.
    connection.onRequest("session/set_mode", async (rawParams) => {
      const params = rawParams as { sessionId?: unknown; modeId?: unknown } | undefined;
      const sessionIdField = params?.sessionId;
      if (typeof sessionIdField === "string") {
        denyIfReadonly(sessionIdField, "session/set_mode");
      }
      if (!params || typeof params.sessionId !== "string") {
        throw rpcError(
          JsonRpcErrorCodes.InvalidParams,
          "session/set_mode requires string sessionId",
        );
      }
      if (typeof params.modeId !== "string") {
        throw rpcError(
          JsonRpcErrorCodes.InvalidParams,
          "session/set_mode requires string modeId",
        );
      }
      const session = requireLiveSession(deps.manager, params.sessionId);
      const result = await session.forwardRequest("session/set_mode", rawParams);
      // Agent doesn't broadcast current_mode_update after set_mode, so
      // apply the change directly so persistence and attach-response meta
      // stay accurate.
      session.applyModeChange(params.modeId);
      return result;
    });

    // session/set_config_option: the spec-preferred unified config setter.
    // hydra exposes mode/model (when known) and the hydra-native `agent`
    // selector via configOptions, so this dispatches by configId onto the
    // existing per-dimension machinery: agent → swap, mode → set_mode,
    // model → set_model. Per spec the response carries the complete,
    // updated configOptions snapshot.
    connection.onRequest("session/set_config_option", async (rawParams) => {
      const params = rawParams as
        | { sessionId?: unknown; configId?: unknown; value?: unknown }
        | undefined;
      const invalid = (msg: string): Error & { code: number } =>
        rpcError(JsonRpcErrorCodes.InvalidParams, msg);
      const sessionIdField = params?.sessionId;
      if (typeof sessionIdField === "string") {
        denyIfReadonly(sessionIdField, "session/set_config_option");
      }
      if (!params || typeof params.sessionId !== "string") {
        throw invalid("session/set_config_option requires string sessionId");
      }
      if (typeof params.configId !== "string") {
        throw invalid("session/set_config_option requires string configId");
      }
      if (typeof params.value !== "string") {
        throw invalid("session/set_config_option requires string value");
      }
      const session = requireLiveSession(deps.manager, params.sessionId);
      // Validate configId + value against the live snapshot so we never
      // dispatch an option hydra isn't currently offering.
      const option = session
        .buildConfigOptions()
        .find((o) => o.id === params.configId);
      if (!option) {
        throw invalid(
          `unknown configId ${JSON.stringify(params.configId)} for this session`,
        );
      }
      if (!option.options.some((v) => v.value === params.value)) {
        throw invalid(
          `value ${JSON.stringify(params.value)} is not valid for configId ${JSON.stringify(params.configId)}`,
        );
      }
      switch (params.configId) {
        case "model": {
          if (params.value !== session.currentModel) {
            // Reply first: it rebuilds effort/Fast for the new model, and
            // applyModelChange is what broadcasts them.
            const reply = await session.forwardModelChange(params.value);
            session.applyAgentConfigOptionResponse(reply, "model");
          }
          session.applyModelChange(params.value);
          break;
        }
        case "mode": {
          if (params.value !== session.currentMode) {
            await session.forwardRequest("session/set_mode", {
              sessionId: params.sessionId,
              modeId: params.value,
            });
          }
          session.applyModeChange(params.value);
          break;
        }
        case "agent": {
          // No-op when already on the requested agent (a swap to the same
          // id would throw); just resync the client with the full snapshot.
          if (params.value !== session.agentId) {
            await session.setAgent(params.value);
          }
          break;
        }
        default: {
          // Anything else in the snapshot came from the agent's own
          // configOptions (effort, thought_level, whatever it invents), so
          // it's the agent's to apply: forward it. This mirrors the text
          // path in Session.runConfigCommand, which has always forwarded
          // the tail case. Without it a dimension hydra advertises as
          // settable is refused over WS but accepted via
          // `/hydra config <id> <value>`.
          const response = await session.forwardRequest(
            "session/set_config_option",
            {
              sessionId: params.sessionId,
              configId: params.configId,
              value: params.value,
            },
          );
          // The agent's reply is the only word on the new value — it
          // emits no separate config_option_update notification for this
          // call. Without applying it here, the snapshot below would echo
          // back whatever was already cached instead of what was just set.
          // The return below only reaches the caller, so the other attached
          // clients need the broadcast.
          if (session.applyAgentConfigOptionResponse(response, params.configId)) {
            session.broadcastConfigOptions();
          }
        }
      }
      return { configOptions: session.buildConfigOptions() };
    });

    connection.setDefaultHandler(async (rawParams, method) => {
      // Two method namespaces fall through to the transformer chain when
      // no explicit handler claimed them above:
      //
      //   session/*    — standard ACP session methods (e.g. set_model,
      //                  set_mode). Tail dispatches to the agent.
      //   hydra-acp/*  — vendor-prefixed methods that transformers may
      //                  invent and intercept (e.g. clarifier's
      //                  hydra-acp/question/answer). Any transformer in
      //                  the chain that declared `request:<method>` as
      //                  an intercept will be given a chance to reply
      //                  with `{action: "stop", payload}`.
      //
      // Exception: the daemon ships explicit handlers for a fixed set of
      // `hydra-acp/*` methods that are gated to transformer-kind
      // connections. For non-transformer callers those explicit handlers
      // aren't registered, so the call reaches this default handler.
      // Returning MethodNotFound (rather than chain-routing) preserves
      // the security contract that these methods are unavailable to
      // non-transformer callers.
      const TRANSFORMER_ONLY_HYDRA_ACP_METHODS: ReadonlySet<string> =
        new Set<string>([
          "hydra-acp/attention/set",
          "hydra-acp/attention/clear",
        ]);
      const isSession = method.startsWith("session/");
      const isHydraAcp = method.startsWith("hydra-acp/");
      if (
        (!isSession && !isHydraAcp) ||
        rawParams === null ||
        typeof rawParams !== "object" ||
        TRANSFORMER_ONLY_HYDRA_ACP_METHODS.has(method)
      ) {
        throw rpcError(
          JsonRpcErrorCodes.MethodNotFound,
          `Method not found: ${method}`,
        );
      }
      const sessionId = (rawParams as { sessionId?: unknown }).sessionId;
      if (typeof sessionId !== "string") {
        throw rpcError(
          JsonRpcErrorCodes.MethodNotFound,
          `Method not found: ${method}`,
        );
      }
      // Any unhandled method that reaches the default forwarder is
      // potentially state-changing (the read-only-safe methods all have
      // explicit handlers above). Reject for read-only attachments
      // before forwarding to the agent.
      denyIfReadonly(sessionId, method);
      const session = requireLiveSession(deps.manager, sessionId);
      return session.forwardRequest(method, rawParams);
    });
  });
}

// Build a callback that forwards agent install progress events as
// hydra-acp/agents/install_progress notifications on the originating WS
// connection. Per-request — each session/new or session/attach handler
// gets its own forwarder, isolated from any other concurrent install
// running on the same daemon. Notifies are fire-and-forget; failures
// (e.g. client already disconnected mid-download) are swallowed so the
// install itself isn't disrupted.
//
// Handle the ACP `authenticate` JSON-RPC request. Resolves a target
// child agent (by sessionId → agentId → defaultAgent), validates the
// requested methodId against the child's advertised authMethods, and
// forwards the call. On success the agent stays alive so a follow-up
// session/new can reuse the now-authenticated channel; we never call
// agent.kill() here. AUTH_REQUIRED bubbled out of the child is enriched
// with hydra's _meta envelope identically to the session-load path.
//
// Exported so the unit test can drive it without a live WS.
export async function handleAuthenticate(
  raw: unknown,
  deps: Pick<AcpWsDeps, "manager" | "defaultAgent">,
): Promise<unknown> {
  const params = (raw ?? {}) as {
    methodId?: unknown;
    _meta?: { "hydra-acp"?: { agentId?: unknown; sessionId?: unknown } };
  };
  if (typeof params.methodId !== "string" || params.methodId.length === 0) {
    throw rpcError(
      JsonRpcErrorCodes.InvalidParams,
      "authenticate requires a non-empty methodId string",
    );
  }
  const methodId = params.methodId;
  const hydraMeta = params._meta?.["hydra-acp"];
  const targetSessionId =
    typeof hydraMeta?.sessionId === "string" ? hydraMeta.sessionId : undefined;
  const targetAgentId =
    typeof hydraMeta?.agentId === "string" ? hydraMeta.agentId : undefined;

  let agent =
    targetSessionId !== undefined
      ? deps.manager.getAgentForSession(targetSessionId)
      : undefined;
  if (!agent || !agent.isAlive()) {
    const spawnId = targetAgentId ?? deps.defaultAgent;
    agent = await deps.manager.bootstrapAgentForAuth(spawnId);
  }

  const methods = agent.authMethods ?? [];
  const method = methods.find((m) => m.id === methodId);
  if (!method) {
    const validIds = methods.map((m) => m.id);
    throw rpcError(
      JsonRpcErrorCodes.InvalidParams,
      `authenticate: methodId ${JSON.stringify(methodId)} is not advertised by agent ${agent.agentId}; valid: [${validIds.map((id) => JSON.stringify(id)).join(", ")}]`,
    );
  }

  const metaType = method._meta?.type;
  const terminalAuthMeta = (() => {
    const ta = method._meta?.["terminal-auth"];
    if (ta && typeof ta === "object" && !Array.isArray(ta)) {
      return ta as Record<string, unknown>;
    }
    return undefined;
  })();
  const effectiveType: "agent" | "terminal" =
    method.type ??
    (metaType === "agent" || metaType === "terminal"
      ? (metaType as "agent" | "terminal")
      : terminalAuthMeta !== undefined
        ? "terminal"
        : "agent");

  if (effectiveType === "terminal") {
    // Two arg-shapes the agent might send, with different semantics:
    //
    //   A. method._meta["terminal-auth"].args — full replacement. The
    //      agent has handed us the *complete* arg list to drive its
    //      auth subcommand (e.g. opencode emits ["auth","login"], which
    //      must NOT be prefixed by the registry's ACP-mode `acp` arg).
    //   B. method.args (spec) or method._meta.args (legacy hydra) —
    //      suffix appended to the agent's normal launch args (e.g.
    //      claude-acp's ["--cli","auth","login","--claudeai"] appended
    //      to its npx invocation).
    //
    // (A) takes priority because it's the most explicit contract.
    const validateArgs = (raw: unknown, source: string): string[] => {
      if (!Array.isArray(raw)) {
        throw rpcError(
          JsonRpcErrorCodes.InvalidParams,
          `authenticate: method ${JSON.stringify(methodId)} ${source} must be a string[]; got ${raw === null ? "null" : typeof raw}`,
        );
      }
      for (const a of raw) {
        if (typeof a !== "string") {
          throw rpcError(
            JsonRpcErrorCodes.InvalidParams,
            `authenticate: method ${JSON.stringify(methodId)} ${source} must be string[]; got non-string entry ${JSON.stringify(a)}`,
          );
        }
      }
      return raw as string[];
    };

    const plan = await deps.manager.planSpawnForAgent(agent.agentId);
    let finalCommand: string;
    let finalArgs: string[];
    if (terminalAuthMeta?.args !== undefined) {
      // The agent has handed us a complete spawn plan in
      // _meta["terminal-auth"]. Honor its command when it's an absolute
      // path (claude-acp emits process.execPath, which sidesteps the
      // npx wrapper that would otherwise eat unknown flags like
      // --claudeai). For PATH-relative names (opencode emits "opencode"),
      // fall back to plan.command since the agent's binary may live in
      // ~/.hydra-acp/agents/ rather than on $PATH.
      const suppliedCommand =
        typeof terminalAuthMeta.command === "string"
          ? terminalAuthMeta.command
          : undefined;
      finalCommand =
        suppliedCommand !== undefined && path.isAbsolute(suppliedCommand)
          ? suppliedCommand
          : plan.command;
      finalArgs = validateArgs(
        terminalAuthMeta.args,
        '_meta["terminal-auth"].args',
      );
    } else {
      const suffixSource =
        method.args !== undefined
          ? { raw: method.args, label: "args" }
          : method._meta?.args !== undefined
            ? { raw: method._meta.args, label: "_meta.args" }
            : undefined;
      const extraArgs =
        suffixSource !== undefined
          ? validateArgs(suffixSource.raw, suffixSource.label)
          : [];
      finalCommand = plan.command;
      finalArgs = [...plan.args, ...extraArgs];
    }
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === "string") {
        env[k] = v;
      }
    }
    Object.assign(env, plan.env);
    // Terminal-auth typically writes to the agent's own dotfile dir, so
    // run from the user's home rather than any session cwd.
    const cwd = os.homedir();
    // Log keys only — never log env values (may contain secrets).
    // eslint-disable-next-line no-console
    console.error(
      `[authenticate] terminal-auth requested agentId=${agent.agentId} methodId=${methodId}`,
    );
    return {
      kind: "terminal",
      command: finalCommand,
      args: finalArgs,
      env,
      cwd,
    };
  }

  try {
    return await agent.connection.request("authenticate", { methodId });
  } catch (err) {
    throw enrichAuthRequired(err, agent);
  }
}

// Standard ACP `logout`: end the current authenticated state on the
// upstream agent so a subsequent session/new requires re-auth.
// Stabilized 2026-05-22. Spec params are literally `{}`; hydra
// extends with an optional `_meta["hydra-acp"].{agentId,sessionId}`
// disambiguator because hydra proxies to N different upstream agents
// with independent auth, and bare `{}` doesn't say which one.
// Mirrors handleAuthenticate's routing: session hint > agent hint >
// defaultAgent, bootstrap if none is live so the user can log out
// without first spawning a real session. The spec explicitly does
// not guarantee what happens to already-running sessions after
// logout — hydra leaves them alone and lets attached clients
// discover auth failures naturally on the next authenticated call.
// Hydra's own bearer token (~/.hydra-acp/auth-token) is transport
// auth and is deliberately untouched here.
export async function handleLogout(
  raw: unknown,
  deps: Pick<AcpWsDeps, "manager" | "defaultAgent">,
): Promise<unknown> {
  const params = (raw ?? {}) as {
    _meta?: { "hydra-acp"?: { agentId?: unknown; sessionId?: unknown } };
  };
  const hydraMeta = params._meta?.["hydra-acp"];
  const targetSessionId =
    typeof hydraMeta?.sessionId === "string" ? hydraMeta.sessionId : undefined;
  const targetAgentId =
    typeof hydraMeta?.agentId === "string" ? hydraMeta.agentId : undefined;

  let agent =
    targetSessionId !== undefined
      ? deps.manager.getAgentForSession(targetSessionId)
      : undefined;
  if (!agent || !agent.isAlive()) {
    const spawnId = targetAgentId ?? deps.defaultAgent;
    agent = await deps.manager.bootstrapAgentForAuth(spawnId);
  }

  // Pass through to the upstream. If the selected agent kind doesn't
  // implement logout (older ACP version), the error surfaces to the
  // client verbatim — hydra advertises auth.logout at the daemon
  // level but can't guarantee every upstream implements it.
  return await agent.connection.request("logout", {});
}

// Exported for unit testing — the WS layer is the only production
// consumer.
export function makeInstallProgressForwarder(
  connection: JsonRpcConnection,
): (event: AgentInstallProgress) => void {
  return (event) => {
    const payload: AgentInstallProgressParams = {
      agentId: event.agentId,
      version: event.version,
      source: event.source,
      phase: event.phase,
    };
    if ("receivedBytes" in event) {
      payload.receivedBytes = event.receivedBytes;
    }
    if ("totalBytes" in event) {
      payload.totalBytes = event.totalBytes;
    }
    if ("packageSpec" in event) {
      payload.packageSpec = event.packageSpec;
    }
    void connection
      .notify(AGENT_INSTALL_PROGRESS_METHOD, payload)
      .catch(() => undefined);
  };
}

// Spec-shaped `modes` payload for session/new and session/attach responses.
// Per zNewSessionResponse in the ACP SDK, the response should include a
// top-level `modes: { currentModeId, availableModes: SessionMode[] }`.
// Hydra exposes its tracked modes here so generic clients (agent-shell, Zed)
// see the mode list without needing to read hydra's `_meta` namespace.
// Returns undefined when the session has no advertised modes — in that
// case we omit the field entirely (the schema is `.nullish()`).
function buildModesPayload(
  session: Session,
):
  | {
      currentModeId: string;
      availableModes: Array<{ id: string; name: string; description?: string }>;
    }
  | undefined {
  const modes = session.availableModes();
  if (modes.length === 0) {
    return undefined;
  }
  const availableModes = modes.map((m) => {
    const out: { id: string; name: string; description?: string } = {
      id: m.id,
      // ACP spec requires `name` — fall back to id when the agent didn't
      // supply one so we never emit an invalid SessionMode.
      name: m.name ?? m.id,
    };
    if (m.description !== undefined) {
      out.description = m.description;
    }
    return out;
  });
  // If we never observed a current mode (e.g. agent emits only the list and
  // not a current_mode_update), point at the first mode so the spec field
  // is non-empty rather than dropping `currentModeId` entirely.
  const currentModeId = session.currentMode ?? modes[0]!.id;
  return { currentModeId, availableModes };
}

// Spec-shaped `models` payload for session/new, session/attach, and
// session/load responses. Mirrors buildModesPayload: surfaces the
// agent's advertised model list on a `models: { currentModelId,
// availableModels }` field so generic ACP clients (agent-shell, Zed)
// see the picker without needing to read hydra's `_meta` namespace.
// Without this, an attaching client only sees the agent's models if
// the agent re-emits a current_model_update notification after the
// response goes out — which most agents don't do on attach.
function buildModelsPayload(
  session: Session,
):
  | {
      currentModelId: string;
      availableModels: Array<{
        modelId: string;
        name?: string;
        description?: string;
      }>;
    }
  | undefined {
  const models = session.availableModels();
  if (models.length === 0) {
    return undefined;
  }
  const availableModels = models.map((m) => {
    const out: { modelId: string; name?: string; description?: string } = {
      modelId: m.modelId,
    };
    if (m.name !== undefined) {
      out.name = m.name;
    }
    if (m.description !== undefined) {
      out.description = m.description;
    }
    return out;
  });
  // Mirror modes: if we never observed a current model, point at the
  // first one so the spec field stays non-empty. Most agents do send
  // a current model, so this is a defensive fallback.
  const currentModelId = session.currentModel ?? models[0]!.modelId;
  return { currentModelId, availableModels };
}

// Pure decision function for the session/set_model handler — extracted
// so the validation logic can be unit-tested without spinning a real
// WebSocket. Three outcomes:
//   - `ok`: forward to the agent (the modelId validates, or no list to
//     validate against).
//   - `no_op`: validation failed but the session already has a current
//     model set. Caller resyncs the originating client by emitting a
//     current_model_update for the actual current model and returns
//     success without forwarding. This preserves transparency for
//     unsophisticated clients (notably emacs agent-shell) that
//     auto-fire set_model on connect with a hardcoded provider id —
//     they get a clean reply, the session keeps working, and their
//     local picker resyncs to whatever the agent is actually on.
//   - `error`: outright reject. Reserved for malformed params and the
//     pathological case where the agent never told us a current model
//     and the requested id isn't valid either (genuinely nothing to
//     fall back to).
// Whether a session/attach resume hint may override what's on disk.
//
// A reconnecting client sends the upstream id it last saw, and the
// resurrect path prefers it over the record on the theory that the
// client's view is fresher than the last flush. That's right for the
// case hints exist for — a daemon killed before persisting — and
// exactly backwards for a rotation the DAEMON performed. Compaction,
// agent switch and workspace enter/leave all mint a new upstream
// without ever telling the client, so its hint still names the
// pre-rotation session. Taking it silently undoes the rotation: the
// session resurrects on the old upstream, the response hands that id
// back to the client, and both sides settle on it with no error, no
// rollback event, and nothing left to repair from. A compaction dies
// this way at the next daemon restart, which is how two of them were
// lost before this guard existed.
//
// `upstreamGenerations` breaks the tie. An id recorded there that is
// not the current one is a generation this session has demonstrably
// moved off, so disk knows about a rotation the hint predates and is
// the fresher of the two. An id absent from the chain is still
// honored — that's the crash-before-flush case, where the client
// really does know something disk doesn't. Only provable staleness
// costs a hint its authority.
//
// The handler in registerAcpWsEndpoint is the only production
// consumer; tests drive it directly to avoid spinning a WebSocket.
export type ResumeHintDecision =
  | { kind: "none" }
  | { kind: "honor" }
  | { kind: "ignore"; logMessage: string };

export async function decideResumeHint(
  lookupId: string,
  hints: SessionResumeHints | undefined,
  recordUpstreamSessionId: string | undefined,
  manager: SessionManager,
): Promise<ResumeHintDecision> {
  if (!hints) {
    return { kind: "none" };
  }
  const retired = await manager.isRetiredGeneration(
    lookupId,
    hints.upstreamSessionId,
  );
  if (!retired) {
    return { kind: "honor" };
  }
  return {
    kind: "ignore",
    logMessage:
      `session/attach ignoring stale resume hint sessionId=${lookupId} ` +
      `hintUpstream=${hints.upstreamSessionId} ` +
      `recordUpstream=${recordUpstreamSessionId} (retired generation)`,
  };
}

export type SetModelDecision =
  // `modelId` is the id to forward — equal to the requested id for an
  // exact match or passthrough, or the advertised id a fuzzy request
  // resolved to (e.g. "claude-opus-4-7" → "anthropic/claude-opus-4-7").
  | { kind: "ok"; session: Session; modelId: string; logMessage: string }
  | {
      kind: "no_op";
      session: Session;
      sessionId: string;
      currentModel: string;
      logMessage: string;
    }
  | { kind: "error"; code: number; message: string; logMessage: string };

export function decideSetModel(
  rawParams: unknown,
  manager: SessionManager,
): SetModelDecision {
  if (!rawParams || typeof rawParams !== "object") {
    return {
      kind: "error",
      code: JsonRpcErrorCodes.InvalidParams,
      message: "session/set_model requires params",
      logMessage: "session/set_model rejected: params not an object",
    };
  }
  const params = rawParams as { sessionId?: unknown; modelId?: unknown };
  if (typeof params.sessionId !== "string") {
    return {
      kind: "error",
      code: JsonRpcErrorCodes.InvalidParams,
      message: "session/set_model requires string sessionId",
      logMessage: "session/set_model rejected: missing/non-string sessionId",
    };
  }
  if (typeof params.modelId !== "string") {
    return {
      kind: "error",
      code: JsonRpcErrorCodes.InvalidParams,
      message: "session/set_model requires string modelId",
      logMessage: `session/set_model rejected: missing/non-string modelId sessionId=${params.sessionId}`,
    };
  }
  const session = manager.get(params.sessionId);
  if (!session) {
    return {
      kind: "error",
      code: JsonRpcErrorCodes.SessionNotFound,
      message: `session ${params.sessionId} not found`,
      logMessage: `session/set_model rejected: session not found sessionId=${params.sessionId}`,
    };
  }
  const advertised = session.availableModels();
  const resolution = resolveModelId(params.modelId, advertised);
  if (resolution.kind === "none") {
    // Agent never told us its model list. Forward and trust the agent's
    // own validation (or its silence). The log line lets the operator
    // distinguish pass-through events from validated ones when triaging.
    return {
      kind: "ok",
      session,
      modelId: params.modelId,
      logMessage: `session/set_model passthrough (no availableModels) sessionId=${params.sessionId} modelId=${JSON.stringify(params.modelId)}`,
    };
  }
  if (resolution.kind === "exact") {
    return {
      kind: "ok",
      session,
      modelId: params.modelId,
      logMessage: `session/set_model accepted sessionId=${params.sessionId} modelId=${JSON.stringify(params.modelId)}`,
    };
  }
  if (resolution.kind === "resolved") {
    return {
      kind: "ok",
      session,
      modelId: resolution.modelId,
      logMessage: `session/set_model resolved sessionId=${params.sessionId} requested=${JSON.stringify(params.modelId)} → ${JSON.stringify(resolution.modelId)}`,
    };
  }
  // ambiguous or unknown: nothing safe to forward.
  const known = advertised.map((m) => m.modelId).join(", ");
  const detail =
    resolution.kind === "ambiguous"
      ? `ambiguous (trailing-segment matches [${resolution.candidates.join(", ")}])`
      : `not in availableModels`;
  // If the session already has a current model, fall back to no_op
  // semantics: tell the client "ok" without forwarding, and have the
  // handler resync the client's local view via a current_model_update
  // notification. The session keeps working on whatever it was; no
  // garbage gets persisted upstream.
  if (session.currentModel !== undefined && session.currentModel.length > 0) {
    return {
      kind: "no_op",
      session,
      sessionId: params.sessionId,
      currentModel: session.currentModel,
      logMessage: `session/set_model no_op (resyncing client) sessionId=${params.sessionId} requested=${JSON.stringify(params.modelId)} ${detail} actual=${JSON.stringify(session.currentModel)} agentId=${session.agentId} known=[${known}]`,
    };
  }
  // No current model to fall back to — refusing here is the safest
  // option. This is rare in practice: an agent that advertises an
  // availableModels list but no current model is unusual.
  return {
    kind: "error",
    code: JsonRpcErrorCodes.InvalidParams,
    message: `model "${params.modelId}" is ${detail === "not in availableModels" ? "not in this session's availableModels" : detail} (agent ${session.agentId}); known models: ${known}`,
    logMessage: `session/set_model rejected sessionId=${params.sessionId} modelId=${JSON.stringify(params.modelId)} ${detail} agentId=${session.agentId} known=[${known}] (no current model to fall back to)`,
  };
}

export interface TransformerAttachDeps {
  manager: { get(sessionId: string): Session | undefined };
  transformers?: { resolveChain(names: string[]): TransformerRef[] };
}

// Handler for `hydra-acp/transformer/attach`. Extracted from the inline
// connection.onRequest registration so it's directly unit-testable. A
// transformer can only attach itself: callerName is wired in from the
// authenticated processIdentity at the call site, never read from the
// request payload. The target session must be live (`SessionNotFound`
// is returned for cold sessions). Transformers that need to operate on
// a cold session should wait for it to come live via natural client
// interaction, or wake it with `hydra-acp/session/load`.
//
// See PROTOCOL.md for the spec.
export async function handleTransformerAttach(
  rawParams: unknown,
  callerName: string,
  deps: TransformerAttachDeps,
): Promise<{ ok: true }> {
  const params = (rawParams ?? {}) as { sessionId?: unknown };
  const sessionId = typeof params.sessionId === "string"
    ? params.sessionId
    : undefined;
  if (!sessionId) {
    throw rpcError(
      JsonRpcErrorCodes.InvalidParams,
      "transformer/attach requires sessionId",
    );
  }
  if (!deps.transformers) {
    throw rpcError(
      JsonRpcErrorCodes.InternalError,
      "transformer manager not configured",
    );
  }
  const ref = deps.transformers.resolveChain([callerName])[0];
  if (!ref) {
    throw rpcError(
      JsonRpcErrorCodes.InternalError,
      `transformer ${callerName} is not connected (call hydra-acp/transformer/initialize first)`,
    );
  }
  const session = requireLiveSession(deps.manager, sessionId);
  session.addTransformer(ref);
  return { ok: true };
}

// Shared deps shape for attention handlers. Both set and clear resolve
// source from the caller's processIdentity.name at the call site — the
// params must NOT contain a `source` field (it is ignored if present).
export interface AttentionHandlerDeps {
  manager: { get(sessionId: string): Session | undefined };
}

// Handler for `hydra-acp/attention/set`. Only registered for transformer
// connections; non-transformer callers receive MethodNotFound via the
// default handler. Source is resolved from callerName (processIdentity.name)
// and MUST NOT be read from the request payload.
export async function handleAttentionSet(
  rawParams: unknown,
  callerName: string,
  deps: AttentionHandlerDeps,
): Promise<{ ok: true }> {
  const params = (rawParams ?? {}) as {
    sessionId?: unknown;
    reason?: unknown;
    payload?: unknown;
  };
  const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
  const reason = typeof params.reason === "string" ? params.reason : undefined;
  if (!sessionId) {
    throw rpcError(
      JsonRpcErrorCodes.InvalidParams,
      "hydra-acp/attention/set requires string sessionId",
    );
  }
  if (!reason) {
    throw rpcError(
      JsonRpcErrorCodes.InvalidParams,
      "hydra-acp/attention/set requires string reason",
    );
  }
  const session = requireLiveSession(deps.manager, sessionId);
  // callerName is wired from processIdentity.name at the call site;
  // ignore any `source` field in params — it is untrusted.
  session.setAttentionFlag(callerName, reason, params.payload);
  return { ok: true };
}

// Handler for `hydra-acp/attention/clear`. Same transformer-only gate
// and source resolution as handleAttentionSet.
export async function handleAttentionClear(
  rawParams: unknown,
  callerName: string,
  deps: AttentionHandlerDeps,
): Promise<{ ok: true }> {
  const params = (rawParams ?? {}) as {
    sessionId?: unknown;
    reason?: unknown;
  };
  const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
  const reason = typeof params.reason === "string" ? params.reason : undefined;
  if (!sessionId) {
    throw rpcError(
      JsonRpcErrorCodes.InvalidParams,
      "hydra-acp/attention/clear requires string sessionId",
    );
  }
  if (!reason) {
    throw rpcError(
      JsonRpcErrorCodes.InvalidParams,
      "hydra-acp/attention/clear requires string reason",
    );
  }
  const session = requireLiveSession(deps.manager, sessionId);
  session.clearAttentionFlag(callerName, reason);
  return { ok: true };
}

// Viewer-mode _meta builder. Mirrors buildResponseMeta but reads from the
// on-disk ResurrectParams shape since no Session instance exists in
// manager.sessions for a read-only cold attach. The session stays cold:
// status is "cold", attachedClients 0, and the live-only clock/queue
// fields (turnStartedAt, queue, agentCapabilities) are never populated.
// Routes through buildHydraSessionMeta so the field set and naming stay
// identical to session/list and the live attach/new response.
function buildViewerResponseMeta(
   fromDisk: ResurrectParams,
 ): Record<string, unknown> {
   const entry: SessionListEntry = {
     sessionId: fromDisk.hydraSessionId,
     upstreamSessionId: fromDisk.upstreamSessionId,
     cwd: fromDisk.cwd,
     // cwd for an isolated session is the workspace, which cannot say
     // which project it belongs to. A viewer that gets one without the
     // other renders a session sitting in an anonymous hash directory.
     workspace: fromDisk.workspace,
     title: fromDisk.title,
     agentId: fromDisk.agentId,
     currentModel: fromDisk.currentModel,
     // fromDisk carries the persisted SPLIT; SessionListEntry is a wire
     // shape and needs the collapsed lifetime total.
     currentUsage: collapseUsage(fromDisk.currentUsage),
     forkedFromSessionId: fromDisk.forkedFromSessionId,
     forkedFromMessageId: fromDisk.forkedFromMessageId,
     forkSynthesisState: fromDisk.forkSynthesisState,
     originatingClient: fromDisk.originatingClient,
     scheduledBy: fromDisk.scheduledBy,
     interactive: fromDisk.interactive,
     updatedAt: fromDisk.createdAt ?? new Date().toISOString(),
     attachedClients: 0,
     status: "cold",
     busy: false,
     armedTasks: 0,
     awaitingInput: false,
   };
  const extras: WarmSessionMetaExtras = {
    currentMode: fromDisk.currentMode,
    agentArgs: fromDisk.agentArgs,
    availableCommands: fromDisk.agentCommands,
    availableModes: fromDisk.agentModes,
    availableModels: fromDisk.agentModels,
    // A cold session has no agent, so nothing can be running. Stated
    // explicitly rather than omitted: absent would read as "daemon too old
    // to say" and leave a panel showing the previous incarnation's jobs.
    armedTaskList: [],
  };
  return { [HYDRA_META_KEY]: buildHydraSessionMeta(entry, extras) };
}

// Reconciled _meta builder for the live session/new, session/attach, and
// session/load responses. Derives the same SessionListEntry session/list
// emits (via manager.liveListEntry) so the triage fields — status, busy,
// awaitingInput, attachedClients, provenance — match across surfaces,
// then layers the live-only extras (palette, mode, turn clock, queue,
// agent capabilities) that only a resident session has. Agent-namespaced
// `_meta` passes through via mergeMeta.
//
// `clientId` is passed by the session/new and session/load callers (those
// are core ACP spec methods, so the per-attachment id can't ride at the
// top level); session/attach is RFD-track and keeps clientId top-level, so
// it doesn't pass one here.
function buildResponseMeta(
  manager: SessionManager,
  session: Session,
  opts: { clientId?: string; resurrected?: boolean } = {},
): Record<string, unknown> {
  const entry = manager.liveListEntry(session);
  // Snapshot state for the attaching client. Carries what would
  // otherwise come from history-replayed snapshot events
  // (current_model_update / current_mode_update / available_commands_update)
  // so a fresh attach has the right view from the get-go.
  const extras: WarmSessionMetaExtras = {
    clientId: opts.clientId,
    currentMode: session.currentMode,
    agentArgs: session.agentArgs,
    availableCommands: session.mergedAvailableCommands(),
    availableModes: session.availableModes(),
    availableModels: session.availableModels(),
    // Mid-turn at attach time: hand the client the original prompt's
    // recordedAt so it can boot directly into "busy · Ns" instead of
    // sitting on "ready" until the next live notification.
    turnStartedAt: session.turnStartedAt,
    // The underlying agent's own initialize-time capability claim, captured
    // verbatim. Lets capability-aware clients (cat --stream) pick the right
    // consumption surface without re-probing the agent.
    agentCapabilities: session.agentCapabilities,
    // Snapshot of the daemon-owned prompt queue. Lets a late attacher
    // paint queue chips for entries that landed before it joined without
    // waiting for new prompt_queue_added notifications. Omitted entirely
    // when the queue is empty (the common case).
    queue: session.queueSnapshot(),
    // The armed set, so a client can paint a list of running jobs on
    // attach rather than waiting for the next membership change to learn
    // their names. Sent even when empty: that is the signal that clears a
    // panel left over from a previous incarnation.
    armedTaskList: session.armedBackgroundTasks,
    ...(opts.resurrected === true ? { resurrected: true } : {}),
  };
  return mergeMeta(session.agentMeta, buildHydraSessionMeta(entry, extras));
}

function buildInitializeResult(): InitializeResult {
  return {
    protocolVersion: ACP_PROTOCOL_VERSION,
    agentInfo: { name: "hydra", version: HYDRA_VERSION },
    agentCapabilities: {
      // hydra is a transparent proxy: prompt blocks and MCP server configs are
      // forwarded to the underlying agent unchanged. We claim the union of
      // relevant capabilities; the agent ultimately decides what it accepts.
      promptCapabilities: {
        image: true,
        audio: true,
        embeddedContext: true,
      },
      mcpCapabilities: {
        http: true,
        sse: true,
      },
      loadSession: true,
      // Hydra advertises logout support at the daemon level. The
      // handler routes to the appropriate upstream agent (via
      // _meta["hydra-acp"].{agentId,sessionId}) and forwards. If the
      // selected upstream doesn't itself support logout, that error
      // surfaces to the client — consistent with how hydra advertises
      // the union of upstream capabilities for prompt/mcp too.
      auth: {
        logout: {},
      },
      sessionCapabilities: {
        attach: {},
        list: {},
        resume: {},
        // Hydra is the authoritative session registry to attached
        // clients — session/list is answered from ~/.hydra-acp/sessions,
        // not from the upstream agent. session/delete is served the
        // same way (close-if-live plus tombstone), so we advertise
        // support unconditionally regardless of what the upstream can do.
        delete: {},
        // session/close: kill the live upstream and free daemon-side
        // session resources, keep the on-disk record. Same rationale
        // as delete — hydra owns the session lifecycle, so we always
        // support it regardless of upstream capabilities.
        close: {},
        // Speculative-compat with the still-Draft session/fork RFD
        // (https://agentclientprotocol.com/rfds/session-fork). The RFD
        // reserves this object for future capability keys; hydra's fork
        // extras (forkAt, agentId swap, synthesis mode, model override)
        // are advertised separately under _meta["hydra-acp"].session.fork.
        fork: {},
      },
    },
    // Hydra is a proxy and has no provider auth of its own. The
    // downstream agent (claude-code, gemini, codex, ...) owns the real
    // OAuth/terminal flow, and its AUTH_REQUIRED errors surface back
    // through hydra at prompt-time. ACP requires authMethods to be
    // declared up front at initialize, before any session exists and
    // before a child agent is selected, so there's nothing concrete to
    // forward here — we advertise a single placeholder of type "agent"
    // so registries/clients that gate on AUTHENTICATION.md see a
    // structurally valid entry. (The WS bearer token used by remote
    // clients is a transport detail, not an ACP authMethod, and is not
    // surfaced here.)
    authMethods: [
      {
        id: "proxy",
        name: "Hydra proxy",
        type: "agent",
        description:
          "Hydra proxies authentication to the downstream agent selected per session",
      },
    ],
    // Advertise hydra-only capabilities via _meta["hydra-acp"], grouped by
    // resource to mirror the hydra-acp/<resource>/<action> method
    // namespaces. Generic ACP clients ignore the field; capability-aware
    // clients probe here to gate UI before calling a method. `pipelining`
    // is false until the streaming-input probe lands; the rest are
    // unconditional method-availability flags. (Named `prompt`/`agents`,
    // not `promptCapabilities`/`agentCapabilities` — those are ACP spec
    // names with different meanings.)
    _meta: {
      ...mergeMeta(undefined, {
        prompt: {
          queueing: true,
          cancelling: true,
          updating: true,
          amending: true,
          pipelining: false,
        },
        agents: {
          list: true,
          installProgress: true,
        },
        session: {
          // Extras beyond the standard session/fork RFD, all available on
          // hydra-acp/session/fork. Capability-aware clients probe here to
          // decide whether to expose UI for arbitrary-turn forks, agent
          // swap on fork, and synthesis vs verbatim history transfer.
          fork: {
            forkAt: true,
            agentSwap: true,
            synthesis: true,
            model: true,
          },
          // hydra-acp/session/side: a verbatim fork whose copied history is context only.
          side: {
            selection: true,
          },
          // hydra-acp/session/rewind: edit-and-resend in place.
          rewind: {},
        },
      }),
      // Pre-standard `_session/steering` extension (claude-agent-acp,
      // codex-acp). Lives at the top level of _meta, a sibling of
      // "hydra-acp", because that's where the extension itself puts it —
      // steering-aware clients check _meta.steering.supported verbatim,
      // the same place they'd look talking to either agent directly.
      // Advertised unconditionally, before any agent is chosen, same
      // rationale as agentCapabilities.auth.logout above: hydra always
      // has a working path (forward natively, or fall back to its own
      // amend/queue machinery — see Session.steer), so this is truthful
      // regardless of which agent ends up behind the session.
      steering: { supported: true },
    },
  };
}

// Wire any connected default transformers into a freshly resurrected
// session. Resurrect doesn't carry a transformer chain (ResurrectParams
// has none), so without this the session runs chain-free after a daemon
// restart until the next session/new.
export function wireDefaultTransformers(
  session: Session,
  deps: { manager?: SessionManager; transformers?: TransformerManager },
): void {
  if (!deps.transformers || !deps.manager) {
    return;
  }
  for (const name of deps.manager.defaultTransformers) {
    const ref = deps.transformers.resolveChain([name])[0];
    if (ref) {
      session.addTransformer(ref);
    }
  }
}

// Broadcast a "session is about to become live" signal to every
// connected transformer that subscribed to `lifecycle:session.starting`
// in its initial intercepts. Unlike `session.opened` (which flows
// through the session's transform chain — meaning only transformers
// already in the chain hear it), this signal fires OUT OF CHAIN so
// transformers can opt into a session AFTER inspecting it. The typical
// pattern:
//
//   1. Transformer receives session.starting for a session it doesn't
//      have in its chain.
//   2. Transformer inspects persistent state (extension_state, its own
//      files, whatever) and decides whether it wants in.
//   3. If yes, it calls hydra-acp/transformer/attach for this session,
//      which puts it into the session's chain going forward. Future
//      lifecycle events and message intercepts flow through the chain
//      as normal.
//
// Fire-and-forget: the daemon doesn't await the transformer's
// response. Transformers race their own state-loading against the
// agent's first message to the session. In practice the agent's first
// message is bounded by an LLM turn (seconds), so a transformer's
// millisecond-scale state check + transformer/attach round-trip is
// well ahead of the first observable event.
export function broadcastSessionStarting(
  sessionId: string,
  deps: { transformers?: TransformerManager },
): void {
  if (!deps.transformers) {
    return;
  }
  const subscribers = deps.transformers.interestedIn(
    "lifecycle:session.starting",
  );
  for (const ref of subscribers) {
    void ref.connection
      .notify("hydra-acp/transformer/session_event", {
        event: "session.starting",
        sessionId,
      })
      .catch(() => undefined);
  }
}

function bindClientToSession(
  connection: JsonRpcConnection,
  session: Session,
  state: ClientState,
  clientInfo?: { name: string; version?: string },
  callerClientId?: string,
): AttachedClient {
  void session;
  return {
    clientId: callerClientId ?? `cli_${nanoid(8)}`,
    connection,
    clientInfo: clientInfo ?? state.clientInfo,
    ...(state.elicitationForm === true ? { elicitationForm: true } : {}),
  };
}

// Drop any prior attachment from this connection to sessionId before we
// register a new one. Standards-compliant ACP clients (e.g. AgentX's
// Rust agent-client-protocol) issue session/load followed by
// session/attach on the same connection — each hop generated a fresh
// clientId and left a ghost entry in session.clients while state.attached
// silently overwrote the previous clientId. That produced N copies of
// every session/update on the wire and leaked ghost clients on the
// session's client map until the session closed. Idempotent detach fixes
// both.
function evictPriorAttachment(
  state: ClientState,
  session: Session,
  sessionId: string,
): void {
  const prior = state.attached.get(sessionId);
  if (!prior) {
    return;
  }
  session.detach(prior.clientId);
  state.attached.delete(sessionId);
}


