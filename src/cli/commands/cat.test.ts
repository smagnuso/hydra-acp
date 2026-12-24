import { EventEmitter } from "node:events";
import { describe, it, expect } from "vitest";
import { JsonRpcConnection } from "../../acp/connection.js";
import { makeControlledStream } from "../../__tests__/test-utils.js";
import type {
  JsonRpcMessage,
  JsonRpcRequest,
  JsonRpcResponse,
} from "../../acp/types.js";
import {
  buildProvenanceNote,
  runCatLoop,
  type CatLoopArgs,
  type StdinStreamClient,
} from "./cat.js";

// Stand-in for process.stdin. Push() emits a "data" event synchronously
// if a listener is attached; otherwise it buffers and replays once
// runCatLoop subscribes. Same for end().
class FakeStdin extends EventEmitter {
  private pendingData: string[] = [];
  private pendingEnd = false;

  setEncoding(_enc: BufferEncoding): void {
    // The real stream switches encoding modes here; we always emit
    // strings so there's nothing to do.
  }
  override on(event: string | symbol, listener: (...args: any[]) => void): this {
    super.on(event, listener);
    if (event === "data" && this.pendingData.length > 0) {
      const queued = this.pendingData;
      this.pendingData = [];
      for (const d of queued) {
        this.emit("data", d);
      }
    }
    if (event === "end" && this.pendingEnd) {
      this.pendingEnd = false;
      this.emit("end");
    }
    return this;
  }
  push(data: string): void {
    if (this.listenerCount("data") > 0) {
      this.emit("data", data);
    } else {
      this.pendingData.push(data);
    }
  }
  end(): void {
    if (this.listenerCount("end") > 0 && this.pendingData.length === 0) {
      this.emit("end");
    } else {
      this.pendingEnd = true;
    }
  }
}

// Build the test harness: a JsonRpcConnection whose underlying stream
// is controllable, plus helpers to inspect what cat sent and inject
// daemon replies / notifications back at it.
function makeHarness() {
  const stream = makeControlledStream();
  const conn = new JsonRpcConnection(stream);
  const fakeStdin = new FakeStdin();
  const stdout: string[] = [];
  const stderr: string[] = [];

  // Recording mock for the REST stdin producer (the `--stream` path).
  // Tests assert against these instead of the old ACP stream/* requests.
  const streamCalls: {
    open: Array<{ sessionId: string; capacityBytes?: number }>;
    writes: Array<{ sessionId: string; text: string; eof: boolean }>;
  } = { open: [], writes: [] };
  const streamClient: StdinStreamClient = {
    async open(sessionId, opts) {
      streamCalls.open.push({ sessionId, capacityBytes: opts.capacityBytes });
      return { capacityBytes: opts.capacityBytes ?? 1024 * 1024 };
    },
    async write(sessionId, chunkB64, eof) {
      streamCalls.writes.push({
        sessionId,
        text: Buffer.from(chunkB64, "base64").toString("utf8"),
        eof,
      });
    },
  };

  // Reply to a sent request whose id we haven't replied to yet, matching
  // by `method`. Walks sent[] in order so chained turns (multiple
  // session/prompts) get serviced FIFO. Returns the matched request or
  // undefined if nothing pending.
  const respondedIds = new Set<string | number>();
  const respondToRequest = (
    method: string,
    result: unknown,
  ): JsonRpcRequest | undefined => {
    const sent = stream.sent.find(
      (m): m is JsonRpcRequest =>
        "method" in m &&
        "id" in m &&
        m.id !== undefined &&
        m.method === method &&
        !respondedIds.has(m.id),
    );
    if (!sent) {
      return undefined;
    }
    respondedIds.add(sent.id);
    const reply: JsonRpcResponse = {
      jsonrpc: "2.0",
      id: sent.id,
      result,
    };
    stream.emitMessage(reply);
    return sent;
  };

  // Wait until at least one sent message matches `method`. Polls on the
  // microtask queue — the loop awaits its requests, so each new request
  // lands after a few ticks.
  const waitForRequest = async (
    method: string,
    timeoutMs = 1_000,
  ): Promise<JsonRpcRequest> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = stream.sent.find(
        (m): m is JsonRpcRequest =>
          "method" in m &&
          "id" in m &&
          m.id !== undefined &&
          m.method === method,
      );
      if (found) {
        return found;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(
      `timed out waiting for request ${method}; saw ${stream.sent
        .map((m) => ("method" in m ? m.method : "?"))
        .join(",")}`,
    );
  };

  // Wait for stdout to satisfy `pred`, the same bounded-poll shape as
  // waitForRequest.
  //
  // Needed because emitSessionUpdate delivers a notification but the
  // loop handles it asynchronously: a test that emits and then closes
  // stdin is racing EOF against that handler. Waiting on the OUTCOME
  // rather than on a duration makes the ordering explicit, and is
  // stricter than a sleep — the wait itself asserts the notification
  // produced the output before EOF could end the loop.
  const waitForStdout = async (
    pred: (out: string) => boolean,
    timeoutMs = 1_000,
  ): Promise<string> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const out = stdout.join("");
      if (pred(out)) {
        return out;
      }
      if (Date.now() >= deadline) {
        throw new Error(`timed out waiting for stdout to settle; saw ${JSON.stringify(out)}`);
      }
      await new Promise((r) => setTimeout(r, 5));
    }
  };

  // Fire a session/update notification at the loop. `update` is the
  // payload that goes inside params.update.
  const emitSessionUpdate = (sessionId: string, update: unknown): void => {
    const note: JsonRpcMessage = {
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update },
    };
    stream.emitMessage(note);
  };

  const baseArgs: Omit<CatLoopArgs, "opts"> = {
    conn,
    stdin: fakeStdin,
    stdinIsTty: false,
    stdoutIsTty: false,
    stdout: (chunk) => stdout.push(chunk),
    stderr: (chunk) => stderr.push(chunk),
    streamClient,
  };

  return {
    stream,
    conn,
    fakeStdin,
    stdout,
    stderr,
    respondToRequest,
    waitForRequest,
    waitForStdout,
    emitSessionUpdate,
    streamCalls,
    baseArgs,
  };
}

