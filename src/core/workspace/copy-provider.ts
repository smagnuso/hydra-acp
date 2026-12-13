// Isolation with no version control: a workspace is a copied directory.
//
// This provider exists for two reasons. It makes isolation available on a
// directory that is not a repository at all, which is the one place the
// git provider can offer nothing. And it keeps the IsolationProvider
// contract honest: if a provider with no commits, no branches, and no
// history can implement the interface without contorting itself, the
// abstraction is real rather than git wearing a different hat.
//
// It is deliberately the expensive option and says so: capabilities()
// reports cheapWorkspaces: false, which is how a caller learns to reduce
// fan-out rather than issuing a full directory copy per parallel agent.
//
// "Clean or dirty" has no VCS to answer it here, so creation writes a
// manifest sidecar (relative path to size and mtime) and status() diffs
// the tree against it. Without that, status() would have to lie, and
// reconciliation depends on it to distinguish a workspace that is safe to
// prune from one holding the only copy of somebody's work.

import * as fs from "node:fs/promises";
import type { Dirent } from "node:fs";
import * as path from "node:path";
import { readJsonSafe, writeJsonAtomic } from "../json-store.js";
import { shortenHomePath } from "../paths.js";
import {
  WorkspaceUnsupportedError,
  capLines,
  findFreeLabel,
  sanitizeLabel,
  workspaceRootFor,
  type Capabilities,
  type CreateWorkspaceOptions,
  type CreateWorkspaceResult,
  type IntegrateResult,
  type DeltaOutcome,
  type Divergence,
  type IsolationProvider,
  type NestedCapture,
  type NestedOutcome,
  type NestedState,
  type NestedTreesResult,
  type PathChange,
  type ResetOutcome,
  type StateDelta,
  type SnapshotId,
  type Workspace,
  type WorkspaceStatus,
} from "./provider.js";

export const COPY_PROVIDER_KIND = "copy";

// Skipped when copying. A copied .git would present as a repository that
// is silently detached from the original, so git tooling inside the
// workspace would report confident nonsense. Everything else comes along,
// including ignored files, which is what makes a copied workspace
// runnable with no setup step.
const SKIP_TOP_LEVEL = new Set([".git"]);

interface ManifestEntry {
  size: number;
  mtimeMs: number;
}

interface Manifest {
  sourceCwd: string;
  label: string;
  createdAt: string;
  entries: Record<string, ManifestEntry>;
}

function manifestPathFor(workspacePath: string): string {
  return `${workspacePath}.manifest.json`;
}

