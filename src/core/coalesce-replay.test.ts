import { describe, it, expect } from "vitest";
import { coalesceReplay } from "./coalesce-replay.js";
import type { HistoryEntry } from "./history-store.js";

const SID = "hydra_session_abc";

function chunk(
  kind: string,
  text: string,
  messageId: string,
  recordedAt = 0,
): HistoryEntry {
  return {
    method: "session/update",
    params: {
      sessionId: SID,
      update: {
        sessionUpdate: kind,
        content: { type: "text", text },
        messageId,
      },
    },
    recordedAt,
  };
}

function toolUpdate(
  toolCallId: string,
  content: Array<Record<string, unknown>> | undefined,
  status?: string,
  title?: string,
  recordedAt = 0,
): HistoryEntry {
  const update: Record<string, unknown> = {
    sessionUpdate: "tool_call_update",
    toolCallId,
  };
  if (content !== undefined) update.content = content;
  if (status !== undefined) update.status = status;
  if (title !== undefined) update.title = title;
  return {
    method: "session/update",
    params: { sessionId: SID, update },
    recordedAt,
  };
}

function planEntry(
  steps: Array<{ content: string; status: string }>,
  recordedAt = 0,
): HistoryEntry {
  return {
    method: "session/update",
    params: {
      sessionId: SID,
      update: { sessionUpdate: "plan", entries: steps },
    },
    recordedAt,
  };
}

function simpleUpdate(kind: string, extra: Record<string, unknown> = {}): HistoryEntry {
  return {
    method: "session/update",
    params: { sessionId: SID, update: { sessionUpdate: kind, ...extra } },
    recordedAt: 0,
  };
}

