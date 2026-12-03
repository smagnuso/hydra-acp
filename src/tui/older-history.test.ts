import { describe, expect, it, vi } from "vitest";
import {
  fetchHistoryPage,
  oldestEntrySeq,
  renderableUpdates,
  type PagedHistoryEntry,
} from "./older-history.js";

const update = (sessionUpdate: string, seq?: number, recordedAt?: number): PagedHistoryEntry => ({
  method: "session/update",
  params: { sessionId: "s", update: { sessionUpdate } },
  ...(seq !== undefined ? { seq } : {}),
  ...(recordedAt !== undefined ? { recordedAt } : {}),
});

describe("fetchHistoryPage", () => {
  it("requests the page before the cursor with the bearer token", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ entries: [update("prompt_received", 4)], hasMore: true })),
    );
    const page = await fetchHistoryPage(
      { baseUrl: "http://127.0.0.1:1", token: "tok" },
      "a:b",
      17,
      10,
      fetchImpl as unknown as typeof fetch,
    );
    expect(page.hasMore).toBe(true);
    expect(page.entries).toHaveLength(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:1/v1/sessions/a%3Ab/history/page?beforeSeq=17&turns=10");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
  });

  it("throws on an error status", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 404 }));
    await expect(
      fetchHistoryPage({ baseUrl: "http://x", token: "t" }, "s", 1, 10, fetchImpl as unknown as typeof fetch),
    ).rejects.toThrow("404");
  });

  it("drops malformed entries and treats a missing hasMore as false", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ entries: [null, 3, { params: {} }, update("agent_message_chunk", 2)] })),
    );
    const page = await fetchHistoryPage({ baseUrl: "http://x", token: "t" }, "s", 9, 10, fetchImpl as unknown as typeof fetch);
    expect(page.entries).toHaveLength(1);
    expect(page.hasMore).toBe(false);
  });
});

describe("oldestEntrySeq", () => {
  it("is the lowest seq, ignoring entries without one", () => {
    expect(oldestEntrySeq([update("a", 9), update("b"), update("c", 3)])).toBe(3);
    expect(oldestEntrySeq([update("b")])).toBeUndefined();
  });
});

describe("renderableUpdates", () => {
  it("keeps session/update payloads in order with their stamps, skipping named kinds", () => {
    const out = renderableUpdates(
      [
        update("prompt_received", 1, 100),
        update("usage_update", 2, 200),
        { method: "other", params: {} },
        update("agent_message_chunk", 3),
      ],
      new Set(["usage_update"]),
    );
    expect(out).toEqual([
      { update: { sessionUpdate: "prompt_received" }, recordedAt: 100, seq: 1 },
      { update: { sessionUpdate: "agent_message_chunk" }, seq: 3 },
    ]);
  });
});