async function walk(root: string): Promise<Map<string, ManifestEntry>> {
  const out = new Map<string, ManifestEntry>();
  const stack: string[] = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (dir === undefined) {
      break;
    }
    let entries: Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (dir === root && SKIP_TOP_LEVEL.has(entry.name)) {
        continue;
      }
      if (entry.isDirectory()) {
        stack.push(abs);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      try {
        const st = await fs.stat(abs);
        out.set(path.relative(root, abs), { size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        continue;
      }
    }
  }
  return out;
}

export class CopyProvider implements IsolationProvider {
  readonly kind = COPY_PROVIDER_KIND;

  capabilities(): Capabilities {
    return {
      // A full directory copy per workspace. Callers should cap fan-out.
      cheapWorkspaces: false,
      // Nothing is recorded anywhere shared; each copy is an island.
      sharedHistory: false,
      // Reading the source to copy it never modifies it.
      nonMutatingCapture: true,
      conflictReporting: false,
      locking: false,
      requiresServer: false,
      supports: {
        record: false,
        integrate: false,
        captureWorkingState: false,
        changedPaths: false,
        environmentNotes: true,
        // Nothing is retained outside the directory itself, so once it is
        // deleted there is nothing to rebuild from. A session isolated
        // this way must fall back to a fresh workspace from its source.
        rematerialize: false,
        // Not applicable rather than missing: a copy reproduces whatever
        // was in the source, including the contents of any nested tree,
        // so there is nothing left unpopulated to go back and fill in.
        nestedTrees: false,
      },
    };
  }

  // Declared unsupported above, so this is the "nothing to do" answer
  // rather than a refusal. Callers run it unconditionally on every
  // workspace creation, and making them branch on the capability first
  // would put a provider check at a call site that has no other reason
  // to know which provider it has.
  async materializeNested(): Promise<NestedTreesResult> {
    return { ok: true, count: 0 };
  }

  // No retention concept, so nothing to keep and nothing to release.
  // Deliberately no-ops rather than throws: teardown calls
  // dropSnapshotRef unconditionally, and making that a special case at
  // every call site would be worse than one honest no-op here.
  async retainSnapshot(): Promise<void> {
    return;
  }

  async dropSnapshotRef(): Promise<void> {
    return;
  }

  async rematerialize(ws: Workspace): Promise<CreateWorkspaceResult> {
    return {
      ok: false,
      reason: `copy provider retains nothing outside ${ws.path}; it cannot be rebuilt`,
    };
  }

  async createWorkspace(opts: CreateWorkspaceOptions): Promise<CreateWorkspaceResult> {
    if (opts.from !== undefined) {
      return {
        ok: false,
        reason: "copy provider cannot create from a snapshot; it records none",
      };
    }
    if (opts.ref !== undefined) {
      return { ok: false, reason: "copy provider has no named lines to start from" };
    }
    const source = path.resolve(opts.sourceCwd);
    // Content may come from elsewhere (forking an isolated session copies
    // the parent workspace) while the workspace still BELONGS to
    // `source`: its root and its recorded origin both follow the
    // project, not wherever the bytes came from.
    let contentSource =
      opts.contentFrom !== undefined ? path.resolve(opts.contentFrom) : source;
    // Copy from the real directory, not an alias of it. Aliases are
    // ordinary rather than exotic: a symlinked project directory, a macOS
    // tmpdir under /var, a Windows 8.3 short path. The exclusion below no
    // longer depends on this (it enumerates names instead of matching
    // paths), but readdir on the resolved directory is what makes the
    // entries it returns line up with the tree actually being copied.
    try {
      contentSource = await fs.realpath(contentSource);
    } catch {
      // Missing or unreadable: the stat below reports it properly.
    }
    try {
      const st = await fs.stat(contentSource);
      if (!st.isDirectory()) {
        return { ok: false, reason: `${contentSource} is not a directory` };
      }
    } catch {
      return { ok: false, reason: `${contentSource} does not exist` };
    }

    const root = workspaceRootFor(source);
    try {
      await fs.mkdir(root, { recursive: true });
    } catch (err) {
      return { ok: false, reason: `could not create workspace root: ${String(err)}` };
    }

    // Suffix past a taken label rather than merging into an existing
    // directory. Copying over someone else's workspace is the failure
    // this whole mechanism exists to prevent, and refusing outright
    // would make the git and copy providers disagree about the same
    // call — which the shared contract suite exists to catch.
    const label = await findFreeLabel(sanitizeLabel(opts.label), async (candidate) =>
      fs
        .access(path.join(root, candidate))
        .then(() => false)
        .catch(() => true),
    );
    if (label === undefined) {
      return { ok: false, reason: `no free name available for "${opts.label}"` };
    }
    const target = path.join(root, label);

    // Enumerate the top level and copy what survives SKIP_TOP_LEVEL,
    // rather than handing fs.cp the whole tree and a `filter`.
    //
    // filter is not dependable for an exclusion that MUST hold. Given a
    // source that is any alias of the real directory it is consulted for
    // the root and then never again, so the skip silently stops applying
    // (reproducible on Linux through a symlinked source, on every Node
    // version). Resolving the path first was not enough on its own:
    // Windows/Node 20 still copied .git, by some route I could not
    // reproduce off that runner. Deciding here removes the question —
    // a name in SKIP_TOP_LEVEL is never handed to fs.cp at all, whatever
    // it makes of the paths below.
    let topLevel: string[];
    try {
      topLevel = await fs.readdir(contentSource);
    } catch (err) {
      return { ok: false, reason: `copy failed: ${String(err)}` };
    }
    try {
      await fs.mkdir(target, { recursive: true });
      for (const name of topLevel) {
        if (SKIP_TOP_LEVEL.has(name)) {
          continue;
        }
        await fs.cp(path.join(contentSource, name), path.join(target, name), {
          recursive: true,
          errorOnExist: false,
          force: true,
        });
      }
    } catch (err) {
      await fs.rm(target, { recursive: true, force: true }).catch(() => undefined);
      return { ok: false, reason: `copy failed: ${String(err)}` };
    }

    const entries = await walk(target);
    const manifest: Manifest = {
      sourceCwd: source,
      label,
      createdAt: new Date().toISOString(),
      entries: Object.fromEntries(entries),
    };
    await writeJsonAtomic(manifestPathFor(target), manifest, { pretty: false });

    return {
      ok: true,
      workspace: {
        path: target,
        sourceCwd: source,
        label,
        provider: this.kind,
      },
    };
  }

  async removeWorkspace(ws: Workspace, opts: { force: boolean }): Promise<void> {
    if (!opts.force) {
      const st = await this.status(ws);
      if (!st.clean) {
        throw new Error(
          `workspace ${ws.path} has ${st.changedPaths.length} changed path(s); pass force to remove`,
        );
      }
    }
    await fs.rm(ws.path, { recursive: true, force: true });
    await fs.rm(manifestPathFor(ws.path), { force: true });
  }

  async listWorkspaces(sourceCwd: string): Promise<readonly Workspace[]> {
    const root = workspaceRootFor(path.resolve(sourceCwd));
    let names: string[];
    try {
      names = await fs.readdir(root);
    } catch {
      return [];
    }
    const out: Workspace[] = [];
    for (const name of names) {
      if (name.endsWith(".manifest.json")) {
        continue;
      }
      const target = path.join(root, name);
      const manifest = await readJsonSafe<Manifest>(manifestPathFor(target));
      if (manifest === undefined) {
        continue;
      }
      out.push({
        path: target,
        sourceCwd: manifest.sourceCwd,
        label: manifest.label,
        provider: this.kind,
      });
    }
    return out;
  }

  async status(ws: Workspace): Promise<WorkspaceStatus> {
    const manifest = await readJsonSafe<Manifest>(manifestPathFor(ws.path));
    const current = await walk(ws.path);
    if (manifest === undefined) {
      // No baseline to compare against. Report dirty: treating an
      // unknown workspace as clean would let reconciliation delete it.
      return {
        clean: false,
        changedPaths: [...current.keys()].sort(),
        hasRecordedWork: false,
      };
    }
    const changed: string[] = [];
    for (const [rel, now] of current) {
      const before = manifest.entries[rel];
      if (before === undefined || before.size !== now.size || before.mtimeMs !== now.mtimeMs) {
        changed.push(rel);
      }
    }
    for (const rel of Object.keys(manifest.entries)) {
      if (!current.has(rel)) {
        changed.push(rel);
      }
    }
    changed.sort();
    return { clean: changed.length === 0, changedPaths: changed, hasRecordedWork: false };
  }

  async statusReport(ws: Workspace): Promise<readonly string[]> {
    const { changedPaths } = await this.status(ws);
    const lines: string[] =
      changedPaths.length === 0
        ? ["no changes since this copy was made"]
        : [
            `${changedPaths.length} changed file(s) since this copy was made:`,
            ...capLines(changedPaths.map((p) => `  ${p}`)),
          ];
    // There is no shared history to be behind (sharedHistory: false), so
    // the source can move without this copy being "out of date" in any
    // sense this provider can measure. Said out loud, because the absence
    // of a sync line otherwise reads as "in sync".
    lines.push(
      `Not tracking ${shortenHomePath(ws.sourceCwd)}: a copied directory has no shared ` +
        `history, so there is nothing to be in or out of sync with.`,
    );
    return lines;
  }

  async environmentNotes(ws: Workspace): Promise<readonly string[]> {
    return [
      `This directory is an isolated copy of ${ws.sourceCwd}. It is not under version control: there is no history, no branches, and version-control commands will not behave as they would in the original.`,
      "Changes here are not automatically returned to the original directory.",
    ];
  }

  // `async` is deliberate: see the matching note in git-provider.ts. A
  // synchronous throw from a Promise-returning method escapes .catch().
  async captureWorkingState(): Promise<SnapshotId> {
    throw new WorkspaceUnsupportedError(this.kind, "captureWorkingState");
  }

  async record(): Promise<SnapshotId> {
    throw new WorkspaceUnsupportedError(this.kind, "record");
  }

  /**
   * The manifest sidecar names the source, so a copy workspace whose record
   * is gone can still say where it came from.
   *
   * Read from beside the directory rather than inside it, deliberately: a
   * marker within the tree would be copied into every workspace derived
   * from this one and would show up as an untracked file in the user's own
   * project.
   */
  async attributeOrphan(dir: string): Promise<Workspace | undefined> {
    const manifest = await readJsonSafe<Manifest>(manifestPathFor(dir));
    if (manifest?.sourceCwd === undefined) {
      return undefined;
    }
    return {
      path: dir,
      sourceCwd: manifest.sourceCwd,
      label: manifest.label ?? path.basename(dir),
      provider: this.kind,
    };
  }

  // No lines of work and no registry, so both of these are honest no-ops
  // rather than refusals: teardown calls them unconditionally, and making
  // that a special case at every call site would be worse.

  async discardLine(): Promise<{ ok: boolean; dropped: number }> {
    return { ok: true, dropped: 0 };
  }

  // No lines at all, so none of them are this provider's to discard.
  ownsLine(): boolean {
    return false;
  }

  async pruneStale(): Promise<void> {
    return;
  }

  async changedPaths(): Promise<readonly PathChange[]> {
    throw new WorkspaceUnsupportedError(this.kind, "changedPaths");
  }

  async integrate(): Promise<IntegrateResult> {
    // Declined rather than thrown, so a caller that offers to integrate
    // gets an answer it can report instead of an exception it has to
    // classify. There is nothing to integrate FROM: a copy has no history,
    // so no common ancestor and no line of work.
    return {
      ok: false,
      conflicts: [],
      declined: true,
      reason: `the "${this.kind}" provider keeps no history, so there is nothing to integrate from`,
    };
  }

  // =====================================================================
  // State inspection and mutation.
  //
  // A copied directory records nothing, so most of these are honestly
  // unanswerable rather than merely unimplemented. They return undefined or
  // an empty answer instead of throwing, because every caller is a decision
  // point that must be able to proceed without them: that is the whole
  // point of asking a provider rather than assuming git.
  //
  // The ones that would be actively misleading if they guessed (contains,
  // divergence) return the answer that makes callers do LESS, not more.
  // =====================================================================

  async currentState(): Promise<SnapshotId | undefined> {
    return undefined;
  }

  async contentId(): Promise<string | undefined> {
    // The manifest records sizes and mtimes, not content, so a content
    // identity here would compare equal for two trees that differ. Better
    // to have no answer than a wrong one: the join check depends on this.
    return undefined;
  }

  async currentLineName(): Promise<string | undefined> {
    return undefined;
  }

  async resolveRoot(somePath: string): Promise<string | undefined> {
    // A plain directory is its own root. Nothing to walk up to, and
    // claiming otherwise would make an unrelated parent look like a project.
    return somePath;
  }

  async resolveRetained(): Promise<SnapshotId | undefined> {
    return undefined;
  }

  async contains(): Promise<boolean> {
    // False, so a caller asking "is this already landed?" does not skip
    // work on the strength of an answer this provider cannot give.
    return false;
  }

  async divergence(): Promise<Divergence | undefined> {
    return undefined;
  }

  async changedPathsBetween(): Promise<readonly string[]> {
    return [];
  }

  async captureDelta(): Promise<StateDelta | undefined> {
    throw new WorkspaceUnsupportedError(this.kind, "captureDelta");
  }

  async applyDelta(): Promise<DeltaOutcome> {
    return {
      ok: false,
      reason: `the "${this.kind}" provider cannot reproduce a captured change`,
    };
  }

  async resetTo(): Promise<ResetOutcome> {
    return {
      ok: false,
      reason: `the "${this.kind}" provider records no state to return to`,
    };
  }

  async integrationInProgress(): Promise<boolean> {
    return false;
  }

  async abortIntegration(): Promise<void> {
    return;
  }

  async conflictedPaths(): Promise<readonly string[]> {
    return [];
  }

  // Nested trees: a copy reproduces whatever was in the source, including
  // the contents of anything nested, so there is nothing left unpopulated
  // and nothing to carry separately. Empty answers rather than refusals,
  // matching materializeNested above.

  async listNested(): Promise<readonly NestedState[]> {
    return [];
  }

  async captureNested(): Promise<readonly NestedCapture[]> {
    return [];
  }

  async reproduceNested(): Promise<NestedOutcome> {
    return { applied: [], failed: [] };
  }

  async integrateNested(): Promise<NestedOutcome> {
    return { applied: [], failed: [] };
  }

  async lock(): Promise<void> {
    throw new WorkspaceUnsupportedError(this.kind, "lock");
  }

  async unlock(): Promise<void> {
    throw new WorkspaceUnsupportedError(this.kind, "unlock");
  }
}
