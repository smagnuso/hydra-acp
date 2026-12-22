import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { startDaemon, type DaemonHandle } from "./server.js";
import { HydraConfig } from "../core/config.js";
import type { ScheduleView } from "../core/schedule/types.js";

const TEST_TOKEN = "hydra_token_0123456789abcdef0123456789abcdef";
const AGENT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../__tests__/fixtures/schedule-agent.mjs",
);

interface Wire {
  id?: number;
  method?: string;
  params?: any;
  result?: any;
}

class Client {
  readonly seen: Wire[] = [];
  private next = 1;
  private pending = new Map<number, (m: Wire) => void>();

  private constructor(private ws: WebSocket) {
    ws.on("message", (data) => {
      const m = JSON.parse(data.toString("utf8")) as Wire;
      this.seen.push(m);
      if (m.method === undefined) {
        this.pending.get(m.id!)?.(m);
        return;
      }
      if (m.method === "elicitation/create") {
        this.send({ id: m.id, result: { action: "accept", content: { q: "redis" } } });
      }
      if (m.method === "session/request_permission") {
        this.send({ id: m.id, result: { outcome: { outcome: "selected", optionId: "yes" } } });
      }
    });
  }

  static async open(
    url: string,
    token: string,
    name: string,
    clientCapabilities: object = {},
  ): Promise<Client> {
    const ws = new WebSocket(`${url}?token=${token}`);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    const client = new Client(ws);
    await client.request("initialize", {
      protocolVersion: 1,
      clientInfo: { name },
      clientCapabilities,
    });
    return client;
  }

  send(message: object): void {
    this.ws.send(JSON.stringify({ jsonrpc: "2.0", ...message }));
  }

  request(method: string, params: unknown): Promise<Wire> {
    const id = this.next++;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.send({ id, method, params });
    });
  }

  close(): void {
    this.ws.close();
  }
}

