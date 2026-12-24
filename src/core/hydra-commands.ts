// Single source of truth for /hydra slash commands. Used by Session for
// dispatch + validation, broadcast via available_commands_update so every
// client (TUI completions, future slack discovery, etc.) sees the same
// list without hardcoding it.

export interface HydraCommandSpec {
  // The verb following "/hydra ", e.g. "title".
  verb: string;
  // Wire-advertised name, bare (no leading "/") per ACP convention so
  // clients prepend their own slash for display. Users type "/hydra
  // <verb>" — the leading "/" is a UI artifact, not part of the name.
  name: string;
  description: string;
  // Optional argument hint shown in completions, e.g. "<agent>".
  argsHint?: string;
  // Dispatch out-of-band when the session is busy instead of waiting in
  // the prompt queue. Only safe on verbs whose inline body never drives
  // the upstream agent's conversation (record mutations, reads, or
  // schedule-and-return actions). When the session is idle the queue
  // path is already immediate, so flagged verbs take it unchanged and
  // keep the full prompt_received/turn_complete choreography; the busy
  // path settles the originator via its session/prompt response and
  // renders echo + reply as synthetic chunks, emitting no turn frames.
  immediate?: boolean;
  // Runs against the agent process itself, so even an immediate verb has
  // to wait behind anything that is about to replace that process.
  agentBound?: boolean;
  // Replaces the agent process while it runs.
  replacesAgent?: boolean;
}

export const HYDRA_COMMANDS: readonly HydraCommandSpec[] = [
  {
    verb: "title",
    immediate: true,
    name: "hydra title",
    description:
      "Regenerate the session title + synopsis via the agent (or set title manually with an arg)",
  },
  {
    verb: "agent",
    immediate: true,
    name: "hydra agent",
    argsHint: "<agent | status>",
    description:
      "Schedule a swap to a different agent (synthesizes a brief in the target's idiom, rotates on idle); `status` reports any pending swap",
  },
  {
    verb: "workspace",
    replacesAgent: true,
    name: "hydra workspace",
    argsHint:
      "<start [name] [--clean] | sync | merge | apply | stop | detach | clean [--deep] | discard | status>",
    description:
      "Move this session into an isolated workspace so its edits cannot collide with other work, then land or discard them. `start` copies your uncommitted changes in and leaves the real tree untouched; `start --clean` leaves them behind so the workspace begins at the last commit. `stop` merges and returns; `discard` throws the work away and returns; `detach` returns without merging, leaving the workspace and its branch intact; `merge` lands the work without leaving; `apply` also stays, but delivers the work as ONE staged, uncommitted changeset instead of as the agent's commits, so you review and commit it yourself, with no fast-forward needed, which is what makes it work once the source has moved on; `clean` throws away everything done in the workspace and stays there, putting it back exactly as `start --clean` would have made it (add `--deep` to rebuild dependencies and carried config files too, rather than keeping them); `sync` pulls the source's committed history INTO the workspace, so you can test against what you will land onto, and because landing is fast-forward-only, syncing is also how you recover once the source has moved on. `start <name>` naming a workspace another live session is already in JOINS it instead of making a second one, so two sessions can share a checkout deliberately: edits interleave, `stop` behaves as `detach` while anyone else is still there, and the work lands when the last of them leaves.",
  },
  {
    verb: "cd",
    replacesAgent: true,
    name: "hydra cd",
    argsHint: "<dir>",
    description:
      "Move this session to another directory: the agent restarts there with the conversation carried over and recall armed, under the same session. A relative path resolves against the current directory. Refused while in an isolated workspace; leave it first.",
  },
  {
    verb: "kill",
    immediate: true,
    name: "hydra kill",
    description:
      "Close this session (kills the agent; record is kept so it can be resumed later)",
  },
  {
    verb: "restart",
    replacesAgent: true,
    name: "hydra restart",
    description:
      "Restart the agent with a fresh session/new while preserving conversation history (useful when the proxy has changed available models)",
  },
  {
    verb: "compact",
    immediate: true,
    name: "hydra compact",
    description:
      "Compact this session's history. Use '/hydra compact status' to inspect current compaction state without triggering.",
  },
  {
    verb: "uncompact",
    replacesAgent: true,
    name: "hydra uncompact",
    description:
      "Roll back the most recent compaction swap (only available immediately after a swap, before any new turns)",
  },
  {
    verb: "clear",
    replacesAgent: true,
    name: "hydra clear",
    description:
      "Drop every turn of this conversation, this command included, and restart the agent with no context",
  },
  {
    verb: "tag",
    immediate: true,
    name: "hydra tag",
    argsHint: "[<tag...>]",
    description:
      "Add free-form tags to this session (lowercase letters, digits, . _ / -); with no args, lists them. Searchable from the session picker as #tag.",
  },
  {
    verb: "untag",
    immediate: true,
    name: "hydra untag",
    argsHint: "<tag...> | --all",
    description: "Remove tags from this session",
  },
  {
    verb: "priority",
    immediate: true,
    name: "hydra priority",
    argsHint: "[high | normal]",
    description:
      "Mark this session high priority (floats it to the top of the picker and keeps it in the sidebar list when it goes cold) or back to normal; with no args, toggles.",
  },
  {
    verb: "fork",
    immediate: true,
    name: "hydra fork",
    argsHint: "[--verbatim] [prompt]",
    description:
      "Fork this conversation into a new session (default: synthesis mode with a synopsis brief; pass --verbatim to slice at the last completed turn instead). A prompt is sent to the fork as its first turn once it's ready.",
  },
  {
    verb: "config",
    immediate: true,
    agentBound: true,
    name: "hydra config",
    argsHint: "[<id> [<value>]]",
    description:
      "List or set an agent-advertised configOption (model, mode, effort, etc.). With no args, lists all options; with <id>, shows its choices; with <id> <value>, applies it.",
  },
  {
    verb: "schedule",
    immediate: true,
    name: "hydra schedule",
    argsHint: "[--new] <when> <prompt> | list | run <id> | rm <id>",
    description:
      "Send a prompt to this session later or on a repeat (--in 2h, --at 17:00, --daily 09:00, --weekdays 09:00, --cron \"…\"); --new starts a fresh session each time.",
  },
];

