---
name: hydra-acp-schedule
description: |
  Have a prompt sent later, or on a repeat, with `hydra schedule`. Use when the `schedule_*` MCP tools are not available, for example under pi, whose ACP adapter drops MCP servers.

  Activate on any of these user phrasings (verbatim examples, plus obvious paraphrases):
  - "check again at 5pm", "look at the build in 20 minutes"
  - "remind me tomorrow", "come back to this later"
  - "do this every morning", "run that nightly", "every weekday at 9"
  - "what have you scheduled", "cancel that reminder"

  Keywords:
  - hydra, hydra schedule, cron, recurring, later, remind
  - HYDRA_ACP_SESSION
user-invocable: true
allowed_tools: Bash
---

# hydra-acp-schedule: send a prompt later from the shell

Hydra's daemon stores a prompt and sends it at the time you give. Schedules
survive restarts. If you have `schedule_*` tools, use those instead: they
identify your session for the daemon, this CLI only records it.

## Know who you are

```bash
echo "$HYDRA_ACP_SESSION"
```

If it is empty you are not running under hydra and this skill does not apply.

## Create

Send the prompt back to this session:

```bash
hydra schedule add --session "$HYDRA_ACP_SESSION" --at 17:00 "check whether the build passed"
```

One timing flag: `--in 30m|2h|1d`, `--at HH:MM` (or an ISO time),
`--daily HH:MM`, `--weekdays HH:MM`, or `--cron "m h dom mon dow"`. Add
`--tz <zone>` if the user means a different time zone from this machine's.

If that session is deleted, the schedule is suspended.

Leave out `--session` to start a fresh session each time, in `--cwd` (default:
the current directory). `--agent` picks the agent. Add `--reuse` to have every
run continue the previous run's session, for work that builds on last time.

Write the prompt so it makes sense on its own when it arrives.

## Look and remove

```bash
hydra schedule list
hydra schedule runs <id>
hydra schedule rm <id>
```

## Rules

- **Default to once, in this session.** Create a recurring schedule only when
  the user asked for something recurring.
- **Confirm back** the next run time, where it will run, and the id.
- **Only your own.** Do not point a schedule at another session, and do not
  remove or run schedules you did not create unless the user asks.
