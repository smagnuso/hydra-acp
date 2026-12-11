import * as fs from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { samePath, shortenHomePath } from "../../core/paths.js";

export interface SkillOptions {
  // Link into this one directory instead of the default two.
  dir?: string;
  force?: boolean;
  sourceDir?: string;
  home?: string;
}

// current: links where we would put it. outdated: links into another hydra
// install. foreign: a link elsewhere. occupied: a real file or directory.
export type LinkState =
  | "missing"
  | "current"
  | "outdated"
  | "foreign"
  | "occupied";

export interface SkillLink {
  skill: string;
  path: string;
  target: string;
  state: LinkState;
}

export interface SkillResult extends SkillLink {
  action: "linked" | "removed" | "unchanged" | "kept";
}

export function findBundledSkillsDir(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const manifest = path.join(dir, "package.json");
    if (existsSync(manifest)) {
      const pkg = JSON.parse(readFileSync(manifest, "utf8")) as {
        name?: string;
      };
      if (pkg.name === "@hydra-acp/cli") {
        return path.join(dir, "skills");
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error("cannot find the skills bundled with hydra-acp");
    }
    dir = parent;
  }
}

async function bundledSkillNames(sourceDir: string): Promise<string[]> {
  const entries = await fs.readdir(sourceDir, { withFileTypes: true });
  return entries
    .filter(
      (e) =>
        e.isDirectory() &&
        existsSync(path.join(sourceDir, e.name, "SKILL.md")),
    )
    .map((e) => e.name)
    .sort();
}

function isHydraInstallPath(target: string, skill: string): boolean {
  const parts = target.split(/[\\/]+/).filter((p) => p !== "");
  const tail = ["node_modules", "@hydra-acp", "cli", "skills", skill];
  return parts.slice(-tail.length).join("/") === tail.join("/");
}

async function inspect(
  skill: string,
  linkPath: string,
  target: string,
): Promise<SkillLink> {
  const link = { skill, path: linkPath, target };
  let stat;
  try {
    stat = await fs.lstat(linkPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { ...link, state: "missing" };
    }
    throw err;
  }
  if (!stat.isSymbolicLink()) {
    return { ...link, state: "occupied" };
  }
  const actual = path.resolve(
    path.dirname(linkPath),
    await fs.readlink(linkPath),
  );
  if (samePath(actual, target)) {
    return { ...link, state: "current" };
  }
  if (isHydraInstallPath(actual, skill)) {
    return { ...link, state: "outdated" };
  }
  return { ...link, state: "foreign" };
}

async function isSameDirectory(a: string, b: string): Promise<boolean> {
  try {
    return samePath(await fs.realpath(a), await fs.realpath(b));
  } catch {
    return false;
  }
}

// Each skill's links, primary first. By default ~/.agents/skills links to the
// package and, when Claude is present, ~/.claude/skills links to that.
async function planLinks(
  names: string[],
  opts: SkillOptions,
): Promise<SkillLink[][]> {
  const sourceDir = opts.sourceDir ?? findBundledSkillsDir();
  const available = await bundledSkillNames(sourceDir);
  const unknown = names.find((n) => !available.includes(n));
  if (unknown !== undefined) {
    throw new Error(
      `unknown skill: ${unknown} (available: ${available.join(", ")})`,
    );
  }
  const home = opts.home ?? os.homedir();
  const primaryDir = opts.dir
    ? path.resolve(opts.dir)
    : path.join(home, ".agents", "skills");
  const claudeDir = path.join(home, ".claude", "skills");
  const linkClaude =
    !opts.dir &&
    existsSync(path.join(home, ".claude")) &&
    !(await isSameDirectory(primaryDir, claudeDir));
  const plan: SkillLink[][] = [];
  for (const skill of names.length > 0 ? names : available) {
    const primary = path.join(primaryDir, skill);
    const links = [
      await inspect(skill, primary, path.join(sourceDir, skill)),
    ];
    if (linkClaude) {
      links.push(
        await inspect(skill, path.join(claudeDir, skill), primary),
      );
    }
    plan.push(links);
  }
  return plan;
}

export async function installSkills(
  names: string[],
  opts: SkillOptions = {},
): Promise<SkillResult[]> {
  const results: SkillResult[] = [];
  for (const link of (await planLinks(names, opts)).flat()) {
    if (link.state === "current") {
      results.push({ ...link, action: "unchanged" });
      continue;
    }
    // --force repoints links but never deletes real content.
    if (link.state === "occupied" || (link.state === "foreign" && !opts.force)) {
      results.push({ ...link, action: "kept" });
      continue;
    }
    if (link.state !== "missing") {
      await fs.unlink(link.path);
    }
    await fs.mkdir(path.dirname(link.path), { recursive: true });
    // A junction needs no admin rights on Windows; the type is ignored elsewhere.
    await fs.symlink(link.target, link.path, "junction");
    results.push({ ...link, action: "linked" });
  }
  return results;
}

export async function uninstallSkills(
  names: string[],
  opts: SkillOptions = {},
): Promise<SkillResult[]> {
  const results: SkillResult[] = [];
  for (const links of await planLinks(names, opts)) {
    let keptPrimary = false;
    for (const [i, link] of links.entries()) {
      if (link.state === "missing") {
        results.push({ ...link, action: "unchanged" });
        continue;
      }
      const ours =
        link.state === "current" || link.state === "outdated" || opts.force;
      if (link.state === "occupied" || !ours || keptPrimary) {
        keptPrimary ||= i === 0;
        results.push({ ...link, action: "kept" });
        continue;
      }
      await fs.unlink(link.path);
      results.push({ ...link, action: "removed" });
    }
  }
  return results;
}

function printResults(results: SkillResult[]): void {
  for (const r of results) {
    let note = "";
    if (r.action === "kept") {
      if (r.state === "occupied") {
        note = " (not a link; move it aside to replace it)";
      } else if (r.state === "foreign") {
        note = " (links elsewhere; --force to override)";
      } else {
        note = " (still used by the link kept above)";
      }
    }
    process.stdout.write(
      `${r.action.padEnd(9)}  ${shortenHomePath(r.path)}${note}\n`,
    );
  }
}

async function exitOnError(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    process.stderr.write(`hydra-acp: ${(err as Error).message}\n`);
    process.exit(1);
  }
}

export async function runSkillsList(opts: SkillOptions): Promise<void> {
  await exitOnError(async () => {
    for (const link of (await planLinks([], opts)).flat()) {
      const state = link.state === "current" ? "installed" : link.state;
      process.stdout.write(
        `${link.skill.padEnd(20)}  ${state.padEnd(9)}  ${shortenHomePath(link.path)}\n`,
      );
    }
  });
}

export async function runSkillsInstall(
  names: string[],
  opts: SkillOptions,
): Promise<void> {
  await exitOnError(async () => {
    printResults(await installSkills(names, opts));
  });
}

export async function runSkillsUninstall(
  names: string[],
  opts: SkillOptions,
): Promise<void> {
  await exitOnError(async () => {
    printResults(await uninstallSkills(names, opts));
  });
}