async function until<T>(probe: () => Promise<T | undefined> | T | undefined, what: string): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await probe();
    if (value) {
      return value;
    }
    if (Date.now() - start > 15_000) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("schedules end to end (real daemon, scripted agent)", { timeout: 60_000 }, () => {
  let handle: DaemonHandle;
  let base: string;
  const clients: Client[] = [];

  beforeEach(async () => {
    const cfg = HydraConfig.parse({
      daemon: {
        host: "127.0.0.1",
        port: 1,
        logLevel: "warn",
        agentSyncIntervalMinutes: 0,
        sessionGcIntervalMinutes: 0,
      },
      registry: { url: "http://127.0.0.1:65535/never-reached", ttlHours: 24, pinned: false },
      defaultAgent: "scripted",
      defaultCwd: os.tmpdir(),
      agents: {
        scripted: { command: process.execPath, args: [AGENT] },
        elicit: {
          command: process.execPath,
          args: [path.join(path.dirname(AGENT), "elicit-agent.mjs")],
          env: {
            HYDRA_TEST_FORM: JSON.stringify({
              mode: "form",
              message: "Which cache?",
              requestedSchema: { type: "object", properties: { q: { type: "string" } } },
            }),
          },
        },
      },
      extensions: {
        helper: { command: [process.execPath, "-e", "setInterval(() => {}, 1000)"] },
      },
    });
    cfg.daemon.port = 0;
    handle = await startDaemon(cfg, TEST_TOKEN);
    base = `127.0.0.1:${(handle.app.server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) {
      c.close();
    }
    await handle.shutdown().catch(() => undefined);
  });

  async function api(method: string, url: string, body?: unknown, token = TEST_TOKEN) {
    const res = await fetch(`http://${base}${url}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: text ? (JSON.parse(text) as any) : undefined };
  }

  const create = async (body: object, token = TEST_TOKEN): Promise<ScheduleView> => {
    const res = await api("POST", "/v1/schedules", body, token);
    expect(res.status).toBe(201);
    return res.body as ScheduleView;
  };

  const finished = (id: string, count = 1) =>
    until(async () => {
      const { runs } = (await api("GET", `/v1/schedules/${id}/runs`)).body;
      const done = runs.filter((r: any) => !["pending", "running"].includes(r.status));
      return done.length >= count ? done : undefined;
    }, `run of ${id}`);

  const transcript = async (sessionId: string): Promise<string> => {
    await handle.manager.flushHistoryWrites();
    const res = await fetch(`http://${base}/v1/sessions/${sessionId}/history`, {
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    return res.text();
  };

  it("fires a due schedule in a new session that reads as unread", async () => {
    const s = await create({
      prompt: "hello",
      target: { new: {} },
      triggers: [{ kind: "at", time: new Date(Date.now() + 500).toISOString() }],
    });
    const [run] = await finished(s.id);
    expect(run.status).toBe("completed");
    expect(await transcript(run.sessionId)).toContain("echo:hello");
    const session = handle.manager.get(run.sessionId)!;
    expect(session.interactive).toBe(true);
    expect(session.unread).toBe(true);
  });

  it("keeps an ancillary run hidden and read", async () => {
    const s = await create({ prompt: "hello", target: { new: {} }, ancillary: true });
    await api("POST", `/v1/schedules/${s.id}/run`, {});
    const [run] = await finished(s.id);
    const session = handle.manager.get(run.sessionId)!;
    expect(session.interactive).toBe(false);
    expect(session.unread).toBe(false);
  });

  it("reuses an existing session and pins it against GC", async () => {
    const first = await create({ prompt: "one", target: { new: {} } });
    await api("POST", `/v1/schedules/${first.id}/run`, {});
    const [run] = await finished(first.id);
    const second = await create({ prompt: "two", continueSession: run.sessionId });
    await api("POST", `/v1/schedules/${second.id}/run`, {});
    const [again] = await finished(second.id);
    expect(again.sessionId).toBe(run.sessionId);
    expect(handle.manager.isPinned?.(run.sessionId)).toBe(true);
  });

  it("holds a permission request until a client attaches and answers", async () => {
    const s = await create({ prompt: "needs permission", target: { new: {} } });
    const started = (await api("POST", `/v1/schedules/${s.id}/run`, {})).body;
    await until(() => handle.manager.get(started.sessionId)?.awaitingInput, "held request");
    const client = await Client.open(`ws://${base}/acp`, TEST_TOKEN, "approver");
    clients.push(client);
    await client.request("session/attach", { sessionId: started.sessionId, historyPolicy: "none" });
    const [run] = await finished(s.id);
    expect(run.status).toBe("completed");
    expect(await transcript(started.sessionId)).toContain("optionId");
  });

  it("holds a form until a client that can show it attaches", async () => {
    const s = await create({ prompt: "ask", target: { new: { agentId: "elicit" } } });
    const started = (await api("POST", `/v1/schedules/${s.id}/run`, {})).body;
    await until(() => handle.manager.get(started.sessionId)?.awaitingInput, "held form");
    const client = await Client.open(`ws://${base}/acp`, TEST_TOKEN, "forms", {
      elicitation: { form: {} },
    });
    clients.push(client);
    await client.request("session/attach", { sessionId: started.sessionId, historyPolicy: "none" });
    const [run] = await finished(s.id);
    expect(run.status).toBe("completed");
    expect(await transcript(started.sessionId)).toContain("redis");
  });

  it("cancels a blocked run with no client attached", async () => {
    const s = await create({ prompt: "needs permission", target: { new: {} } });
    const started = (await api("POST", `/v1/schedules/${s.id}/run`, {})).body;
    await until(() => handle.manager.get(started.sessionId)?.awaitingInput, "held request");
    const res = await api("POST", `/v1/schedules/${s.id}/runs/${started.runId}/cancel`, {});
    expect(res.status).toBe(202);
    const [run] = await finished(s.id);
    expect(run.status).toBe("cancelled");
    expect(handle.manager.get(started.sessionId)?.awaitingInput).toBe(false);
  });

  it("records a failure for an extension command nobody handles", async () => {
    const s = await create({ prompt: "/hydra nothing run", target: { new: {} } });
    await api("POST", `/v1/schedules/${s.id}/run`, {});
    const [run] = await finished(s.id);
    expect(run.status).toBe("failed");
    expect(run.error).toContain("unknown /hydra verb");
  });

  it("owns by token, waits for the extension and notifies it", async () => {
    const token = handle.processRegistry.mint("helper", "extension");
    const s = await create({ prompt: "from ext", target: { new: {} } }, token);
    expect(s.owner).toEqual({ kind: "extension", name: "helper" });
    expect((await api("POST", `/v1/schedules/${s.id}/run`, {})).status).toBe(409);

    const ext = await Client.open(`ws://${base}/acp`, token, "helper");
    clients.push(ext);
    expect((await api("POST", `/v1/schedules/${s.id}/run`, {})).status).toBe(202);
    await finished(s.id);
    const statuses = await until(() => {
      const seen = ext.seen
        .filter((m) => m.method === "hydra-acp/schedule/run_changed")
        .map((m) => m.params.status);
      return seen.includes("completed") ? seen : undefined;
    }, "notifications");
    expect(statuses).toEqual(["running", "completed"]);

    const mine = await create({ prompt: "x", target: { new: {} } });
    expect((await api("DELETE", `/v1/schedules/${mine.id}`, undefined, token)).status).toBe(403);
    expect((await api("DELETE", `/v1/schedules/${s.id}`)).status).toBe(204);
  });

  it("lets an agent schedule into its own session over MCP", async () => {
    const s = await create({ prompt: "use mcp", target: { new: {} } });
    await api("POST", `/v1/schedules/${s.id}/run`, {});
    const [run] = await finished(s.id);
    const made = (await api("GET", "/v1/schedules")).body.schedules.find((x: any) => x.prompt === "later");
    expect(made?.owner).toEqual({ kind: "session", sessionId: run.sessionId });
    expect(made?.sessions).toMatchObject([{ sessionId: run.sessionId, adopted: true }]);

    // An extension acts for the user, so it manages what the agent scheduled; a transformer does not.
    const transformer = handle.processRegistry.mint("middle", "transformer");
    expect((await api("PATCH", `/v1/schedules/${made.id}`, { enabled: false }, transformer)).status).toBe(403);
    const extension = handle.processRegistry.mint("helper", "extension");
    expect((await api("PATCH", `/v1/schedules/${made.id}`, { enabled: false }, extension)).status).toBe(200);
    expect((await api("DELETE", `/v1/schedules/${made.id}`, undefined, extension)).status).toBe(204);
  });

  it("takes an id without its prefix", async () => {
    const s = await create({ prompt: "x", target: { new: {} } });
    const short = s.id.slice("sched_".length);
    expect((await api("GET", `/v1/schedules/${short}`)).body.id).toBe(s.id);
    expect((await api("PATCH", `/v1/schedules/${short}`, { enabled: false })).status).toBe(200);
    expect((await api("DELETE", `/v1/schedules/${short}`)).status).toBe(204);
    expect((await api("GET", `/v1/schedules/${s.id}`)).status).toBe(404);
  });

  it("continues its own session with reuse, until that session is deleted", async () => {
    const s = await create({ prompt: "again", target: { new: {}, reuse: true } });
    const runOnce = async (count: number) => {
      await api("POST", `/v1/schedules/${s.id}/run`, {});
      return (await finished(s.id, count))[count - 1];
    };
    const first = await runOnce(1);
    expect((await runOnce(2)).sessionId).toBe(first.sessionId);
    await api("DELETE", `/v1/sessions/${first.sessionId}`);
    const third = await runOnce(3);
    expect(third.status).toBe("completed");
    expect(third.sessionId).not.toBe(first.sessionId);
    const sessions = (await api("GET", `/v1/schedules/${s.id}`)).body.sessions;
    expect(sessions.map((x: any) => x.sessionId)).toEqual([first.sessionId, third.sessionId]);
  });

  it("suspends rather than replace a session it did not start", async () => {
    const origin = await create({ prompt: "one", target: { new: {} } });
    await api("POST", `/v1/schedules/${origin.id}/run`, {});
    const [run] = await finished(origin.id);
    const s = await create({ prompt: "check it", continueSession: run.sessionId.slice("hydra_session_".length) });
    expect(s.sessions![0]!.sessionId).toBe(run.sessionId);
    await api("DELETE", `/v1/sessions/${run.sessionId}`);
    await api("POST", `/v1/schedules/${s.id}/run`, {});
    const [gone] = await finished(s.id);
    expect(gone.status).toBe("failed");
    expect((await api("GET", `/v1/schedules/${s.id}`)).body.suspended).toContain("no longer exists");
  });

  it("lets an agent give a schedule a session of its own to reuse", async () => {
    const s = await create({ prompt: "reuse tool", target: { new: {} } });
    await api("POST", `/v1/schedules/${s.id}/run`, {});
    await finished(s.id);
    const made = (await api("GET", "/v1/schedules")).body.schedules.find((x: any) => x.prompt === "kept");
    expect(made?.target.reuse).toBe(true);
    expect(made?.sessions).toBeUndefined();
  });

  it("records when a run last succeeded", async () => {
    const at = new Date(Date.now() + 500).toISOString();
    const s = await create({ prompt: "once", target: { new: {} }, triggers: [{ kind: "at", time: at }] });
    expect(s.ranAt).toBeUndefined();
    const [run] = await finished(s.id);
    expect((await api("GET", `/v1/schedules/${s.id}`)).body.ranAt).toBe(run.completedAt);
    const later = { kind: "at", time: new Date(Date.now() + 3_600_000).toISOString() };
    const moved = await api("PATCH", `/v1/schedules/${s.id}`, { triggers: [later] });
    expect(moved.body.ranAt).toBeUndefined();
  });

  it("schedules from the slash command", async () => {
    const s = await create({ prompt: "/hydra schedule --in 1h check it", target: { new: {} } });
    await api("POST", `/v1/schedules/${s.id}/run`, {});
    const [run] = await finished(s.id);
    expect(run.status).toBe("completed");
    const made = (await api("GET", "/v1/schedules")).body.schedules.find((x: any) => x.prompt === "check it");
    expect(made?.sessions).toMatchObject([{ sessionId: run.sessionId, adopted: true }]);
  });

  it("records on the session which run created it, live and cold", async () => {
    const s = await create({ prompt: "hello", target: { new: {} } });
    await api("POST", `/v1/schedules/${s.id}/run`, {});
    const [run] = await finished(s.id);
    const scheduledBy = { scheduleId: s.id, runId: run.id };
    const row = async () => (await api("GET", `/v1/sessions/${run.sessionId}`)).body;
    expect((await row()).scheduledBy).toEqual(scheduledBy);

    await api("DELETE", `/v1/schedules/${s.id}`);
    await api("POST", `/v1/sessions/${run.sessionId}/kill`);
    await until(async () => ((await row()).status === "cold" ? true : undefined), "cold session");
    expect((await row()).scheduledBy).toEqual(scheduledBy);
    const listed = (await api("GET", "/v1/sessions")).body.sessions.find((x: any) => x.sessionId === run.sessionId);
    expect(listed.scheduledBy).toEqual(scheduledBy);
  });

  it("streams every schedule, then only what changed or left", async () => {
    const kept = await create({ prompt: "kept", target: { new: {} } });
    const abort = new AbortController();
    const res = await fetch(`http://${base}/v1/schedules/stream`, {
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
      signal: abort.signal,
    });
    const frames: Array<{ schedules: ScheduleView[]; removed: string[] }> = [];
    void (async () => {
      let buffer = "";
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += Buffer.from(chunk).toString("utf8");
        const parts = buffer.split("\n\n");
        buffer = parts.pop()!;
        for (const part of parts) {
          const match = /^event: schedules\ndata: (.*)$/.exec(part);
          if (match) {
            frames.push(JSON.parse(match[1]!));
          }
        }
      }
    })().catch(() => undefined);
    const frame = (n: number) => until(() => frames[n], `frame ${n}`);

    expect((await frame(0)).schedules.map((x) => x.id)).toEqual([kept.id]);
    const added = await create({ prompt: "added", target: { new: {} } });
    expect((await frame(1)).schedules.map((x) => x.id)).toEqual([added.id]);
    await api("DELETE", `/v1/schedules/${added.id}`);
    expect(await frame(2)).toEqual({ schedules: [], removed: [added.id] });
    abort.abort();
  });
});