// Drive the standard startup handshake: respond to initialize and
// session/new with reasonable defaults. Returns the assigned sessionId.
// Yields a tick at the end so the loop has time to register its stdin
// listeners before the test starts pushing data.
async function performHandshake(
  h: ReturnType<typeof makeHarness>,
  sessionId = "hydra_session_test",
): Promise<string> {
  await h.waitForRequest("initialize");
  h.respondToRequest("initialize", {
    protocolVersion: 1,
    agentCapabilities: {},
  });
  await h.waitForRequest("session/new");
  h.respondToRequest("session/new", { sessionId, _meta: {} });
  // Let the loop's post-handshake setup (stdin listener registration,
  // notification handler) complete before the test starts driving it.
  await new Promise((r) => setTimeout(r, 0));
  return sessionId;
}

// Variant of performHandshake for the --session path: the loop
// issues session/attach instead of session/new. Returns the attach
// request so the test can inspect its params (e.g. historyPolicy).
async function performAttachHandshake(
  h: ReturnType<typeof makeHarness>,
  sessionId: string,
): Promise<JsonRpcRequest> {
  await h.waitForRequest("initialize");
  h.respondToRequest("initialize", {
    protocolVersion: 1,
    agentCapabilities: {},
  });
  const attachReq = await h.waitForRequest("session/attach");
  h.respondToRequest("session/attach", { sessionId, _meta: {} });
  await new Promise((r) => setTimeout(r, 0));
  return attachReq;
}

