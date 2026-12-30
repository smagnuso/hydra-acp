// Logic behind the tui.hotkeys actions that is worth testing on its own.

import { turnEndIndex, updatesOf } from "../core/turn-boundary.js";
import type { Attachment } from "./input.js";

// The agent's text since the latest prompt it answered, for the copy actions.
export class ReplyTracker {
  private reply = "";
  private startFresh = false;
  private breakNext = false;

  userText(): void {
    this.startFresh = true;
  }

  toolCall(): void {
    this.breakNext = true;
  }

  agentText(text: string): void {
    if (this.startFresh) {
      this.reply = "";
      this.startFresh = false;
    } else if (this.breakNext && this.reply.length > 0) {
      this.reply = `${this.reply.trimEnd()}\n\n`;
    }
    this.breakNext = false;
    this.reply += text;
  }

  text(): string {
    return this.reply.trim();
  }
}

export function lastCodeBlock(markdown: string): string | null {
  let found: string | null = null;
  let fence: string | null = null;
  let indent = 0;
  let body: string[] = [];
  for (const line of markdown.split("\n")) {
    if (fence === null) {
      const open = /^( *)(`{3,}|~{3,})/.exec(line);
      if (open) {
        indent = open[1]!.length;
        fence = open[2]!;
        body = [];
      }
      continue;
    }
    const trimmed = line.trim();
    if (trimmed.startsWith(fence) && trimmed === fence[0]!.repeat(trimmed.length)) {
      found = body.join("\n");
      fence = null;
      continue;
    }
    body.push(line.slice(0, indent).trim() === "" ? line.slice(indent) : line);
  }
  return found;
}

export interface LastPromptRewind {
  keepThrough: string;
  text: string;
  attachments: Attachment[];
}

// Where to cut so that only the latest prompt and what followed it go. Null
// when that cannot be done exactly: no earlier turn in the live history (a
// null cut would also sweep the archives), or a prompt we cannot restore.
export function findLastPromptRewind(
  entries: ReadonlyArray<{ method: string; params?: unknown }>,
): LastPromptRewind | null {
  const updates = updatesOf(entries);
  let start = updates.length - 1;
  while (start >= 0 && updates[start]?.sessionUpdate !== "prompt_received") {
    start--;
  }
  if (start < 0) {
    return null;
  }
  const blocks = (updates[start] as { prompt?: unknown }).prompt;
  if (!Array.isArray(blocks)) {
    return null;
  }
  const texts: string[] = [];
  const attachments: Attachment[] = [];
  for (const block of blocks as Array<Record<string, unknown>>) {
    if (block.type === "text" && typeof block.text === "string") {
      texts.push(block.text);
    } else if (
      block.type === "image" &&
      typeof block.data === "string" &&
      typeof block.mimeType === "string"
    ) {
      attachments.push({
        mimeType: block.mimeType,
        data: block.data,
        sizeBytes: Buffer.byteLength(block.data, "base64"),
      });
    } else {
      return null;
    }
  }
  for (let i = start - 1; i >= 0; i--) {
    const id = updates[i]?.messageId;
    if (typeof id !== "string") {
      continue;
    }
    const end = turnEndIndex(updates, id);
    if (end < start) {
      return { keepThrough: id, text: texts.join("\n"), attachments };
    }
  }
  return null;
}

// "ctrl-o p" -> "^O p", as the help screen writes keys.
export function hotkeyLabel(spec: string): string {
  return spec
    .split(" ")
    .map((key) =>
      key
        .replace(/^ctrl-x-ctrl-([a-z])$/, (_, letter: string) => `^X ^${letter.toUpperCase()}`)
        .replace(/^ctrl-([a-z])$/, (_, letter: string) => `^${letter.toUpperCase()}`)
        .replace(/^alt-([a-z])$/, (_, letter: string) => `Alt+${letter.toUpperCase()}`),
    )
    .join(" ");
}

type HelpEntry = readonly [string, string] | null;

// Marks the built-in rows a user binding has taken over, then lists the
// user's own bindings.
export function withHotkeyHelp(
  entries: ReadonlyArray<HelpEntry>,
  hotkeys: Readonly<Record<string, { command?: string | string[]; action?: string }>>,
): HelpEntry[] {
  const specs = Object.keys(hotkeys);
  if (specs.length === 0) {
    return [...entries];
  }
  const replaced = new Set(
    specs.filter((spec) => !spec.includes(" ")).map(hotkeyLabel),
  );
  const prefixes = new Set(
    specs
      .filter((spec) => spec.includes(" "))
      .map((spec) => hotkeyLabel(spec.split(" ")[0]!)),
  );
  const builtins = entries.map((entry): HelpEntry => {
    if (entry === null) {
      return null;
    }
    const [key, description] = entry;
    if (replaced.has(key)) {
      return [key, `${description} (replaced by your hotkey)`];
    }
    if (prefixes.has(key)) {
      return [`${key} ${key}`, description];
    }
    return entry;
  });
  const own = specs.map((spec): HelpEntry => {
    const { command, action } = hotkeys[spec]!;
    const what = action ?? [command].flat().join(" ");
    return [hotkeyLabel(spec), what];
  });
  return [...builtins, null, ...own];
}