describe("coalesceReplay", () => {
  it("keeps an out-of-band command's echo and reply apart from the message around them", () => {
    const daemonLine = (text: string, meta: Record<string, unknown>): HistoryEntry =>
      simpleUpdate("agent_message_chunk", {
        content: { type: "text", text },
        _meta: { "hydra-acp": { synthetic: true, ...meta } },
      });
    const entries = [
      chunk("agent_message_chunk", "Three ", "a"),
      chunk("agent_message_chunk", "kn", "b"),
      daemonLine("\n» /title x\n", { commandEcho: true }),
      daemonLine("\ntitle set\n", {}),
      chunk("agent_message_chunk", "oc", "c"),
      chunk("agent_message_chunk", "ks", "d"),
    ];
    const updates = coalesceReplay(entries).map(
      (e) =>
        (e.params as { update: { content: { text: string }; _meta?: unknown } }).update,
    );
    expect(updates.map((u) => u.content.text)).toEqual([
      "Three kn",
      "\n» /title x\n",
      "\ntitle set\n",
      "ocks",
    ]);
    expect(updates[3]?._meta).toBeUndefined();
  });

  it("returns the input unchanged when empty", () => {
    expect(coalesceReplay([])).toEqual([]);
  });

  it("concatenates consecutive agent_message_chunks with the same messageId", () => {
    const out = coalesceReplay([
      chunk("agent_message_chunk", "Hello ", "m_1"),
      chunk("agent_message_chunk", "world", "m_1"),
      chunk("agent_message_chunk", "!", "m_1"),
    ]);
    expect(out).toHaveLength(1);
    const upd = (out[0]!.params as { update: { content: { text: string } } })
      .update;
    expect(upd.content.text).toBe("Hello world!");
  });

  it("merges consecutive chunks even when messageIds differ (daemon stamps a fresh id per chunk)", () => {
    const out = coalesceReplay([
      chunk("agent_message_chunk", "a", "m_1"),
      chunk("agent_message_chunk", "b", "m_2"),
      chunk("agent_message_chunk", "c", "m_3"),
    ]);
    expect(out).toHaveLength(1);
    const text = (out[0]!.params as { update: { content: { text: string } } })
      .update.content.text;
    expect(text).toBe("abc");
  });

  it("does not merge chunks across an interrupting event", () => {
    const out = coalesceReplay([
      chunk("agent_message_chunk", "a", "m_1"),
      simpleUpdate("tool_call", { toolCallId: "t1", content: [] }),
      chunk("agent_message_chunk", "b", "m_1"),
    ]);
    expect(out).toHaveLength(3);
  });

  it("does not merge chunks of different kinds", () => {
    const out = coalesceReplay([
      chunk("agent_message_chunk", "a", "m_1"),
      chunk("agent_thought_chunk", "b", "m_1"),
    ]);
    expect(out).toHaveLength(2);
  });

  it("emits only the last tool_call_update per toolCallId with the latest content", () => {
    const out = coalesceReplay([
      simpleUpdate("tool_call", { toolCallId: "t1", content: [] }),
      toolUpdate("t1", [{ type: "content", content: { type: "text", text: "a" } }], "pending"),
      toolUpdate("t1", [{ type: "content", content: { type: "text", text: "b" } }], "in_progress"),
      toolUpdate("t1", [{ type: "content", content: { type: "text", text: "c" } }], "completed"),
    ]);
    // tool_call (kept) + one merged tool_call_update
    expect(out).toHaveLength(2);
    const last = out[1]!.params as {
      update: {
        sessionUpdate: string;
        status: string;
        content: Array<{ content: { text: string } }>;
      };
    };
    expect(last.update.sessionUpdate).toBe("tool_call_update");
    expect(last.update.status).toBe("completed");
    expect(last.update.content.map((c) => c.content.text)).toEqual(["c"]);
  });

  it("keeps a streamed command's output once rather than once per update", () => {
    const lines = Array.from({ length: 200 }, (_, i) => `line ${i}\n`);
    const updates = lines.map((_, i) =>
      toolUpdate("t1", [{ type: "content", content: { type: "text", text: lines.slice(0, i + 1).join("") } }], "in_progress"),
    );
    const out = coalesceReplay(updates);
    expect(out).toHaveLength(1);
    const update = (out[0]!.params as { update: { content: Array<{ content: { text: string } }> } }).update;
    expect(update.content).toHaveLength(1);
    expect(update.content[0]!.content.text).toBe(lines.join(""));
  });

  it("keeps the last content when the terminal update carries none", () => {
    const out = coalesceReplay([
      toolUpdate("t1", [{ type: "content", content: { type: "text", text: "output" } }], "in_progress"),
      toolUpdate("t1", [], "completed"),
    ]);
    const update = (out[0]!.params as { update: { status: string; content: Array<{ content: { text: string } }> } }).update;
    expect(update.status).toBe("completed");
    expect(update.content.map((c) => c.content.text)).toEqual(["output"]);
  });

  it("interleaves merges per toolCallId independently", () => {
    const out = coalesceReplay([
      toolUpdate("a", [{ type: "content", content: { type: "text", text: "a1" } }], "pending"),
      toolUpdate("b", [{ type: "content", content: { type: "text", text: "b1" } }], "pending"),
      toolUpdate("a", [{ type: "content", content: { type: "text", text: "a2" } }], "completed"),
      toolUpdate("b", [{ type: "content", content: { type: "text", text: "b2" } }], "completed"),
    ]);
    expect(out).toHaveLength(2);
    const aUpd = (out[0]!.params as { update: { toolCallId: string; content: Array<{ content: { text: string } }> } }).update;
    const bUpd = (out[1]!.params as { update: { toolCallId: string; content: Array<{ content: { text: string } }> } }).update;
    expect(aUpd.toolCallId).toBe("a");
    expect(aUpd.content.map((c) => c.content.text)).toEqual(["a2"]);
    expect(bUpd.toolCallId).toBe("b");
    expect(bUpd.content.map((c) => c.content.text)).toEqual(["b2"]);
  });

  it("carries rawInput forward to the surviving tool_call_update", () => {
    // The command/path rides on intermediate pending updates; the terminal
    // update (which coalesce keeps) has no rawInput. Coalesce should splice
    // the last non-empty rawInput onto the kept entry.
    const mkUpd = (
      status: string,
      rawInput?: Record<string, unknown>,
    ): HistoryEntry => ({
      method: "session/update",
      params: {
        sessionId: SID,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "t1",
          status,
          ...(rawInput ? { rawInput } : {}),
        },
      },
      recordedAt: 0,
    });
    const out = coalesceReplay([
      mkUpd("pending", { command: "grep -n foo x.ts" }),
      mkUpd("in_progress"),
      mkUpd("completed"),
    ]);
    expect(out).toHaveLength(1);
    const upd = (out[0]!.params as { update: { status: string; rawInput?: { command?: string } } }).update;
    expect(upd.status).toBe("completed");
    expect(upd.rawInput?.command).toBe("grep -n foo x.ts");
  });

  // The bug this guards: a write-style tool call names its file ONLY in
  // locations[] on an intermediate update. Dropping intermediates without
  // carrying locations forward left the replayed call with no path at all,
  // so the TUI's edited-files gadget showed one file for a session that had
  // written several — the only one with a path was the call still in flight
  // at attach, whose updates arrived live rather than through replay.
  it("carries locations forward to the surviving tool_call_update", () => {
    const mkUpd = (
      status: string,
      locations?: Array<{ path: string }>,
    ): HistoryEntry => ({
      method: "session/update",
      params: {
        sessionId: SID,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "t1",
          status,
          ...(locations ? { locations } : {}),
        },
      },
      recordedAt: 0,
    });
    const out = coalesceReplay([
      // An empty array is the placeholder agents send before they know the
      // path; it must not displace the real value that arrives later.
      mkUpd("pending", []),
      mkUpd("in_progress", [{ path: "/repo/plan.md" }]),
      mkUpd("completed"),
    ]);
    expect(out).toHaveLength(1);
    const upd = (
      out[0]!.params as {
        update: { status: string; locations?: Array<{ path: string }> };
      }
    ).update;
    expect(upd.status).toBe("completed");
    expect(upd.locations).toEqual([{ path: "/repo/plan.md" }]);
  });

  // An agent that re-sends the field on the terminal update is
  // authoritative; the carry must not overwrite it with a stale value.
  it("does not override a field the terminal update supplied itself", () => {
    const mkUpd = (
      status: string,
      locations?: Array<{ path: string }>,
    ): HistoryEntry => ({
      method: "session/update",
      params: {
        sessionId: SID,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "t1",
          status,
          ...(locations ? { locations } : {}),
        },
      },
      recordedAt: 0,
    });
    const out = coalesceReplay([
      mkUpd("in_progress", [{ path: "/repo/old.md" }]),
      mkUpd("completed", [{ path: "/repo/new.md" }]),
    ]);
    const upd = (
      out[0]!.params as { update: { locations?: Array<{ path: string }> } }
    ).update;
    expect(upd.locations).toEqual([{ path: "/repo/new.md" }]);
  });

  it("keeps only the last plan within a turn", () => {
    const out = coalesceReplay([
      simpleUpdate("prompt_received", { messageId: "m_p1" }),
      planEntry([{ content: "step a", status: "pending" }]),
      planEntry([{ content: "step a", status: "in_progress" }]),
      planEntry([{ content: "step a", status: "completed" }]),
      simpleUpdate("turn_complete", { messageId: "m_p1" }),
    ]);
    // prompt_received + 1 plan + turn_complete
    expect(out).toHaveLength(3);
    const plan = (out[1]!.params as { update: { entries: Array<{ status: string }> } }).update;
    expect(plan.entries[0]?.status).toBe("completed");
  });

  it("resets the plan run at turn boundaries", () => {
    const out = coalesceReplay([
      simpleUpdate("prompt_received", { messageId: "m_p1" }),
      planEntry([{ content: "a", status: "pending" }]),
      simpleUpdate("turn_complete", { messageId: "m_p1" }),
      simpleUpdate("prompt_received", { messageId: "m_p2" }),
      planEntry([{ content: "b", status: "pending" }]),
      simpleUpdate("turn_complete", { messageId: "m_p2" }),
    ]);
    const planKinds = out.filter(
      (e) =>
        (e.params as { update: { sessionUpdate: string } }).update
          .sessionUpdate === "plan",
    );
    expect(planKinds).toHaveLength(2);
  });

  it("passes other update kinds through unchanged", () => {
    const input = [
      simpleUpdate("prompt_received", { messageId: "m_a" }),
      simpleUpdate("turn_complete", { messageId: "m_a", stopReason: "end_turn" }),
      simpleUpdate("usage_update", { used: 100 }),
      simpleUpdate("config_option_update", { configOptions: [] }),
    ];
    expect(coalesceReplay(input)).toEqual(input);
  });

  it("ignores non-session/update entries", () => {
    const input: HistoryEntry[] = [
      { method: "other/method", params: {}, recordedAt: 0 },
      chunk("agent_message_chunk", "x", "m_1"),
      chunk("agent_message_chunk", "y", "m_1"),
    ];
    const out = coalesceReplay(input);
    expect(out).toHaveLength(2);
    expect(out[0]!.method).toBe("other/method");
    const merged = (out[1]!.params as { update: { content: { text: string } } }).update.content.text;
    expect(merged).toBe("xy");
  });

  it("does not mutate the input entries", () => {
    const original: HistoryEntry = chunk("agent_message_chunk", "a", "m_1");
    const second: HistoryEntry = chunk("agent_message_chunk", "b", "m_1");
    coalesceReplay([original, second]);
    expect(
      (original.params as { update: { content: { text: string } } }).update
        .content.text,
    ).toBe("a");
  });

  it("preserves recordedAt of the first chunk in a run", () => {
    const out = coalesceReplay([
      chunk("agent_message_chunk", "a", "m_1", 100),
      chunk("agent_message_chunk", "b", "m_1", 200),
    ]);
    expect(out[0]!.recordedAt).toBe(100);
  });
});

