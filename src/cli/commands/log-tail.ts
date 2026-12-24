import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { resolveRollingLogPath } from "../../core/rolling-log.js";
import { die } from "../die.js";

interface LogTailOptions {
  tail: number;
  follow: boolean;
}

export async function runLogTail(
  requestedPath: string,
  argv: string[],
  notFoundMessage: string,
): Promise<void> {
  const opts = parseLogTailFlags(argv);
  // Where pino-roll could not create its `current.log` symlink (Windows
  // without Developer Mode), fall back to the newest rotated file so the
  // log is still tailable.
  const logPath = await resolveRollingLogPath(requestedPath);
  let stat: fs.Stats;
  try {
    stat = await fsp.stat(logPath);
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === "ENOENT") {
      return die(`${notFoundMessage} (${logPath})`);
    }
    throw err;
  }

  let position = await printTail(logPath, stat.size, opts.tail);

  if (!opts.follow) {
    return;
  }

  process.stdout.write(`-- following ${logPath} --\n`);
  let pending = false;
  const watcher = fs.watch(logPath, () => {
    if (pending) {
      return;
    }
    pending = true;
    setImmediate(async () => {
      pending = false;
      try {
        const s = await fsp.stat(logPath);
        if (s.size <= position) {
          if (s.size < position) {
            position = s.size;
          }
          return;
        }
        const fd = await fsp.open(logPath, "r");
        try {
          const buf = Buffer.alloc(s.size - position);
          await fd.read(buf, 0, buf.length, position);
          process.stdout.write(buf);
          position = s.size;
        } finally {
          await fd.close();
        }
      } catch {
        void 0;
      }
    });
  });

  await new Promise<void>((resolve) => {
    const finish = (): void => {
      watcher.close();
      resolve();
    };
    process.once("SIGINT", finish);
    process.once("SIGTERM", finish);
  });
}

async function printTail(
  logPath: string,
  fileSize: number,
  lines: number,
): Promise<number> {
  if (lines <= 0 || fileSize === 0) {
    return fileSize;
  }
  const CHUNK = 64 * 1024;
  const fd = await fsp.open(logPath, "r");
  try {
    let position = fileSize;
    let collected = "";
    let newlineCount = 0;
    while (position > 0 && newlineCount <= lines) {
      const readSize = Math.min(CHUNK, position);
      position -= readSize;
      const buf = Buffer.alloc(readSize);
      await fd.read(buf, 0, readSize, position);
      const piece = buf.toString("utf8");
      collected = piece + collected;
      newlineCount = (collected.match(/\n/g) ?? []).length;
    }
    const allLines = collected.split("\n");
    const tail = allLines.slice(-lines - 1);
    process.stdout.write(tail.join("\n"));
    if (!collected.endsWith("\n")) {
      process.stdout.write("\n");
    }
  } finally {
    await fd.close();
  }
  return fileSize;
}

// Splits a `log` subcommand's argv into the target name (first non-flag
// positional) and the remaining flag tokens, so `-f` and `--tail N` work
// on either side of the name.
export function splitNameFromLogTailArgs(args: string[]): {
  name: string | undefined;
  rest: string[];
} {
  const flagsWithValue = new Set(["--tail", "-n"]);
  let name: string | undefined;
  const rest: string[] = [];
  let i = 0;
  while (i < args.length) {
    const tok = args[i];
    if (tok === undefined) {
      break;
    }
    if (tok.startsWith("-")) {
      rest.push(tok);
      if (flagsWithValue.has(tok) && i + 1 < args.length) {
        const v = args[i + 1];
        if (v !== undefined) {
          rest.push(v);
        }
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (name === undefined) {
      name = tok;
      i += 1;
      continue;
    }
    rest.push(tok);
    i += 1;
  }
  return { name, rest };
}

function parseLogTailFlags(argv: string[]): LogTailOptions {
  let tail = 50;
  let follow = false;
  let i = 0;
  while (i < argv.length) {
    const tok = argv[i];
    if (tok === "--tail" || tok === "-n") {
      const v = argv[i + 1];
      const n = Number.parseInt(v ?? "", 10);
      if (!Number.isInteger(n) || n < 0) {
        die(`Invalid --tail value: ${v}`, 2);
      }
      tail = n;
      i += 2;
      continue;
    }
    if (tok === "--follow" || tok === "-f") {
      follow = true;
      i += 1;
      continue;
    }
    die(`Unknown flag: ${tok}`, 2);
    return { tail: 50, follow: false };
  }
  return { tail, follow };
}
