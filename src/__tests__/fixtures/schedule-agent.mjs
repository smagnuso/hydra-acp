// Scripted ACP agent for the schedule e2e test. The prompt text picks what it
// does: "permission" asks for one, "mcp" schedules through the daemon's MCP
// tools, anything else is echoed back.
import readline from "node:readline";

let nextId = 1000;
let mcpServers = [];
const waiting = new Map();

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);

async function callSchedule(tool, args) {
  const server = mcpServers.find((s) => s.name === "hydra-acp-schedule");
  if (!server) {
    return "no schedule server";
  }
  const headers = {
    ...Object.fromEntries(server.headers.map((h) => [h.name, h.value])),
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  const rpc = async (body, extra = {}) => {
    const res = await fetch(server.url, {
      method: "POST",
      headers: { ...headers, ...extra },
      body: JSON.stringify({ jsonrpc: "2.0", ...body }),
    });
    const text = await res.text();
    const data = text.split("\n").find((l) => l.startsWith("data:"));
    return { session: res.headers.get("mcp-session-id"), body: data ? JSON.parse(data.slice(5)) : undefined };
  };
  const init = await rpc({
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "a", version: "0" } },
  });
  const sid = { "mcp-session-id": init.session };
  await rpc({ method: "notifications/initialized" }, sid);
  const out = await rpc({ id: 2, method: "tools/call", params: { name: tool, arguments: args } }, sid);
  return out.body?.result?.content?.[0]?.text ?? JSON.stringify(out.body);
}

readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.method === undefined && waiting.has(msg.id)) {
    waiting.get(msg.id)(msg);
    waiting.delete(msg.id);
    return;
  }
  const reply = (result) => send({ jsonrpc: "2.0", id: msg.id, result });
  if (msg.method === "initialize") {
    reply({ protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } });
    return;
  }
  if (msg.method === "session/new") {
    mcpServers = msg.params.mcpServers ?? [];
    reply({ sessionId: "up_1" });
    return;
  }
  if (msg.method !== "session/prompt") {
    return;
  }
  const { sessionId } = msg.params;
  const text = msg.params.prompt.map((p) => p.text ?? "").join("");
  const say = (value) =>
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } } },
    });
  if (text.includes("permission")) {
    const id = nextId++;
    const answered = new Promise((resolve) => waiting.set(id, resolve));
    send({
      jsonrpc: "2.0",
      id,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: { toolCallId: "t1", title: "run it" },
        options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }],
      },
    });
    const answer = await answered;
    say(`ANSWER:${JSON.stringify(answer.result ?? answer.error)}`);
  } else if (text.includes("reuse tool")) {
    say(await callSchedule("schedule_create", { prompt: "kept", in: "1h", reuse_session: true }));
  } else if (text.includes("mcp")) {
    say(await callSchedule("schedule_create", { prompt: "later", in: "1h" }));
  } else {
    say(`echo:${text}`);
  }
  reply({ stopReason: "end_turn" });
});
