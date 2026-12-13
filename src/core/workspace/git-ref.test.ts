import { afterEach, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { GitProvider } from "./git-provider.js";
import { asSnapshotId } from "./provider.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const provider = new GitProvider();
const temps: string[] = [];

afterEach(async () => {
  await Promise.all(
    temps.splice(0).map((d) => fs.rm(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })),
  );
});

function git(args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd }, (err, stdout) => (err ? reject(err) : resolve(stdout.trim())));
  });
}

// Two commits, with `release` left on the first while HEAD moves on.
async function repoWithRelease(): Promise<{ repo: string; first: string; head: string }> {
  const repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "hydra-ref-")));
  temps.push(repo);
  await git(["init", "-q", "-b", "main"], repo);
  await git(["config", "user.email", "t@t"], repo);
  await git(["config", "user.name", "t"], repo);
  await fs.writeFile(path.join(repo, "a.txt"), "one");
  await git(["add", "a.txt"], repo);
  await git(["commit", "-q", "-m", "one"], repo);
  const first = await git(["rev-parse", "HEAD"], repo);
  await git(["branch", "release"], repo);
  await fs.writeFile(path.join(repo, "a.txt"), "two");
  await git(["commit", "-q", "-am", "two"], repo);
  const head = await git(["rev-parse", "HEAD"], repo);
  return { repo, first, head };
}

describe("git provider workspace ref", () => {
  it("starts from the named branch and records its commit", async () => {
    const { repo, first } = await repoWithRelease();
    const res = await provider.createWorkspace({ sourceCwd: repo, label: "from-release", ref: "release" });
    if (!res.ok) {
      throw new Error(res.reason);
    }
    expect(await fs.readFile(path.join(res.workspace.path, "a.txt"), "utf8")).toBe("one");
    expect(res.workspace.snapshot).toBe(first);
    expect(res.workspace.vcs?.base).toBe(first);
  });

  it("fails when the ref does not resolve", async () => {
    const { repo } = await repoWithRelease();
    const res = await provider.createWorkspace({ sourceCwd: repo, label: "nope", ref: "no-such-branch" });
    expect(res.ok).toBe(false);
  });

  it("does not take an option-shaped ref as a flag", async () => {
    const { repo } = await repoWithRelease();
    const res = await provider.createWorkspace({ sourceCwd: repo, label: "flag", ref: "--help" });
    expect(res.ok).toBe(false);
  });

  it("refuses a ref together with a snapshot", async () => {
    const { repo, head } = await repoWithRelease();
    const res = await provider.createWorkspace({
      sourceCwd: repo,
      label: "both",
      ref: "release",
      from: asSnapshotId(head),
    });
    expect(res.ok).toBe(false);
  });
});
