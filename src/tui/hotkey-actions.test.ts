import { describe, expect, it } from "vitest";
import {
  findLastPromptRewind,
  hotkeyLabel,
  lastCodeBlock,
  ReplyTracker,
  withHotkeyHelp,
} from "./hotkey-actions.js";

const update = (fields: Record<string, unknown>) => ({
  method: "session/update",
  params: { update: fields },
});
const prompt = (messageId: string, text: string) =>
  update({
    sessionUpdate: "prompt_received",
    messageId,
    prompt: [{ type: "text", text }],
  });
const done = (messageId: string) =>
  update({ sessionUpdate: "turn_complete", messageId });

describe("ReplyTracker", () => {
  it("keeps the reply until the next one starts", () => {
    const tracker = new ReplyTracker();
    tracker.agentText("first");
    tracker.userText();
    expect(tracker.text()).toBe("first");
    tracker.agentText("sec");
    tracker.agentText("ond");
    tracker.toolCall();
    tracker.agentText("after the tool");
    expect(tracker.text()).toBe("second\n\nafter the tool");
  });
});

describe("lastCodeBlock", () => {
  it("returns the last closed block without its indent", () => {
    const text = "```js\none\n```\ntext\n  ```sh\n  two\n    three\n  ```\n```\nopen";
    expect(lastCodeBlock(text)).toBe("two\n  three");
  });

  it("is null without a block", () => {
    expect(lastCodeBlock("no code")).toBeNull();
  });
});

describe("findLastPromptRewind", () => {
  it("keeps everything before the latest prompt", () => {
    const entries = [
      prompt("a", "one"),
      done("a"),
      prompt("b", "two"),
      done("b"),
    ];
    expect(findLastPromptRewind(entries)).toEqual({
      keepThrough: "a",
      text: "two",
      attachments: [],
    });
  });

  it("refuses when there is no earlier turn to keep", () => {
    expect(findLastPromptRewind([prompt("a", "one"), done("a")])).toBeNull();
    expect(findLastPromptRewind([])).toBeNull();
  });

  it("skips an id that also appears after the latest prompt", () => {
    const entries = [
      prompt("a", "one"),
      done("a"),
      update({ sessionUpdate: "agent_message_chunk", messageId: "reused" }),
      prompt("b", "two"),
      update({ sessionUpdate: "agent_message_chunk", messageId: "reused" }),
      done("b"),
    ];
    expect(findLastPromptRewind(entries)?.keepThrough).toBe("a");
  });

  it("refuses a prompt it cannot put back in the composer", () => {
    const entries = [
      prompt("a", "one"),
      done("a"),
      update({
        sessionUpdate: "prompt_received",
        messageId: "b",
        prompt: [{ type: "resource_link", uri: "file:///x" }],
      }),
    ];
    expect(findLastPromptRewind(entries)).toBeNull();
  });
});

describe("hotkey help", () => {
  it("writes keys the way the help screen does", () => {
    expect(hotkeyLabel("ctrl-o p")).toBe("^O p");
    expect(hotkeyLabel("alt-b ctrl-e")).toBe("Alt+B ^E");
  });

  it("marks taken keys and lists the user's bindings", () => {
    const entries = [["^O", "options"], ["^L", "redraw"]] as const;
    expect(
      withHotkeyHelp(entries, {
        "ctrl-o p": { command: ["run", "me"] },
        "ctrl-l": { action: "show-help" },
      }),
    ).toEqual([
      ["^O ^O", "options"],
      ["^L", "redraw (replaced by your hotkey)"],
      null,
      ["^O p", "run me"],
      ["^L", "show-help"],
    ]);
  });
});
