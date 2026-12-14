---
name: hydra-acp-recall
description: |
  Search back through this session's own earlier conversation (what was compacted out of your working memory) with `hydra session recall`. Use when the `recall_*` MCP tools are not available, for example under pi, whose ACP adapter drops MCP servers.

  Activate on any of these user phrasings (verbatim examples, plus obvious paraphrases):
  - "what did we decide earlier about X", "what was that command we ran"
  - "go back and find where we changed X", "what did that test print"
  - "you've lost context, look it up", "check the earlier conversation"
  - "recall", "search the history", "what did I ask you before the compaction"

  Also activate proactively (without an explicit prompt) when:
  - Your context starts with a compaction summary that names a detail (a command, a path, an error) you need verbatim.
  - You were about to guess at something the summary only mentions in passing.

  Keywords:
  - hydra, hydra session transcript, compaction, recall, summarizedThroughEntry
  - HYDRA_ACP_SESSION, earlier in this session, pre-compaction
user-invocable: true
allowed_tools: Bash
---

# hydra-acp-recall: search your own session's history from the shell

Hydra normally gives a compacted session a `recall` MCP server (`search`,
`range`, `tool_calls`). Agents whose ACP adapter drops MCP servers never see
it. `hydra session recall` exposes the same three operations through the
CLI, which also works for federated agents. If you do have `recall_*` tools,
use those instead.

## Know who you are

```bash
echo "$HYDRA_ACP_SESSION"
```

That is the id to pass below. If it is empty you are not running under hydra
and this skill does not apply.

## The three verbs

They mirror the recall MCP tools and read the session's full history,
archives included. Output is plain text; add `--json` for structured data.

**1. Find it.** Case-insensitive search over messages, tool arguments (full
shell commands) and tool output. Each hit has an entry number.

```bash
hydra session recall "$HYDRA_ACP_SESSION" search "the keyword" --limit 10
```

**2. Read it.** Pull the entries around a hit verbatim, tool output included
(at most 50 entries per call).

```bash
hydra session recall "$HYDRA_ACP_SESSION" range 120 135
```

**3. List tool calls.** Filter by ACP kind (`execute` is every shell
command, `read`, `edit`), tool name, or file path. Prefer `--kind`: tool names
differ per agent.

```bash
hydra session recall "$HYDRA_ACP_SESSION" tool-calls --kind execute --limit 20
hydra session recall "$HYDRA_ACP_SESSION" tool-calls --path src/foo.ts --no-output
```

Typical flow: `search`, note the entry number, `range` a window around it.

## Broader views

For the conversation itself rather than a lookup:

```bash
hydra session transcript "$HYDRA_ACP_SESSION" --last 5
hydra session info "$HYDRA_ACP_SESSION" --json     # tool histogram, files touched
hydra session diff "$HYDRA_ACP_SESSION" --no-pager # every edit, git-diff shaped
```

## Rules

- **Search first, then read a window.** Do not dump a whole transcript into
  your context.
- **Do not trust the summary over the log.** The compaction summary is
  lossy; if a detail drives an action (a destructive command, a path, a
  flag), confirm it verbatim before acting.
- **Entry numbers are not stable.** Use them within one search-then-range
  sequence, not across sessions or after further compaction.
- **Stay on the CLI.** Do not read `~/.hydra-acp/sessions` directly. The
  agent may run on a different machine than the daemon, where those files do
  not exist. The CLI talks to the daemon and works either way.
- **Other sessions are a different skill.** To read or message another
  session, use `hydra-acp-message`.

## Cheat sheet

| Goal | Command |
|---|---|
| Find a keyword | `hydra session recall $HYDRA_ACP_SESSION search kw` |
| Read around a hit | `hydra session recall $HYDRA_ACP_SESSION range N M` |
| Shell commands that ran | `hydra session recall $HYDRA_ACP_SESSION tool-calls --kind execute` |
| Calls touching a file | `hydra session recall $HYDRA_ACP_SESSION tool-calls --path foo.ts` |
| Recent turns | `hydra session transcript $HYDRA_ACP_SESSION --last 5` |
| Every edit | `hydra session diff $HYDRA_ACP_SESSION --no-pager` |