describe("coalesceReplay — non-text chunks", () => {
  function imageChunk(kind: string, messageId: string): HistoryEntry {
    return {
      method: "session/update",
      params: {
        sessionId: SID,
        update: {
          sessionUpdate: kind,
          content: { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
          messageId,
        },
      },
      recordedAt: 0,
    };
  }

  function contents(out: HistoryEntry[]): unknown[] {
    return out.map(
      (e) => (e.params as { update: { content: unknown } }).update.content,
    );
  }

  it("keeps an image chunk that follows a text chunk", () => {
    const out = coalesceReplay([
      chunk("agent_message_chunk", "here it is: ", "m_1"),
      imageChunk("agent_message_chunk", "m_2"),
    ]);
    expect(contents(out)).toContainEqual(
      expect.objectContaining({ type: "image" }),
    );
  });

  it("does not glue text onto a preceding image chunk", () => {
    const out = coalesceReplay([
      imageChunk("user_message_chunk", "m_1"),
      chunk("user_message_chunk", "what is this?", "m_2"),
    ]);
    expect(contents(out)).toEqual([
      { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
      { type: "text", text: "what is this?" },
    ]);
  });

  it("starts a fresh run after an image and keeps its own cursor", () => {
    const out = coalesceReplay([
      { ...chunk("agent_message_chunk", "a", "m_1"), seq: 1 },
      { ...imageChunk("agent_message_chunk", "m_2"), seq: 2 },
      { ...chunk("agent_message_chunk", "b", "m_3"), seq: 3 },
      { ...chunk("agent_message_chunk", "c", "m_4"), seq: 4 },
    ]);
    expect(out.map((e) => e.seq)).toEqual([1, 2, 4]);
    expect(contents(out)[2]).toEqual({ type: "text", text: "bc" });
  });

  it("still merges a text chunk with no text into the run", () => {
    const bare: HistoryEntry = {
      method: "session/update",
      params: {
        sessionId: SID,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text" },
          messageId: "m_2",
        },
      },
      recordedAt: 0,
    };
    const out = coalesceReplay([
      chunk("agent_message_chunk", "a", "m_1"),
      bare,
      chunk("agent_message_chunk", "b", "m_3"),
    ]);
    expect(contents(out)).toEqual([{ type: "text", text: "ab" }]);
  });

  it("keeps both of two consecutive image chunks", () => {
    const out = coalesceReplay([
      imageChunk("agent_message_chunk", "m_1"),
      imageChunk("agent_message_chunk", "m_2"),
    ]);
    expect(
      contents(out).filter((c) => (c as { type: string }).type === "image"),
    ).toHaveLength(2);
  });
});

describe("coalesceReplay pi shell calls", () => {
  const mk = (extra: Record<string, unknown>): HistoryEntry => ({
    method: "session/update",
    params: {
      sessionId: SID,
      update: { sessionUpdate: "tool_call_update", toolCallId: "t1", ...extra },
    },
    recordedAt: 0,
  });
  const run = () =>
    coalesceReplay([
      mk({ status: "pending", title: "rg foo ." }),
      mk({ status: "in_progress", _meta: { terminal_output: { terminal_id: "T", data: "a\n" } } }),
      mk({ status: "in_progress", _meta: { terminal_output: { terminal_id: "T", data: "b\n" } } }),
      mk({ status: "completed", _meta: { terminal_exit: { exit_code: 1 } } }),
    ]);

  it("carries the title onto the surviving update", () => {
    const out = run();
    expect(out).toHaveLength(1);
    const upd = (out[0]!.params as { update: { title?: string } }).update;
    expect(upd.title).toBe("rg foo .");
  });

  it("folds terminal_output deltas and keeps the exit meta", () => {
    const upd = (run()[0]!.params as {
      update: { _meta: { terminal_output: { terminal_id: string; data: string }; terminal_exit: unknown } };
    }).update;
    expect(upd._meta.terminal_output).toEqual({ terminal_id: "T", data: "a\nb\n" });
    expect(upd._meta.terminal_exit).toEqual({ exit_code: 1 });
  });
});