// Shape used by the agent-commands protocol channel (session/update
// kind=available_commands_update). The TUI's mapAvailableCommands accepts
// either {name, description} or bare strings; we send the richer form.
export interface AdvertisedCommand {
  name: string;
  description?: string;
}

// Shape used by the agent-modes protocol channel (session/update
// kind=available_modes_update). id is what gets sent to session/set_mode.
// name is required by the ACP spec (zSessionMode) but we keep it optional
// here to tolerate agents that don't supply one — callers fall back to id.
export interface AdvertisedMode {
  id: string;
  name?: string;
  description?: string;
}

// Shape used by the agent-models protocol channel (session/update
// kind=current_model_update with availableModels payload, or
// session/new / session/load result.models.availableModels).
// modelId is what gets sent to session/set_model.
export interface AdvertisedModel {
  modelId: string;
  name?: string;
  description?: string;
}

// Spec shape for a single value of a session config option (ConfigOptionValue).
export interface ConfigOptionValue {
  value: string;
  name: string;
  description?: string;
}

// Spec shape for a session config option (ConfigOption). Surfaced in the
// session/new + session/load responses and in config_option_update
// notifications. type is always "select" for now (the only spec type).
// category is a reserved spec string (mode/model/thought_level) or an
// `_`-prefixed custom category; hydra-native dimensions use `_hydra_*`.
export interface ConfigOption {
  id: string;
  name: string;
  description?: string;
  category?: string;
  type: "select";
  currentValue: string;
  options: ConfigOptionValue[];
}
