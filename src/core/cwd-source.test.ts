import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  buildSourceArgs,
  parseSourceOutput,
  sourceTemplate,
  runCwdSource,
  type SourceChild,
  type SourceSpawn,
} from "./cwd-source.js";

describe("buildSourceArgs", () => {
  it("expands {query} into one argument per word", () => {
    expect(buildSourceArgs(["-l", "{query}"], "a  b")).toEqual(["-l", "a", "b"]);
  });

  it("drops {query} when the query is blank", () => {
    expect(buildSourceArgs(["-l", "{query}"], "   ")).toEqual(["-l"]);
  });

  it("expands {text} into a single argument", () => {
    expect(buildSourceArgs(["-c", "x $1", "_", "{text}"], " a b ")).toEqual([
      "-c",
      "x $1",
      "_",
      "a b",
    ]);
  });

  it("leaves elements that only contain a placeholder alone", () => {
    expect(buildSourceArgs(["--q={query}"], "a")).toEqual(["--q={query}"]);
  });

  it("never splits shell metacharacters in the query", () => {
    expect(buildSourceArgs(["{query}"], "a;rm b$(x)")).toEqual(["a;rm", "b$(x)"]);
  });
});

describe("sourceTemplate", () => {
  it("splits a string command on whitespace", () => {
    expect(sourceTemplate("  finder  -l   {query} ")).toEqual([
      "finder",
      "-l",
      "{query}",
    ]);
  });

  it("expands ~ and $HOME in template elements", () => {
    const home = os.homedir();
    expect(sourceTemplate(["~/bin/finder", "$HOME/x", "a~b"])).toEqual([
      home + "/bin/finder",
      home + "/x",
      "a~b",
    ]);
  });

  it("leaves a placeholder alone", () => {
    expect(sourceTemplate("finder {query} {text}")).toEqual([
      "finder",
      "{query}",
      "{text}",
    ]);
  });
});

describe("parseSourceOutput", () => {
  it("keeps absolute lines and ensures one trailing separator", () => {
    expect(parseSourceOutput("/work/alpha\n/work/beta/\n/work/gamma//\n")).toEqual([
      "/work/alpha/",
      "/work/beta/",
      "/work/gamma/",
    ]);
  });

  it("drops blanks, relative lines and duplicates", () => {
    expect(parseSourceOutput("\nrel/dir\n/work/a/\n\r\n/work/a\n")).toEqual([
      "/work/a/",
    ]);
  });

  it("accepts ~ and Windows-shaped paths", () => {
    const out = parseSourceOutput("~/proj\n~\nC:\\work\\x\r\n");
    expect(out[0]).toBe("~/proj/");
    expect(out[1]).toBe("~" + path.sep);
    expect(out[2]).toBe("C:\\work\\x\\");
  });

  it("keeps a bare root as it is", () => {
    expect(parseSourceOutput("/\n")).toEqual(["/"]);
  });

  it("caps the number of results", () => {
    const text = Array.from({ length: 10 }, (_, i) => `/d/${i}`).join("\n");
    expect(parseSourceOutput(text, 3)).toHaveLength(3);
  });
});

class FakeChild extends EventEmitter implements SourceChild {
  pid = 1234;
  stdout = new EventEmitter();
  killed = false;
  kill(): boolean {
    this.killed = true;
    return true;
  }
}

function fakeSpawn(
  script: (c: FakeChild) => void,
): { spawn: SourceSpawn; calls: { command: string; args: string[] }[]; child: FakeChild } {
  const child = new FakeChild();
  const calls: { command: string; args: string[] }[] = [];
  const spawn: SourceSpawn = (command, args) => {
    calls.push({ command, args });
    queueMicrotask(() => script(child));
    return child;
  };
  return { spawn, calls, child };
}

describe("runCwdSource", () => {
  const source = { name: "s", command: ["finder", "-l", "{query}"] };

  it("passes the expanded argv and parses stdout", async () => {
    const f = fakeSpawn((c) => {
      c.stdout.emit("data", Buffer.from("/work/alpha\n/work/be"));
      c.stdout.emit("data", "ta\n");
      c.emit("close", 0);
    });
    const out = await runCwdSource(source, "al be", { spawn: f.spawn });
    expect(f.calls[0]).toEqual({ command: "finder", args: ["-l", "al", "be"] });
    expect(out).toEqual(["/work/alpha/", "/work/beta/"]);
  });

  it("runs a string command, expanding ~ in the program but not in the query", async () => {
    const f = fakeSpawn((c) => c.emit("close", 0));
    await runCwdSource({ name: "s", command: "~/bin/finder -l {query}" }, "~/x", {
      spawn: f.spawn,
      platform: "linux",
    });
    expect(f.calls[0]).toEqual({
      command: os.homedir() + "/bin/finder",
      args: ["-l", "~/x"],
    });
  });

  it("keeps partial output on a non-zero exit", async () => {
    const f = fakeSpawn((c) => {
      c.stdout.emit("data", "/work/a\n");
      c.emit("close", 2);
    });
    expect(await runCwdSource(source, "", { spawn: f.spawn })).toHaveLength(1);
  });

  it("yields nothing when the command cannot be started", async () => {
    const f = fakeSpawn((c) => c.emit("error", new Error("ENOENT")));
    expect(await runCwdSource(source, "x", { spawn: f.spawn })).toEqual([]);
  });

  it("yields nothing when spawn throws", async () => {
    const spawn: SourceSpawn = () => {
      throw new Error("boom");
    };
    expect(await runCwdSource(source, "x", { spawn })).toEqual([]);
  });

  it("yields nothing for an empty command", async () => {
    expect(await runCwdSource({ name: "s", command: [] }, "x")).toEqual([]);
  });

  it("kills a command that outlives the timeout and keeps what it printed", async () => {
    vi.useFakeTimers();
    try {
      const f = fakeSpawn((c) => c.stdout.emit("data", "/work/a\n"));
      const p = runCwdSource(source, "x", {
        spawn: f.spawn,
        timeoutMs: 50,
        platform: "linux",
      });
      await vi.advanceTimersByTimeAsync(60);
      expect(await p).toHaveLength(1);
      expect(f.child.killed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops a command that floods stdout", async () => {
    const f = fakeSpawn((c) => {
      c.stdout.emit("data", "/work/a\n");
      c.stdout.emit("data", "x".repeat((1 << 20) + 1));
    });
    const out = await runCwdSource(source, "x", {
      spawn: f.spawn,
      platform: "linux",
    });
    expect(f.child.killed).toBe(true);
    expect(out).toEqual(["/work/a/"]);
  });

  it("refuses a query cmd.exe would reinterpret instead of running it", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cwd-source-"));
    try {
      fs.writeFileSync(path.join(dir, "finder.cmd"), "");
      const spawn = vi.fn<SourceSpawn>();
      const out = await runCwdSource(source, 'a"b', {
        spawn,
        platform: "win32",
        env: { PATH: dir, PATHEXT: ".CMD" },
      });
      expect(out).toEqual([]);
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs a real process and reads its stdout", async () => {
    const script =
      'for (const a of process.argv.slice(1)) console.log("/work/" + a)';
    const real = { name: "real", command: [process.execPath, "-e", script, "{query}"] };
    const out = await runCwdSource(real, "one two");
    expect(out).toEqual(["/work/one/", "/work/two/"]);
  });
});