describe("runCatLoop", () => {
  it("strips ANSI escape sequences from agent text before writing to stdout", async () => {
    const h = makeHarness();
    const loopPromise = runCatLoop({
      ...h.baseArgs,
      opts: { prompt: "summarize this" },
    });

    const sessionId = await performHandshake(h);

    // Feed one line and close stdin so we have a single bounded turn.
    h.fakeStdin.push("log line\n");
    h.fakeStdin.end();

    await h.waitForRequest("session/prompt");
    // Agent emits text laced with ANSI colour codes — what a careless
    // upstream would do. cat should strip every escape before stdout.
    h.emitSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "\x1b[31mred\x1b[0m alert" },
    });
    h.emitSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "\x1b[1;32mbold green\x1b[0m end" },
    });
    // No synthetic turn_complete: the daemon excludes the originator
    // from those broadcasts (core/session.ts:177). The session/prompt
    // response IS the originator's end-of-turn signal.
    h.respondToRequest("session/prompt", { stopReason: "end_turn" });

    const result = await loopPromise;
    expect(result.exitCode).toBe(0);

    const out = h.stdout.join("");
    expect(out).not.toContain("\x1b");
    expect(out).toContain("red alert");
    expect(out).toContain("bold green end");
  });

  it("strips C0 control characters from agent text", async () => {
    const h = makeHarness();
    const loopPromise = runCatLoop({
      ...h.baseArgs,
      opts: { prompt: "go" },
    });

    const sessionId = await performHandshake(h);
    h.fakeStdin.push("x\n");
    h.fakeStdin.end();

    await h.waitForRequest("session/prompt");
    h.emitSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      // \x07 (BEL), \x08 (BS), \x7f (DEL): all should be stripped.
      content: { type: "text", text: "alert\x07\x08\x7fdone" },
    });
    h.respondToRequest("session/prompt", { stopReason: "end_turn" });
    await loopPromise;

    const out = h.stdout.join("");
    expect(out).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f]/);
    expect(out).toContain("alertdone");
  });

  it("default (non-TTY stdout): buffers chunks and emits plain-stripped markdown at turn end", async () => {
    const h = makeHarness();
    const loopPromise = runCatLoop({
      ...h.baseArgs,
      opts: { prompt: "go" },
    });
    const sessionId = await performHandshake(h);
    h.fakeStdin.push("x\n");
    h.fakeStdin.end();

    await h.waitForRequest("session/prompt");
    // Three chunks that straddle inline markup boundaries — proves the
    // loop buffers and renders the whole utterance, not chunk-by-chunk.
    h.emitSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Use **bo" },
    });
    h.emitSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "ld** and `cod" },
    });
    h.emitSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "e` here.\n" },
    });
    // No stdout writes yet — we're buffering until turn-complete.
    expect(h.stdout.join("")).toBe("");
    h.respondToRequest("session/prompt", { stopReason: "end_turn" });
    await loopPromise;

    const out = h.stdout.join("");
    // Plain mode strips ** and ` markers and emits prose.
    expect(out).toContain("Use bold and code here.");
    expect(out).not.toContain("**");
    expect(out).not.toContain("`");
  });

  it("default mode: a mid-turn tool-call notification flushes the buffered block and the next text starts a new paragraph", async () => {
    const h = makeHarness();
    const loopPromise = runCatLoop({
      ...h.baseArgs,
      opts: { prompt: "go" },
    });
    const sessionId = await performHandshake(h);
    h.fakeStdin.push("x\n");
    h.fakeStdin.end();

    await h.waitForRequest("session/prompt");
    h.emitSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "I'll check the file." },
    });
    // Boundary event: produces no output of its own, but flushes the
    // buffered block so the next agent-text starts as a fresh paragraph.
    h.emitSessionUpdate(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "tc1",
      title: "Read",
      kind: "execute",
    });
    h.emitSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Found it: see line 42." },
    });
    h.respondToRequest("session/prompt", { stopReason: "end_turn" });
    await loopPromise;

    const out = h.stdout.join("");
    // Two paragraphs separated by a blank line. No tool-call surface.
    expect(out).toBe("I'll check the file.\n\nFound it: see line 42.\n");
    expect(out).not.toContain("Read");
    expect(out).not.toContain("tc1");
  });

  it("--raw: emits agent chunks immediately, leaves markdown markers intact, and stays silent for boundary events", async () => {
    const h = makeHarness();
    const loopPromise = runCatLoop({
      ...h.baseArgs,
      opts: { prompt: "go", raw: true },
    });
    const sessionId = await performHandshake(h);
    h.fakeStdin.push("x\n");
    h.fakeStdin.end();

    await h.waitForRequest("session/prompt");
    h.emitSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Use **bold** and `code`.\n" },
    });
    // Streaming intent — once the chunk lands, stdout has it immediately.
    expect(h.stdout.join("")).toContain("**bold**");
    expect(h.stdout.join("")).toContain("`code`");
    // Boundary event in raw mode is still invisible (no tool call output).
    h.emitSessionUpdate(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "tc1",
      title: "Read",
      kind: "execute",
    });
    expect(h.stdout.join("")).not.toContain("Read");
    h.respondToRequest("session/prompt", { stopReason: "end_turn" });
    await loopPromise;
  });

  it("under --follow, sends the standing prompt only on the first chunk; subsequent chunks are bytes-only", async () => {
    const h = makeHarness();
    const loopPromise = runCatLoop({
      ...h.baseArgs,
      opts: { prompt: "watch for anomalies", follow: true },
    });

    await performHandshake(h);

    // First chunk → first prompt carries the standing -p plus bytes.
    h.fakeStdin.push("line one\n");
    const first = await h.waitForRequest("session/prompt");
    const firstParams = first.params as { prompt: Array<{ text?: string }> };
    expect(firstParams.prompt).toHaveLength(2);
    expect(firstParams.prompt[0]?.text).toBe("watch for anomalies");
    expect(firstParams.prompt[1]?.text).toBe("line one\n");

    h.respondToRequest("session/prompt", { stopReason: "end_turn" });

    // Wait for the first prompt to fully drain through the loop's
    // serialization gate before the second chunk goes out.
    await new Promise((r) => setTimeout(r, 10));

    h.fakeStdin.push("line two\n");
    h.fakeStdin.end();

    // The mission was already delivered on chunk 1; chunk 2 carries
    // bytes only.
    const allPrompts = await waitForPromptCount(h, 2);
    const secondParams = allPrompts[1]!.params as {
      prompt: Array<{ text?: string }>;
    };
    expect(secondParams.prompt).toHaveLength(1);
    expect(secondParams.prompt[0]?.text).toBe("line two\n");

    h.respondToRequest("session/prompt", { stopReason: "end_turn" });
    await loopPromise;
  });

  it("default piped mode: buffers many data events into a single session/prompt at EOF (auto-stream INLINE path)", async () => {
    const h = makeHarness();
    const loopPromise = runCatLoop({
      ...h.baseArgs,
      opts: { prompt: "summarize" },
    });
    await performHandshake(h);

    // Three data events that would have been chunked into separate
    // turns under the old setImmediate-driven chunker default. Under
    // one-shot they all land in a single prompt at EOF.
    h.fakeStdin.push("alpha\n");
    h.fakeStdin.push("beta\n");
    h.fakeStdin.push("gamma\n");
    // Let the data events flush through any internal microtasks before
    // we close stdin; this is what would have given the old chunker a
    // chance to flush mid-stream.
    await new Promise((r) => setTimeout(r, 20));
    h.fakeStdin.end();

    const prompt = await h.waitForRequest("session/prompt");
    const params = prompt.params as {
      prompt: Array<{ text?: string }>;
      _meta?: { "hydra-acp"?: { ancillary?: boolean } };
    };
    expect(params.prompt).toHaveLength(2);
    expect(params.prompt[0]?.text).toBe("summarize");
    expect(params.prompt[1]?.text).toBe("alpha\nbeta\ngamma\n");
    // Cat turns must be tagged ancillary so they never promote the
    // session to interactive.
    expect(params._meta?.["hydra-acp"]?.ancillary).toBe(true);

    h.respondToRequest("session/prompt", { stopReason: "end_turn" });
    await loopPromise;
    expect(countPromptsSent(h)).toBe(1);
  });

  it("piped non-TTY stdin auto-promotes to MCP streaming (no --stream flag needed)", async () => {
    const h = makeHarness();
    const loopPromise = runCatLoop({
      ...h.baseArgs,
      // Tiny threshold so a small push trips MCP-mode; no `stream:true`,
      // no `--follow`, no `--session` — the auto-stream default fires.
      opts: { prompt: "watch", streamThreshold: 4 },
    });
    await h.waitForRequest("initialize");
    h.respondToRequest("initialize", {
      protocolVersion: 1,
      agentCapabilities: {},
    });
    const newReq = await h.waitForRequest("session/new");
    const params = newReq.params as {
      _meta?: { "hydra-acp"?: { mcpStdin?: boolean } };
    };
    expect(params._meta?.["hydra-acp"]?.mcpStdin).toBe(true);
    h.respondToRequest("session/new", {
      sessionId: "hydra_session_test",
      _meta: {},
    });
    await new Promise((r) => setTimeout(r, 0));

    h.fakeStdin.push("hello world");
    // stdin streaming goes over the REST control plane (mocked here), not
    // ACP. The kick-off prompt fires only after the head buffer is drained
    // into the ring via the stream client.
    const streamPrompt = await h.waitForRequest("session/prompt");
    expect(h.streamCalls.open).toHaveLength(1);
    expect(h.streamCalls.open[0]?.sessionId).toBe("hydra_session_test");
    expect(h.streamCalls.writes.some((w) => w.text === "hello world")).toBe(true);
    expect(
      (streamPrompt.params as { _meta?: { "hydra-acp"?: { ancillary?: boolean } } })
        ._meta?.["hydra-acp"]?.ancillary,
    ).toBe(true);
    h.fakeStdin.end();
    h.respondToRequest("session/prompt", { stopReason: "end_turn" });
    await loopPromise;
  });

  // Regression: the FILE path fires session/prompt without going through
  // sendChunk, so the prompt response doesn't drive finalizeTurn(). That
  // used to leave buffered agent text in blockBuffer forever — a >1MB
  // file piped in returned no output. settle() now flushes the buffer
  // on its way out, so the answer lands on stdout.
  it("FILE auto-stream path: agent text emitted during the kick-off prompt is flushed before the loop resolves", async () => {
    const h = makeHarness();
    const loopPromise = runCatLoop({
      ...h.baseArgs,
      opts: { prompt: "watch", streamThreshold: 4 },
    });
    await h.waitForRequest("initialize");
    h.respondToRequest("initialize", {
      protocolVersion: 1,
      agentCapabilities: {},
    });
    await h.waitForRequest("session/new");
    h.respondToRequest("session/new", {
      sessionId: "hydra_session_test",
      _meta: {},
    });
    await new Promise((r) => setTimeout(r, 0));

    h.fakeStdin.push("hello world");
    await h.waitForRequest("session/prompt");
    // The agent answers via session/update before we respond to the
    // prompt — same ordering the daemon produces.
    h.emitSessionUpdate("hydra_session_test", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "resolution was 1920x1080" },
    });
    h.fakeStdin.end();
    h.respondToRequest("session/prompt", { stopReason: "end_turn" });
    await loopPromise;

    expect(h.stdout.join("")).toContain("resolution was 1920x1080");
  });

  it("emits a trailing newline only when the last write didn't already end in one", async () => {
    const h = makeHarness();
    const loopPromise = runCatLoop({
      ...h.baseArgs,
      opts: { prompt: "go" },
    });
    const sessionId = await performHandshake(h);

    h.fakeStdin.push("input\n");
    h.fakeStdin.end();

    await h.waitForRequest("session/prompt");
    h.emitSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "no newline at end" },
    });
    h.respondToRequest("session/prompt", { stopReason: "end_turn" });
    await loopPromise;

    const out = h.stdout.join("");
    expect(out).toBe("no newline at end\n");
  });

  it("does not add a trailing newline when the agent already ended with one", async () => {
    const h = makeHarness();
    const loopPromise = runCatLoop({
      ...h.baseArgs,
      opts: { prompt: "go" },
    });
    const sessionId = await performHandshake(h);

    h.fakeStdin.push("x\n");
    h.fakeStdin.end();

    await h.waitForRequest("session/prompt");
    h.emitSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "ends with newline\n" },
    });
    h.respondToRequest("session/prompt", { stopReason: "end_turn" });
    await loopPromise;

    expect(h.stdout.join("")).toBe("ends with newline\n");
  });

  it("calls session/detach on normal exit when --detach is NOT set", async () => {
    const h = makeHarness();
    const loopPromise = runCatLoop({
      ...h.baseArgs,
      opts: { prompt: "go" },
    });
    await performHandshake(h);
    h.fakeStdin.push("x\n");
    h.fakeStdin.end();
    await h.waitForRequest("session/prompt");
    h.respondToRequest("session/prompt", { stopReason: "end_turn" });
    await loopPromise;
    const detached = h.stream.sent.some(
      (m) => "method" in m && m.method === "session/detach",
    );
    expect(detached).toBe(true);
  });

  it("skips session/detach when --detach IS set, so the session survives in the daemon", async () => {
    const h = makeHarness();
    const loopPromise = runCatLoop({
      ...h.baseArgs,
      opts: { prompt: "go", detach: true },
    });
    await performHandshake(h);
    h.fakeStdin.push("x\n");
    h.fakeStdin.end();
    await h.waitForRequest("session/prompt");
    h.respondToRequest("session/prompt", { stopReason: "end_turn" });
    await loopPromise;
    const detached = h.stream.sent.some(
      (m) => "method" in m && m.method === "session/detach",
    );
    expect(detached).toBe(false);
  });

  it("serializes chunks behind the previous turn's session/prompt response (under --follow)", async () => {
    const h = makeHarness();
    const loopPromise = runCatLoop({
      ...h.baseArgs,
      opts: { prompt: "go", follow: true },
    });
    await performHandshake(h);

    // Burst 1: one line, then await so setImmediate fires and the
    // chunk gets sent.
    h.fakeStdin.push("a\n");
    await h.waitForRequest("session/prompt");
    expect(countPromptsSent(h)).toBe(1);

    // Burst 2: another line. Push happens while the first request is
    // still in flight (we haven't responded yet). The chunker will
    // schedule a flush via setImmediate, but onChunk will enqueue
    // into chunkQueue; drainQueue won't pull it off until the prior
    // sendChunk's await conn.request returns. So even after the
    // setImmediate tick fires, no second session/prompt should be on
    // the wire yet.
    h.fakeStdin.push("b\n");
    await new Promise((r) => setTimeout(r, 20));
    expect(countPromptsSent(h)).toBe(1);

    // Respond to the first turn. drainQueue resumes, pulls "b\n",
    // sends the second prompt.
    h.respondToRequest("session/prompt", { stopReason: "end_turn" });
    await waitForPromptCount(h, 2);

    h.fakeStdin.end();
    h.respondToRequest("session/prompt", { stopReason: "end_turn" });
    await loopPromise;
  });

  it("emits the standing prompt once and exits when stdin is a TTY", async () => {
    const h = makeHarness();
    const loopPromise = runCatLoop({
      ...h.baseArgs,
      stdinIsTty: true,
      opts: { prompt: "what's up?" },
    });
    await performHandshake(h);
    const prompt = await h.waitForRequest("session/prompt");
    const params = prompt.params as { prompt: Array<{ text?: string }> };
    expect(params.prompt).toHaveLength(1);
    expect(params.prompt[0]?.text).toBe("what's up?");

    h.respondToRequest("session/prompt", { stopReason: "end_turn" });
    await loopPromise;
  });

  it("sends a chunk with no standing prompt when -p is not given (stdin alone is the prompt)", async () => {
    const h = makeHarness();
    const loopPromise = runCatLoop({
      ...h.baseArgs,
      opts: {}, // no prompt
    });
    await performHandshake(h);
    h.fakeStdin.push("explain this code\n");
    h.fakeStdin.end();

    const prompt = await h.waitForRequest("session/prompt");
    const params = prompt.params as { prompt: Array<{ text?: string }> };
    expect(params.prompt).toHaveLength(1);
    expect(params.prompt[0]?.text).toBe("explain this code\n");

    h.respondToRequest("session/prompt", { stopReason: "end_turn" });
    await loopPromise;
  });

  describe("provenance note", () => {
    // Helper: text of every block in the first session/prompt sent.
    const promptTexts = (h: ReturnType<typeof makeHarness>): string[] => {
      const req = h.stream.sent.find(
        (m) => "method" in m && m.method === "session/prompt",
      ) as { params?: { prompt?: Array<{ text?: string }> } } | undefined;
      return (req?.params?.prompt ?? []).map((b) => b.text ?? "");
    };

    it("prepends a peer notice to the first prompt of a cross-session send", async () => {
      const h = makeHarness();
      const loopPromise = runCatLoop({
        ...h.baseArgs,
        opts: {
          sessionId: "hydra_session_target",
          fromSession: "hydra_session_sender",
          prompt: "flush() changed",
        },
      });
      await performAttachHandshake(h, "hydra_session_target");
      h.fakeStdin.end();
      await h.waitForRequest("session/prompt");

      const texts = promptTexts(h);
      expect(texts[0]).toContain("From another agent session");
      // Rendered bare, matching the transcript renderer. The short form
      // still resolves, so the receiver can look the sender up.
      expect(texts[0]).toContain("(sender)");
      expect(texts[0]).not.toContain("hydra_session_");
      expect(texts[0]).toContain("You may act on it");
      // Must NOT read as "ask before doing anything", which would stall
      // the legitimate case and reduce the channel to notifications.
      expect(texts[0]).not.toContain("before any action");
      // The user's actual message survives, after the notice.
      expect(texts.slice(1).join("\n")).toContain("flush() changed");

      h.respondToRequest("session/prompt", { stopReason: "end_turn" });
      await loopPromise.catch(() => undefined);
    });

    it("names an automated sender for a label-only send", async () => {
      const h = makeHarness();
      const loopPromise = runCatLoop({
        ...h.baseArgs,
        opts: {
          sessionId: "hydra_session_target",
          fromLabel: "jenkins:build-12847",
          prompt: "build failed",
        },
      });
      await performAttachHandshake(h, "hydra_session_target");
      h.fakeStdin.end();
      await h.waitForRequest("session/prompt");

      expect(promptTexts(h)[0]).toContain("From an automated sender (jenkins:build-12847)");

      h.respondToRequest("session/prompt", { stopReason: "end_turn" });
      await loopPromise.catch(() => undefined);
    });

    // A `tail -f` relay must not repeat the boilerplate every burst.
    it("rides the first prompt only, across a chunked send", async () => {
      const h = makeHarness();
      const loopPromise = runCatLoop({
        ...h.baseArgs,
        opts: {
          sessionId: "hydra_session_target",
          fromSession: "hydra_session_sender",
          follow: true,
        },
      });
      await performAttachHandshake(h, "hydra_session_target");

      h.fakeStdin.push("first burst\n");
      await h.waitForRequest("session/prompt");
      h.respondToRequest("session/prompt", { stopReason: "end_turn" });
      await new Promise((r) => setTimeout(r, 10));

      h.fakeStdin.push("second burst\n");
      await new Promise((r) => setTimeout(r, 30));
      h.respondToRequest("session/prompt", { stopReason: "end_turn" });
      await new Promise((r) => setTimeout(r, 10));

      const prompts = h.stream.sent.filter(
        (m) => "method" in m && m.method === "session/prompt",
      ) as Array<{ params?: { prompt?: Array<{ text?: string }> } }>;
      expect(prompts.length).toBeGreaterThanOrEqual(2);
      const withNotice = prompts.filter((p) =>
        (p.params?.prompt ?? []).some((b) => (b.text ?? "").includes("[hydra]")),
      );
      expect(withNotice).toHaveLength(1);

      h.fakeStdin.end();
      await loopPromise.catch(() => undefined);
    });

    it("stays out of a fresh session's first prompt", () => {
      // No --session: this invocation created the session, so its sender
      // IS that session's user and the notice would be false.
      expect(
        buildProvenanceNote({ fromSession: "hydra_session_sender" }),
      ).toBeUndefined();
    });

    it("is suppressed by --no-from-note", () => {
      expect(
        buildProvenanceNote({
          sessionId: "t",
          fromSession: "s",
          noFromNote: true,
        }),
      ).toBeUndefined();
    });

    it("is absent when no provenance was asserted", () => {
      expect(buildProvenanceNote({ sessionId: "t" })).toBeUndefined();
    });

    it("prefers the session id over the label when both are present", () => {
      const note = buildProvenanceNote({
        sessionId: "t",
        fromSession: "s",
        fromLabel: "ci",
      });
      expect(note).toContain("another agent session (s)");
      expect(note).not.toContain("ci");
    });
  });

  it("attaches to an existing session with pending_only history when --session is set", async () => {
    const h = makeHarness();
    const loopPromise = runCatLoop({
      ...h.baseArgs,
      opts: { sessionId: "hydra_session_existing", prompt: "watch logs" },
    });
    const attachReq = await performAttachHandshake(
      h,
      "hydra_session_existing",
    );
    const attachParams = attachReq.params as {
      sessionId: string;
      historyPolicy: string;
    };
    expect(attachParams.sessionId).toBe("hydra_session_existing");
    expect(attachParams.historyPolicy).toBe("pending_only");
    // No session/new should have been issued — we're attaching, not
    // creating.
    const sentNew = h.stream.sent.some(
      (m) => "method" in m && m.method === "session/new",
    );
    expect(sentNew).toBe(false);

    h.fakeStdin.push("err\n");
    h.fakeStdin.end();
    await h.waitForRequest("session/prompt");
    h.respondToRequest("session/prompt", { stopReason: "end_turn" });
    await loopPromise;
  });

  // Regression for the deadlock we hit on `cat /etc/passwd | hydra cat -p
  // "what is smagnuson home dir?"`: the daemon answered, the agent text
  // streamed to stdout, but cat never exited. Cause: we were awaiting a
  // turn_complete notification the daemon doesn't send to the originator
  // (it broadcasts only to peers). The session/prompt response is the
  // originator's end-of-turn signal. This test asserts the loop unwinds
  // cleanly with ONLY chunks + response — no synthetic turn_complete.
  it("exits cleanly when the daemon emits chunks + session/prompt response (no turn_complete to originator)", async () => {
    const h = makeHarness();
    const loopPromise = runCatLoop({
      ...h.baseArgs,
      opts: { prompt: "what is the smagnuson home dir?" },
    });
    const sessionId = await performHandshake(h);

    h.fakeStdin.push("root:x:0:0:root:/root:/bin/bash\nsmagnuson:x:1000:1000:Sam:/home/smagnuson:/bin/zsh\n");
    h.fakeStdin.end();

    await h.waitForRequest("session/prompt");
    h.emitSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "/home/smagnuson" },
    });
    // Crucially: NO turn_complete notification. The daemon excludes
    // the originator from this broadcast in real life.
    h.respondToRequest("session/prompt", { stopReason: "end_turn" });

    const result = await loopPromise;
    expect(result.exitCode).toBe(0);
    expect(h.stdout.join("")).toContain("/home/smagnuson");
  });

  it("prints a slash command's reply without the daemon's echo of it", async () => {
    const h = makeHarness();
    const loopPromise = runCatLoop({
      ...h.baseArgs,
      stdinIsTty: true,
      opts: { sessionId: "hydra_session_existing", prompt: "/hydra tag" },
    });
    await performAttachHandshake(h, "hydra_session_existing");
    h.fakeStdin.end();
    await h.waitForRequest("session/prompt");
    for (const [text, extra] of [
      ["\n» /hydra tag\n", { commandEcho: true }],
      ["\nno tags\n", {}],
    ] as const) {
      h.emitSessionUpdate("hydra_session_existing", {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
        _meta: { "hydra-acp": { synthetic: true, ...extra } },
      });
    }
    h.respondToRequest("session/prompt", { stopReason: "end_turn" });
    await loopPromise;
    expect(h.stdout.join("")).toContain("no tags");
    expect(h.stdout.join("")).not.toContain("»");
  });

  it("--no-wait takes the response as the ack when nothing is queued", async () => {
    const h = makeHarness();
    const started = Date.now();
    const loopPromise = runCatLoop({
      ...h.baseArgs,
      stdinIsTty: true,
      opts: { sessionId: "hydra_session_existing", prompt: "/hydra tag", noWait: true },
    });
    await performAttachHandshake(h, "hydra_session_existing");
    h.fakeStdin.end();
    await h.waitForRequest("session/prompt");
    h.respondToRequest("session/prompt", { stopReason: "end_turn" });
    await loopPromise;
    expect(Date.now() - started).toBeLessThan(3000);
  });

  // Peer-driven turn: we attached via --session while a TUI / Slack
  // client was driving the conversation. The daemon DOES broadcast
  // turn_complete to us in that case, and our notification handler
  // should still finalize the turn so the trailing newline lands
  // before any subsequent agent output runs together with this one.
  it("flushes a trailing newline on a peer-driven turn_complete notification", async () => {
    const h = makeHarness();
    const loopPromise = runCatLoop({
      ...h.baseArgs,
      opts: { sessionId: "hydra_session_existing" },
    });
    await performAttachHandshake(h, "hydra_session_existing");

    // Peer is driving the turn; we just observe.
    h.emitSessionUpdate("hydra_session_existing", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "no trailing newline" },
    });
    h.emitSessionUpdate("hydra_session_existing", {
      sessionUpdate: "turn_complete",
      stopReason: "end_turn",
    });
    // Wait for the flush BEFORE closing stdin. Emitting and immediately
    // ending raced EOF against the notification handler: when EOF won,
    // the loop tore down before turn_complete flushed and stdout came
    // back without the newline. This also sharpens the test — the newline
    // is now proven to come from turn_complete rather than from teardown.
    await h.waitForStdout((out) => out.endsWith("\n"));
    h.fakeStdin.end();
    await loopPromise;

    expect(h.stdout.join("")).toBe("no trailing newline\n");
  });

  it("reads from stdin even when it is a TTY, as long as --session is set", async () => {
    // The user typed `hydra-acp cat --session <id>` at the shell
    // and is typing into the keyboard. stdinIsTty=true must NOT take
    // the fire-and-exit shortcut; instead the loop should wire up
    // stdin and serve what the user types until ^D.
    const h = makeHarness();
    const loopPromise = runCatLoop({
      ...h.baseArgs,
      stdinIsTty: true,
      opts: { sessionId: "hydra_session_existing" },
    });
    await performAttachHandshake(h, "hydra_session_existing");

    h.fakeStdin.push("hello agent\n");
    const prompt = await h.waitForRequest("session/prompt");
    const params = prompt.params as { prompt: Array<{ text?: string }> };
    // No -p, so only the stdin text goes in.
    expect(params.prompt).toHaveLength(1);
    expect(params.prompt[0]?.text).toBe("hello agent\n");

    h.respondToRequest("session/prompt", { stopReason: "end_turn" });
    h.fakeStdin.end();
    await loopPromise;
  });

  describe("auto-stream", () => {
    it("INLINE path: small stdin closes below threshold and is sent as one text-block prompt", async () => {
      const h = makeHarness();
      const loopPromise = runCatLoop({
        ...h.baseArgs,
        opts: { prompt: "summarize", streamThreshold: 1024 },
      });
      await performHandshake(h);

      h.fakeStdin.push("short stdin\n");
      h.fakeStdin.end();

      const prompt = await h.waitForRequest("session/prompt");
      const params = prompt.params as { prompt: Array<{ text?: string }> };
      // Inline mode reuses sendChunk → standing prompt + the buffered text.
      expect(params.prompt[0]?.text).toBe("summarize");
      expect(params.prompt[1]?.text).toBe("short stdin\n");
      // No stream should have been opened (inline mode).
      expect(h.streamCalls.open.length).toBe(0);

      h.respondToRequest("session/prompt", { stopReason: "end_turn" });
      await loopPromise;
    });

    it("MCP path: stdin above threshold opens an in-memory stream, drains head + future bytes, fires one prompt referencing the MCP tools", async () => {
      const h = makeHarness();
      const loopPromise = runCatLoop({
        ...h.baseArgs,
        opts: { prompt: "watch", streamThreshold: 8 },
      });
      await performHandshake(h);

      // Push 12 bytes — 4 over the 8-byte threshold. Should trigger a
      // stream open + drain of the buffered head over the REST client.
      h.fakeStdin.push("abcdefghijkl");

      // Kick-off prompt fires after the head buffer drains into the ring.
      const promptReq = await h.waitForRequest("session/prompt");

      // Stream was opened in-memory (no file cap), head bytes drained.
      expect(h.streamCalls.open).toHaveLength(1);
      expect(h.streamCalls.writes[0]?.text).toBe("abcdefghijkl");
      expect(h.streamCalls.writes[0]?.eof).toBe(false);

      // Kick-off prompt: standing prompt + the MCP tool note.
      const promptParams = promptReq.params as {
        prompt: Array<{ text?: string }>;
      };
      expect(promptParams.prompt).toHaveLength(1);
      const text = promptParams.prompt[0]?.text ?? "";
      expect(text).toContain("watch");
      expect(text).toContain("hydra-acp-stdin");
      expect(text).toContain("tail");
      expect(text).not.toContain("/tmp/");

      // After the prompt resolves, cat should send an eof write.
      h.fakeStdin.end();
      h.respondToRequest("session/prompt", { stopReason: "end_turn" });

      await loopPromise;
      // At least one eof write should have landed.
      expect(h.streamCalls.writes.some((w) => w.eof === true)).toBe(true);
    });

    it("auto-approves session/request_permission for mcp__hydra-acp-stdin__* tools", async () => {
      const h = makeHarness();
      const loopPromise = runCatLoop({
        ...h.baseArgs,
        // --follow with no -p so stdin.end() with no data just settles,
        // leaving the permission handler the only thing exercised by this
        // test. A standing prompt here would now be flushed as a one-shot
        // turn at EOF and this harness never answers it.
        opts: { follow: true },
      });
      await performHandshake(h);

      // Simulate the daemon forwarding claude-acp's permission request.
      h.stream.emitMessage({
        jsonrpc: "2.0",
        id: "perm-1",
        method: "session/request_permission",
        params: {
          sessionId: "hydra_session_test",
          toolCall: {
            toolCallId: "tc-1",
            title: "mcp__hydra-acp-stdin__tail",
            kind: "other",
          },
          options: [
            { kind: "allow_always", name: "Always allow", optionId: "allow_always" },
            { kind: "allow_once", name: "Allow", optionId: "allow" },
            { kind: "reject_once", name: "Reject", optionId: "reject" },
          ],
        },
      });

      const resp = await waitForResponse(h, "perm-1");
      expect(resp.result).toEqual({
        outcome: { outcome: "selected", optionId: "allow" },
      });

      h.fakeStdin.end();
      await loopPromise.catch(() => undefined);
    });

    it("rejects session/request_permission for non-hydra-acp-stdin tools", async () => {
      const h = makeHarness();
      const loopPromise = runCatLoop({
        ...h.baseArgs,
        opts: { follow: true },
      });
      await performHandshake(h);

      h.stream.emitMessage({
        jsonrpc: "2.0",
        id: "perm-2",
        method: "session/request_permission",
        params: {
          sessionId: "hydra_session_test",
          toolCall: {
            toolCallId: "tc-2",
            title: "Bash",
            kind: "execute",
          },
          options: [
            { kind: "allow_always", name: "Always allow", optionId: "allow_always" },
            { kind: "allow_once", name: "Allow", optionId: "allow" },
            { kind: "reject_once", name: "Reject", optionId: "reject" },
          ],
        },
      });

      const resp = await waitForResponse(h, "perm-2");
      expect(resp.result).toEqual({
        outcome: { outcome: "selected", optionId: "reject" },
      });

      h.fakeStdin.end();
      await loopPromise.catch(() => undefined);
    });

    it("--dangerously-skip-permissions approves non-hydra-acp-stdin tools too", async () => {
      const h = makeHarness();
      const loopPromise = runCatLoop({
        ...h.baseArgs,
        opts: { follow: true, dangerouslySkipPermissions: true },
      });
      await performHandshake(h);

      h.stream.emitMessage({
        jsonrpc: "2.0",
        id: "perm-skip",
        method: "session/request_permission",
        params: {
          sessionId: "hydra_session_test",
          toolCall: {
            toolCallId: "tc-skip",
            title: "Bash",
            kind: "execute",
          },
          options: [
            { kind: "allow_always", name: "Always allow", optionId: "allow_always" },
            { kind: "allow_once", name: "Allow", optionId: "allow" },
            { kind: "reject_once", name: "Reject", optionId: "reject" },
          ],
        },
      });

      const resp = await waitForResponse(h, "perm-skip");
      expect(resp.result).toEqual({
        outcome: { outcome: "selected", optionId: "allow" },
      });

      h.fakeStdin.end();
      await loopPromise.catch(() => undefined);
    });

    it("MCP path: subsequent stdin chunks become stream write calls", async () => {
      const h = makeHarness();
      const loopPromise = runCatLoop({
        ...h.baseArgs,
        opts: { prompt: "watch", streamThreshold: 4 },
      });
      await performHandshake(h);

      h.fakeStdin.push("aaaaa"); // 5 bytes, just over threshold

      // Wait for the kick-off prompt to land so we know we're past the
      // switchToFile() barrier and into the "stdin → stream write"
      // steady state. The head buffer drained over the REST client first.
      await h.waitForRequest("session/prompt");
      expect(h.streamCalls.open).toHaveLength(1);
      expect(h.streamCalls.writes[0]?.text).toBe("aaaaa");

      // Subsequent stdin chunks should arrive as stream write calls.
      h.fakeStdin.push("bbb");
      await waitForStreamWriteWithBytes(h, "bbb");

      h.fakeStdin.end();
      h.respondToRequest("session/prompt", { stopReason: "end_turn" });
      await loopPromise;
    });

    it("FILE pivot: bytes and EOF arriving during streamClient.open() are ordered after head drain", async () => {
      const h = makeHarness();
      // Intercept open() and hold it until the test releases the gate.
      // That window is exactly when the pre-fix race ran: head bytes had
      // not yet been enqueued, but the data/end handler was already in
      // the file-mode branch.
      let releaseOpen: () => void = () => undefined;
      const openGate = new Promise<void>((resolve) => {
        releaseOpen = resolve;
      });
      const realOpen = h.baseArgs.streamClient.open.bind(h.baseArgs.streamClient);
      h.baseArgs.streamClient.open = async (sessionId, opts) => {
        await openGate;
        return realOpen(sessionId, opts);
      };

      const loopPromise = runCatLoop({
        ...h.baseArgs,
        opts: { prompt: "watch", streamThreshold: 4 },
      });
      await performHandshake(h);

      // Cross the threshold. switchToFile() starts but blocks on open.
      h.fakeStdin.push("HEAD!"); // 5 bytes, > 4

      // Give the loop a microtask cycle to enter switchToFile and
      // start awaiting open(). headChunks is now staged but undrained.
      await new Promise((r) => setTimeout(r, 5));

      // Now, with open still pending, fire more data and EOF. Pre-fix,
      // these would be writeToStream()'d immediately and beat the head
      // drain into the daemon ring.
      h.fakeStdin.push("MID");
      h.fakeStdin.push("TAIL");
      h.fakeStdin.end();

      // Release open. Head drain should land first, then MID+TAIL, and
      // EOF must be the final write.
      releaseOpen();

      await h.waitForRequest("session/prompt");
      // Let any post-open writes flush.
      await new Promise((r) => setTimeout(r, 10));

      const writeTexts = h.streamCalls.writes.map((w) => w.text);
      const writeEofs = h.streamCalls.writes.map((w) => w.eof);

      // Concatenated payload (ignoring the EOF marker) must equal the
      // exact concatenation of arrival order.
      const concat = writeTexts.join("");
      expect(concat).toBe("HEAD!MIDTAIL");

      // Head bytes must appear at the start of the first write — they
      // cannot land behind bytes that arrived during open().
      expect(writeTexts[0]?.startsWith("HEAD!")).toBe(true);

      // EOF must be the last write, and only the last write.
      expect(writeEofs[writeEofs.length - 1]).toBe(true);
      expect(writeEofs.slice(0, -1).every((e) => e === false)).toBe(true);

      h.respondToRequest("session/prompt", { stopReason: "end_turn" });
      await loopPromise;
    });
  });

  it("settle()'s detach race tolerates a synchronous ConnectionClosedError from conn.request", async () => {
    // Regression: cat.ts:556-562 wraps conn.request("session/detach")
    // in Promise.race. requestWithId throws ConnectionClosedError
    // SYNCHRONOUSLY when the underlying connection is already closed.
    // Without the async-IIFE wrap the sync throw escapes Promise.race
    // and bubbles out of settle(), leaving runCat hung forever. This
    // mirrors the exact pattern in cat.ts and asserts it resolves.
    const stream = makeControlledStream();
    const conn = new JsonRpcConnection(stream);
    await conn.close();
    expect(conn.isClosed()).toBe(true);
    const winner = await Promise.race([
      (async () => conn.request("session/detach", { sessionId: "x" }))().catch(
        () => "caught" as const,
      ),
      new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 100)),
    ]);
    expect(winner).toBe("caught");
  });
});

async function waitForStreamWriteWithBytes(
  h: ReturnType<typeof makeHarness>,
  expectedUtf8: string,
  timeoutMs = 1_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (h.streamCalls.writes.some((w) => w.text === expectedUtf8)) {
      return;
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for stream write with bytes ${expectedUtf8}`);
}

function countPromptsSent(h: ReturnType<typeof makeHarness>): number {
  return h.stream.sent.filter(
    (m) => "method" in m && m.method === "session/prompt",
  ).length;
}

async function waitForResponse(
  h: ReturnType<typeof makeHarness>,
  id: string | number,
  timeoutMs = 1_000,
): Promise<JsonRpcResponse> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = h.stream.sent.find(
      (m): m is JsonRpcResponse =>
        "id" in m && m.id === id && "result" in m,
    );
    if (found) {
      return found;
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for response to id=${String(id)}`);
}

async function waitForPromptCount(
  h: ReturnType<typeof makeHarness>,
  n: number,
  timeoutMs = 1_000,
): Promise<JsonRpcRequest[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const prompts = h.stream.sent.filter(
      (m): m is JsonRpcRequest =>
        "method" in m && m.method === "session/prompt",
    );
    if (prompts.length >= n) {
      return prompts;
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${n} session/prompt requests`);
}
