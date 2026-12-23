import { describe, it, expect } from "vitest";
import { HydraConfig } from "./config.js";
import { CONFIG_TIERS } from "./config-tiers.js";
import { configuredMcpServers, resolveMcpServers } from "./mcp-config.js";

const caps = { http: true, sse: true };

function view(raw: unknown) {
  const parsed = HydraConfig.parse(raw);
  return { mcpServers: parsed.mcpServers, agentOverrides: parsed.agentOverrides };
}

describe("configuredMcpServers", () => {
  const config = view({
    mcpServers: { a: { command: "global" }, b: { command: "global" }, c: { command: "global" } },
    agentOverrides: {
      base: { mcpServers: { b: { command: "base" }, c: { command: "base" } } },
      derived: { mcpServers: { c: { command: "derived" } } },
      other: { mcpServers: { d: { command: "other" } } },
    },
  });

  it("merges global, then base, then derived", () => {
    const got = configuredMcpServers(config, { id: "derived", extendsChain: ["derived", "base"] });
    expect(got).toEqual({
      a: { command: "global" },
      b: { command: "base" },
      c: { command: "derived" },
    });
  });

  it("gives a standalone agent its own entry", () => {
    const got = configuredMcpServers(config, { id: "other", extendsChain: ["other"] });
    expect(Object.keys(got).sort()).toEqual(["a", "b", "c", "d"]);
  });
});

describe("resolveMcpServers", () => {
  const agent = { id: "x" };

  it("converts to ACP's array form and expands variables", () => {
    const { servers, warnings } = resolveMcpServers({
      config: view({
        mcpServers: {
          web: { url: "https://${HOST}/mcp", headers: { Authorization: "Bearer ${TOKEN}" } },
          local: { command: "npx", args: ["${HOST}"], env: { T: "${TOKEN}" } },
        },
      }),
      agent,
      env: { HOST: "h.test", TOKEN: "s3cret" },
      capabilities: caps,
    });
    expect(warnings).toEqual([]);
    expect(servers).toEqual([
      {
        type: "http",
        name: "web",
        url: "https://h.test/mcp",
        headers: [{ name: "Authorization", value: "Bearer s3cret" }],
      },
      { name: "local", command: "npx", args: ["h.test"], env: [{ name: "T", value: "s3cret" }] },
    ]);
  });

  it("skips a server that names an unset variable", () => {
    const { servers, warnings } = resolveMcpServers({
      config: view({ mcpServers: { web: { url: "${NOPE}/mcp" }, ok: { command: "c" } } }),
      agent,
      env: {},
      capabilities: caps,
    });
    expect(servers.map((s) => s.name)).toEqual(["ok"]);
    expect(warnings).toEqual([expect.stringContaining("NOPE")]);
  });

  it("drops URL servers the agent does not advertise", () => {
    const { servers, warnings } = resolveMcpServers({
      config: view({
        mcpServers: {
          h: { url: "http://h" },
          s: { type: "sse", url: "http://s" },
          c: { command: "c" },
        },
      }),
      agent,
      env: {},
      capabilities: { sse: true },
    });
    expect(servers.map((s) => s.name)).toEqual(["s", "c"]);
    expect(warnings).toEqual([expect.stringContaining('"h"')]);
  });

  it("never shadows reserved or caller-supplied names", () => {
    const { servers } = resolveMcpServers({
      config: {
        ...view({
          mcpServers: {
            "hydra-acp-stdin": { command: "c" },
            ext: { command: "c" },
            mine: { command: "c" },
          },
        }),
        reservedNames: ["ext"],
      },
      agent,
      env: {},
      taken: [{ name: "mine" }],
    });
    expect(servers).toEqual([]);
  });
});

describe("mcpServers config", () => {
  it("needs exactly one of url or command", () => {
    expect(() => view({ mcpServers: { a: {} } })).toThrow();
    expect(() => view({ mcpServers: { a: { url: "http://x", command: "c" } } })).toThrow();
    expect(() => view({ mcpServers: { a: { type: "sse", command: "c" } } })).toThrow();
  });

  it("is never taken from a directory overlay", () => {
    expect(CONFIG_TIERS.mcpServers.overlay).toBe("inert");
  });
});
