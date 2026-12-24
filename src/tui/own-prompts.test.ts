import { describe, expect, it } from "vitest";
import { TurnReplies, takeEchoFor } from "./own-prompts.js";

describe("TurnReplies", () => {
  it("counts a turn whose reply comes first", () => {
    const replies = new TurnReplies();
    replies.sent();
    expect(replies.settle(true)).toBe(true);
  });

  it("does not count a turn that ended before its reply", () => {
    const replies = new TurnReplies();
    replies.sent();
    replies.endedAtZero();
    expect(replies.settle(true)).toBe(false);
  });

  it("ignores an unmatched end when no reply is outstanding", () => {
    const replies = new TurnReplies();
    replies.endedAtZero();
    replies.sent();
    expect(replies.settle(true)).toBe(true);
  });

  it("forgets an early end once nothing is outstanding", () => {
    const replies = new TurnReplies();
    replies.sent();
    replies.endedAtZero();
    expect(replies.settle(false)).toBe(false);
    replies.sent();
    expect(replies.settle(true)).toBe(true);
  });
});

describe("takeEchoFor", () => {
  const prompt = (text: string): unknown => [{ type: "text", text }];

  it("skips a pending command that will never be queued", () => {
    const pending = [{ text: "/hydra summarizer" }, { text: "next" }];
    expect(takeEchoFor(pending, prompt("next"))?.text).toBe("next");
    expect(pending).toEqual([{ text: "/hydra summarizer" }]);
  });

  it("keeps send order between identical prompts", () => {
    const first = { text: "go" };
    const second = { text: "go" };
    const pending = [first, second];
    expect(takeEchoFor(pending, prompt("go"))).toBe(first);
    expect(takeEchoFor(pending, prompt("go"))).toBe(second);
  });

  it("matches an image-only prompt and falls back to the head", () => {
    const pending = [{ text: "a" }, { text: "" }];
    expect(takeEchoFor(pending, [{ type: "image", data: "x" }])?.text).toBe("");
    expect(takeEchoFor(pending, prompt("rewritten"))?.text).toBe("a");
    expect(takeEchoFor(pending, prompt("a"))).toBeUndefined();
  });
});
