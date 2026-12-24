import { describe, expect, it } from "vitest";
import { renderCompactionSeed } from "./compaction-seed.js";
import { renderTranscript } from "./history-transcript.js";
import { moveSyntheticAfterMessage } from "./synthetic-chunks.js";

const row = (update: Record<string, unknown>) => ({
  method: "session/update",
  params: { update },
  recordedAt: 1,
});
const agent = (text: string) =>
  row({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const daemon = (text: string) =>
  row({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
    _meta: { "hydra-acp": { synthetic: true } },
  });
const prompt = (text: string) =>
  row({ sessionUpdate: "prompt_received", prompt: [{ type: "text", text }] });
const done = row({ sessionUpdate: "turn_complete" });

const MID_MESSAGE = [
  prompt("hi"),
  agent("hel"),
  daemon("\n» /hydra tag\n"),
  row({ sessionUpdate: "session_info_update", title: "t" }),
  daemon("\nno tags\n"),
  agent("lo"),
  done,
  prompt("next"),
  agent("ok"),
  done,
];

describe("moveSyntheticAfterMessage", () => {
  it("keeps the message whole and leaves turn boundaries in place", () => {
    const moved = moveSyntheticAfterMessage(MID_MESSAGE);
    expect(moved).toHaveLength(MID_MESSAGE.length);
    expect(moved.indexOf(done)).toBe(6);
    expect(moved.slice(4, 6)).toEqual([MID_MESSAGE[2], MID_MESSAGE[4]]);
  });

  it("leaves a command's own turn and a trailing aside alone", () => {
    const history = [prompt("/hydra tag"), daemon("no tags"), done, agent("a"), daemon("b")];
    expect(moveSyntheticAfterMessage(history)).toEqual(history);
  });

  it("does not cross a tool call", () => {
    const tool = row({ sessionUpdate: "tool_call", toolCallId: "t", title: "Read" });
    const history = [agent("a"), daemon("b"), tool, agent("c")];
    expect(moveSyntheticAfterMessage(history)).toEqual(history);
  });

  it("keeps the agent's words whole in transcripts and seeds", () => {
    expect(renderTranscript(MID_MESSAGE)).toContain("Assistant: hello\n» /hydra tag");
    expect(renderCompactionSeed({ tail: MID_MESSAGE, tailK: 5 })).toContain("hello");
  });
});
