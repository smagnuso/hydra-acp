import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import { paths } from "../../core/paths.js";
import { setAgentOverride } from "../../core/config.js";
import { parseMcpArgs, runAgentMcp, runMcp } from "./mcp.js";

async function readRaw(): Promise<Record<string, unknown>> {
  return JSON.parse(await fs.readFile(paths.config(), "utf8"));
}

describe("parseMcpArgs", () => {
  it("leaves everything after -- alone", () => {
    const args = parseMcpArgs(["add", "f", "--env", "A=b=c", "--", "npx", "-y", "--help"]);
    expect(args.command).toEqual(["npx", "-y", "--help"]);
    expect(args.env).toEqual({ A: "b=c" });
    expect(args.help).toBe(false);
  });
});

describe("hydra mcp", () => {
  let out: string;
  beforeEach(async () => {
    out = "";
    await fs.rm(paths.config(), { force: true });
    vi.spyOn(process.stdout, "write").mockImplementation((s) => {
      out += String(s);
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = 0;
  });

  it("adds, lists without values, and removes", async () => {
    await runMcp(["add", "web", "https://w.test/mcp", "--header", "Authorization=Bearer lit"]);
    await runMcp(["add", "files", "--agent", "claude-acp", "--", "npx", "-y", "pkg"]);
    expect(await readRaw()).toEqual({
      mcpServers: {
        web: { url: "https://w.test/mcp", headers: { Authorization: "Bearer lit" } },
      },
      agentOverrides: {
        "claude-acp": { mcpServers: { files: { command: "npx", args: ["-y", "pkg"] } } },
      },
    });

    out = "";
    await runMcp(["list"]);
    expect(out).toContain("web  [all agents]  https://w.test/mcp  (headers: Authorization)");
    expect(out).toContain("files  [claude-acp]  npx -y pkg");
    expect(out).not.toContain("lit)");

    await runMcp(["remove", "files", "--agent", "claude-acp"]);
    await runMcp(["remove", "web"]);
    expect(await readRaw()).toEqual({ agentOverrides: {} });
  });

  it("keeps an agent's servers through a version pin and unpin", async () => {
    await runMcp(["add", "f", "--agent", "opencode", "--", "c"]);
    await setAgentOverride("opencode", "opencode-ai@1.0.0");
    await setAgentOverride("opencode", undefined);
    expect(await readRaw()).toEqual({
      agentOverrides: { opencode: { mcpServers: { f: { command: "c" } } } },
    });
  });

  it("takes the agent id positionally under `agent mcp`", async () => {
    await runAgentMcp(["add", "opencode", "f", "--", "c", "--agent", "x"]);
    expect(await readRaw()).toEqual({
      agentOverrides: {
        opencode: { mcpServers: { f: { command: "c", args: ["--agent", "x"] } } },
      },
    });

    await runAgentMcp(["list", "opencode"]);
    expect(out).toContain("f  [opencode]  c --agent x");

    await runAgentMcp(["remove", "opencode", "f"]);
    expect(await readRaw()).toEqual({ agentOverrides: {} });

    await runAgentMcp(["remove"]);
    expect(process.exitCode).toBe(2);
  });

  it("rejects reserved names and a command given without --", async () => {
    await runMcp(["add", "hydra-acp-x", "--", "c"]);
    expect(process.exitCode).toBe(2);
    process.exitCode = 0;
    await runMcp(["add", "f", "npx"]);
    expect(process.exitCode).toBe(2);
    await expect(fs.readFile(paths.config(), "utf8")).rejects.toThrow();
  });
});
