import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  findBundledSkillsDir,
  installSkills,
  uninstallSkills,
} from "./skills.js";

let root: string;
let home: string;
let sourceDir: string;

async function makeSkills(dir: string): Promise<string> {
  await fs.mkdir(path.join(dir, "demo"), { recursive: true });
  await fs.writeFile(path.join(dir, "demo", "SKILL.md"), "demo\n");
  return dir;
}

const primary = (): string => path.join(home, ".agents", "skills", "demo");
const claude = (): string => path.join(home, ".claude", "skills", "demo");

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "hydra-skills-"));
  home = path.join(root, "home");
  await fs.mkdir(path.join(home, ".claude"), { recursive: true });
  sourceDir = await makeSkills(path.join(root, "pkg", "skills"));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const actions = (results: { action: string }[]): string[] =>
  results.map((r) => r.action);

describe("skills", () => {
  it("finds the skills shipped with the package", async () => {
    const names = await fs.readdir(findBundledSkillsDir());
    expect(names).toContain("hydra-acp-message");
  });

  it("links both locations and is idempotent", async () => {
    const opts = { home, sourceDir };
    expect(actions(await installSkills([], opts))).toEqual([
      "linked",
      "linked",
    ]);
    expect(await fs.realpath(claude())).toBe(
      await fs.realpath(path.join(sourceDir, "demo")),
    );
    expect(actions(await installSkills([], opts))).toEqual([
      "unchanged",
      "unchanged",
    ]);
  });

  it("leaves ~/.claude alone when it doesn't exist", async () => {
    await fs.rmdir(path.join(home, ".claude"));
    const results = await installSkills([], { home, sourceDir });
    expect(results.map((r) => r.path)).toEqual([primary()]);
    await expect(fs.lstat(path.join(home, ".claude"))).rejects.toThrow();
  });

  it("repoints a link into another hydra install", async () => {
    const old = await makeSkills(
      path.join(root, "old", "node_modules", "@hydra-acp", "cli", "skills"),
    );
    await installSkills([], { home, sourceDir: old });
    await installSkills([], { home, sourceDir });
    expect(await fs.realpath(primary())).toBe(
      await fs.realpath(path.join(sourceDir, "demo")),
    );
  });

  it("keeps a link elsewhere unless forced", async () => {
    const checkout = await makeSkills(path.join(root, "checkout", "skills"));
    await installSkills([], { home, sourceDir: checkout });

    expect(actions(await installSkills([], { home, sourceDir }))).toEqual([
      "kept",
      "unchanged",
    ]);
    expect(actions(await uninstallSkills([], { home, sourceDir }))).toEqual([
      "kept",
      "kept",
    ]);
    expect(
      actions(await installSkills([], { home, sourceDir, force: true })),
    ).toEqual(["linked", "unchanged"]);
  });

  it("never replaces a real directory", async () => {
    await makeSkills(path.dirname(primary()));
    const results = await installSkills([], { home, sourceDir, force: true });
    expect(actions(results)).toEqual(["kept", "linked"]);
    expect((await fs.lstat(primary())).isDirectory()).toBe(true);
  });

  it("uninstalls its links and leaves the source alone", async () => {
    await installSkills([], { home, sourceDir });
    expect(actions(await uninstallSkills([], { home, sourceDir }))).toEqual([
      "removed",
      "removed",
    ]);
    await expect(fs.lstat(primary())).rejects.toThrow();
    await expect(
      fs.stat(path.join(sourceDir, "demo", "SKILL.md")),
    ).resolves.toBeTruthy();
  });

  it("links only into --dir when given", async () => {
    const dir = path.join(root, "elsewhere");
    const results = await installSkills([], { home, sourceDir, dir });
    expect(results.map((r) => r.path)).toEqual([path.join(dir, "demo")]);
  });

  it("rejects an unknown skill name", async () => {
    await expect(installSkills(["nope"], { home, sourceDir })).rejects.toThrow(
      "unknown skill: nope",
    );
  });
});
