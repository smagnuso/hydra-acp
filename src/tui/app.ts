// Orchestrator: ties config, daemon discovery, WS connection, the screen, and
// the input dispatcher together.

import { readEditStats } from "../core/edit-stats.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import { writeHeapSnapshot } from "node:v8";
import { nanoid } from "nanoid";
import termkit from "terminal-kit";
import { JsonRpcConnection } from "../acp/connection.js";
import {
  HYDRA_META_KEY,
  extractHydraMeta,
  extractFrameSeq,
  extractRecordedAt,
  type CancelPromptResult,
  type JsonRpcRequest,
  type PromptQueueEntry,
  type SessionListUsage,
  type UpdatePromptResult,
  ACP_PROTOCOL_VERSION,
  AGENT_INSTALL_PROGRESS_METHOD,
  AgentInstallProgressParams,
} from "../acp/types.js";
import {
  ResilientWsStream,
  type ResilientWsUrl,
  type ResilientWsSubprotocols,
} from "../shim/resilient-ws.js";
import {
  loadConfig,
  loadGlobalConfig,
  expandHome,
  setTuiConfigValue,
  setTuiSidebarEnabled,
  setDefaultAgent,
  setSessionDefaultForAgent,
  hasConfiguredDefaultAgent,
  resolveInAppSelection,
  type HydraConfig,
} from "../core/config.js";
import { validateLocalCwd } from "../core/cwd.js";
import {
  resolveLocalTarget,
  type RemoteTarget,
} from "../core/remote-target.js";
import {
  ensureDaemonReachable,
  fetchDaemonHealth,
} from "../core/daemon-bootstrap.js";
import { computeConfigDigest } from "../core/config-digest.js";
import { invokedBinName } from "../core/bin-name.js";
import {
  type Question,
  CLARIFIER_QUESTION_LIST_METHOD,
  CLARIFIER_QUESTION_ANSWER_METHOD,
  CLARIFIER_QUESTION_DISMISS_METHOD,
} from "./clarifier-types.js";

export {
  CLARIFIER_QUESTION_ANSWER_METHOD,
  CLARIFIER_QUESTION_DISMISS_METHOD,
};
import { HYDRA_SESSION_PREFIX, stripHydraSessionPrefix } from "../core/session.js";
import { parseForeignSessionId } from "../core/foreign-session-id.js";
import { paths, shortenHomePath } from "../core/paths.js";
import { extractPatchedFiles, parseUnifiedPatch } from "../core/tool-edit.js";
import { mergeInheritedAgentValues } from "../core/registry.js";
import { isGuardianReviewToolCall } from "../core/tool-noise.js";
import { setKeyTrace, setLogMaxBytes, writeDebugLine } from "./debug-log.js";
import { HYDRA_VERSION } from "../core/hydra-version.js";
import {
  buildApproveResponse,
  extractPermissionDetail,
  formatPermissionDetailLine,
} from "../acp/permission-pick.js";
import {
  formatUpdateNoticeLine,
  getPendingUpdate,
} from "../core/update-check.js";
import {
  appendEntry,
  appendHistoryLine,
  buildCombinedHistory,
  hintsExhausted,
  loadHistory,
  mergeReplayedEntries,
  saveHistory,
} from "./history.js";
import {
  forkSession,
  killSession,
  setSessionPriority,
  listSessions,
  listSessionsPage,
  listAgents,
  listRemoteNames,
  fetchRemoteInfo,
  createSessionOnRemote,
  markSessionRead,
  mergeSessionListPage,
  mergeSessionStreamFrame,
  pickMostRecent,
  renameSession,
  streamSchedules,
  streamSessionPages,
  type DiscoveredSession,
  type HostInfo,
} from "./discovery.js";
import {
  buildChooserForm,
  buildConfigIndexForm,
  cycleConfigValue,
} from "./config-chooser.js";
import {
  handleFormClick,
  handleFormKey,
  textForm,
  toFormSpec,
  type FormKeyResult,
  type FormRow,
  type FormState,
} from "./modal-form.js";
import { ElicitationController } from "./elicitation-controller.js";
import { runBtwSidechain, type SidechainEventEmitter, type SidechainOptions } from "./btw/sidechain.js";
import { BtwOverlayBuffer } from "./btw/overlay-buffer.js";
import { ParkedSessions, type ParkedSession } from "./parked-sessions.js";
import { loadParentProgress } from "./btw/parent-progress.js";
import {
  createPickerPrefs,
  isPassiveImport,
  pickSession,
  type PickerPrefs,
  type PickerResult,
} from "./picker.js";
import {
  createInstallStatusLine,
  createStdoutInstallStatusSink,
  createTopRowInstallStatusSink,
  type InstallStatusLine,
} from "./install-status.js";
import { canonicalAgentId } from "../cli/commands/agents.js";
import { promptForImportCwd } from "./import-cwd-prompt.js";
import { promptForImportAction } from "./import-action-prompt.js";
import { promptForAgent } from "./agent-prompt.js";
import { composerAgentForCwd } from "./composer-agent.js";
import { TurnReplies, takeEchoFor } from "./own-prompts.js";
import { RunningCommands } from "./running-commands.js";
import {
  promptAuthRequiredBanner,
  runAuthRetryLoop,
  type AuthRetryOutcome,
} from "./auth-required-banner.js";
import { promptStartupFailureBanner } from "./startup-failure-banner.js";
import { isSessionAuthError, recoverSessionAuth, replayNeedsSessionAuth } from "./session-auth.js";
import {
  emergencyTerminalReset,
  formatElapsed,
  formatWallClock,
  guardTerminalDimensions,
  Screen,
  resolveAmbiguousWide,
  setAmbiguousWide,
  type CompactionClickTarget,
  type CompletionItem,
  type FormClickTarget,
  type PermissionClickTarget,
} from "./screen.js";
import {
  OLDER_HISTORY_PAGE_TURNS,
  fetchHistoryPage,
  oldestEntrySeq,
  renderableUpdates,
} from "./older-history.js";
import { formatApproxTokens } from "../core/compaction-heuristic.js";
import { formatTokens } from "./bar/fields.js";
import { collectScriptCommands, createScriptRunner } from "./bar/scripts.js";
import { expandBarConfig } from "./bar/slots.js";
import { foreignCwdOwner, isRemoteSession } from "./bar/types.js";
import { mintScriptTokens, revokeScriptTokens } from "./shared/script-tokens.js";
import { createProcessRunner } from "./shared/process-runner.js";
import {
  collectSidebarGadgetCommands,
  collectSidebarGadgetConfigs,
  sanitizeProcessOutput,
  sidebarGadgetId,
} from "./sidebar/process-gadget.js";
import { stepLiveSession } from "./sidebar/gadgets.js";
import { expandSidebarGadgets } from "./sidebar/registry.js";
import {
  InputDispatcher,
  type Attachment,
  type InputEffect,
  type KeyEvent,
} from "./input.js";
import { editTextInEditor } from "./edit-in-editor.js";
import {
  MAX_ATTACHMENT_BYTES,
  formatSize,
  mimeFromExtension,
  parseDataUriImage,
} from "./attachments.js";
import {
  readClipboard,
  readPrimarySelection,
  writeClipboard,
} from "./clipboard.js";
import {
  findLastPromptRewind,
  lastCodeBlock,
  ReplyTracker,
  withHotkeyHelp,
} from "./hotkey-actions.js";
import { runUserHotkey } from "./user-hotkey.js";
import {
  clearActiveHydraSession,
  publishActiveHydraSession,
  readStickyHydraSession,
  restoreReportedCwd,
} from "./terminal-user-var.js";
import { initTerminalHost, terminalHost } from "./term-host/index.js";
import { paneInView } from "./pane-in-view.js";
import type { TerminalHostOverride } from "./term-host/index.js";
import {
  openInNewTab,
  revealOrOpen,
  setLauncherMode,
} from "./term-host/open.js";
import { releaseTerminalHost, reportTurn, setReportReplaying } from "./term-host/report.js";
import { classifyPromptOrigin } from "./term-host/turn-origin.js";
import type { TurnOrigin } from "./term-host/types.js";
import fs from "node:fs/promises";
import path from "node:path";
import {
  commandHead,
  commandWords,
  computeTabCompletion,
  matchCommands,
} from "./completion.js";
import { completePathToken } from "./file-completion.js";
import {
  completeAtMention,
  listProjectFiles,
  mentionBlocks,
  type MentionTarget,
} from "./file-search.js";
import { sessionCandidates } from "./session-mentions.js";
import { createSessionSource } from "./session-source.js";
import { createTabCompleter } from "./tab-complete.js";
import {
  computeAttachReconcile,
  parseReattachResponse,
  shouldAnchorToolsBlock,
  shouldDriftSnap,
  type ReattachResponseFields,
} from "./reconnect-state.js";
import {
  extractRawOutputResultValues,
  extractToolResultSummary,
  mapUpdate,
  normalizeAdvertisedCommands,
  patchedFileDiffs,
  sanitizeSingleLine,
  sanitizeWireText,
  type AvailableCommand,
  type AvailableMode,
  type EditDiff,
  type PlanEntry,
  type RenderEvent,
} from "../core/render-update.js";
import type { ConfigOption } from "../core/hydra-commands.js";
import {
  formatEditDiffBlock,
  formatEvent,
  formatExitPlanMode,
  renderToolDetail,
  setDiffContextLines,
  formatToolLine,
  isTerminalToolStatus,
  parseAgentMarkdown,
  parseThoughtMarkdown,
  truncateResultText,
  type ExitPlanState,
  type FormattedLine,
  type Style,
  type ToolLineState,
} from "./format.js";
import {
  paint,
  setInlineDepth,
  setTheme,
  styled,
  type ColorOverride,
  type Palette,
} from "./theme/index.js";
import { setSensedPalette, type Color } from "./theme/color.js";
import {
  listThemes,
  loadTheme,
  resolveThemeBackground,
  themeBackgroundMismatch,
} from "./theme/load.js";
import { defaultThemeFor, stepTheme } from "./theme/builtins.js";

// Theme-load problems, carried from config load to the first paint. Module
// scope because the two happen in different functions.
let pendingThemeProblems: string[] = [];
// Same carry, for things that are worth saying but are not wrong — currently a
// light theme on a dark terminal or the reverse. Goes to the banner, not the
// transcript.
let pendingThemeNotices: string[] = [];
// Selectable themes and which one is live, for the ^O picker. Same reason for
// module scope: loaded during startup, read by the modal.
let themeChoices: Array<{
  name: string;
  palette: Palette;
  overrides: { roles: Record<string, ColorOverride>; elements: Record<string, ColorOverride> };
}> = [];
let activeThemeName = "terminal";
// The band reference, carried alongside the theme so cycling keeps it.
let themeBackground: Color | undefined;
// What the terminal measured as its ambiguous-glyph width at startup, or
// undefined when it did not answer the probe. Module-scoped for the same reason
// themeBackground is: it is sensed once in runTuiApp, before anything grabs the
// keyboard, and consumed by every runSession() the loop goes on to run.
let probedAmbiguousWide: boolean | undefined;
// Set by the session closure, called by the stdin reply filter. The filter is
// installed before that closure exists (grabInput captures onStdin by reference),
// so the two are joined here rather than by passing a callback down.
let schemeChangeHook: ((scheme: ColorScheme) => void) | null = null;
// The terminal's own foreground, kept alongside themeBackground so a theme swap
// re-derives bands against the same text colour.
let terminalForeground: Color | undefined;
let backgroundReplyHook: ((color: Color) => void) | null = null;
import { depthForStream, depthForTerminal } from "./theme/capability.js";
import { writeControl } from "./ansi.js";
import {
  installReplyFilter,
  schemeBackground,
  senseTerminalColors,
  SCHEME_REPORTS_ON,
  type ColorScheme,
} from "./theme/sense.js";
import { probeAmbiguousWidth } from "./width-probe.js";
import type {
  SidebarArmedTask,
  SidebarConfigOption,
  SidebarEditedFile,
  SidebarLiveSession,
  SidebarProcUsage,
} from "./sidebar/types.js";
import { parseGitPorcelainV2 } from "./sidebar/git-status.js";
import { scheduledFor } from "./sidebar/scheduled.js";
import type { ScheduleView } from "../core/schedule/types.js";
import {
  collapseEditedFiles,
  editedFilesFromTool,
} from "./sidebar/edited-files.js";
import { isRunningStatus, runningTools } from "./sidebar/running-tools.js";
import { parseTodoWrite } from "./sidebar/todos.js";
import {
  sampleTrees,
  selfCpuFraction,
  treeUsage,
} from "../core/proc-sample.js";
import type { ProcSample } from "../core/proc-sample.js";
import { execFile } from "node:child_process";
import { truncateEndWidth } from "../core/width.js";

// Pure helper: filter a question array down to entries that should appear
// in the ^Q modal. Both `open` (never-answered) and `pending-delivery`
// (answered but the deviation block hasn't been delivered to the agent yet)
// are editable — the user can revisit and change or dismiss either. Closed
// questions are excluded.
export function filterOpenQuestions(questions: Question[]): Question[] {
  return questions.filter(
    (q) => q.status === "open" || q.status === "pending-delivery",
  );
}

// Pure helper: pick the initial cycle-ring index for a question. For
// pending-delivery questions we surface the user's prior answer so the
// modal opens already showing what was committed — re-opening ^Q after
// a save shows "tabs" (or whatever was picked), not the agent's default.
export function initialSelectedValueIndex(question: Question): number {
  const ring = getQuestionValueRing(question);
  if (question.status === "pending-delivery" && question.userAnswer) {
    const idx = ring.indexOf(question.userAnswer);
    if (idx !== -1) {
      return idx;
    }
  }
  return 0;
}

// Display string used in the value column when a row is in dismiss-mode.
// Dismiss is NOT a member of the cycle ring — it's a separate per-row
// toggle (the `d` key) tracked in questionsDismissed; mixing it into the
// ring confused users by making "drop this question" look identical to
// picking an answer.
export const QUESTION_VALUE_DISMISS = "dismiss";

// Group identical open questions by their question text. The modal renders
// one row per group (with a (×N) suffix when N>1); answering or dismissing
// the row fans out the dispatch to every original question id in the group.
export type QuestionGroup = {
  representative: Question;
  ids: string[];
};

export function groupQuestions(questions: Question[]): QuestionGroup[] {
  const byKey = new Map<string, QuestionGroup>();
  const order: string[] = [];
  for (const q of questions) {
    const key = q.question;
    const existing = byKey.get(key);
    if (existing) {
      existing.ids.push(q.id);
    } else {
      byKey.set(key, { representative: q, ids: [q.id] });
      order.push(key);
    }
  }
  return order.map((k) => byKey.get(k)!);
}

// Pure helper: build the cycle ring for a single question. The ring is
// strictly the set of valid ANSWER values — dismiss is a separate per-row
// state (see questionsDismissed). Index 0 is the question's defaultAnswer:
// for explicit-options questions we hoist defaultAnswer to the front so a
// no-cycle save commits the agent-suggested default rather than "whichever
// option happened to be listed first."
export function getQuestionValueRing(question: Question): string[] {
  if (question.options && question.options.length > 0) {
    const rest = question.options.filter((o) => o !== question.defaultAnswer);
    if (question.options.includes(question.defaultAnswer)) {
      return [question.defaultAnswer, ...rest];
    }
    // defaultAnswer not in options — still surface it first so the user can
    // commit it without typing; the options trail after.
    return [question.defaultAnswer, ...question.options];
  }
  return [question.defaultAnswer];
}

// Wire `tasks[]` (from armed_tasks_updated, or armedTaskList on attach) to
// the sidebar shape. Entries missing the two fields a row needs are dropped
// individually rather than voiding the list: a partial list still beats
// falling back to the count-only activity row.
function toSidebarArmedTasks(raw: unknown[]): SidebarArmedTask[] {
  const out: SidebarArmedTask[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const t = item as Record<string, unknown>;
    if (typeof t.label !== "string" || typeof t.since !== "number") {
      continue;
    }
    out.push({
      label: t.label,
      since: t.since,
      ...(typeof t.taskId === "string" ? { taskId: t.taskId } : {}),
      ...(typeof t.taskType === "string" ? { taskType: t.taskType } : {}),
      ...(t.endUnobservable === true ? { endUnobservable: true as const } : {}),
    });
  }
  return out;
}

function truncateQuestionLabel(text: string, max: number): string {
  return truncateEndWidth(text, max);
}

// Pure helper: build the form showing every open question group. Each row
// is a `select` whose value column renders the currently-selected answer,
// or "dismiss" when the row is in dismiss-mode. Dedup is hidden; save fans
// out under the hood. `touched` is still tracked by the caller to decide
// which rows dispatch, but it has no visual representation: the value
// column itself is enough cue.
export function buildAllQuestionsSpec(
  groups: QuestionGroup[],
  selectedValues: number[],
  dismissed: boolean[],
  currentRow: number,
  maxLabelWidth: number = 60,
): FormState {
  const rows: FormRow[] = groups.map((g, i) => {
    const ring = getQuestionValueRing(g.representative);
    const idx = selectedValues[i] ?? 0;
    const value = dismissed[i]
      ? QUESTION_VALUE_DISMISS
      : (ring[idx] ?? ring[0] ?? "");
    const label = truncateQuestionLabel(
      g.representative.question,
      maxLabelWidth,
    );
    return { id: g.representative.id, kind: "select", label, value };
  });
  return {
    title: `Open questions (${groups.length})`,
    rows,
    cursor: Math.max(0, Math.min(groups.length - 1, currentRow)),
    hints: [
      { label: "↑/↓ row" },
      { label: "←/→ cycle" },
      { label: "d dismiss", action: "dismiss" },
      { label: "1-9 jump" },
      { label: "Enter/Esc save", action: "commit" },
      { label: "^C discard", action: "cancel" },
    ],
  };
}

// Pure helper: given a selected option value and question, build the
// answer-or-dismiss dispatch action. `selectedValue === QUESTION_VALUE_DISMISS`
// routes to question/dismiss; anything else to question/answer.
export type QuestionDispatchAction =
  | {
      type: "answer";
      method: typeof CLARIFIER_QUESTION_ANSWER_METHOD;
      params: { sessionId: string; questionId: string; answer: string };
    }
  | {
      type: "dismiss";
      method: typeof CLARIFIER_QUESTION_DISMISS_METHOD;
      params: { sessionId: string; questionId: string };
    };

export function resolveQuestionDispatch(
  selectedValue: string,
  question: Question,
  sessionId: string,
): QuestionDispatchAction | null {
  if (selectedValue === QUESTION_VALUE_DISMISS) {
    return {
      type: "dismiss",
      method: CLARIFIER_QUESTION_DISMISS_METHOD,
      params: { sessionId, questionId: question.id },
    };
  }
  return {
    type: "answer",
    method: CLARIFIER_QUESTION_ANSWER_METHOD,
    params: { sessionId, questionId: question.id, answer: selectedValue },
  };
}

// Build the ordered list of dispatches the modal should fire on save —
// one per question id in every touched group. Duplicate groups fan out:
// the action applies to every id. Untouched rows are skipped. Dismissed
// rows emit dismiss for every id; otherwise the currently-selected ring
// value becomes the answer.
export function buildSaveDispatches(
  groups: QuestionGroup[],
  selectedValues: number[],
  touched: boolean[],
  dismissed: boolean[],
  sessionId: string,
): QuestionDispatchAction[] {
  const out: QuestionDispatchAction[] = [];
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    if (!g || !touched[i]) {
      continue;
    }
    const dispatchValue = dismissed[i]
      ? QUESTION_VALUE_DISMISS
      : (getQuestionValueRing(g.representative)[selectedValues[i] ?? 0] ?? "");
    if (!dispatchValue) {
      continue;
    }
    for (const id of g.ids) {
      const synthetic: Question = { ...g.representative, id };
      const action = resolveQuestionDispatch(dispatchValue, synthetic, sessionId);
      if (action !== null) {
        out.push(action);
      }
    }
  }
  return out;
}

// Result of processing a key event in the multi-row questions modal.
export type QuestionsKeyResult =
  | { type: "noop" }
  | { type: "row"; selectedRow: number }
  | { type: "cycle"; selectedRow: number; newValueIndex: number }
  | { type: "dismiss-toggle"; selectedRow: number }
  | { type: "save"; dispatches: QuestionDispatchAction[] }
  | { type: "discard" };

/**
 * Process a key event while the questions modal is active.
 * Pure function — takes all state as parameters, returns an immutable result.
 * The caller applies mutations based on the result.
 *
 * The navigation vocabulary (row movement, 1-9 jump, ←/→, Esc vs ^C) comes
 * from the shared form reducer, driven by the very spec the modal renders,
 * so what the keys do can't drift from what's on screen. This function is
 * the translation layer: form results in, clarifier semantics out.
 */
export function handleQuestionsKey(
  ev: KeyEvent,
  questionsActive: boolean,
  groups: QuestionGroup[] | null,
  selectedValues: number[],
  touched: boolean[],
  dismissed: boolean[],
  currentRow: number,
  sessionId: string,
): QuestionsKeyResult {
  if (!questionsActive || groups === null || groups.length === 0) {
    return { type: "noop" };
  }
  const save = (): QuestionsKeyResult => ({
    type: "save",
    dispatches: buildSaveDispatches(
      groups,
      selectedValues,
      touched,
      dismissed,
      sessionId,
    ),
  });
  // ^Q is this modal's own hotkey, so it's claimed before the shared
  // vocabulary gets a look at it.
  if (ev.type === "key" && ev.name === "ctrl-q") {
    return save();
  }
  const state = buildAllQuestionsSpec(
    groups,
    selectedValues,
    dismissed,
    currentRow,
  );
  return mapFormResultToQuestions(
    handleFormKey(state, ev),
    groups,
    selectedValues,
    touched,
    dismissed,
    sessionId,
  );
}

/**
 * Translate a form result into clarifier semantics. Split out from
 * handleQuestionsKey so a mouse gesture, which produces results without ever
 * being a key, lands on the same logic.
 */
export function mapFormResultToQuestions(
  result: FormKeyResult,
  groups: QuestionGroup[],
  selectedValues: number[],
  touched: boolean[],
  dismissed: boolean[],
  sessionId: string,
): QuestionsKeyResult {
  const save = (): QuestionsKeyResult => ({
    type: "save",
    dispatches: buildSaveDispatches(
      groups,
      selectedValues,
      touched,
      dismissed,
      sessionId,
    ),
  });
  switch (result.type) {
    case "row":
      return { type: "row", selectedRow: result.row };
    case "cycle": {
      const g = groups[result.row];
      if (!g) {
        return { type: "noop" };
      }
      const ring = getQuestionValueRing(g.representative);
      if (ring.length === 0) {
        return { type: "noop" };
      }
      const cur = selectedValues[result.row] ?? 0;
      return {
        type: "cycle",
        selectedRow: result.row,
        newValueIndex: (cur + result.delta + ring.length) % ring.length,
      };
    }
    case "dismiss":
      return { type: "dismiss-toggle", selectedRow: result.row };
    // Enter and Esc both commit here: the rows carry answers the user has
    // already chosen, so closing without saving them would be the surprise.
    // ^C is the discard door.
    case "advance":
    case "commit":
    case "close":
      return save();
    case "cancel":
      return { type: "discard" };
    default:
      return { type: "noop" };
  }
}

// Display-ready config options for the sidebar.
function sidebarConfigOptions(options: ConfigOption[]): SidebarConfigOption[] {
  return options
    .filter((o) => o.options.length > 0)
    .map((o) => ({ id: o.id, name: o.name, value: o.currentValue }));
}

// Parse the top-level `configOptions` field off a session/new or
// session/attach response by routing it through the same mapper used for
// config_option_update notifications, so the response and live-update
// paths share one shape. Returns undefined when the field is absent.
function parseResponseConfigOptions(
  raw: unknown,
): ConfigOption[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const event = mapUpdate({
    sessionUpdate: "config_option_update",
    configOptions: raw,
  });
  return event && event.kind === "config-options" ? event.options : undefined;
}

export interface TuiOptions {
  sessionId?: string;
  agentId?: string;
  // The invocation's `--agent` flag (or HYDRA_ACP_AGENT env var), captured
  // once at launch and never rewritten afterward — unlike agentId, which
  // every attach / alt+n cycle overwrites with the *attached session's*
  // agent (see ViewPrefs.lastChosenAgent for why that field can't hold
  // this instead). Composer resolution reads this as the top-priority
  // signal so a directory `.hydra-acp.json` default can't shadow a flag
  // the user explicitly typed. See tui/composer-agent.ts.
  explicitAgentId?: string;
  cwd?: string;
  name?: string;
  // One-shot model override applied to fresh session/new only. Not
  // forwarded into nextOpts on resume/restart paths — once a session
  // exists, model is managed through session/set_model and persisted
  // as currentModel in meta.json.
  model?: string;
  // Workspace mode (`hydra tui --workspace`): every session this TUI
  // CREATES runs in its own isolated workspace instead of directly in
  // cwd.
  //
  // A client-side mode, expressed as `_meta["hydra-acp"].workspace` on
  // each session/new. The daemon holds no notion of "workspace mode",
  // which keeps two clients with different modes from disagreeing about
  // a shared session.
  //
  // Applies to creation only, never to attach. Isolation is a property
  // of the session; the mode is a property of this client. Re-homing a
  // session on attach would move the working directory out from under
  // whoever else is attached, and for a live agent it is not even
  // possible: its cwd was fixed at exec.
  workspace?: boolean;
  resume?: boolean;
  forceNew?: boolean;
  // Federated remote to create the new session on (chosen in the picker
  // composer popup). Absent means this daemon.
  newHost?: string;
  // First-prompt seed for a freshly-created session. The picker's
  // composer pane returns the typed text here; runSession fires it via
  // enqueuePrompt once, immediately after the daemon attaches the
  // freshly-spawned session. Only honored when ctx.sessionId === "__new__"
  // so a stray forward into a resume/restart path can't re-fire it.
  initialPrompt?: string;
  // First-attachment seed for a freshly-created session. Populated when
  // the picker's composer collected image attachments (e.g. via ^V or an
  // empty bracketed paste from wezterm's native ctrl+shift+v) before the
  // session existed. Fired alongside initialPrompt on the first
  // enqueuePrompt. Only honored when ctx.sessionId === "__new__".
  initialAttachments?: Attachment[];
  // Composer contents to restore when a session is reopened in place (a
  // rewind elsewhere rebuilt its transcript). Consumed once, so a later
  // hand-off that spreads these options does not restore it again.
  initialDraft?: { text: string; attachments: Attachment[] };
  // View-only mode. When true the TUI attaches with readonly:true so
  // the daemon won't resurrect or spawn an agent (cold session viewer
  // path) and refuses any state-changing JSON-RPC method from this
  // connection. The composer is hidden; prompt/cancel/set_model
  // keystrokes are inert. Per-session — switching to a different
  // session via the picker drops out of read-only unless that session
  // was re-selected via the picker's `v` keystroke.
  readonly?: boolean;
  // Pre-resolved daemon target. When set, runTuiApp skips its own
  // resolveLocalTarget() call (and the local-daemon autostart) and
  // talks to this target instead. Used by `hydra session attach
  // hydra://...` to attach to a remote daemon. Local TUI invocations
  // leave this undefined and get the default service-token + local
  // daemon flow.
  target?: RemoteTarget;
  // Resume hint forwarded from the ^p picker through the runSession
  // loop. resolveSession's short-circuit copies it onto the returned
  // SessionContext so the WS attach builds the _meta resume payload.
  // Used both for first-launch imports (upstreamSessionId="" routes
  // through the import-reseed path) and for repairing a local session
  // whose recorded cwd no longer exists (real upstreamSessionId, normal
  // session/load path). Cleared by the next attach.
  resumeHint?: {
    agentId: string;
    cwd: string;
    upstreamSessionId: string;
  };
  // Land the transcript on the turn open at this recordedAt (epoch ms)
  // instead of the live tail. Set from the find picker's selected snippet
  // (PickerResult "attach".jumpToRecordedAt) so opening a search hit drops
  // you near the match instead of at the bottom. Consumed once by the
  // initial attach-replay drain (see screen.scrollToTurnAt); a later
  // reconnect on the same session does not re-jump.
  jumpToRecordedAt?: number;
  // Preselect this session's row when the startup picker opens.
  //
  // Only set by launcher mode's loop, which re-enters resolveSession after
  // every pick. Without it the cursor resets to row 0 — "New session" — so
  // a second Enter silently CREATES a session instead of repeating the
  // last action. Found by driving the real thing: two Enters in a row
  // produced one attach and one unintended new session.
  pickerSelect?: string;
  // Launcher mode: this pane hands picked sessions to the terminal host
  // instead of attaching to them itself.
  //
  // The mode exists because a herdr/tmux layout where each tab IS a
  // session has an invariant the in-place switcher silently breaks. Pick a
  // session from a tab showing something else and that tab is now lying
  // about its contents. Under this flag the picker never re-points this
  // pane: an attach reveals the tab already showing that session, or opens
  // one, and this pane goes back to whatever it was doing.
  //
  // A PROCESS MODE, NOT A PICKER MODE. It has to cover both the pane that
  // starts on the picker (no --session, so it stays a launcher forever) and
  // a pane already showing a session that reaches the picker via ^p. Those
  // are the same rule, and scoping the flag to one of them would leave the
  // other behaving the old way.
  //
  // PROPAGATED to every tab this pane opens (see term-host/open.ts), so
  // the layout is opted into once at the root rather than per pane. The
  // mode is really a property of the workspace being index-shaped, and
  // anything else drifts the moment a tab is opened from a tab.
  terminalHostLauncher?: boolean;
  // --no-terminal-host-launcher: the mode is off *because it was refused*,
  // not merely absent. Distinct from `terminalHostLauncher: false` because
  // with tui.launcherModeWhenHosted set, a tab this pane opens would read
  // the config and turn the mode back on; the refusal has to propagate to
  // stay refused.
  terminalHostLauncherOptOut?: boolean;
  // --terminal-host from the CLI (already flag-vs-HYDRA_ACP_TERMINAL_HOST
  // resolved and validated by dispatchTui before the TUI took the
  // terminal). Beats tui.terminalHost for this run only; undefined means
  // "nothing passed, use config".
  terminalHostOverride?: TerminalHostOverride;
  // Auto-approve every session/request_permission instead of showing
  // the modal. Wire bypass for the user; the CLI prints a stderr
  // warning at startup so it's never silent. Useful for unattended
  // demos and trusted local agents, not for shared environments.
  dangerouslySkipPermissions?: boolean;
  // Debug-only: replay the session's recorded history at its original
  // per-chunk granularity and timing instead of the normal coalesced
  // instant replay. Used to reproduce streaming render behavior (e.g.
  // flicker) deterministically. dripSpeed scales the original timing
  // (>1 = faster). Set via `--drip` / `--drip-speed`.
  drip?: boolean;
  dripSpeed?: number;
  // Internal, runtime-only: a deferred-cleanup picker handle whose
  // `.write()` / `.applyProgress()` paint into the picker's composer-
  // adjacent status row. Set by `switchSession` after ^p resolves with
  // a new session choice (attach or new), so the launch label + any
  // agent-install progress land in the picker frame instead of at the
  // bottom of the terminal. Consumed exactly once by runSession, which
  // deletes the field and calls `.finalize()` after attach completes.
  //
  // Not part of the CLI-visible surface — nothing serializes this. The
  // property lives on TuiOptions only because switchSession's hand-off
  // channel is the outer runSession loop's `nextOpts` argument.
  installStatus?: InstallStatusLine;
  // Set by a ^N hand-off: the session it was started from, which Alt+K
  // returns to instead of the next one in list order. Consumed by the
  // runSession it is handed to, so it never outlives that one session.
  returnToSessionId?: string;
  // Optional snapshot of the target session as it appeared in the caller's
  // most recent listSessions() result. Threaded through by the three
  // callers that already resolve a full record before switching sessions
  // (picker double-click, Alt+N/P cycle, in-transcript hydra:// link).
  // Treated as a hint only — the live daemon response after attach is
  // still authoritative. Consumed for e.g. picking "Attaching to session…"
  // over the default "Resuming session…" launch banner when the record
  // is warm.
  resolved?: DiscoveredSession;
  // Mirror of SessionContext.isFreshFork: set by the in-session picker's
  // fork hand-off so the restarted runSession labels the launch
  // "Forking session…" instead of "Resuming session…". One-shot: every
  // other switch path clears it, exactly like resumeHint.
  isFreshFork?: boolean;
}

// Shared view-only preferences that persist across the runSession loop
// (picker switch, ^T cycle, forced reconnect) so toggles set by the
// user during one session carry into the next. Seeded once from config
// in runTuiApp; mutated by hotkey handlers inside runSession.
interface ViewPrefs {
  showThoughts: boolean;
  // Whether the tools block is expanded. Lives here (rather than as a
  // per-turn local) so the ^O session-options toggle persists across
  // turns, /clear, and session switches until the user flips it back.
  toolsExpanded: boolean;
  // Whether the plan block shows every entry (true) or the capped
  // sliding window around the active entry (false). Persisted like the
  // others; the ^O dialog flips it live for the current turn's plan.
  planExpanded: boolean;
  // Mirror of config.tui.showFileUpdates so the options dialog can flip
  // it live (edit ↔ diff) without persisting to config.
  showFileUpdates: "none" | "edit" | "diff";
  // Whether mouse capture is on (wheel scrolls vs. native text select).
  mouseEnabled: boolean;
  // Whether the in-app text-selection feature is on. Independent of
  // mouseEnabled — see core/config.ts resolveInAppSelection for the
  // default (follows mouse capture) and the override semantics.
  inAppSelectionEnabled: boolean;
  // What unmodified Enter does in the composer. Mirrors
  // config.tui.defaultEnterAction; the options dialog flips it live.
  defaultEnterAction: "enqueue" | "amend";
  // Gadget ids the user has folded to their title row. Session-spanning for
  // the same reason sidebarVisible is: every session builds a new Screen,
  // and a fold that silently undid itself on ^P would be a bug, not a
  // feature. No config key — folding is a transient "not now", where the
  // durable "never" is removing the gadget from tui.sidebar.gadgets.
  sidebarCollapsed: string[];
  // Whether the sidebar column is open. Mirrors config.tui.sidebar.enabled.
  // Lives here rather than being read off the Screen at attach because
  // every session builds a NEW Screen — so the column's state has to be
  // carried in the prefs container like every other toggle, or ^S is
  // silently undone by the next session switch.
  sidebarVisible: boolean;
  // Every session, as the session stream last left it, and the cursor it
  // was read at. Carried across a switch so the next session resumes the
  // stream from the cursor instead of reading every record again, and its
  // sidebar opens with the list already in it.
  sessionRows: DiscoveredSession[];
  sessionCursor?: number;
  // In-process memory of the last agent the user picked in the new-session
  // agent prompt (including the picker composer's click-to-switch label).
  // Used to highlight that row first on the next prompt so they don't have
  // to scroll back, AND as the authoritative seed for the picker
  // composer's "agent•model" label. It has to live here rather than being
  // read back off opts.agentId, because every attach / alt+n cycle
  // overwrites opts.agentId with the *attached session's* agent — so a
  // choice made in the composer was silently undone by the next switch.
  // Not persisted: pressing `s` in the agent prompt is still the explicit
  // "save as config.defaultAgent" path.
  lastChosenAgent?: string;
  // Model that goes with lastChosenAgent. Tracked separately (rather than
  // re-derived from config.sessionDefaults on every picker open) for the
  // same reason: the composer's choice has to survive session switches.
  lastChosenModel?: string;
}

interface SessionContext {
  sessionId: string;
  agentId: string;
  cwd: string;
  // The user picked a local cwd via promptForImportCwd. We forward a
  // full resume hint on the initial session/attach so the daemon
  // resurrects with that cwd. upstreamSessionId === "" takes the
  // import-reseed path (first-launch imports); a real upstreamSessionId
  // takes the normal session/load path (repairing a local session whose
  // recorded cwd no longer exists).
  resumeHint?: {
    agentId: string;
    cwd: string;
    upstreamSessionId: string;
  };
  // Mirror of TuiOptions.jumpToRecordedAt (see there).
  jumpToRecordedAt?: number;
  // True when this ctx was just minted by runForkFlow (the user picked
  // "fork from here" in the picker / /btw flow). Drives the launch
  // status line so the user sees "Forking session…" instead of the
  // generic "Resuming session…" while the daemon's synopsis pass runs.
  isFreshFork?: boolean;
  // Minted by creating the session on a federated peer: sessionId is
  // already the peer's `name:localId`, but the composer's first prompt
  // still needs firing as it does for `__new__`.
  freshOnRemote?: boolean;
  // When the picker resolved with a "new" selection AND ensureAgentForNew
  // was a no-op (no interactive agent-picker dialog), the picker leaves
  // its rendered frame on screen and hands back a sink that paints the
  // launch label / agent-install progress in the composer-adjacent
  // status row. runSession uses it in place of createInstallStatusLine
  // so the "downloading…" text shows up in the gap between composer and
  // session list instead of at the bottom of the terminal.
  //
  // Undefined on every other path (--resume, direct sessionId, fork,
  // imported-first-launch, agent-picker taken) — runSession falls back
  // to the stdout-redraw sink.
  installStatus?: InstallStatusLine;
  // Mirror of TuiOptions.resolved (see there). Forwarded onto ctx by
  // resolveSession when the caller already has a DiscoveredSession in
  // hand, so runSession can pick a more accurate launch banner.
  resolved?: DiscoveredSession;
  // Name of the machine that actually owns this session's cwd, when it
  // isn't this one. Covers two independent DiscoveredSession shapes —
  // see foreignCwdOwner() — folded into one field because both produce
  // the identical local-file hazard: a live federated peer (remote set),
  // or a bundle import nobody has forked into a real local cwd yet
  // (importedFromMachine set, upstreamSessionId unset — the dormant-
  // mirror condition isDormantOnPeer/matchesHostFilter use elsewhere).
  // runSession folds this into SessionInfo.remote (bar/types.ts)
  // alongside the separate !target.isLocal case (a TUI pointed straight
  // at a foreign daemon via --target).
  remote?: string;
}

// How long the upstream may be silent (no session/update arrivals)
// during a busy turn before the banner flips to a red "stalled"
// treatment. Picked at 2 min so legitimately long single-LLM-call quiet
// periods (e.g. slow reasoning models) don't trip it, but a hung
// proxy retry loop becomes obvious well before the 43-minute outages
// we've seen in practice.
const STALL_THRESHOLD_MS = 120_000;

// Poll cadence for the cold-session watch (see startColdWatch). Nobody is
// watching a cold screen, so this only needs to be fast enough that the
// session looks live by the time the user comes back to the desk. The poll
// exists only while the banner reads cold and is unbounded in duration:
// a TUI parked on a cold session for a week keeps watching, because that
// is exactly the case the feature is for.
const COLD_WATCH_POLL_MS = 12_000;

// Hotkey cheatsheet rendered by the ^G modal. `null` is a visual
// separator between groups. The Enter / Shift+Enter pair is built
// dynamically per-session so the modal reflects which key enqueues
// and which amends (see buildHelpEntries) — config.tui.defaultEnterAction
// flips the meaning.
// Effects that mutate session state — dropped silently in read-only
// mode. Everything else (navigation, exit, redraw, scroll, switch-
// session, search escalation, etc.) passes through so the viewer
// stays usable. The daemon would refuse these anyway (-32011) if one
// slipped past the client; this filter just keeps the wire quiet.
const REWIND_CONFIRM_MS = 5_000;

function isReadonlyForbiddenEffect(effect: InputEffect): boolean {
  switch (effect.type) {
    case "send":
    case "amend":
    case "queue-edit":
    case "queue-remove":
    case "plan-toggle":
    case "attachment-request":
    case "rename-session":
    case "choose-model":
    case "rewind-last":
      return true;
    default:
      return false;
  }
}

export interface ResolvedOpenFileCommand {
  argv: string | string[];
  source: "config" | "env";
}

// tui.openFileCommand wins; absent that, fall back to $HYDRA_EDITOR, then
// $VISUAL, then $EDITOR. Which branch won is part of the answer, because
// it decides how the child is spawned: $HYDRA_EDITOR/$VISUAL/$EDITOR carry
// a "block and own the terminal" contract that crontab -e, git commit and
// visudo all rely on, so those run in the foreground (screen down, editor
// owns the tty, repaint on exit). An explicit tui.openFileCommand keeps the
// detached background spawn, which is what a GUI editor wants. See
// tui.openFileInTerminal to override either default.
//
// Note that having any of the four set also enables the single-click
// debounce that defers block toggles by 500ms so a double-click can win;
// that's the cost of having the gesture live at all.
export function resolveOpenFileCommand(
  configured: string | string[] | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedOpenFileCommand | undefined {
  if (configured !== undefined) {
    return { argv: configured, source: "config" };
  }
  // Skip a blank value rather than letting it shadow the next tier —
  // `VISUAL= EDITOR=vim` is a normal thing to have in a shell profile.
  const fromEnv = [env.HYDRA_EDITOR, env.VISUAL, env.EDITOR].find(
    (value) => value !== undefined && value.trim() !== "",
  );
  if (fromEnv === undefined) {
    return undefined;
  }
  return { argv: fromEnv, source: "env" };
}

const HELP_ENTRIES_TAIL: ReadonlyArray<readonly [string, string] | null> = [
  ["Alt+Enter", "newline in prompt"],
  ["Shift+Tab", "cycle agent modes (plan / accept-edits / etc.)"],
  ["Tab", "indent · slash-command / file-path completion"],
  null,
  ["↑ / ↓", "prompt history · queue navigation"],
  ["←/→ Home/End", "cursor movement"],
  ["Alt+B / Alt+F", "word back / forward"],
  ["^A / ^E", "line start / end"],
  ["^W / ^U / ^K", "kill word / line / to end"],
  ["^Y", "yank last kill"],
  null,
  ["^P", "switch session (picker)"],
  ["^N", "line / history down; on the last line, new session in a cwd you pick"],
  ["Alt+N / Alt+Tab / ^↓", "next warm session (list order)"],
  ["Alt+P / ^↑", "previous warm session (list order)"],
  ["Alt+K", "park this session (send it cold) and go to the next warm one, else the picker"],
  ["Alt+I", "toggle high priority on this session (also /hydra priority)"],
  ["^T", "transpose chars mid-line; otherwise show / hide thoughts"],
  ["^S", "show / hide sidebar (with an empty draft; amends otherwise)"],
  ["^V", "paste image from clipboard"],
  ["^O", "session options (tools · plan · thoughts · diffs · mouse · enter · sidebar)"],
  null,
  ["^R", "history reverse search (^S walks forward once engaged)"],
  ["PgUp / PgDn", "scroll scrollback; at the top, load older history"],
  ["Alt+PgUp / Alt+PgDn", "jump to previous / next prompt"],
  ["Mouse wheel", "scroll scrollback (when mouse capture is on)"],
  ["Middle-click", "paste PRIMARY selection (terminal-style)"],
  ["Double-click", "open file under cursor / sidebar file row (tui.openFileCommand, else $HYDRA_EDITOR/$VISUAL/$EDITOR — a $EDITOR takes over the terminal until you quit it)"],
  ["Double-click bar", "cwd opens · title renames · agent/model/mode pick · else copy"],
  ["Click in a modal", "row picks / cycles it · hint words act · wheel walks the list"],
  ["Right-click", "extend selection to click (drag past top/bottom to autoscroll)"],
  ["^X ^E", "edit prompt in $HYDRA_EDITOR/$VISUAL/$EDITOR"],
  null,
  ["^C", "cancel turn (twice to exit)"],
  ["Esc", "cancel turn and prefill draft (on a queued prompt: back to draft)"],
  ["^D", "exit (or delete-forward in prompt)"],
  ["^L", "force full redraw"],
  ["^G", "toggle this help"],
];

// Pure function: toggles a toolCallId in the perToolExpanded set.
// Exported for unit testing without wiring through runSession.
export function toggleToolExpansion(
  toolCallId: string,
  perToolExpanded: Set<string>,
): void {
  if (perToolExpanded.has(toolCallId)) {
    perToolExpanded.delete(toolCallId);
  } else {
    perToolExpanded.add(toolCallId);
  }
}

// Stable identity for a plan snapshot, used to tell "the agent re-sent the
// same list" from "the plan actually moved". Order is significant: reordering
// entries is a real change the user should see as a new block. Control-char
// delimiters so no arrangement of entry text can forge another list's
// fingerprint.
export function _planFingerprint(entries: PlanEntry[]): string {
  return entries
    .map((e) => `${e.status ?? "pending"}\u0000${e.content}`)
    .join("\u0001");
}

// What to do with the keyed "plan" block when the first plan event of a new
// turn arrives. "splice" re-uses the block painted in an earlier turn (which
// sticky then floats down to the tail of the current turn); "fresh" starts a
// new one below, leaving the old block frozen where it was.
export function _planBlockAction(args: {
  stale: boolean;
  hasKey: boolean;
  prevFingerprint: string | null;
  fingerprint: string;
}): "splice" | "fresh" {
  const { stale, hasKey, prevFingerprint, fingerprint } = args;
  if (!stale) {
    return "splice";
  }
  if (!hasKey || prevFingerprint !== fingerprint) {
    return "fresh";
  }
  return "splice";
}

let crashLoggingInstalled = false;
// Installed before any TUI work so a crash in the pre-screen window —
// the picker, the new-session agent prompt, the daemon handshake — lands
// in tui.log. Screen's emergency handlers only cover the in-session
// phase, and the bare stderr stack we'd otherwise print there gets wiped
// by the alt-screen reset on the way out, so without this a pre-screen
// crash leaves no trace anywhere. Registered first, so it wins over
// Screen's later uncaughtException listener.
function installCrashLogging(): void {
  if (crashLoggingInstalled) {
    return;
  }
  crashLoggingInstalled = true;
  const stackOf = (reason: unknown): string =>
    reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
  process.on("uncaughtException", (err) => {
    writeDebugLine({ src: "uncaughtException", stack: stackOf(err) });
    emergencyTerminalReset();
    process.stderr.write(`\nuncaught: ${stackOf(err)}\n`);
    process.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    writeDebugLine({ src: "unhandledRejection", stack: stackOf(reason) });
    emergencyTerminalReset();
    process.stderr.write(`\nunhandled rejection: ${stackOf(reason)}\n`);
    process.exit(1);
  });
  process.on("exit", (code) => {
    if (code !== 0) {
      writeDebugLine({ src: "process-exit", code });
    }
  });
  // Diagnostic: with HYDRA_HEAP_SNAPSHOT=1 set, `kill -USR2 <pid>`
  // writes a V8 heap snapshot to /tmp/hydra-heap-<pid>-<ts>.heapsnapshot.
  // Gated behind an env var because writeHeapSnapshot is synchronous
  // and blocks the event loop for hundreds of ms on a 40MB heap — a
  // stray SIGUSR2 would visibly freeze the TUI. Windows has no
  // SIGUSR2 so gate on platform too.
  if (process.platform !== "win32" && process.env.HYDRA_HEAP_SNAPSHOT === "1") {
    process.on("SIGUSR2", () => {
      try {
        const target = `/tmp/hydra-heap-${process.pid}-${Date.now()}.heapsnapshot`;
        const written = writeHeapSnapshot(target);
        const mem = process.memoryUsage();
        writeDebugLine({
          src: "heap-snapshot",
          path: written,
          rss: mem.rss,
          heapUsed: mem.heapUsed,
          heapTotal: mem.heapTotal,
          external: mem.external,
        });
        process.stderr.write(`\n[heap] ${written} rss=${mem.rss} heapUsed=${mem.heapUsed}\n`);
      } catch (err) {
        writeDebugLine({
          src: "heap-snapshot-failed",
          err: err instanceof Error ? err.message : String(err),
        });
      }
    });
  }
}

/**
 * Launcher mode's hand-off: give a picker result to the terminal host
 * instead of becoming it. Returns a line to show the user.
 *
 * Shared by both places the picker resolves — the startup path
 * (resolveSession) and the mid-session ^p path (switchSession) — because
 * "what Enter means in launcher mode" must not be able to differ between a
 * pane that has a session and a pane that doesn't. That difference is
 * exactly the inconsistency the mode was introduced to remove.
 *
 * Attachments are dropped for a new session, and said so rather than
 * silently: they're in-memory image bytes with no argv to ride on. Same
 * limitation, and same wording, as the picker's own ^t.
 */
async function dispatchToTerminalHost(
  choice: Extract<PickerResult, { kind: "attach" } | { kind: "new" }>,
  sessions: readonly DiscoveredSession[],
  fallbackCwd: string | undefined,
): Promise<string> {
  if (choice.kind === "new") {
    const dropped = choice.attachments?.length ?? 0;
    const result = await openInNewTab({
      kind: "new",
      cwd: choice.cwd ?? fallbackCwd,
      agentId: choice.agentId,
      model: choice.model,
      prompt: choice.prompt,
    });
    if (!result.ok) {
      return `could not open a tab: ${result.error ?? "unknown error"}`;
    }
    return dropped > 0
      ? `new session opened in a new tab — ${dropped} attachment${dropped === 1 ? "" : "s"} could not come along`
      : "new session opened in a new tab";
  }
  const source = sessions.find((s) => s.sessionId === choice.sessionId);
  const label = source?.title?.trim() || choice.sessionId;
  const result = await revealOrOpen({
    kind: "attach",
    sessionId: choice.sessionId,
    title: source?.title,
    // source.cwd names a directory on another machine for a federated
    // session OR a dormant import (foreignCwdOwner) — handing it to the
    // terminal-host backend as the new pane's spawn cwd would land that
    // pane's shell in a same-named-but-unrelated local directory on a
    // shared-username setup. Omit it and let the backend fall back to
    // its own default (its usual "no cwd given" behavior); the hydra
    // process the pane launches still reattaches to the real session on
    // its own.
    cwd: foreignCwdOwner(source) !== undefined ? undefined : (source?.cwd ?? fallbackCwd),
    jumpToRecordedAt: choice.jumpToRecordedAt,
  });
  switch (result.outcome) {
    case "revealed":
      // The pane was already open and nothing about it restarted, so a
      // requested jump never had anywhere to apply — say so rather than
      // implying the match is on screen.
      return choice.jumpToRecordedAt !== undefined
        ? `jumped to ${label} (already open — couldn't jump to the match there)`
        : `jumped to ${label}`;
    case "opened":
      return `opened ${label} in a new tab`;
    default:
      return `could not show ${label}: ${result.error ?? "unknown error"}`;
  }
}

// What each session left behind when it was switched away from (draft, /btw
// fork, expand choices, scroll position). Parked forks are live daemon
// sessions, so whatever drops a record must kill its fork.
const parkedSessions = new ParkedSessions();

function killParkedForks(target: RemoteTarget, parked: Iterable<ParkedSession>): void {
  for (const { btw } of parked) {
    if (btw !== undefined) {
      void killSession(target, btw.forkId).catch(() => undefined);
    }
  }
}

// Not per session: the latest value is the right one for a clock or the like.
let lastScriptOutputs: ReadonlyMap<string, string> = new Map();

export async function runTuiApp(opts: TuiOptions): Promise<void> {
  installCrashLogging();
  // Tabs this process opens inherit the mode, so an index-shaped workspace
  // stays index-shaped however deep the tab tree goes.
  setLauncherMode(
    opts.terminalHostLauncher === true,
    opts.terminalHostLauncherOptOut === true,
  );
  // undici (Node's global fetch) records a PerformanceResourceTiming
  // entry for every HTTP request and retains them in the global
  // performance buffer forever. In a long-lived TUI that polls the
  // daemon on every session cycle, that buffer grows unboundedly. Zero
  // the buffer here — we don't consume resource timing anyway.
  performance.setResourceTimingBufferSize(0);
  const config = await loadConfig();
  // Opt in to terminal-host reporting for the real TUI only. The taps live
  // in Screen, so without this gate anything constructing a Screen —
  // notably the test suite — would report to the developer's own pane.
  // Paired with releaseTerminalHost() in the finally below. Needs config
  // loaded first: opts.terminalHostOverride (from --terminal-host /
  // HYDRA_ACP_TERMINAL_HOST) beats tui.terminalHost, which is the "auto"
  // default initTerminalHost already knows how to handle.
  initTerminalHost(
    process.env,
    opts.terminalHostOverride ?? config.tui.terminalHost,
  );
  // Local daemon target unless the caller pre-resolved a remote one.
  // `hydra session attach hydra://...` does the resolution up front so
  // the password prompt happens before we touch the terminal; the
  // local TUI invocation falls through to resolveLocalTarget here.
  const target = opts.target ?? (await resolveLocalTarget(config));
  setLogMaxBytes(config.tui.logMaxBytes);
  setKeyTrace(config.tui.keyTrace === true);
  // Only autostart the daemon when it's on this machine. Remote
  // targets get a connection error from the WS layer if the daemon
  // isn't up, which is the right behavior (we can't reach across the
  // network to spawn anything).
  if (target.isLocal && !opts.target) {
    await ensureDaemonReachable(config, target);
  }
  // Canonicalize --agent up front: e.g. `hydra --agent codex` resolves
  // to `codex-acp` through the registry's exact-id → unique-prefix
  // ladder. Doing it here (before viewPrefs, picker, session/new) means
  // the canonical id flows through every downstream lookup — most
  // importantly `config.sessionDefaults[<canonical>]?.model` for the
  // picker's top-right "agent•model" stamp, and the daemon's own session/new
  // canonicalization, which now sees the same id we display. Silent
  // no-op when the daemon is unreachable or the id doesn't resolve —
  // the daemon will error on session/new with the real message.
  if (opts.agentId) {
    try {
      const agents = await listAgents(target);
      const canonical = canonicalAgentId(opts.agentId, agents.map((a) => a.id));
      if (canonical !== undefined && canonical !== opts.agentId) {
        if (opts.explicitAgentId === opts.agentId) {
          opts.explicitAgentId = canonical;
        }
        opts.agentId = canonical;
      }
    } catch {
      // Daemon unreachable — leave opts.agentId as-is.
    }
  }
  const term = termkit.terminal;
  // Before anything grabs the keyboard. Two reasons, and the first applies even if
  // nobody wants the answers: terminal-kit does not recognise either sequence, so
  // an unfiltered reply is typed into the composer as literal text.
  //
  // Handlers are dispatched through module-scope hooks because this has to be
  // installed here — grabInput captures onStdin by reference — while the code that
  // reacts (repaint, re-theme) lives in the session closure built further down.
  installReplyFilter(term, {
    onBackground: (color) => backgroundReplyHook?.(color),
    onScheme: (scheme) => schemeChangeHook?.(scheme),
  });
  // Inline spans and syntax colours are baked into text at parse time, where no
  // terminal is in scope. Tell the theme what this one can do so those match
  // what paint-time resolution emits — otherwise text after an inline span
  // renders in a quantised approximation of the row's colour.
  setInlineDepth(depthForTerminal(term));
  // terminal-kit hands back Infinity for width/height when stdout isn't a
  // detectable TTY; left unclamped that overflows the render math into a
  // `RangeError: Invalid string length`. Clamp once, at the source.
  guardTerminalDimensions(term);

  // Filled in by runSession as soon as a session is attached/created.
  // Used to print a "Coninue: …" hint on the way out so the user
  // doesn't have to dig through `hydra-acp sessions list` to come back.
  const exitHint: { sessionId?: string; readonly?: boolean } = {};
  // TUI-process-wide view preferences. Each runSession() invocation reads
  // and mutates this container so that toggles (e.g. ^T thought
  // visibility) outlive the per-session re-attach loop that picker /
  // ^T cycle / forced reconnect drives. Seeded once from config; the
  // hotkey handler inside runSession mutates in place.
  const viewPrefs: ViewPrefs = {
    showThoughts: config.tui.showThoughts,
    toolsExpanded: false,
    planExpanded: false,
    showFileUpdates: config.tui.showFileUpdates,
    mouseEnabled: config.tui.mouse,
    inAppSelectionEnabled: resolveInAppSelection(config),
    defaultEnterAction: config.tui.defaultEnterAction,
    sidebarVisible: config.tui.sidebar.enabled,
    sidebarCollapsed: [],
    sessionRows: [],
  };
  // Picker filter toggles (cwd-only, host) are mutated in place by the
  // picker so re-opening via ^p restores the same filtered view the
  // user had set when they entered the session. Scope is per
  // TUI-process; nothing on disk.
  const pickerPrefs = createPickerPrefs(config.tui.defaultHost);
  // Enter the alternate screen here, BEFORE the picker can paint, so
  // every TUI surface — picker included — lives in the alt buffer. On
  // exit (CSI ? 1049 l) the host terminal restores its main buffer and
  // cursor exactly as they were when the user typed `hydra-acp` at the
  // shell. Without this, the picker's first paint went to the main
  // buffer and the picker's last frame was what remained on screen
  // after we left the TUI.
  let altScreenEngaged = false;
  const enterAltScreen = (): void => {
    if (altScreenEngaged) {
      return;
    }
    term.fullscreen(true);
    altScreenEngaged = true;
  };
  const leaveAltScreen = (): void => {
    if (!altScreenEngaged) {
      return;
    }
    // Restore every terminal mode the TUI enabled (mouse reporting,
    // bracketed paste, modifyOtherKeys, kitty keyboard stack, DECAWM
    // auto-wrap, cursor-key/keypad application mode, OSC 22 pointer
    // shape, OSC 9;4 progress). screen.stop() with keepFullscreen:true
    // (used by the picker round-trip AND by the final exit path since
    // runTuiApp owns alt-screen entry/exit) skips this reset. Without
    // it, ^D out of the TUI can leave the host shell with DECAWM off
    // or SGR mouse mode 1006 stuck on — which shows up as "zsh ^R
    // messes up the display, `reset` fixes it". Sequences are
    // idempotent, so calling this even if screen.stop already ran the
    // same reset (crash path, keepFullscreen:false) is harmless.
    emergencyTerminalReset();
    term.fullscreen(false);
    altScreenEngaged = false;
    // Land on a fresh line below the restored shell prompt so any
    // trailing stderr/stdout (update notice, resume hint) doesn't
    // collide with the user's original command line.
    process.stdout.write("\n");
  };
  enterAltScreen();
  // Ensure we leave the alt screen on any abnormal exit path so the
  // host shell isn't stuck in the alt buffer.
  const altScreenCleanup = (): void => {
    if (altScreenEngaged) {
      term.fullscreen(false);
      altScreenEngaged = false;
    }
  };
  process.once("exit", altScreenCleanup);
  // Runs inside the alt screen: with the cursor on the bottom row of the main
  // buffer, Windows Terminal shifts the whole screen up a row after this.
  // Ask the terminal about itself, before anything grabs the keyboard, since the
  // answers arrive as input. One round trip carries both questions: OSC 11 for the
  // background and OSC 4 for the sixteen ansi slots. Bounded by the probe's own
  // timeout and never fatal — a terminal that does not answer leaves both
  // undefined and the config/COLORFGBG chain takes over, which is what shipped
  // before.
  //
  // Not skipped when tui.themeBackground is set: that outranks the sensed
  // BACKGROUND, but says nothing about the palette, which the 4-bit quantiser
  // wants either way.
  const sensed = await senseTerminalColors();
  // What the terminal made of its own ansi slots, so quantising down to 4 bits
  // matches against real colours instead of xterm's defaults.
  setSensedPalette(sensed.palette);
  terminalForeground = sensed.foreground;
  // The background is resolved BEFORE the theme is loaded, because with no theme
  // configured it is what chooses one — see defaultThemeFor.
  const sensedBackground = sensed.background;
  // Problems from resolving the background are merged into the theme's below, so
  // both surface through the same path once the transcript exists.
  const backgroundProblems: string[] = [];
  themeBackground = resolveThemeBackground(
    config.tui.themeBackground,
    backgroundProblems,
    process.env,
    sensedBackground,
  );
  // Apply the colour theme before anything draws. Problems are collected rather
  // than thrown: a typo in a hand-edited theme should show up as a message in
  // the transcript, not stop the TUI from starting.
  //
  // With nothing configured the background picks the theme: catppuccin mocha on a
  // dark terminal, latte on a light one, and `terminal` when the background could
  // not be determined, since deferring to the user's own palette is the only safe
  // answer with nothing measured.
  const autoThemeName =
    config.tui.theme === undefined
      ? defaultThemeFor(themeBackground)
      : undefined;
  const loadedTheme = await loadTheme(
    autoThemeName ?? config.tui.theme,
    paths.themesDir(),
  );
  loadedTheme.problems.unshift(...backgroundProblems);
  // Same window, same reasoning: measured with a cursor position report before
  // the keyboard is grabbed, because the reply arrives as input. Skipped when the
  // user has stated a width explicitly, so nobody pays a round trip for an
  // answer that resolveAmbiguousWide would outrank anyway.
  if (config.tui.ambiguousWidth === "auto") {
    const probe = await probeAmbiguousWidth();
    probedAmbiguousWide = probe?.wide;
    writeDebugLine({
      src: "width-probe",
      answered: probe !== undefined,
      wide: probe?.wide,
      widths: probe?.widths,
    });
  }
  setTheme(loadedTheme.palette, {
    ...loadedTheme.overrides,
    background: themeBackground,
    foreground: sensed.foreground,
  });
  // Resolved up front so the ^O picker can cycle synchronously.
  themeChoices = await listThemes(paths.themesDir());
  activeThemeName = loadedTheme.name;
  // Stashed rather than reported here: the transcript does not exist yet, and
  // stderr would be wiped by the alt-screen switch.
  pendingThemeProblems = loadedTheme.problems;
  // A separate list from the problems above because it is not an error: the theme
  // loaded fine, it is just the wrong half of a pair for this terminal. Delivered
  // to the banner rather than the transcript — see where this is drained.
  pendingThemeNotices = [];
  // The auto-selected theme is NOT announced. It was, for about ten minutes: the
  // argument was that a default varying with the terminal changes your colours
  // between machines with no visible cause. But the ^O picker already shows which
  // theme is live, so the line was permanent chrome answering a question asked
  // once. What is left here is only the case where something is actually wrong.
  const mismatch = themeBackgroundMismatch(
    loadedTheme.palette,
    loadedTheme.name,
    themeBackground,
  );
  if (mismatch !== undefined) {
    pendingThemeNotices.push(mismatch);
  }
  // Mint one "script"-kind daemon token per distinct composer-bar script
  // command, all grouped under one process-lifetime sessionLabel so a
  // single revoke call in the finally below cleans them all up. Computed
  // once here (not inside runSession, which the picker/reconnect loop
  // below can call more than once) because config.tui.composer/sessionbar
  // don't change across that loop, and re-minting on every reconnect would
  // just leak tokens under distinct labels.
  const scriptSessionLabel = `script:${nanoid()}`;
  const scriptCommandsForTokens = collectScriptCommands(
    expandBarConfig({
      composer: config.tui.composer,
      sessionbar: config.tui.sessionbar,
    }),
    config.tui.scriptRefreshMs,
  );
  // Sidebar process gadgets share the same token batch as composer
  // scripts — one sessionLabel, one mint call, one revoke call, covering
  // both surfaces. A command configured on both sides collapses to one
  // token either way, matching collectScriptCommands' own dedup rule.
  for (const [command, refreshMs] of collectSidebarGadgetCommands(
    expandSidebarGadgets(config.tui.sidebar.gadgets),
    config.tui.scriptRefreshMs,
  )) {
    const existing = scriptCommandsForTokens.get(command);
    scriptCommandsForTokens.set(
      command,
      existing === undefined ? refreshMs : Math.min(existing, refreshMs),
    );
  }
  const scriptTokens =
    scriptCommandsForTokens.size > 0
      ? await mintScriptTokens(
          target,
          scriptSessionLabel,
          scriptCommandsForTokens,
        )
      : new Map<string, string>();
  let nextOpts: TuiOptions | null = opts;
  try {
    while (nextOpts !== null) {
      nextOpts = await runSession(
        term,
        config,
        target,
        nextOpts,
        exitHint,
        viewPrefs,
        pickerPrefs,
        scriptTokens,
      );
    }
  } finally {
    killParkedForks(target, parkedSessions.drain());
    // Clear the tmux pane option + OSC so consumers that treat the
    // value as "hydra is running now" (tmux-hardcopy.sh) stop firing
    // the transcript path after the TUI exits. The per-TTY sticky
    // file is intentionally NOT touched — that's the pointer `hydra
    // --reattach` reads to prefer the last session on this terminal.
    clearActiveHydraSession();
    // Withdraw the agent report for this pane. Unlike the tmux
    // pane option this is load-bearing: a hydra pane has no screen-scrape
    // fallback in any host we know of, so a state left behind would never be
    // corrected.
    await releaseTerminalHost();
    // Stop advertising the last session's directory over OSC 7 — the pane
    // is going back to a shell that lives in this process's real cwd.
    restoreReportedCwd();
    leaveAltScreen();
    process.off("exit", altScreenCleanup);
    if (scriptTokens.size > 0) {
      await revokeScriptTokens(target, scriptSessionLabel);
    }
  }
  // Re-surface the update notice on the way out so users who missed
  // the 30-second banner inside the TUI still see it. cli.ts suppresses
  // its own end-of-process notice for the TUI path (it owned the
  // alternate screen until just now), so this is the only post-exit
  // chance. getPendingUpdate() caches in-process — this just reads
  // whatever the in-session banner check already populated.
  const pendingUpdate = await getPendingUpdate();
  if (pendingUpdate) {
    process.stderr.write(`↑ ${formatUpdateNoticeLine(pendingUpdate)}\n`);
  }
  // Warn (post-TUI, in the host shell) when the running daemon is
  // stale: either older/newer than this CLI, or booted from a config
  // that has since been edited on disk. Both states are silently
  // wrong-looking from inside a session, so surface them as the user
  // returns to the shell. TTY-only — piped output shouldn't see this.
  if (process.stdout.isTTY) {
    const health = await fetchDaemonHealth(config);
    if (health?.version !== undefined) {
      const versionMismatch = health.version !== HYDRA_VERSION;
      const localDigest = computeConfigDigest(config);
      const configMismatch =
        health.configDigest !== undefined &&
        health.configDigest !== localDigest;
      if (versionMismatch || configMismatch) {
        const reason = versionMismatch
          ? `daemon ${health.version} ≠ cli ${HYDRA_VERSION}`
          : "config changed since daemon started";
        // Runs before the TUI (and its terminal-kit instance) exists, so this
        // takes the string-returning path rather than paint(), with the depth
        // sniffed from stderr — which is often redirected. Note the close
        // sequence changed from a full reset to a targeted colour reset when
        // this moved onto the theme; visually identical for a one-line write.
        process.stderr.write(
          styled(
            "cli-warn",
            `! ${reason} — run \`${invokedBinName()} daemon restart\` to apply.`,
            depthForStream(process.stderr),
          ) + "\n",
        );
      }
    }
  }
  // Resume hint is only useful for humans — piped output (e.g. into
  // an editor's "run command" pane) treats this as noise. Skip when
  // stdout isn't a TTY.
  if (exitHint.sessionId && process.stdout.isTTY) {
    const short = stripHydraSessionPrefix(exitHint.sessionId);
    const flags = exitHint.readonly ? " --readonly" : "";
    process.stdout.write(
      `Continue: ${invokedBinName()} --session ${short}${flags}\n`,
    );
  }
}

// Pure tools-block renderer. All turn-scoped inputs are passed in so it
// serves both the live block (current toolStates/order) and a click-driven
// re-render of a frozen snapshot. `expanded` decides whether the rolling
// collapse cap applies; `endedAt` null means the block is still live.
// `perToolExpanded` controls per-tool inline expansion — when a tool's
// id is present, its detail body (detail, errorText, resultText) renders
// inline below the summary row. Exported for unit testing without wiring
// through runSession's closure scope.
// Physical rows a collapsed tool row may occupy before it gets clipped
// with an "…". Two rather than one so a moderately long command still
// reads, while a 600-char one-liner stays bounded.
export const TOOL_ROW_MAX_WRAP_ROWS = 2;

export function _buildToolsLines(args: {
  order: string[];
  states: Map<string, ToolLineState>;
  startedAt: number;
  endedAt: number | null;
  stopReason: string | null;
  expanded: boolean;
  perToolExpanded?: Set<string>;
  collapsedLimit?: number;
}): { lines: FormattedLine[]; rowOwners: (string | null)[] } {
  const { order: rawOrder, states, startedAt, endedAt, stopReason: stop, perToolExpanded, collapsedLimit = 20 } = args;
  // Guardian review (codex-acp) fires once per guarded action as its own
  // paired tool call, so left in this would double the "N tools" count and
  // interleave a review row after every real one. See core/tool-noise.ts.
  const order = rawOrder.filter(
    (id) => !isGuardianReviewToolCall(id, states.get(id)?.latestTitle),
  );
  const total = order.length;
  // limit <= 0 disables the cap — render every row regardless of
  // expanded so the ^O toggle is a no-op in unlimited mode.
  const capped = collapsedLimit > 0;
  // Collapsed view: show the most recent `collapsedLimit` rows, plus any
  // earlier rows whose tool call is still running (non-terminal) so the
  // user never loses sight of in-flight work just because newer tools
  // have piled on top of it.
  let visibleIds: string[];
  if (!capped || args.expanded) {
    visibleIds = order;
  } else {
    const tailStart = Math.max(0, total - collapsedLimit);
    const recent = order.slice(tailStart);
    const earlierRunning: string[] = [];
    for (let i = 0; i < tailStart; i++) {
      const id = order[i];
      if (id === undefined) continue;
      const st = states.get(id);
      if (st && !isTerminalToolStatus(st.status)) {
        earlierRunning.push(id);
      }
    }
    visibleIds = [...earlierRunning, ...recent];
  }
  const hidden = total - visibleIds.length;
  const inProgress = endedAt === null;
  const end = endedAt ?? Date.now();
  const elapsed = end - startedAt;
  // Any frozen non-success stopReason gets the loud "stopped (<reason>)"
  // treatment so cancel/refusal/max_tokens etc. aren't visually identical
  // to a normal end_turn finish. Amended is the exception: a deliberate
  // user replacement, not a failure — rendered dim with a softer label.
  const stoppedReason =
    !inProgress && stop !== null && stop !== "end_turn" ? stop : null;
  const isAmended = stoppedReason === "amended";
  const stoppedLabel = isAmended
    ? `amended · ${formatElapsed(elapsed)}`
    : `stopped (${stoppedReason}) · ${formatElapsed(elapsed)}`;
  // Wall-clock stamp appended once the block freezes, so scanning back
  // through scrollback (or a replayed transcript) shows when a turn
  // actually finished, not just how long it took.
  const finishedSuffix = inProgress ? "" : ` · ${formatWallClock(end)}`;
  let summary: string;
  if (total === 0) {
    // Pre-tool state — the block exists purely as a "still working"
    // indicator while the agent is thinking, then freezes as "thought · Xs"
    // at turn end so the user has a visible trace of the reasoning time.
    if (stoppedReason !== null) {
      summary = stoppedLabel + finishedSuffix;
    } else {
      summary = inProgress
        ? `thinking · ${formatElapsed(elapsed)}`
        : `thought · ${formatElapsed(elapsed)}${finishedSuffix}`;
    }
  } else {
    const noun = total === 1 ? "tool" : "tools";
    const timing =
      stoppedReason !== null
        ? stoppedLabel
        : inProgress
          ? formatElapsed(elapsed)
          : `took ${formatElapsed(elapsed)}`;
    const parts: string[] = [`${total} ${noun}`, timing];
    // While live, a bare trailing timestamp would be ambiguous next to a
    // running counter (start time? last update? now?) the way the frozen
    // finish stamp isn't, so this one carries an explicit label.
    if (inProgress) {
      parts.push(`started ${formatWallClock(startedAt)}`);
    }
    // Surface the hidden count while the block is live and capped so the
    // user knows there's more behind the collapse. Expand/collapse now
    // lives in the ^O options dialog, so we don't advertise a hotkey
    // here (it would be misleading — ^O opens the dialog, not a toggle).
    if (inProgress && capped && hidden > 0) {
      parts.push(`${hidden} hidden`);
    }
    summary = parts.join(" · ") + finishedSuffix;
  }
  // While the turn is live the square is yellow, matching the busy banner and
  // active plan; the label stays muted so only the marker signals activity.
  // Once frozen the square dims with the label, so completed turns stop
  // pulling the eye. A non-success stopReason overrides both and goes
  // bold-red so a cancelled / refused / truncated turn is easy to spot.
  // Amended is the exception: stays quiet since it's a user action.
  const pureThinking = total === 0 && inProgress;
  // Nothing to say yet. The composer rule two rows below already reads
  // "Thinking 1m 2s", so painting "▪ thinking · 1m 2s" here stacked the
  // same word against itself.
  //
  // A blank row rather than no rows, because upsertLines no-ops on an
  // empty array: without a line to own, the key never enters the
  // scrollback index and the block loses its anchor under the prompt,
  // reappearing at the end of the turn below whatever prose came first.
  // One empty row holds the slot, and the real header (tools, or the
  // frozen "thought · Xs") splices into it in place.
  //
  // Applies only while live and empty. A finished or stopped turn falls
  // through and renders its header as before, since inProgress is false.
  if (pureThinking) {
    return { lines: [{ body: "" }], rowOwners: [null] };
  }
  const stoppedHeaderStyle: "tool-status-fail" | "tool-status-cancelled" =
    isAmended ? "tool-status-cancelled" : "tool-status-fail";
  const frozenBodyStyle:
    | "tool-status-fail"
    | "tool-status-cancelled"
    | "status-idle" =
    stoppedReason !== null ? stoppedHeaderStyle : "status-idle";
  const lines: FormattedLine[] = [
    {
      prefix: "▪ ",
      prefixStyle:
        inProgress && stoppedReason === null
          ? "tool-status-running"
          : frozenBodyStyle,
      body: summary,
      bodyStyle: frozenBodyStyle,
    },
  ];
  // rowOwners[0] is always null (header line); subsequent entries map to
  // the toolCallId of the tool that produced them.
  const rowOwners: (string | null)[] = [null];
  for (const id of visibleIds) {
    const state = states.get(id);
    if (state) {
      const toolLines = formatToolLine(state, end);
      const toolExpanded = perToolExpanded?.has(id) ?? false;
      for (const l of toolLines) {
        l.hoverSubKey = id;
        // Collapsed rows are capped so one agent that titles its tool
        // calls with the entire bash command can't push everything else
        // off screen. Click the row (or expand it) to read the rest.
        if (!toolExpanded) {
          l.maxWrapRows = TOOL_ROW_MAX_WRAP_ROWS;
        }
      }
      lines.push(...toolLines);
      // Every line emitted for this tool is owned by that tool's id.
      rowOwners.push(...toolLines.map(() => id));
      // When the tool is expanded and not an edit/write tool, render its
      // detail body inline below the summary row.
      if (toolExpanded) {
        const bodyLines = renderToolDetail(state);
        for (const l of bodyLines) l.hoverSubKey = id;
        lines.push(...bodyLines);
        rowOwners.push(...bodyLines.map(() => id));
      }
    }
  }
  return { lines, rowOwners };
}

async function runSession(
  term: termkit.Terminal,
  config: HydraConfig,
  target: RemoteTarget,
  opts: TuiOptions,
  exitHint: { sessionId?: string; readonly?: boolean },
  viewPrefs: ViewPrefs,
  pickerPrefs: PickerPrefs,
  // Per-command scoped daemon tokens for composer-bar script slots, minted
  // once for the whole TUI process by the caller — see runTuiApp.
  scriptTokens: ReadonlyMap<string, string>,
): Promise<TuiOptions | null> {
  // LAUNCHER MODE, startup path: this pane has no session of its own, so
  // it stays on the picker forever and every pick goes to the host.
  //
  // Intercepted AFTER resolveSession rather than inside it, which is what
  // keeps the mode from changing what a pick means. resolveSession runs
  // the fork flow, the imported-first-launch dialog and the dead-cwd
  // repair before it settles on a context; short-circuiting inside the
  // picker loop would skip all of them, and the tab we then opened would
  // attach with --session and fail — those repairs only run on the picker
  // path, so nothing downstream would catch it. Here they have already
  // happened, and we simply redirect the last step.
  //
  // GATED ON THIS PANE HAVING NO SESSION OF ITS OWN, and that gate is
  // load-bearing rather than tidy. resolveSession short-circuits on
  // --session / --reattach / --new without ever showing a picker, so in
  // launcher mode the loop below would dispatch that same session, open a
  // tab for it, come back, and dispatch it again — unbounded tab spawning,
  // the failure mode term-host/open.ts already documents at the cost of ~97
  // tabs. The conditions here mirror resolveSession's own short-circuits.
  //
  // It is also the right semantics independently: a launcher-mode pane
  // WITH a session is an ordinary session tab, and the mode should only
  // change what ^p does there (see switchSession).
  if (
    opts.terminalHostLauncher &&
    opts.sessionId === undefined &&
    opts.forceNew !== true &&
    opts.resume !== true
  ) {
    while (true) {
      const picked = await resolveSession(
        term,
        config,
        target,
        opts,
        pickerPrefs,
        viewPrefs,
      );
      if (!picked) {
        term.grabInput(false);
        return null;
      }
      picked.installStatus?.finalize();
      const notice = await dispatchToTerminalHost(
        picked.sessionId === "__new__"
          ? {
              kind: "new",
              ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
              ...(picked.agentId ? { agentId: picked.agentId } : {}),
              ...(opts.model !== undefined ? { model: opts.model } : {}),
              ...(opts.initialPrompt !== undefined
                ? { prompt: opts.initialPrompt }
                : {}),
            }
          : { kind: "attach", sessionId: picked.sessionId },
        [],
        picked.cwd,
      );
      paint(term, "content", `${notice}\n`);
      // Keep the cursor where the user left it. Re-entering resolveSession
      // otherwise re-opens the picker on "New session", turning an
      // absent-minded second Enter into a created session.
      if (picked.sessionId !== "__new__") {
        opts.pickerSelect = picked.sessionId;
      }
      // A seeded prompt belongs to the tab that just took it; leaving it
      // set would re-fire it into every subsequent pick.
      delete opts.initialPrompt;
      delete opts.initialAttachments;
    }
  }
  const ctx = await resolveSession(term, config, target, opts, pickerPrefs, viewPrefs);
  if (!ctx) {
    // Picker was aborted (Ctrl+C / Esc). Belt-and-suspenders grab
    // release — the picker already does this on every exit path, but
    // a leaked grab here would keep the event loop alive past return.
    term.grabInput(false);
    writeDebugLine({ src: "grab", site: "runSession.picker-aborted", on: false });
    return null;
  }

  // Visible status while the daemon brings up (or attaches to) the
  // session. Resurrection of cold sessions and fresh-agent spawns can
  // take a couple of seconds; without this line the terminal looks
  // hung between the picker closing and screen.start() entering
  // fullscreen. The alternate-screen switch in screen.start() naturally
  // wipes whatever we printed here.
  //
  // The line is also rewritten in-place while a fresh agent's binary or
  // npm package is being downloaded (see hydra-acp/agents/install_progress
  // handler below) so the user gets bytes-and-percent feedback during
  // what would otherwise look like a multi-second hang.
  // Warm attach against a local daemon completes in tens of milliseconds,
  // so the banner would only flash as a stutter before the alt-screen
  // switch wipes it. Suppress in that case. Remote warm attach can still
  // take a real network beat, so keep the label there.
  const skipLaunchLabel =
    ctx.resolved?.status === "warm" && target.isLocal;
  const launchLabelBase =
    ctx.sessionId === "__new__"
      ? "Starting new session…"
      : ctx.isFreshFork
        ? "Forking session…"
        : ctx.resolved?.status === "warm"
          ? "Attaching to session…"
          : "Resuming session…";
  // Prefer a picker-provided sink when available (paints the launch /
  // install-progress line in the composer-adjacent status row of the
  // still-visible picker frame). Two channels feed it:
  //   - ctx.installStatus: the initial-picker path via resolveSession.
  //   - opts.installStatus: the ^p / switchSession hand-off path, which
  //     bypasses resolveSession by setting opts.sessionId. Consume and
  //     clear so a subsequent resume iteration doesn't reuse a stale
  //     already-finalized handle.
  const returnToSessionId = opts.returnToSessionId;
  delete opts.returnToSessionId;
  const optsInstallStatus = opts.installStatus;
  if (opts.installStatus) {
    delete opts.installStatus;
  }
  const installStatus =
    ctx.installStatus ??
    optsInstallStatus ??
    createInstallStatusLine(
      skipLaunchLabel ? "" : launchLabelBase,
      createStdoutInstallStatusSink(term),
    );
  if (!skipLaunchLabel) {
    installStatus.write(launchLabelBase);
  }

  // For local targets the URL embeds the daemon's plain-HTTP loopback
  // port — an ephemeral that changes across `daemon restart`. Pass a
  // resolver so each reconnect re-reads the pidfile and picks up the
  // current port. Remote targets stay with a fixed URL.
  const wsUrl: ResilientWsUrl = target.isLocal
    ? async (): Promise<string> => {
        const fresh = await resolveLocalTarget(await loadConfig());
        return fresh.wsUrl;
      }
    : target.wsUrl;
  // Mirrors wsUrl above: the token can be rotated out from under this
  // long-lived process (unlike a daemon-spawned extension, which always
  // gets a fresh per-process token on respawn), so re-read the current
  // one on every reconnect attempt rather than baking in whatever was
  // current at runSession entry.
  const subprotocols: ResilientWsSubprotocols = target.isLocal
    ? async (): Promise<string[]> => {
        const fresh = await resolveLocalTarget(await loadConfig());
        return ["acp.v1", `hydra-acp-token.${fresh.token}`];
      }
    : ["acp.v1", `hydra-acp-token.${target.token}`];
  // Forward-declared so the resilient stream's onConnect/onDisconnect
  // hooks (which fire before the Screen is built on first connect) can
  // call into them safely. Real implementations are assigned later.
  let onReconnect:
    | ((opts?: {
        skipInitialize?: boolean;
        beforeReplay?: () => void;
      }) => Promise<void>)
    | null = null;
  let onDisconnectHook: ((err?: Error) => void) | null = null;
  // Assigned once the session-switch machinery exists; a rewind reported
  // before then has nothing on screen to rebuild yet.
  let reopenAfterRewind: () => Promise<void> = async () => undefined;
  const stream = new ResilientWsStream({
    url: wsUrl,
    subprotocols,
    onConnect: async (firstConnect) => {
      if (firstConnect) {
        // Initial handshake runs in the outer flow so its result can
        // populate resolvedSessionId/agentId/cwd before the Screen is
        // built. Nothing to do inside onConnect on first connect.
        return;
      }
      if (onReconnect) {
        await onReconnect();
      }
    },
    onDisconnect: (err) => {
      if (onDisconnectHook) {
        onDisconnectHook(err);
      }
    },
    log: (line) => writeDebugLine({ src: "resilient-ws", line }),
  });
  const conn = new JsonRpcConnection(stream);
  await stream.start();

  // Subscribe BEFORE issuing session/new or session/attach. The daemon
  // fires hydra-acp/agents/install_progress notifications during those
  // requests if it has to fetch a binary or npm package — registering
  // late would miss the first download_start tick. Stopped once the
  // session is fully attached (see installStatus.finalize() below).
  conn.onNotification(AGENT_INSTALL_PROGRESS_METHOD, (raw) => {
    const parsed = AgentInstallProgressParams.safeParse(raw);
    if (!parsed.success) {
      return;
    }
    installStatus.applyProgress(parsed.data);
  });

  // Buffer rendered events that arrive before the screen is wired up — most
  // importantly, the history replay during session/attach. Once
  // applyRenderEvent is bound we drain the buffer through it.
  let bufferedEvents: Array<{
    event: RenderEvent;
    rawUpdate?: unknown;
    recordedAt?: number;
    seq?: number;
  }> = [];
  let applyRenderEvent:
    | ((event: RenderEvent, rawUpdate?: unknown, recordedAt?: number, seq?: number) => void)
    | null = null;
  // Flips true the moment teardown starts. Notification/request handlers
  // check this and bail before touching the screen — otherwise updates
  // streaming in during a long turn keep painting after we've left the
  // alternate screen, scrambling the host shell on detach.
  let teardownStarted = false;
  // True while applyRenderEvent is processing a replay buffer (initial
  // attach drain or onReconnect after_message drain). The drift-reconcile
  // snap inside the turn-complete branch reads this — it must NOT fire
  // while replaying historical turn_completes, because there pendingTurns
  // above 0 represents the still-open turn at the head of history, not
  // local drift. See shouldDriftSnap in reconnect-state.ts.
  let replayDraining = false;
  const appendRender = (
    event: RenderEvent | null,
    rawUpdate?: unknown,
    recordedAt?: number,
    seq?: number,
  ): void => {
    if (!event) {
      return;
    }
    if (
      pendingSteers.length > 0 &&
      (event.kind === "agent-text" ||
        event.kind === "agent-thought" ||
        event.kind === "tool-call" ||
        event.kind === "turn-complete")
    ) {
      flushPendingSteers();
    }
    if (applyRenderEvent) {
      applyRenderEvent(event, rawUpdate, recordedAt, seq);
    } else {
      bufferedEvents.push({ event, rawUpdate, recordedAt, seq });
    }
  };

  // Steers the agent accepted but has not visibly acted on yet. They show
  // as queued chips and reach scrollback on the first agent activity after
  // them: an agent blocked in one long tool call cannot read a steer until
  // the call returns, and an immediate echo made that look like a reply.
  const pendingSteers: PendingEcho[] = [];
  const flushPendingSteers = (): void => {
    const flushing = pendingSteers.splice(0);
    for (const echo of flushing) {
      echo.flushed = true;
      appendRender({
        kind: "user-text",
        text: echo.displayText,
        attachments: echo.attachments,
      });
      currentTurnEcho = echo;
    }
    refreshQueueDisplay();
  };

  // Last worker task id observed when opening an agent/thought/tool block.
  // Used to emit a single "── Tn ──" header line whenever the active
  // worker changes (or transitions to/from undefined), so consecutive
  // blocks from the same worker don't repeat the label.
  let lastWorkerTaskId: string | undefined;

  const maybeEmitWorkerHeader = (workerTaskId: string | undefined): void => {
    if (workerTaskId === lastWorkerTaskId) {
      return;
    }
    lastWorkerTaskId = workerTaskId;
    if (workerTaskId === undefined) {
      return;
    }
    screen.appendLines([
      { prefix: "  ", body: `── T${workerTaskId} ──`, bodyStyle: "muted" },
    ]);
  };

  // The /btw side chat. An open pane means a follow-up continues the fork;
  // once it is closed the next prompt forks fresh. The generation counter
  // handles rapid double-/btw.
  let currentSidechain: SidechainEventEmitter | null = null;
  let btwSessionId: string | null = null;
  // Newest main-session seq the retained fork has been sent since forking.
  let btwSeenSeq: number | undefined;
  let btwBuffer: BtwOverlayBuffer | null = null;
  let btwStartGen = 0;
  let stashBtw: () => void = () => undefined;

  // Count of prompts currently in flight on the daemon — across ALL
  // clients, not just ours. Incremented when we observe a peer's
  // prompt_received (the daemon excludes us from our own broadcasts, so
  // a user-text notification arriving here is always a peer) or when we
  // start one of our own (in runPrompt). Decremented on every
  // turn_complete (peer's, observed here; ours, in runPrompt's finally).
  // Hydra serializes session/prompt requests on the wire so we don't
  // gate sending on this — it's purely for the banner busy state.
  let pendingTurns = 0;
  // True while the attach-time compaction prompt is showing. Dismisses
  // on y (triggers compact) or n (dismiss for this attach).
  let compactionPromptActive = false;
  // Set when the user has ^C-cancelled the in-flight turn but it hasn't
  // settled yet. While true the banner shows "cancelling" and the OS
  // progress pulse (OSC 9;4) stays off — session/cancel is fire-and-forget,
  // so without this the pulse would keep going until the agent acks (or
  // forever, if it never does). Cleared by adjustPendingTurns on settle or
  // when a new turn proves the session is genuinely busy again.
  let cancelling = false;
  // messageId of the prompt currently being processed by the agent
  // (whether ours or a peer's). Tracked from prompt_received and
  // cleared on turn_complete. Used as the targetMessageId for
  // hydra-acp/prompt/amend when the user presses Shift+Enter.
  let currentHeadMessageId: string | undefined;
  // Wall-clock moment the session became busy (pendingTurns went 0 → >0).
  // Drives the banner's elapsed counter so the user sees "● running 30s"
  // for peer-triggered turns too, not just our own.
  let sessionBusySince: number | null = null;
  // Wall clock of the moment the session last went quiet, i.e. the last
  // transition to zero pending turns. Feeds the sidebar's idle counter;
  // null until the first turn completes (a freshly attached session shows
  // "ready", not "idle 0s"). Seeded from the row a switch already holds, so
  // the first paint has the idle clock instead of "ready" until a request
  // made after the replay comes back.
  let lastTurnEndedAt: number | null = ctx.resolved?.lastTurnEndedAt ?? null;
  // False until the attach handshake has finished replaying history. The
  // turn transitions that replay drives are HISTORICAL — the turn they
  // report ended whenever it ended, not now — so they must not stamp
  // lastTurnEndedAt, or the idle counter restarts from zero every time you
  // open a session. The real baseline is seeded after attach from the
  // daemon's updatedAt (the history file's mtime).
  let attachSettled = false;
  setReportReplaying(true);
  // Whether the replay contained a completed turn at all. A session that
  // has never been prompted has no last-turn time to seed, and should keep
  // reading "ready" rather than counting idle from its creation.
  let replayedTurnEndSeen = false;
  let sessionElapsedTimer: NodeJS.Timeout | null = null;
  // True between an unsolicited turn_started and its turn_ended. Guards the
  // pendingTurns increment so a missing turn_ended (daemon restart mid-turn)
  // can't leave the banner stuck busy, and a duplicate turn_started can't
  // double-count.
  let unsolicitedTurnOpen = false;
  // Epoch ms the oldest still-armed background task was armed, or null.
  // Pushed by hydra-acp/session/armed_tasks_updated and seeded from the
  // attach snapshot; drives the composer's "Waiting Xs" and the sidebar's
  // running branch.
  let armedSince: number | null = null;
  // Timer that periodically polls the daemon for the current session's
  // forkSynthesisState so the banner indicator stays in sync while
  // attached. Stopped when synthesis completes, fails, or on teardown.
  let synthesisPollTimer: NodeJS.Timeout | null = null;
  let coldWatchTimer: NodeJS.Timeout | null = null;
  // Ticks the `script` slot-entry poller (see bar/scripts.ts). Only
  // created when the resolved bar config actually has a script entry —
  // shelling out on a timer for a feature nobody configured is exactly
  // the cost the git-poll relevance predicate exists to avoid.
  let scriptTicker: NodeJS.Timeout | null = null;
  // Same idea, for sidebar process gadgets (see sidebar/process-gadget.ts)
  // — a separate ticker/runner because it preserves multi-line output
  // instead of squashing to one line.
  let sidebarProcessTicker: NodeJS.Timeout | null = null;
  // Wall-clock moment of the most recent session/update we received from
  // the daemon. The 1Hz timer reads this to detect a stalled upstream
  // (silence past STALL_THRESHOLD_MS while busy) and flip the banner red.
  let lastUpdateAt: number | null = null;
  // One stall notice per stall episode. Cleared as soon as output resumes, so
  // a turn that stalls twice says so twice, while the threshold itself caps
  // the rate at one notice per STALL_THRESHOLD_MS.
  let stallNoticeShown = false;
  // Single 1Hz tick used by the busy banner: emits elapsedMs and a
  // stalled flag derived from the gap since the last session/update.
  // Used from the pendingTurns 0 → >0 transition and from the two
  // reattach/reconcile paths that adopt an in-flight turn after the
  // screen comes up. Returns the interval handle so the caller can
  // stash it in sessionElapsedTimer and clearInterval on teardown.
  const startSessionElapsedTimer = (): NodeJS.Timeout => {
    return setInterval(() => {
      if (screenRef === null) {
        return;
      }
      if (sessionBusySince === null) {
        // Not mid-turn, but a background task is still running: nudge the
        // banner so the "Waiting Xs" clock advances. The elapsed field
        // derives that from armedSince itself, and paintRow no-ops when
        // the rendered text hasn't changed, so an empty set is enough.
        if (armedSince !== null) {
          screenRef.setBanner({});
        }
        return;
      }
      const idleMs =
        lastUpdateAt === null ? 0 : Date.now() - lastUpdateAt;
      if (idleMs < STALL_THRESHOLD_MS) {
        stallNoticeShown = false;
      }
      // "Stalled" means nothing is running, not merely that nothing has been
      // said. A long build and an armed background task are both silent by
      // nature: across recent sessions, 43 of the 51 multi-minute mid-turn
      // silences had a tool still open and every one of them resumed and
      // finished. Painting those red trains the word to be ignored. With both
      // excluded it matches the shape that actually wedges, where the agent
      // has finished, nothing is live, and the turn terminal never arrives.
      const nothingRunning = armedSince === null && !anyToolRunning();
      const stalled = nothingRunning && idleMs >= STALL_THRESHOLD_MS;
      screenRef.setBanner({
        elapsedMs: Date.now() - sessionBusySince,
        stalled,
      });
      // Say it once per turn, in the transcript rather than the bar: the bar
      // is width-budgeted and a persistent hint is chrome. Deliberately no
      // mention of the force-stop escalation, which announces itself if the
      // cancel goes unacknowledged.
      if (stalled && !stallNoticeShown) {
        stallNoticeShown = true;
        screenRef.appendLines([
          {
            prefix: "▲ ",
            prefixStyle: "tool-status-fail",
            body:
              `no output for ${Math.round(idleMs / 60_000)}m and nothing ` +
              `running. ^C to cancel`,
            bodyStyle: "tool-status-fail",
          },
        ]);
      }
      renderToolsBlock();
    }, 1_000);
  };
  // Latched per-turn: any tool_call_update arriving with
  // upstreamInterrupted=true sets this to true. Consumed at turn_complete
  // to override a misleadingly clean end_turn from the upstream agent —
  // opencode's retry loop reports the failed tool but still returns
  // stopReason=end_turn, which otherwise hides the failure entirely.
  let upstreamInterruptedSeen = false;
  // Centralized pending-turn arithmetic so banner state and elapsed
  // timer stay in sync regardless of whether the underlying turn was
  // ours or a peer's. Without this the banner would stay on "ready"
  // while a peer is mid-turn.
  //
  // `origin` names who caused the turn, for the terminal host's snapshot. It
  // is read on POSITIVE deltas only, and recorded even when a turn is already
  // running, so the value always describes the most recently STARTED turn.
  // Nothing here branches on it — the banner and every state derived from it
  // are identical for an agent-initiated turn and a typed one; it is passed
  // through for a host to act on. Omitting it on a positive delta means "a
  // turn we adopted rather than saw begin", which reports as unknown rather
  // than inheriting the previous turn's origin.
  //
  // Recorded BEFORE the banner moves below, on purpose: reportTurn only
  // stores the value (it is the one tap that doesn't flush), so the banner's
  // own flush carries the new state and its cause out together instead of
  // spending a frame on each. See reportTurn.
  const turnReplies = new TurnReplies();
  const adjustPendingTurns = (
    delta: number,
    origin?: TurnOrigin | null,
    originLabel?: string | null,
  ): void => {
    if (renderingOlder) {
      return;
    }
    const before = pendingTurns;
    if (delta < 0 && before === 0) {
      turnReplies.endedAtZero();
    }
    pendingTurns = Math.max(0, pendingTurns + delta);
    // Every other signal needed to debug a stuck banner is already in this
    // log; this counter's own history was the one thing that wasn't, which
    // made a leaked increment diagnosable only by reading the source and
    // guessing. An unbalanced +1 is invisible in the wire trace precisely
    // because the missing event is the one that never arrived.
    writeDebugLine({
      src: "pending-turns",
      delta,
      before,
      after: pendingTurns,
      origin: origin ?? null,
      label: originLabel ?? null,
    });
    if (delta > 0) {
      reportTurn({ origin: origin ?? null, label: originLabel });
    }
    // Banner updates reference `screen`, which is declared (as `const`)
    // later in this function. During the attach handshake the daemon
    // sends history notifications BEFORE control returns to the line
    // where `screen` is initialized, so direct access would throw a
    // ReferenceError (TDZ) and abort the onNotification handler before
    // appendRender(event) runs — silently dropping every user-text and
    // turn-complete from history. Skip banner state changes when
    // screen isn't ready yet; the eventual drain still renders the
    // events correctly.
    const screenReady = typeof screenRef !== "undefined" && screenRef !== null;
    if (before === 0 && pendingTurns > 0) {
      cancelling = false;
      sessionBusySince = Date.now();
      lastUpdateAt = Date.now();
      screenRef?.setSidebarSnapshot({ busySince: sessionBusySince });
      dispatcherRef?.setTurnRunning(true);
      if (screenReady) {
        screenRef!.setBanner({ status: "busy", elapsedMs: 0, stalled: false });
      }
      if (sessionElapsedTimer === null && screenReady) {
        // Tick once per second so the "thinking · Xs" indicator visibly
        // counts up — the browser's spinner gives the user constant
        // feedback that something is happening; a 5s tick made the TUI
        // feel frozen by comparison. The 1Hz screen-repaint throttle
        // coalesces paints, so this isn't expensive.
        sessionElapsedTimer = startSessionElapsedTimer();
      }
    } else if (before > 0 && pendingTurns === 0) {
      cancelling = false;
      // Every turn settled, so a pending or armed force-stop escalation is
      // now aimed at nothing. Disarm it, or a later turn's first ^C would
      // skip the soft cancel and restart the agent outright.
      if (remoteCancelAckTimer !== null) {
        clearTimeout(remoteCancelAckTimer);
        remoteCancelAckTimer = null;
      }
      forceStopArmed = false;
      sessionBusySince = null;
      if (attachSettled) {
        lastTurnEndedAt = Date.now();
        markReadIfSeen();
      } else {
        replayedTurnEndSeen = true;
      }
      screenRef?.setSidebarSnapshot({ busySince: null, lastTurnEndedAt });
      lastUpdateAt = null;
      dispatcherRef?.setTurnRunning(false);
      // Keep ticking when a background task is still armed: the banner
      // flips to "Waiting Xs" and that clock has to keep moving.
      if (sessionElapsedTimer !== null && armedSince === null) {
        clearInterval(sessionElapsedTimer);
        sessionElapsedTimer = null;
      }
      if (screenReady) {
        screenRef!.setBanner({
          status: "ready",
          elapsedMs: undefined,
          stalled: false,
        });
      }
    } else if (pendingTurns > 0 && cancelling) {
      // A turn started (or one of several remains) while we were
      // optimistically showing "cancelling" — the session is genuinely
      // busy, so restore the busy banner and progress pulse.
      cancelling = false;
      if (screenReady) {
        screenRef!.setBanner({ status: "busy", stalled: false });
      }
    }
    void delta;
  };
  // Late-bound references so adjustPendingTurns (which can run via
  // onNotification before `screen` and `dispatcher` are assigned) can
  // tell whether it's safe to touch them. dispatcherRef in particular
  // gates the turnRunning flag that drives ^C → cancel; without it,
  // a mid-turn reattach leaves ^C falling through to the exit path.
  let screenRef: Screen | null = null;
  let stopWatchingFocus: (() => void) | null = null;
  let dispatcherRef: InputDispatcher | null = null;
  // Late-bound for the same reason: `toolStates` is built much further down,
  // but the 1Hz stall check above needs to know whether a tool call is still
  // open. Returns false until then, which is the safe direction (a stall is
  // only ever reported when we positively know nothing is running).
  let anyToolRunning: () => boolean = () => false;
  // Last messageId we observed from a recordable session/update. Drives
  // onReconnect's `historyPolicy: "after_message"` request so the daemon
  // replays only the delta we missed. State-kind updates (model/mode/usage
  // snapshots) aren't persisted to history, so we deliberately skip them
  // here — tracking one would force after_message to fall back to "full".
  let lastSeenMessageId: string | undefined = undefined;
  // The same cursor, but exact: `_meta["hydra-acp"].seq` is unique per
  // recorded frame where messageId is shared by every chunk of a reply.
  // Sent as afterSeq and preferred by the daemon when present, so a
  // reconnect landing mid-reply resumes at the chunk we actually stopped
  // on instead of past the reply's last one — which used to drop the rest
  // of the message for good. Stays undefined against a daemon that
  // doesn't stamp seq, leaving the messageId path in charge.
  let lastSeenSeq: number | undefined = undefined;
  // Lowest seq rendered so far: where paging in older history resumes when
  // no turn on screen carries its own (see loadOlderHistory).
  let oldestSeenSeq: number | undefined = undefined;
  // True while older history renders into the staging buffer. Those turns
  // finished long ago, so they must not move the live turn accounting.
  let renderingOlder = false;
  // When non-null, session/update notifications get parked here instead of
  // running. Set by onReconnect before issuing session/attach with
  // after_message so the daemon's replay (delivered via notify() during
  // the attach handler — see daemon/acp-ws.ts) can be inspected against
  // the response's appliedPolicy before being flushed: if the daemon fell
  // back to "full" replay (because afterMessageId wasn't in history), we
  // discard the buffer rather than render the entire history a second time.
  let reconnectReplayBuffer: unknown[] | null = null;
  const STATE_UPDATE_KINDS = new Set([
    "session_info_update",
    "_hydra_current_model_update",
    "current_mode_update",
    "available_commands_update",
    "_hydra_available_modes_update",
    "usage_update",
    "config_option_update",
    "_hydra_compaction",
    "_hydra_workspace",
    "_hydra_history_truncated",
    "clarifier_question_asked",
    "clarifier_question_answered",
    "clarifier_question_dismissed",
  ]);
  const handleSessionUpdate = (params: unknown): void => {
    const { update } = (params ?? {}) as { update?: unknown };
    // Daemon-stamped record time (PROTOCOL.md, _meta["hydra-acp"].recordedAt).
    // Present on recorded kinds, live and replayed alike, and absent on state
    // kinds and pre-field daemons — callers fall back to Date.now(). This is
    // what lets replayed tool calls show their real duration instead of
    // counting from the moment we attached.
    const recordedAt = extractRecordedAt(params);
    const event = mapUpdate(update, { cwd: resolvedCwd });
    debugLogUpdate(update, event);
    // Any wire activity counts as "upstream alive" for the stall
    // watchdog — state-kind updates (usage_update, current_model_update
    // …) included, since they signal the upstream is still talking to
    // us. Read by the 1Hz timer in adjustPendingTurns.
    lastUpdateAt = Date.now();
    // Only prompt_received signals a new turn. user_message_chunk also
    // maps to a "user-text" event but agents legitimately emit it
    // mid-turn (e.g. echoing a user's reply during a permission/elicit
    // flow); counting those would leave pendingTurns stranded and lock
    // the prompt queue.
    const rawTag = (update as { sessionUpdate?: unknown } | undefined)
      ?.sessionUpdate;
    // Capture messageId for after_message reconnect replay. Skip state-
    // kind updates — those aren't persisted, so the daemon can't find
    // them when computing the replay cutoff.
    if (typeof rawTag === "string" && !STATE_UPDATE_KINDS.has(rawTag)) {
      const u = (update as { messageId?: unknown }) ?? {};
      if (typeof u.messageId === "string") {
        lastSeenMessageId = u.messageId;
      }
      const seq = extractFrameSeq(params);
      if (seq !== undefined) {
        lastSeenSeq = seq;
        if (oldestSeenSeq === undefined || seq < oldestSeenSeq) {
          oldestSeenSeq = seq;
        }
      }
    }
    if (rawTag === "prompt_received") {
      // The daemon excludes the originator from this broadcast, so a
      // prompt_received arriving here is never ours: it's another client or a
      // peer session, and sentBy says which.
      const from = classifyPromptOrigin(
        (update as { sentBy?: unknown } | undefined)?.sentBy,
      );
      adjustPendingTurns(1, from.origin, from.label);
    } else if (event?.kind === "turn-complete") {
      adjustPendingTurns(-1);
    }
    // currentHeadMessageId is tracked from prompt_queue_removed{started}
    // (set) and cleared in the render-event handler's turn-complete
    // branch. prompt_received doesn't work as the SET signal because the
    // daemon excludes the originator from that broadcast, so the TUI
    // would miss own-prompt heads. prompt_queue_removed broadcasts to
    // everyone including the originator.
    if (rawTag === "permission_resolved") {
      handlePermissionResolved(update);
      return;
    }
    if (rawTag === "elicitation_resolved") {
      elicitations.dismissExternally((update as { elicitationId?: unknown }).elicitationId);
      return;
    }
    if (rawTag === "_hydra_compaction") {
      handleCompactionUpdate(update);
      return;
    }
    if (rawTag === "_hydra_workspace") {
      handleWorkspaceUpdate(update);
      return;
    }
    if (rawTag === "_hydra_history_truncated") {
      void reopenAfterRewind();
      return;
    }
    if (rawTag === "clarifier_question_asked") {
      const u = update as { question?: { question?: unknown } };
      const text = typeof u.question?.question === "string" ? u.question.question : "";
      const short = text.length > 50 ? text.slice(0, 49) + "…" : text;
      screen.notify(short ? `new question: ${short} — ^Q to view` : "new clarifier question — ^Q to view");
      return;
    }
    if (rawTag === "clarifier_question_answered" || rawTag === "clarifier_question_dismissed") {
      // No banner — the user just acted (or the agent self-cleaned).
      // Future: tick a counter for the picker badge.
      return;
    }
    appendRender(event, update, recordedAt, extractFrameSeq(params));
    maybeDismissPermissionByToolUpdate(update);
  };
  conn.onNotification("session/update", (params) => {
    if (teardownStarted) {
      return;
    }
    if (reconnectReplayBuffer !== null) {
      reconnectReplayBuffer.push(params);
      return;
    }
    handleSessionUpdate(params);
  });

  // Daemon-side close (user typed /hydra kill, an idle-close fired, the
  // record was deleted out from under us, etc.). Drain in-flight turn
  // bookkeeping so the elapsed timer stops, then flip the banner to a
  // cold state. The WS itself stays up but is no longer bound to a live
  // Session, so we also arm the cold watch to notice a revival driven by
  // some other client.
  conn.onNotification("hydra-acp/session/closed", () => {
    if (teardownStarted) {
      return;
    }
    if (pendingTurns > 0) {
      adjustPendingTurns(-pendingTurns);
    }
    const screenReady = typeof screenRef !== "undefined" && screenRef !== null;
    if (screenReady) {
      screenRef!.setBanner({ status: "cold", elapsedMs: undefined });
    }
    // Start watching for somebody else bringing the session back. Safe to
    // re-enter: a session that gets resurrected, reattached, and then
    // idles out again lands here a second time and re-arms the poll.
    startColdWatch();
  });

  // Hydra-owned prompt queue: maintain a local cache so the chip row
  // and the input dispatcher's queue-edit/queue-remove targets agree
  // with what the daemon thinks. All three events arrive on every
  // attached client, so peer-originated prompts surface here too —
  // two TUIs on the same session see each other's queues.
  // Amend-pending entries get a minimum-display-delay before their chip
  // paints, so a fast cancel-and-resubmit doesn't flash a chip in and
  // out. Each pending paint is keyed by messageId → setTimeout handle.
  // If prompt_queue_removed arrives before the timer fires, the chip
  // never gets cached and the user never sees it.
  const amendPendingPaintTimers = new Map<string, NodeJS.Timeout>();
  const AMEND_CHIP_DISPLAY_DELAY_MS = 200;

  // Epoch ms of the last hydra-acp/cancel_failed we surfaced. The runPrompt
  // cancel-timeout backstop checks this to avoid double-warning when the
  // agent already told us (via an error frame) that cancel is unsupported.
  let lastCancelFailedAt = 0;
  // Set when a soft cancel was rejected/ignored for the current turn, so a
  // subsequent cancel keypress escalates to a force-stop (kill + respawn)
  // instead of re-sending the no-op session/cancel. Reset at each new turn.
  let forceStopArmed = false;
  // How long after a user cancel we wait for the turn to actually end
  // before warning that the agent didn't acknowledge it.
  const CANCEL_ACK_TIMEOUT_MS = 4000;
  // Ack deadline for a cancel sent against a turn this TUI did not start
  // (armed in cancelRemoteTurn). The own-turn path has its own timer in
  // runPrompt; this one covers peer / reattached / agent-initiated turns,
  // where turnsInFlight is empty and nothing else would ever escalate.
  let remoteCancelAckTimer: NodeJS.Timeout | null = null;

  conn.onNotification("hydra-acp/prompt_queue/added", (params) => {
    if (teardownStarted) return;
    const p = (params ?? {}) as {
      messageId?: unknown;
      prompt?: unknown;
      originator?: { clientId?: unknown };
      _meta?: {
        "hydra-acp"?: { amending?: unknown; requeuedSteer?: unknown };
      };
    };
    if (typeof p.messageId !== "string") return;
    const isRequeuedSteer =
      p._meta?.["hydra-acp"]?.requeuedSteer === true;
    const isAmendPending =
      typeof p._meta?.["hydra-acp"]?.amending === "string";
    if (isAmendPending) {
      // Defer adding the chip; if started/cancelled fires within the
      // delay window, the chip is never painted.
      const mid = p.messageId;
      const prompt = p.prompt;
      const timer = setTimeout(() => {
        if (teardownStarted) {
          return;
        }
        amendPendingPaintTimers.delete(mid);
        queueCache.set(mid, chipFromPrompt(mid, prompt));
        if (screenRef && dispatcherRef) {
          refreshQueueDisplay();
        }
      }, AMEND_CHIP_DISPLAY_DELAY_MS);
      amendPendingPaintTimers.set(mid, timer);
    } else {
      queueCache.set(p.messageId, chipFromPrompt(p.messageId, p.prompt));
      if (screenRef && dispatcherRef) {
        refreshQueueDisplay();
      }
    }
    // If this prompt_queue_added is for one of our own session/prompt
    // sends, bind its pending echo to the messageId so we can flush it to
    // scrollback when prompt_queue_removed{started} arrives.
    if (
      !isRequeuedSteer &&
      ownClientId !== undefined &&
      p.originator?.clientId === ownClientId
    ) {
      const echo = takeEchoFor(pendingEchoes, p.prompt);
      if (echo) {
        echo.messageId = p.messageId;
        ownPendingByMid.set(p.messageId, echo);
      }
    }
  });
  conn.onNotification("hydra-acp/command/started", (params) => {
    if (teardownStarted) {
      return;
    }
    const p = (params ?? {}) as { messageId?: unknown; prompt?: unknown };
    if (typeof p.messageId === "string") {
      runningCommands.start(p.messageId, chipFromPrompt(p.messageId, p.prompt));
    }
  });
  conn.onNotification("hydra-acp/command/ended", (params) => {
    if (teardownStarted) {
      return;
    }
    const p = (params ?? {}) as { messageId?: unknown };
    if (typeof p.messageId === "string") {
      runningCommands.end(p.messageId);
    }
  });
  // The daemon is holding this entry back because the agent restarted
  // itself and is still working. The entry stays queued and cancellable;
  // only the chip changes. See PROTOCOL.md "Agent-initiated turns".
  const setQueueChipHeld = (messageId: string, held: boolean): void => {
    const entry = queueCache.get(messageId);
    if (entry === undefined) return;
    if (held) {
      entry.held = true;
    } else {
      delete entry.held;
    }
    if (screenRef && dispatcherRef) {
      refreshQueueDisplay();
    }
  };
  // The agent armed or released a background task. Distinct from a turn:
  // the session is idle and will take a prompt, but that job can restart
  // it. Pushed rather than polled because the transition that matters most
  // ("the job you were told about is gone") happens while nobody is
  // looking. See PROTOCOL.md "Agent-initiated turns".
  const applyArmedTasks = (
    since: number | null,
    tasks?: SidebarArmedTask[],
  ): void => {
    // Set BEFORE the early return below, which only guards the banner and
    // the elapsed timer. The list moves independently of `since`: one job
    // ending as another starts leaves the oldest job's clock untouched
    // while the rows change completely, and returning early on an unmoved
    // `since` would freeze the gadget showing the finished job.
    if (tasks !== undefined) {
      screenRef?.setSidebarSnapshot({ armedTasks: tasks });
    }
    if (armedSince === since) {
      return;
    }
    armedSince = since;
    // setBanner merges, so clearing has to be an explicit undefined rather
    // than an omitted key.
    screenRef?.setBanner({ armedSince: since ?? undefined });
    screenRef?.setSidebarSnapshot({ armedSince: since });
    if (since !== null && sessionElapsedTimer === null && screenRef !== null) {
      sessionElapsedTimer = startSessionElapsedTimer();
    }
    if (since === null && sessionBusySince === null && sessionElapsedTimer !== null) {
      clearInterval(sessionElapsedTimer);
      sessionElapsedTimer = null;
    }
  };
  conn.onNotification("hydra-acp/session/armed_tasks_updated", (params) => {
    if (teardownStarted) return;
    const p = (params ?? {}) as {
      count?: unknown;
      since?: unknown;
      tasks?: unknown;
    };
    const count = typeof p.count === "number" ? p.count : 0;
    applyArmedTasks(
      count > 0 && typeof p.since === "number" ? p.since : null,
      // REPLACE, never merge: the payload is the complete live set, and
      // merging is exactly the bug the daemon-side level signal removed.
      // An older daemon sends no `tasks`, so pass undefined and leave the
      // gadget alone rather than blanking it.
      Array.isArray(p.tasks) ? toSidebarArmedTasks(p.tasks) : undefined,
    );
  });
  conn.onNotification("hydra-acp/prompt_queue/held", (params) => {
    if (teardownStarted) return;
    const p = (params ?? {}) as { messageId?: unknown };
    if (typeof p.messageId !== "string") return;
    setQueueChipHeld(p.messageId, true);
  });
  conn.onNotification("hydra-acp/prompt_queue/released", (params) => {
    if (teardownStarted) return;
    const p = (params ?? {}) as { messageId?: unknown };
    if (typeof p.messageId !== "string") return;
    setQueueChipHeld(p.messageId, false);
  });
  conn.onNotification("hydra-acp/prompt_queue/updated", (params) => {
    if (teardownStarted) return;
    const p = (params ?? {}) as {
      messageId?: unknown;
      prompt?: unknown;
    };
    if (typeof p.messageId !== "string") return;
    const existing = queueCache.get(p.messageId);
    if (existing === undefined) return;
    const refreshed = chipFromPrompt(p.messageId, p.prompt);
    // An update rebuilds the chip from the wire prompt, which carries no
    // hold state, so carry it across; otherwise an amend mid-hold drops
    // the marker.
    if (existing.held) {
      refreshed.held = true;
    }
    queueCache.set(p.messageId, refreshed);
    // If the underlying prompt of one of our own deferred echoes was
    // mutated (via hydra-acp/prompt/update), refresh the pending echo's
    // text/attachments too so the eventual scrollback flush reflects
    // what actually got forwarded upstream.
    const pending = ownPendingByMid.get(p.messageId);
    if (pending) {
      const blocks = Array.isArray(p.prompt) ? p.prompt : [];
      let text = "";
      const attachments: Attachment[] = [];
      for (const raw of blocks) {
        if (!raw || typeof raw !== "object") continue;
        const b = raw as Record<string, unknown>;
        if (b.type === "text" && typeof b.text === "string") {
          text += b.text;
        } else if (
          b.type === "image" &&
          typeof b.data === "string" &&
          typeof b.mimeType === "string"
        ) {
          // Approximate the original byte count from the base64 size —
          // exact sizeBytes isn't on the wire, and the field is only
          // used for display. 3/4 of base64 length is the decoded length.
          attachments.push({
            data: b.data,
            mimeType: b.mimeType,
            sizeBytes: Math.floor((b.data.length * 3) / 4),
          });
        }
      }
      pending.text = text;
      pending.attachments = attachments;
    }
    if (screenRef && dispatcherRef) {
      refreshQueueDisplay();
    }
  });
  conn.onNotification("hydra-acp/prompt_queue/removed", (params) => {
    if (teardownStarted) return;
    const p = (params ?? {}) as { messageId?: unknown; reason?: unknown };
    if (typeof p.messageId !== "string") return;
    // reason === "started" → this messageId is now the in-flight head.
    // Universal signal that reaches the originator too, unlike
    // prompt_received which excludes them. Used as targetMessageId for
    // Shift+Enter amend.
    if (p.reason === "started") {
      currentHeadMessageId = p.messageId;
    }
    // Cancel any deferred amend-chip paint so a fast-case amend doesn't
    // flash a chip after the remove notification has already arrived.
    const pendingTimer = amendPendingPaintTimers.get(p.messageId);
    if (pendingTimer !== undefined) {
      clearTimeout(pendingTimer);
      amendPendingPaintTimers.delete(p.messageId);
    }
    const hadChip = queueCache.delete(p.messageId);
    if (hadChip && screenRef && dispatcherRef) {
      refreshQueueDisplay();
    }
    // If this is one of our own deferred echoes, decide what to do based
    // on the reason: started → flush user-text to scrollback (the
    // prompt is actually being forwarded upstream now); cancelled or
    // abandoned → drop silently (it never ran, so it shouldn't appear
    // in scrollback at all).
    const echo = ownPendingByMid.get(p.messageId);
    if (echo) {
      ownPendingByMid.delete(p.messageId);
      if (p.reason === "started") {
        echo.flushed = true;
        appendRender({
          kind: "user-text",
          text: echo.displayText,
          attachments: echo.attachments,
        });
        // applyRenderEvent's user-text handler clears currentTurnEcho
        // back to null (so peer/replay user-texts don't claim our
        // echo's ownership). Re-stamp it here, after the synchronous
        // render, so runPrompt's finally can recognize that this echo
        // still owns the live tools block.
        currentTurnEcho = echo;
      }
    }
  });

  // The agent rejected our session/cancel (e.g. current opencode, which
  // returns UnsupportedOperation/-32601 for cancel after PR #29929). The
  // daemon couldn't correlate the id-less error to a request, so it
  // surfaces it here. Tell the user the cancel didn't take and why.
  conn.onNotification("hydra-acp/cancel_failed", (params) => {
    if (teardownStarted) return;
    const p = (params ?? {}) as {
      code?: unknown;
      message?: unknown;
      reason?: unknown;
    };
    const screenReady = typeof screenRef !== "undefined" && screenRef !== null;
    if (!screenReady) return;
    // Suppress the runPrompt timeout backstop — we have the precise reason.
    lastCancelFailedAt = Date.now();
    const detail =
      typeof p.message === "string" && p.message.length > 0
        ? `: ${p.message}`
        : "";
    // The daemon already tore the agent down itself (escalateUnresponsiveCancel
    // in session.ts) after several cancels in a row reopened the turn instead
    // of stopping it — unlike the rejection case below, there's no second
    // cancel for the user to send, so don't arm forceStopArmed for one.
    if (p.reason === "unresponsive") {
      screenRef!.appendLines([
        {
          prefix: "▲ ",
          prefixStyle: "tool-status-fail",
          body: `agent kept resuming after repeated cancels${detail} — hydra restarted it automatically.`,
          bodyStyle: "tool-status-fail",
        },
      ]);
      return;
    }
    // Arm escalation: the next cancel keypress force-stops the agent.
    forceStopArmed = true;
    const code = typeof p.code === "number" ? ` (${p.code})` : "";
    screenRef!.appendLines([
      {
        prefix: "▲ ",
        prefixStyle: "tool-status-fail",
        body: `cancel rejected by agent${code}${detail} — this agent build may not support cancellation. Cancel again to force-stop (restarts the agent).`,
        bodyStyle: "tool-status-fail",
      },
    ]);
  });

  // Sibling client answered the permission first (or the daemon synthesized
  // a cancellation on disconnect). Reconstruct the JSON-RPC response shape
  // the modal expects from the update's `outcome` (preferred) or
  // `chosenOptionId` so the awaiting Promise resolves cleanly.
  conn.onNotification("hydra-acp/prompt/amended", (params) => {
    if (teardownStarted) return;
    const p = (params ?? {}) as { cancelledMessageId?: unknown };
    if (typeof p.cancelledMessageId !== "string") return;
    const cancelledId = p.cancelledMessageId;
    amendedMessageIds.add(cancelledId);
    // If the cancelled prompt is our own current turn, synthesize the
    // turn-complete immediately so the tools block freeze uses "amended"
    // before M2's prompt_queue_removed{started} arrives and triggers
    // the user-text handler's plain freeze (which has no stopReason and
    // ends up reading as "took Xs"). The wire order guarantees this
    // notification precedes M2's started — both are emitted from inside
    // broadcastTurnComplete and the next-iteration of drainQueue with
    // no microtask hop between them, but a multi-step async chain
    // separates them from M1's session/prompt response. runPrompt's
    // finally sees currentTurnEcho === null after this and skips its
    // own synth, so there's no double-render.
    if (
      currentTurnEcho !== null &&
      currentTurnEcho.messageId !== undefined &&
      currentTurnEcho.messageId === cancelledId
    ) {
      appendRender({
        kind: "turn-complete",
        stopReason: "cancelled",
        amended: true,
      });
      currentTurnEcho = null;
      amendedMessageIds.delete(cancelledId);
    }
  });

  // The agent self-reported it already compacted its own context on its
  // own terms (context-compaction-signal.ts) — Session.armRecallInPlace
  // armed recall_* without a hydra-side swap. Purely informational; no
  // indicator to clear since nothing was in flight.
  conn.onNotification("hydra-acp/context_self_compacted", () => {
    if (teardownStarted) return;
    screen.notify("agent compacted its own context — recall armed", 4000);
  });

  const handleCompactionUpdate = (update: unknown): void => {
    const u = (update ?? {}) as {
      phase?: unknown;
      iter?: unknown;
      attempts?: unknown;
      error?: unknown;
    };
    const phase = typeof u.phase === "string" ? u.phase : undefined;
    if (phase === "started") {
      screen.setCompactionIndicator("compacting...");
    } else if (phase === "iteration") {
      screen.setCompactionIndicator("compacting...");
    } else if (phase === "deferred") {
      screen.setCompactionIndicator("compaction queued (waiting for idle)");
    } else if (phase === "swapped") {
      screen.setCompactionIndicator(null);
      screen.notify("compacted", 2000);
    } else if (phase === "rolled_back") {
      screen.setCompactionIndicator(null);
      screen.notify("rolled back", 2000);
    } else if (phase === "failed") {
      screen.setCompactionIndicator(null);
      const raw = typeof u.error === "string" ? u.error : "unknown error";
      const truncated = raw.length > 40 ? raw.slice(0, 40) + "..." : raw;
      screen.notify(`compaction failed: ${truncated}`, 5000);
    }
  };

  /**
   * The session moved to a different directory, or is in the middle of
   * moving there.
   *
   * Relocation is the part that matters. `resolvedCwd` is resolved once
   * at session/new or attach and is what `@`-completion, the git panel
   * and diff path resolution are all computed against, so without this
   * the UI keeps pointing at the tree the session just left: completion
   * offers files from the wrong checkout, the git panel reports the
   * wrong branch as clean, and opening a diff shows an unchanged file
   * because that copy of it really is unchanged.
   *
   * The bar shows `source [label]` rather than the workspace path, which
   * is a hash segment and a label and says nothing useful. That matches
   * `hydra session list`. The real path stays reachable through the
   * cwdFull field and copy-on-double-click.
   */
  const handleWorkspaceUpdate = (update: unknown): void => {
    const u = (update ?? {}) as {
      phase?: unknown;
      cwd?: unknown;
      sourceCwd?: unknown;
      label?: unknown;
      error?: unknown;
      behind?: unknown;
    };
    const phase = typeof u.phase === "string" ? u.phase : undefined;
    // Nothing is in progress, so this is not indicator material: the
    // indicator is cleared by the next phase, and there is no next phase.
    // The chat line the daemon sends alongside is the copy that persists.
    if (phase === "drift") {
      const behind = typeof u.behind === "number" ? u.behind : 0;
      screen.notify(
        behind > 0
          ? `source moved on, ${behind} commit(s) ahead — /hydra workspace sync`
          : "source moved on — /hydra workspace sync",
        6000,
      );
      return;
    }
    if (phase === "provisioning") {
      screen.setWorkspaceIndicator("creating workspace...");
      return;
    }
    if (phase === "setup") {
      screen.setWorkspaceIndicator("running workspace setup...");
      return;
    }
    if (phase === "swapping") {
      screen.setWorkspaceIndicator("moving session into workspace...");
      return;
    }
    // Exit-direction phases. Separate names rather than reusing
    // "swapping" with a direction flag: the indicator text is the whole
    // point of these events, and "moving session into workspace" during
    // an `stop` would say the opposite of what is happening.
    if (phase === "landing") {
      screen.setWorkspaceIndicator("merging workspace back...");
      return;
    }
    // Not a landing: the content goes back, the history does not. Saying
    // "merging" here would name the one thing `apply` deliberately skips.
    if (phase === "applying") {
      screen.setWorkspaceIndicator("staging workspace changes...");
      return;
    }
    if (phase === "returning") {
      screen.setWorkspaceIndicator("returning to source tree...");
      return;
    }
    if (phase === "moving") {
      screen.setWorkspaceIndicator("moving session...");
      return;
    }
    if (phase === "failed") {
      screen.setWorkspaceIndicator(null);
      const raw = typeof u.error === "string" ? u.error : "unknown error";
      screen.notify(`workspace failed: ${raw.length > 40 ? raw.slice(0, 40) + "..." : raw}`, 5000);
      return;
    }
    if (phase !== "entered" && phase !== "left" && phase !== "moved") {
      return;
    }
    screen.setWorkspaceIndicator(null);
    if (typeof u.cwd !== "string" || u.cwd.length === 0) {
      return;
    }
    resolvedCwd = u.cwd;
    // Cached from the previous tree, and the new one is a different
    // repository root even when it is the same project.
    gitTopLevel = null;
    const source = typeof u.sourceCwd === "string" ? u.sourceCwd : u.cwd;
    const label = typeof u.label === "string" ? u.label : undefined;
    // cwd stays the REAL directory; the label rides alongside so the bar
    // field can compose the text while both stay independently openable.
    screen.setSessionbar({
      cwd: u.cwd,
      ...(phase === "entered" && label !== undefined
        ? { workspace: { label, path: u.cwd, sourceCwd: source } }
        : { workspace: undefined }),
    });
    pollGitOnce();
    // The bar text is transient; the sidebar line persists. "Which tree am
    // I actually editing" is the question isolation makes ambiguous, and
    // it should be answerable at any moment rather than only in the two
    // seconds after it changed.
    screen.setSidebarSnapshot({
      workspace:
        phase === "entered" && label !== undefined ? { label, path: u.cwd } : null,
    });
    screen.notify(
      phase === "entered"
        ? `isolated in ${label ?? "a workspace"}`
        : phase === "moved"
          ? `moved to ${shortenHomePath(u.cwd)}`
          : "returned to source tree",
      2000,
    );
  };

  // Watches the current session's forkSynthesisState. When synthesis
  // completes (field removed) or fails, clears the banner indicator and stops
  // watching.
  // What a synthesis state (from the poll or the stream) means for the banner.
  const handleSynthesisState = (
    state: "running" | "failed" | undefined,
  ): void => {
    if (state === undefined) {
      // Synthesis completed — field removed.
      screen.setSynthesisIndicator(null);
      screen.notify("synthesis complete", 2000);
      stopSynthesisPoll();
    } else if (state === "failed") {
      screen.setSynthesisIndicator("▲ synthesis failed");
      screen.notify("synthesis failed — fork still usable via recall", 8000);
      stopSynthesisPoll();
    }
    // "running" → keep watching, indicator stays.
  };

  // Pushed over the session's own stream when the daemon has one; the 5s poll
  // then only backstops it. A daemon without the stream keeps the poll alone.
  let synthesisStreamAbort: AbortController | null = null;
  let synthesisStreamHealthy = false;
  let synthesisBackstopTicks = 0;

  const startSynthesisPoll = (): void => {
    if (synthesisPollTimer !== null) {
      return;
    }
    const abort = new AbortController();
    synthesisStreamAbort = abort;
    const watched = resolvedSessionId;
    void streamSessionPages(target, {
      sessionId: watched,
      signal: abort.signal,
      onFrame: (frame) => {
        synthesisStreamHealthy = true;
        const row = frame.sessions[0];
        if (row !== undefined) {
          handleSynthesisState(row.forkSynthesisState);
        }
      },
      onDisconnect: () => {
        synthesisStreamHealthy = false;
      },
    }).then((outcome) => {
      if (outcome === "unsupported") {
        synthesisStreamHealthy = false;
      }
    });
    synthesisPollTimer = setInterval(async () => {
      if (synthesisStreamHealthy && ++synthesisBackstopTicks % 6 !== 0) {
        return;
      }
      try {
        const res = await fetch(
          `${target.baseUrl}/v1/sessions/${encodeURIComponent(resolvedSessionId)}`,
          { headers: { Authorization: `Bearer ${target.token}` } },
        );
        if (!res.ok) {
          return;
        }
        const data = (await res.json()) as { forkSynthesisState?: "running" | "failed" };
        handleSynthesisState(data.forkSynthesisState);
      } catch {
        // Non-fatal: silently skip on any error.
      }
    }, 5_000);
  };
  const stopSynthesisPoll = (): void => {
    if (synthesisPollTimer !== null) {
      clearInterval(synthesisPollTimer);
      synthesisPollTimer = null;
    }
    synthesisStreamAbort?.abort();
    synthesisStreamAbort = null;
    synthesisStreamHealthy = false;
  };

  const stopColdWatch = (): void => {
    if (coldWatchTimer !== null) {
      clearInterval(coldWatchTimer);
      coldWatchTimer = null;
    }
    coldStreamAbort?.abort();
    coldStreamAbort = null;
    coldStreamHealthy = false;
  };

  // An idle-close leaves us orphaned, not merely idle: the daemon cleared
  // the old Session's client map, so our socket is up but bound to
  // nothing, and no daemon event will ever tell us the session came back.
  // If another client (web, Slack, a second TUI) resurrects it, we'd sit
  // on a stale "Cold" banner receiving zero updates until the user typed
  // and that typed prompt auto-resurrects with historyPolicy:"none",
  // silently dropping everything the other client did from scrollback.
  //
  // So while the banner reads cold, poll for the session going warm again
  // and reattach when it does. Deliberately read-only: we never resurrect
  // the session ourselves. Resurrection spawns a fresh agent process and
  // (per session/load) loses the original agent's internal tool-chain
  // state, so it stays the user's call: a typed prompt. We only ride a
  // revival somebody else already paid for, which costs one attach on an
  // already-open socket.
  // What the session's status means for the cold banner, whether it came from
  // the poll or the stream: once it reads warm somebody revived it.
  let coldHandling = false;
  const handleColdWatchStatus = async (
    status: "warm" | "cold" | undefined,
  ): Promise<void> => {
    if (status !== "warm" || coldHandling || teardownStarted) {
      return;
    }
    coldHandling = true;
    try {
      stopColdWatch();
      writeDebugLine({
        src: "cold-watch",
        step: "warm-detected",
        sessionId: resolvedSessionId,
      });
      // Same handshake as a transport reconnect (after_message replay
      // anchored on lastSeenMessageId, pendingTurns reconcile, banner
      // repaint), minus the initialize: this socket never dropped and
      // is already initialized.
      //
      // The seam line is deferred to beforeReplay so it only paints when
      // the replay actually carries events. Riding a revival that has
      // produced nothing yet (the common case: somebody attached but the
      // agent hasn't spoken) leaves scrollback untouched, and the marker
      // stays adjacent to the turns it is disclaiming.
      if (onReconnect) {
        await onReconnect({
          skipInitialize: true,
          beforeReplay: () => {
            screenRef?.appendLines([
              {
                prefix: "  ",
                body: "-- session resumed by another client, catching up --",
                bodyStyle: "muted",
              },
            ]);
          },
        });
      }
    } catch {
      // Daemon down or unreachable, keep watching. If the WS is also
      // down the transport-level reconnect owns recovery instead.
    } finally {
      coldHandling = false;
    }
  };

  // Pushed over the session's own stream when the daemon has one; the poll
  // then only backstops it. A daemon without the stream keeps the poll alone.
  let coldStreamAbort: AbortController | null = null;
  let coldStreamHealthy = false;
  let coldBackstopTicks = 0;

  const startColdWatch = (): void => {
    if (coldWatchTimer !== null) {
      return;
    }
    const abort = new AbortController();
    coldStreamAbort = abort;
    void streamSessionPages(target, {
      sessionId: resolvedSessionId,
      signal: abort.signal,
      onFrame: (frame) => {
        coldStreamHealthy = true;
        // The record is gone for good (deleted): nothing will ever go warm.
        if (frame.removed.includes(resolvedSessionId)) {
          stopColdWatch();
          return;
        }
        const row = frame.sessions[0];
        if (row !== undefined) {
          void handleColdWatchStatus(row.status);
        }
      },
      onDisconnect: () => {
        coldStreamHealthy = false;
      },
    }).then((outcome) => {
      if (outcome === "unsupported") {
        coldStreamHealthy = false;
      }
    });
    let inFlight = false;
    coldWatchTimer = setInterval(async () => {
      if (inFlight || teardownStarted) {
        return;
      }
      if (coldStreamHealthy && ++coldBackstopTicks % 10 !== 0) {
        return;
      }
      inFlight = true;
      try {
        const res = await fetch(
          `${target.baseUrl}/v1/sessions/${encodeURIComponent(resolvedSessionId)}`,
          { headers: { Authorization: `Bearer ${target.token}` } },
        );
        if (!res.ok) {
          // 404 means the record is gone for good (deleted, or an
          // idle-close of a never-prompted session that tombstoned it).
          // Nothing will ever go warm; stop burning a timer on it.
          if (res.status === 404) {
            stopColdWatch();
          }
          return;
        }
        const data = (await res.json()) as { status?: "warm" | "cold" };
        await handleColdWatchStatus(data.status);
      } catch {
        // Daemon down or unreachable, keep polling.
      } finally {
        inFlight = false;
      }
    }, COLD_WATCH_POLL_MS);
  };

  const handlePermissionResolved = (update: unknown): void => {
    const u = (update ?? {}) as {
      toolCallId?: unknown;
      chosenOptionId?: unknown;
      outcome?: unknown;
    };
    const toolCallId =
      typeof u.toolCallId === "string" ? u.toolCallId : undefined;
    let outcome: unknown;
    if (u.outcome && typeof u.outcome === "object") {
      outcome = u.outcome;
    } else if (typeof u.chosenOptionId === "string") {
      outcome = { kind: "selected", optionId: u.chosenOptionId };
    }
    const result = outcome ? { outcome } : undefined;
    dismissPermissionExternally(toolCallId, result);
  };

  // Permission requests are handled with a modal in the prompt area. While
  // one is pending: ↑/↓ navigate options, Enter submits, Esc cancels, and
  // 1..9 are quick-pick shortcuts.
  type PermissionOption = {
    optionId: string;
    name: string;
    kind?: string;
  };
  let pendingPermission:
    | {
        title: string;
        detail: string;
        options: PermissionOption[];
        selectedIndex: number;
        resolve: (result: unknown) => void;
        toolCallId: string | undefined;
      }
    | null = null;

  // Tear down the modal because someone/something else answered the
  // permission (sibling client, or agent already moved the toolCall off
  // "pending"). Resolves the awaited Promise so the JSON-RPC layer sends
  // a response back — the daemon already settled the original request,
  // so this response is silently dropped on its end.
  const dismissPermissionExternally = (
    toolCallId: string | undefined,
    result: unknown,
  ): void => {
    if (!pendingPermission) {
      return;
    }
    if (
      pendingPermission.toolCallId &&
      toolCallId &&
      pendingPermission.toolCallId !== toolCallId
    ) {
      return;
    }
    const resolve = pendingPermission.resolve;
    pendingPermission = null;
    screen.setPermissionPrompt(null);
    resolve(result ?? { outcome: { outcome: "cancelled" } });
    // The modal vanishing is signal enough; the tool-call row will update
    // to running/completed/failed on the next status change, so we don't
    // need a sticky scrollback line announcing the resolution.
  };

  // Fallback for the case where permission_resolved didn't arrive:
  // if the agent emits a tool_call/tool_call_update for our pending
  // permission's toolCallId in any non-pending state, the decision was
  // clearly made elsewhere — clear the modal.
  const maybeDismissPermissionByToolUpdate = (update: unknown): void => {
    if (!pendingPermission?.toolCallId) {
      return;
    }
    const u = (update ?? {}) as {
      sessionUpdate?: string;
      toolCallId?: string;
      status?: string;
    };
    if (u.sessionUpdate !== "tool_call" && u.sessionUpdate !== "tool_call_update") {
      return;
    }
    if (u.toolCallId !== pendingPermission.toolCallId) {
      return;
    }
    if (!u.status || u.status === "pending") {
      return;
    }
    dismissPermissionExternally(u.toolCallId, undefined);
  };

  const refreshPermissionPrompt = (): void => {
    if (!pendingPermission) {
      screen.setPermissionPrompt(null);
      return;
    }
    screen.setPermissionPrompt({
      title: pendingPermission.title,
      detail: pendingPermission.detail,
      options: pendingPermission.options.map((o) => ({ label: o.name })),
      selectedIndex: pendingPermission.selectedIndex,
    });
  };

  const resolvePermission = (optionId: string | null): void => {
    if (!pendingPermission) {
      return;
    }
    const { options, resolve } = pendingPermission;
    pendingPermission = null;
    screen.setPermissionPrompt(null);
    // The tool-call row updates to "running" / "done" / "failed" in
    // response to the decision, so a separate "√ Allow" or "× Reject"
    // line in scrollback is redundant and sticky-feeling. Just dismiss
    // the modal and let the tool row carry the outcome.
    if (optionId === null) {
      resolve({ outcome: { outcome: "cancelled" } });
      return;
    }
    resolve({ outcome: { outcome: "selected", optionId } });
    // options is unused now that we don't echo the chosen label, but
    // keep the destructure to assert pendingPermission's shape.
    void options;
  };

  conn.onRequest("session/request_permission", async (params) => {
    if (teardownStarted) {
      // Detaching — punt the decision back to the daemon so it can route
      // to a peer or treat us as gone, instead of stranding the agent.
      return { outcome: { outcome: "cancelled" } };
    }
    // --dangerously-skip-permissions: approve everything without the
    // modal. Prefer allow_once so we don't pollute the agent's persisted
    // permission rules.
    if (opts.dangerouslySkipPermissions) {
      return buildApproveResponse(params);
    }
    const p = (params ?? {}) as {
      toolCall?: { name?: string; title?: string; toolCallId?: string };
      options?: PermissionOption[];
    };
    const rawOptions = Array.isArray(p.options) ? p.options : [];
    // Sanitize agent-controlled strings before they reach the renderer.
    // Modal title + option labels each render in a single FormattedLine
    // body, so a `\n` in either would line-feed the cursor out of the
    // paint region — use sanitizeSingleLine to collapse newlines.
    const options: PermissionOption[] = rawOptions.map((o) => ({
      optionId: o.optionId,
      name: sanitizeSingleLine(o.name ?? ""),
      ...(o.kind !== undefined ? { kind: o.kind } : {}),
    }));
    const rawTitle = p.toolCall?.title ?? p.toolCall?.name ?? "tool";
    const title = sanitizeSingleLine(rawTitle);
    // What's actually being accessed (path / command / url), so the modal
    // describes the request instead of leaning on a terse title like
    // "external_directory". Also subject to single-line sanitizing.
    const detail = sanitizeSingleLine(
      formatPermissionDetailLine(extractPermissionDetail(params)),
    );
    const toolCallId = p.toolCall?.toolCallId;
    if (options.length === 0) {
      screen.appendLines([
        {
          prefix: "▲ ",
          body: `Permission requested · ${title} · (no options offered, cancelling)`,
          bodyStyle: "tool-status-fail",
        },
      ]);
      return { outcome: { outcome: "cancelled" } };
    }
    return new Promise<unknown>((resolve) => {
      pendingPermission = {
        title,
        detail,
        options,
        selectedIndex: 0,
        resolve,
        toolCallId,
      };
      refreshPermissionPrompt();
    });
  });

  // ── Agent form questions (elicitation/create) ───────────────────
  //
  // One wizard on the shared form slot at a time (ElicitationController).
  // elicitation_resolved means a sibling client answered first.
  const elicitations = new ElicitationController({
    show: (next) => setForm("elicitation", next),
    hide: () => closeForm("elicitation"),
  });

  // A view-only attachment cannot answer, so it does not opt in.
  const elicitationCapability =
    opts.readonly === true ? {} : { elicitation: { form: {} } };

  conn.onRequest("elicitation/create", async (params) => {
    const pending =
      teardownStarted || opts.readonly === true ? null : elicitations.request(params);
    if (pending === null) {
      // Abstain: another attached client may be able to render it.
      throw Object.assign(new Error("elicitation not supported here"), {
        code: -32601,
      });
    }
    return pending;
  });

  let upstreamSessionId: string | undefined;
  let agentInfoName: string | undefined;
  // Defaults to true: the daemon advertises image support and forwards
  // blocks unchanged; an old agent that explicitly says image=false
  // flips this and gates the chip/clipboard UI.
  let agentAcceptsImages = true;
  // Set from the initialize response's hydra-acp _meta. Gates the
  // Shift+Enter affordance — without daemon support the chord falls
  // through to plain session/prompt.
  let daemonSupportsAmend = false;
  // Set from _meta.steering.supported on the SAME initialize response —
  // but at the true top level of _meta, a sibling of _meta["hydra-acp"],
  // not inside it. That's where the underlying agents (claude-agent-acp,
  // codex-acp) put their own advertisement, and hydra mirrors the same
  // location so it isn't a hydra-specific field. False here just means
  // an old daemon that predates _session/steering; steerPrompt also
  // handles a live MethodNotFound the same way.
  let daemonSupportsSteering = false;
  try {
    const initResult = (await conn.request("initialize", {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        ...elicitationCapability,
      },
      clientInfo: { name: "hydra-acp-tui", version: HYDRA_VERSION },
    })) as {
      agentInfo?: { name?: string };
      agentCapabilities?: {
        promptCapabilities?: { image?: boolean };
      };
      _meta?: Record<string, unknown> & {
        steering?: { supported?: unknown };
      };
    };
    agentInfoName = initResult?.agentInfo?.name;
    const imageCap =
      initResult?.agentCapabilities?.promptCapabilities?.image;
    if (imageCap === false) {
      agentAcceptsImages = false;
    }
    const hydraMeta = extractHydraMeta(initResult?._meta ?? undefined);
    daemonSupportsAmend = hydraMeta.prompt?.amending === true;
    daemonSupportsSteering = initResult?._meta?.steering?.supported === true;
  } catch {
    // initialize is optional from the daemon's perspective; proceed regardless.
  }

  let resolvedSessionId = ctx.sessionId;
  let resolvedAgentId = ctx.agentId;
  let resolvedCwd = ctx.cwd;
  let resolvedTitle: string | undefined;
  // Fold in the !target.isLocal case (this pane pointed straight at a
  // foreign daemon, so every session it shows is remote) so ctx.remote
  // becomes the fully resolved peer label — resolveSession already
  // stamped the other case, a federated session forwarded through the
  // local daemon, from the picker's session list.
  if (!target.isLocal) {
    ctx.remote = target.display;
  }
  // Peer name whose files resolvedCwd (and every path/link derived from
  // it) actually belongs to, or undefined when they're ours. Mirrored
  // into sessionbar.remote below so screen.ts's guards can read it.
  const resolvedRemote = ctx.remote;
  // Derived once from ctx via the same predicate screen.ts's guards use,
  // so "what counts as remote" stays defined in one place (isRemoteSession)
  // even though most of app.ts otherwise works off separate resolvedX
  // locals rather than a struct.
  const sessionIsRemote = isRemoteSession(ctx);
  // Unlike the git gadget or tryOpenPathString, a hotkey/script slot is
  // supposed to still run for a remote session — refusing outright would
  // disable a feature users configured on purpose. But spawning it in
  // resolvedCwd risks the same silent-wrong-machine hit: same username on
  // both machines means that path often exists locally too. Give it an
  // empty, guaranteed-not-to-collide directory instead — a command that
  // depends on cwd content fails or comes back empty (harmless; scripts
  // that return nothing are already treated as inert, see
  // sanitizeProcessOutput/createOutputBuilder), rather than silently
  // acting on an unrelated local tree. Created lazily: most sessions
  // never press a hotkey or configure a script slot, so most sessions
  // never need one. Removed in teardown.
  let remoteExecTmpDir: string | null = null;
  const remoteExecCwd = (): string => {
    if (remoteExecTmpDir === null) {
      remoteExecTmpDir = mkdtempSync(path.join(tmpdir(), "hydra-remote-exec-"));
    }
    return remoteExecTmpDir;
  };
  const execCwd = (): string => (sessionIsRemote ? remoteExecCwd() : resolvedCwd);
  // Consumed once by the initial attach-replay drain below; a reconnect
  // later in this same runSession call must not re-jump the viewport.
  const jumpToRecordedAt = ctx.jumpToRecordedAt;
  // Captured from the session/new or session/attach response. Used to
  // filter prompt_queue_added events for entries that originated from
  // this TUI so the deferred-echo plumbing can bind a local pending
  // entry to the messageId hydra minted.
  let ownClientId: string | undefined;
  let initialWorkspace: { path: string; sourceCwd: string; label: string } | undefined;
  let initialModel: string | undefined;
  let initialMode: string | undefined;
  let initialCommands: AvailableCommand[] | undefined;
  let initialModes: AvailableMode[] | undefined;
  // PoC: configOptions is a top-level response field (not _meta), so it's
  // captured directly from the response object alongside the _meta hints.
  let initialConfigOptions: ConfigOption[] | undefined;
  // Snapshot of the daemon-owned prompt queue at attach time. Lets the
  // chip row paint stale-but-correct queue state right after the
  // dispatcher is constructed, without waiting for new
  // prompt_queue_added notifications to arrive on the wire.
  let initialQueue: PromptQueueEntry[] | undefined;
  let initialRunningCommands: unknown[] | undefined;
  // Last-known usage at attach time, surfaced by the daemon's meta so the
  // sessionbar can show tokens/cost immediately on reopen rather than
  // waiting for the next live usage_update event.
  let initialUsage: SessionListUsage | undefined;
  // Epoch-ms of an in-flight turn at attach time, surfaced by the daemon
  // when we reattach mid-turn. Lets the post-drain reconcile flip the
  // banner to busy and start the elapsed timer at the right offset.
  let initialTurnStartedAt: number | undefined;
  // Epoch-ms the oldest armed background task was armed, per the attach
  // response. Undefined when the daemon says none are armed OR when it is
  // too old to say; both mean "don't show a running clock", and a fresh
  // client has nothing stale to preserve either way.
  let initialArmedSince: number | undefined;
  let initialArmedTaskList: unknown[] | undefined;
  // True when the session/attach call that started this TUI is what
  // brought the session from cold → warm. Drives one-shot attach-time
  // UX (currently the compaction prompt) so re-attaches to an already
  // hot session don't keep nagging.
  let attachJustResurrected = false;
  // Fold the _meta["hydra-acp"] hints from a session/new or
  // session/attach response into the initial*/resolved* slots above.
  // workspaceInfo must come off the response: a session isolated with
  // --workspace moved before this client existed, so no workspace phase
  // event is coming; without this the bar shows the raw hash path and
  // the sidebar says nothing about isolation.
  const applyResponseMeta = (
    hydraMeta: ReturnType<typeof extractHydraMeta>,
    configOptions: unknown,
  ): void => {
    upstreamSessionId = hydraMeta.upstreamSessionId;
    if (hydraMeta.agentId) {
      resolvedAgentId = hydraMeta.agentId;
    }
    if (hydraMeta.cwd) {
      resolvedCwd = hydraMeta.cwd;
    }
    initialWorkspace = hydraMeta.workspaceInfo;
    if (hydraMeta.title) {
      resolvedTitle = hydraMeta.title;
    }
    initialModel = hydraMeta.currentModel;
    initialMode = hydraMeta.currentMode;
    initialUsage = hydraMeta.currentUsage;
    initialTurnStartedAt = hydraMeta.turnStartedAt;
    initialArmedSince = hydraMeta.armedSince;
    initialArmedTaskList = hydraMeta.armedTaskList;
    if (hydraMeta.availableCommands) {
      initialCommands = normalizeAdvertisedCommands(hydraMeta.availableCommands);
    }
    if (hydraMeta.availableModes) {
      initialModes = hydraMeta.availableModes;
    }
    initialConfigOptions = parseResponseConfigOptions(configOptions);
    initialQueue = hydraMeta.queue;
    initialRunningCommands = hydraMeta.runningCommands;
  };
  if (ctx.sessionId === "__new__") {
    const hydraNewMeta: Record<string, unknown> = {};
    if (opts.agentId) {
      hydraNewMeta.agentId = opts.agentId;
    }
    if (opts.name) {
      hydraNewMeta.title = opts.name;
    }
    if (opts.model) {
      hydraNewMeta.model = opts.model;
    }
    if (opts.workspace === true) {
      // No label: one is generated per session. The flag is a mode
      // ("work in workspaces"), not a name for a particular workspace.
      //
      // Fail-open deliberately (no `required`): if this tree cannot be
      // isolated, an interactive session should still start, and the
      // response's workspaceError says why. A caller that cannot
      // tolerate a silent fallback (running N agents against one tree)
      // sets required itself.
      hydraNewMeta.workspace = {};
    }
    const sessionNewParams = {
      cwd: ctx.cwd,
      ...(Object.keys(hydraNewMeta).length > 0
        ? { _meta: { [HYDRA_META_KEY]: hydraNewMeta } }
        : {}),
    };
    type SessionNewResult = {
      sessionId: string;
      configOptions?: unknown;
      _meta?: Record<string, unknown>;
    };
    // Wrap session/new so an AUTH_REQUIRED from the child surfaces as a
    // banner (with the registry's onboarding hints) instead of an
    // opaque crash. `r` re-issues with identical params; Esc bubbles
    // back to the picker via the runTuiApp outer loop.
    let authOutcome: AuthRetryOutcome<SessionNewResult>;
    try {
      authOutcome = await runAuthRetryLoop<SessionNewResult>({
        request: () =>
          conn.request("session/new", sessionNewParams) as Promise<SessionNewResult>,
        showBanner: (agentId, onboarding, authMethods) =>
          promptAuthRequiredBanner(term, agentId, onboarding, authMethods, {
            authenticate: (methodId) =>
              conn.request("authenticate", {
                methodId,
                _meta: { [HYDRA_META_KEY]: { agentId } },
              }),
          }),
        resolveOnboarding: async (agentId) => {
          if (!agentId) {
            return undefined;
          }
          try {
            const agents = await listAgents(target);
            const entry = agents.find((a) => a.id === agentId);
            return entry?.onboarding;
          } catch {
            return undefined;
          }
        },
        fallbackAgentId: opts.agentId,
      });
    } catch (err) {
      // Non-auth bring-up failure: the agent process died (bad install,
      // missing module, immediate exit) or the connection dropped during
      // session/new. runAuthRetryLoop only handles AUTH_REQUIRED, so this
      // would otherwise bubble to the fatal top-level catch and exit the
      // whole TUI. Report the reason and stay alive — retry the same
      // agent, or fall back to the picker to choose another.
      term.grabInput(false);
      writeDebugLine({ src: "grab", site: "runSession.session-new-failed", on: false });
      void stream.close().catch(() => undefined);
      const message = err instanceof Error ? err.message : String(err);
      writeDebugLine({
        src: "session-new-failed",
        agentId: opts.agentId ?? null,
        message,
      });
      installStatus.finalize();
      const outcome = await promptStartupFailureBanner(term, opts.agentId, message, {
        canGoBack: !opts.forceNew || returnToSessionId !== undefined,
        ...(returnToSessionId !== undefined ? { backLabel: "back" } : {}),
      });
      if (outcome === "cancel") {
        return null;
      }
      const nextOpts: TuiOptions = { ...opts };
      delete nextOpts.sessionId;
      delete nextOpts.resume;
      if (outcome === "retry") {
        // Re-attempt the same agent directly (skip the picker): forceNew
        // + the existing agentId re-enters resolveSession's --new path.
        nextOpts.forceNew = true;
        if (returnToSessionId !== undefined) {
          nextOpts.returnToSessionId = returnToSessionId;
        }
      } else {
        // "back": to the session ^N was pressed in, else to the picker.
        if (returnToSessionId !== undefined) {
          nextOpts.sessionId = returnToSessionId;
          delete nextOpts.initialPrompt;
          delete nextOpts.initialAttachments;
          delete nextOpts.model;
          delete nextOpts.newHost;
        }
        delete nextOpts.forceNew;
        delete nextOpts.agentId;
      }
      return nextOpts;
    }
    if (authOutcome.kind === "cancel") {
      term.grabInput(false);
      writeDebugLine({ src: "grab", site: "runSession.auth-cancel", on: false });
      void stream.close().catch(() => undefined);
      return null;
    }
    if (authOutcome.kind === "back") {
      term.grabInput(false);
      writeDebugLine({ src: "grab", site: "runSession.auth-back", on: false });
      void stream.close().catch(() => undefined);
      // Re-enter the outer loop with sessionId/forceNew/resume cleared
      // so resolveSession re-shows the picker. agentId is cleared so
      // the user can choose a different agent on retry; their original
      // pick is still recoverable via the agent picker.
      const nextOpts: TuiOptions = { ...opts };
      delete nextOpts.sessionId;
      delete nextOpts.forceNew;
      delete nextOpts.resume;
      delete nextOpts.agentId;
      return nextOpts;
    }
    const created = authOutcome.result;
    // Modal teardown wiped the install status line; repaint it so the
    // user sees the launch label again while session bring-up continues.
    installStatus.write(launchLabelBase);
    resolvedSessionId = created.sessionId;
    publishActiveHydraSession(resolvedSessionId);
    exitHint.sessionId = resolvedSessionId;
    exitHint.readonly = false;
    const hydraMeta = extractHydraMeta(created._meta ?? undefined);
    // session/new is a core spec method, so the daemon delivers our
    // clientId under _meta["hydra-acp"] rather than top-level.
    if (hydraMeta.clientId) {
      ownClientId = hydraMeta.clientId;
    }
    applyResponseMeta(hydraMeta, created.configOptions);
  } else {
    // Hydra-specific attach options (readonly / drip pacing) and the
    // resume hint all ride under _meta["hydra-acp"] — session/attach
    // carries only RFD #533's own fields at the top level.
    const attachHydraMeta: Record<string, unknown> = {};
    if (opts.readonly === true) {
      attachHydraMeta.readonly = true;
    }
    // The lean ref form is a win regardless of showFileUpdates: tool stdout
    // blobs are never fetched (nothing renders them), and only edit diffs
    // are pulled — lazily on expand in "edit" mode, or as they render in
    // "diff" mode. Either way it ships less than inline (which carries all
    // stdout too).
    if (config.tui.toolContent === "references") {
      attachHydraMeta.toolContent = "references";
    }
    if (opts.drip === true) {
      attachHydraMeta.replayMode = "drip";
      if (opts.dripSpeed !== undefined) {
        attachHydraMeta.dripSpeed = opts.dripSpeed;
      }
    }
    // Forward the user-chosen cwd via a full resume hint. An empty
    // upstreamSessionId routes through doResurrectFromImport
    // (first-launch imports); a real one takes the normal session/load
    // path (repairing a local session whose recorded cwd is gone).
    // Either way the daemon resurrects with this cwd instead of the
    // stale recorded one.
    if (ctx.resumeHint !== undefined) {
      attachHydraMeta.resume = {
        upstreamSessionId: ctx.resumeHint.upstreamSessionId,
        agentId: ctx.resumeHint.agentId,
        cwd: ctx.resumeHint.cwd,
      };
    }
    type SessionAttachResult = {
      sessionId: string;
      clientId?: string;
      configOptions?: unknown;
      _meta?: Record<string, unknown>;
    };
    let attached: SessionAttachResult;
    try {
      attached = (await conn.request("session/attach", {
        sessionId: ctx.sessionId,
        historyPolicy: "full",
        clientInfo: { name: "hydra-acp-tui", version: HYDRA_VERSION },
        ...(Object.keys(attachHydraMeta).length > 0
          ? { _meta: { [HYDRA_META_KEY]: attachHydraMeta } }
          : {}),
      })) as SessionAttachResult;
    } catch (err) {
      // Resurrecting a cold session spawns its agent, which can fail.
      term.grabInput(false);
      writeDebugLine({ src: "grab", site: "runSession.session-attach-failed", on: false });
      void stream.close().catch(() => undefined);
      installStatus.finalize();
      const message = err instanceof Error ? err.message : String(err);
      writeDebugLine({
        src: "session-attach-failed",
        sessionId: ctx.sessionId,
        message,
      });
      // No agentId: opts.agentId can still name the session switched away from.
      const outcome = await promptStartupFailureBanner(term, undefined, message);
      if (outcome === "cancel") {
        return null;
      }
      const nextOpts: TuiOptions = { ...opts };
      delete nextOpts.forceNew;
      delete nextOpts.resume;
      if (outcome === "retry") {
        nextOpts.sessionId = ctx.sessionId;
        nextOpts.cwd = ctx.cwd;
        if (ctx.resumeHint !== undefined) {
          nextOpts.resumeHint = ctx.resumeHint;
        }
      } else {
        delete nextOpts.sessionId;
        delete nextOpts.agentId;
        delete nextOpts.resumeHint;
        delete nextOpts.jumpToRecordedAt;
      }
      return nextOpts;
    }
    resolvedSessionId = attached.sessionId;
    publishActiveHydraSession(resolvedSessionId);
    if (attached.clientId) {
      ownClientId = attached.clientId;
    }
    exitHint.sessionId = resolvedSessionId;
    exitHint.readonly = opts.readonly === true;
    const hydraMeta = extractHydraMeta(attached._meta ?? undefined);
    attachJustResurrected = hydraMeta.resurrected === true;
    applyResponseMeta(hydraMeta, attached.configOptions);
  }

  const historyFile = paths.tuiHistoryFile(resolvedSessionId);
  const globalHistoryFile = paths.globalTuiHistoryFile();
  let history = await loadHistory(historyFile).catch(() => []);
  let globalHistory = await loadHistory(globalHistoryFile).catch(() => []);
  // The global file is append-only, so a long-lived install may grow
  // past the cap on disk. Tail it once at load so the in-memory view
  // (and any dispatcher walk we build from it) stays bounded.
  if (globalHistory.length > config.tui.promptHistoryMaxEntries) {
    globalHistory = globalHistory.slice(globalHistory.length - config.tui.promptHistoryMaxEntries);
  }
  // Parallel to `history` but stores the placeholder form of prompts
  // composed in this process. Used only to build the dispatcher's
  // up-arrow walk so large pastes stay collapsed across submits. Disk
  // files always get the expanded form.
  let displayHistory = [...history];
  const dispatcher = new InputDispatcher({
    history: buildCombinedHistory(globalHistory, displayHistory),
  });
  dispatcherRef = dispatcher;
  const parked = parkedSessions.take(resolvedSessionId);
  const savedDraft = parked?.draft;
  if (opts.initialDraft) {
    dispatcher.setBuffer(opts.initialDraft.text, opts.initialDraft.attachments);
    delete opts.initialDraft;
  } else if (savedDraft) {
    dispatcher.setBuffer(savedDraft.text, savedDraft.attachments);
  }
  // Gates recording of peer user-text events into prompt history.
  // Flipped to true after the initial attach-replay drain completes —
  // before that, replayed user-text events get folded in via a single
  // set-deduped merge so reattaches don't pile up duplicates of past
  // prompts the daemon replayed again.
  let livePeerHistoryRecording = false;
  // Push the help hints' collapse state to the screen. Called from every
  // place `history` grows: a submitted prompt, and the attach-replay merge
  // that folds in prompts other clients sent — which for a session this
  // TUI has never typed in is the entire count, so without it a long-lived
  // session would come up showing onboarding hints.
  const syncHintsExhausted = (): void => {
    screenRef?.setBanner({
      hintsExhausted: hintsExhausted(
        history.length,
        config.tui.composer.hintTurns,
      ),
    });
  };
  // Funnel: every place a new prompt becomes part of history goes
  // through here so the per-session list, the global list, the
  // dispatcher view, and both files stay in sync.
  // `entry` is the wire form (paste placeholders expanded) — what disk
  // and the daemon see. `displayEntry` is the as-typed form with paste
  // placeholders intact; it feeds the dispatcher's up-arrow walk so
  // recall stays compact in this session. Equal when no large pastes.
  const recordHistoryEntry = (entry: string, displayEntry?: string): void => {
    const trimmed = entry.replace(/\n+$/, "");
    if (trimmed.length === 0) {
      return;
    }
    const trimmedDisplay = (displayEntry ?? entry).replace(/\n+$/, "");
    const nextSession = appendEntry(history, trimmed);
    const sessionChanged = nextSession !== history;
    history = nextSession;
    // displayHistory mirrors per-session writes one-for-one. appendEntry
    // de-dupes against the consecutive previous entry; passing the
    // display form keeps the two arrays index-aligned.
    displayHistory = appendEntry(displayHistory, trimmedDisplay);
    const nextGlobal = appendEntry(globalHistory, trimmed, config.tui.promptHistoryMaxEntries);
    const globalChanged = nextGlobal !== globalHistory;
    globalHistory = nextGlobal;
    dispatcher.setHistory(buildCombinedHistory(globalHistory, displayHistory));
    if (sessionChanged) {
      saveHistory(historyFile, history).catch(() => undefined);
    }
    if (globalChanged) {
      appendHistoryLine(globalHistoryFile, trimmed).catch(() => undefined);
    }
    // This prompt may be the one that retires the help hints. Also drops
    // any keyboard reveal: the user has driven a turn, so whatever they
    // were fishing for they found.
    syncHintsExhausted();
    screenRef?.clearHintReveal();
  };
  // A turn the replay counted that the daemon says is not running: one cut
  // off by a crash or restart, whose turn_complete was never recorded.
  // Dropped here, before the first paint, or every attach flashes busy
  // until the post-drain reconcile below catches it.
  if (initialTurnStartedAt === undefined && pendingTurns > 0) {
    adjustPendingTurns(-pendingTurns);
  }
  // Replay catch-up: history replay may have already incremented
  // pendingTurns before the dispatcher existed (notification handler
  // skips the dispatcher call when dispatcherRef is null). If we're
  // attaching mid-turn, propagate that state now so ^C correctly maps
  // to cancel instead of falling through to exit.
  if (pendingTurns > 0) {
    dispatcher.setTurnRunning(true);
  }

  // Own prompts still awaiting their session/prompt response, oldest first.
  // A list rather than a single slot: queueing a prompt behind a turn that is
  // still running must not displace the running turn's cancel closure. When it
  // did, ^C landed on the queued entry (starting its ladder over from soft
  // cancel) and the running turn became unreachable from the keyboard for the
  // rest of its life, which is exactly the state a wedged turn puts the user
  // in. head = the turn the daemon is actually executing, so that is the one
  // every cancel path drives.
  const turnsInFlight: {
    text: string;
    attachments: Attachment[];
    cancel: () => void;
  }[] = [];
  // Text + chips staged by an Escape cancel: applied to the prompt
  // buffer when the worker drains, but only if the buffer is still
  // empty (so we never clobber something the user typed in the
  // meantime).
  let pendingPrefill: { text: string; attachments: Attachment[] } | null =
    null;
  let authInProgress = false;

  // Tell the wrap/truncate engine how this terminal draws ambiguous-width
  // glyphs before any line is measured, so the column budget matches the
  // render (prevents right-margin bleed on ambiguous-wide terminals).
  setAmbiguousWide(
    resolveAmbiguousWide(config.tui.ambiguousWidth, process.env, probedAmbiguousWide),
  );
  // Bound expanded-diff context so full-file edit payloads (e.g. pi's ACP
  // diff blocks) render a hunk around the change, not the whole file.
  setDiffContextLines(config.tui.diffContextLines);

  // ^Z (SIGTSTP) suspend support. Set up here so the onSuspend closure
  // can call screen.stop() / screen.start() once `screen` is bound below.
  // Wired into Screen via the onSuspend option. SIGCONT is listened on
  // process and the teardown path removes both listeners.
  // Skipped on Windows — no job-control signals there.
  let suspendInProgress = false;
  let screen!: Screen;
  const onSigCont = (): void => {
    if (!suspendInProgress) {
      return;
    }
    suspendInProgress = false;
    // Re-enter alt, re-grab input, repaint from model state. screen.start()
    // is idempotent in the "already started" sense (it returns early if
    // started=true), but at this point stop() has flipped it back to
    // false, so this runs the full setup path.
    screen.start();
  };
  const onSuspend = (): void => {
    if (suspendInProgress) {
      return;
    }
    suspendInProgress = true;
    // Full tear-down: bracketed paste off, mouse off, grabInput(false),
    // emergencyTerminalReset (which leaves the alt screen), fullscreen(false),
    // and a trailing newline so we land cleanly under any host shell job-
    // control message.
    screen.stop();
    // Raise SIGTSTP on ourselves. We don't have a handler installed for
    // it (only for SIGCONT), so Node lets the kernel apply the default
    // action and stop the process. When the user `fg`s us, SIGCONT
    // delivery fires onSigCont() above.
    process.kill(process.pid, "SIGTSTP");
  };
  if (process.platform !== "win32") {
    process.on("SIGCONT", onSigCont);
  }

  const openFile = resolveOpenFileCommand(config.tui.openFileCommand);

  screen = new Screen({
    term,
    scriptOutputs: lastScriptOutputs,
    dispatcher,
    hotkeys: Object.keys(config.tui.hotkeys),
    repaintThrottleMs: config.tui.repaintThrottleMs,
    maxScrollbackLines: config.tui.maxScrollbackLines,
    mouse: viewPrefs.mouseEnabled,
    inAppSelection: viewPrefs.inAppSelectionEnabled,
    selectionClipboard: config.tui.selectionClipboard,
    openFileCommand: openFile?.argv,
    openFileSource: openFile?.source,
    openFileInTerminal: config.tui.openFileInTerminal,
    progressIndicator: config.tui.progressIndicator,
    readonly: opts.readonly === true,
    // Folding a gadget stops its polling; unfolding has to start it again
    // and prime it, or the newly revealed block shows the state it had
    // when it was folded until the next slow tick lands.
    onSidebarCollapseChange: (gadget, collapsed) => {
      viewPrefs.sidebarCollapsed = screenRef?.sidebarCollapsedIds() ?? [];
      if (collapsed) {
        return;
      }
      if (gadget === "git") {
        pollGitOnce();
      } else if (gadget === "sessions") {
        publishLiveSessions();
      } else if (gadget === "resources") {
        // Drop the CPU baseline: it was taken before the fold, so
        // differencing against it would spread however long the gadget
        // spent hidden across one interval.
        startResourceSampling();
      }
      refreshSidebarSnapshot();
    },
    onSuspend: process.platform !== "win32" ? onSuspend : undefined,
    // Content width changed (resize, or a sidebar toggle). Re-render the
    // blocks whose FormattedLines have the old width baked in.
    onLayoutChange: () => {
      reflowWidthSensitiveBlocks();
    },
    // Click a collapsed/expanded scrollback block to toggle just that one
    // block (the ^O dialog toggles all blocks of a type session-wide).
    // Routes by key prefix to the matching per-block override.
    onBlockClick: (key: string, rowOffset: number, subKey: string | null) => {
      handleBlockClick(key, rowOffset, subKey);
    },
    // Double-click on a keyed block: try to open the file the block is
    // *about* (a tool's recorded path, an edit diff's target) via the
    // configured tui.openFileCommand. The app has authoritative info
    // here that the screen's row-text scan would only approximate;
    // returning true claims the gesture so the screen skips its own
    // open-file scan and the word-snap copy fallback. Returning false
    // lets the screen fall through to its row-text scan.
    // Click a hydra://sessions/<id> link in scrollback to jump to that
    // session. Returns true to claim the gesture (skip word-snap copy).
    onHydraLinkClick: (sessionId: string): boolean => {
      void switchToSessionById(sessionId);
      return true;
    },
    // Lazy-load deferred (references-mode) diff bodies only when the block
    // scrolls into view.
    onBlockVisible: (key: string) => {
      handleBlockVisible(key);
    },
    // Hover scope: thought blocks click as a whole contiguous run (a
    // click on any member expands them together), so the hover highlight
    // should preview that grouping. For a collapsed run anchored under
    // its lead, return the saved member list directly; for expanded
    // thoughts, recompute the contiguous run on the fly.
    onHoverRun: (key: string): Set<string> | null => {
      if (!key.startsWith("thought:")) return null;
      const saved = collapsedThoughtRuns.get(key);
      if (saved !== undefined && saved.length > 0) {
        return new Set(saved);
      }
      const run = screen.contiguousRun(key, new Set(renderedThoughts.keys()));
      return run.length > 0 ? new Set(run) : null;
    },
    // Middle-click pastes the PRIMARY selection, matching native terminal
    // behavior: when mouse capture is on, the terminal can't do its own
    // middle-click paste, so we read PRIMARY and paste text into the
    // prompt. Fires on press to match the X11 middle-down convention and
    // reuses the same effect + read-only gate as the ^V keybinding.
    // Chrome-bar fields that map to an application effect. The
    // self-contained ones ("copy" a value, "open" a path) are handled
    // inside Screen and never arrive here. Routing these through
    // handleEffect keeps clicks and hotkeys on one path, readonly gate
    // included.
    onBarAction: (action, value) => {
      if (action === "toggle-mode") {
        void handleModeToggle(true);
        return;
      }
      if (action === "rename-session") {
        // `value` is the untruncated title the chunk was painted from.
        openTitleForm(value);
        return;
      }
      // The chooser reads the live ConfigOption, so the chunk's painted
      // value is irrelevant here: only which dimension was clicked.
      if (action === "choose-model") {
        openConfigChooser("model");
        return;
      }
      if (action === "choose-agent") {
        openConfigChooser("agent");
        return;
      }
      if (action === "choose-mode") {
        openConfigChooser("mode");
        return;
      }
      if (action === "choose-config") {
        openConfigChooser(value);
        return;
      }
      const effect: InputEffect =
        action === "switch-session"
          ? { type: "switch-session" }
          : action === "detach"
            ? { type: "exit" }
            : action === "toggle-options"
              ? { type: "toggle-options" }
              : { type: "show-help" };
      if (opts.readonly === true && isReadonlyForbiddenEffect(effect)) {
        return;
      }
      handleEffect(effect);
    },
    onFormClick: (target) => onFormClick(target),
    onPermissionClick: (target) => onPermissionClick(target),
    onCompactionClick: (target) => onCompactionClick(target),
    onHelpClick: () => screen.setHelpPrompt(null),
    onMouse: (ev) => {
      if (ev.kind !== "press" || ev.button !== "middle") {
        return;
      }
      const effect: InputEffect = {
        type: "attachment-request",
        source: "primary",
      };
      if (opts.readonly === true && isReadonlyForbiddenEffect(effect)) {
        return;
      }
      handleEffect(effect);
    },
    onKey: (events: KeyEvent[]) => {
      // Diagnostic: log every interceptor that swallows a key (returns
      // true). Only fires for "key" events (ignores plain char input to
      // keep the noise floor low). A ^P that produces a swallow entry
      // here identifies which modal flag was stuck active.
      for (const ev of events) {
        if (compactionPromptActive && tryHandleCompactionPromptKey(ev)) {
          if (ev.type === "key") {
            writeDebugLine({ src: "key-swallowed", site: "compactionPrompt", name: ev.name });
          }
          continue;
        }
        if (pendingPermission && tryHandlePermissionKey(ev)) {
          if (ev.type === "key") {
            writeDebugLine({ src: "key-swallowed", site: "permission", name: ev.name });
          }
          continue;
        }
        if (tryHandleHelpKey(ev)) {
          if (ev.type === "key") {
            writeDebugLine({ src: "key-swallowed", site: "help", name: ev.name });
          }
          continue;
        }
        // The one form slot: ^O options, ^Q questions, the title field, a
        // config chooser. Placed after the modals that can take the prompt
        // area away from it (see Screen.drawPrompt's order): while one of
        // those is up the form isn't visible, so the keys belong to it.
        if (tryHandleFormKey(ev)) {
          if (ev.type === "key") {
            writeDebugLine({
              src: "key-swallowed",
              site: `form:${formOwner ?? "none"}`,
              name: ev.name,
            });
          }
          continue;
        }
        if (tryHandleScrollbackSearchKey(ev)) {
          if (ev.type === "key") {
            writeDebugLine({ src: "key-swallowed", site: "scrollbackSearch", name: ev.name });
          }
          continue;
        }
        if (tryHandleCompletionKey(ev)) {
          if (ev.type === "key") {
            writeDebugLine({ src: "key-swallowed", site: "completion", name: ev.name });
          }
          continue;
        }
        if (tryHandleBtwCloseKey(ev)) {
          if (ev.type === "key") {
            writeDebugLine({ src: "key-swallowed", site: "btwClose", name: ev.name });
          }
          continue;
        }
        // Esc in a transcript opened from a find hit goes back to the
        // find results so the next hit is one key away. Ahead of
        // the scrolled-back snap: opening at a match is always scrolled back.
        if (
          ev.type === "key" &&
          ev.name === "escape" &&
          opts.readonly === true &&
          pickerPrefs.findReturnSessionId === resolvedSessionId
        ) {
          void switchSession(true).catch(() => undefined);
          continue;
        }
        // Escape while scrolled back snaps the viewport to the bottom
        // instead of falling through to the composer. Runs after modal /
        // overlay / search interceptors so they keep priority, but
        // before the dispatcher so a one-tap Escape doesn't also cancel
        // an in-flight turn — the user's intent here is "get me back to
        // live", not "cancel".
        if (
          ev.type === "key" &&
          ev.name === "escape" &&
          screen.isScrolledBack()
        ) {
          screen.scrollToBottom();
          continue;
        }
        // Drag-and-drop file paths are intercepted before the
        // dispatcher sees them — they're not text edits, they're an
        // async file-read that ends in addAttachment().
        if (ev.type === "attachment-paths") {
          void handleAttachmentPaths(ev.paths);
          continue;
        }
        if (
          (ev.type === "key" || ev.type === "hotkey") &&
          tryHandleUserHotkey(ev.name)
        ) {
          writeDebugLine({ src: "key-swallowed", site: "userHotkey", name: ev.name });
          continue;
        }
        const effects = dispatcher.feed(ev);
        for (const effect of effects) {
          // Read-only mode: drop effects that mutate session state
          // (send, amend, queue-edit/remove, plan-toggle,
          // attachment-request). Navigation, search, exit, redraw,
          // ^P switch-session, ^T next-live, ^R escalate-search,
          // ^D exit, ^C cancel — all pass through. The dispatcher
          // still owns text accumulation for its internal buffer,
          // but since the composer never renders (promptRows()
          // returns 0 in readonly mode), the typed characters are
          // invisible and the user can't fire send anyway. The
          // daemon's deny check is the safety net for any effect
          // that does slip through to a state-changing JSON-RPC.
          if (opts.readonly === true && isReadonlyForbiddenEffect(effect)) {
            continue;
          }
          handleEffect(effect);
        }
      }
      refreshCompletions();
      // Surface the prompt-history reverse-search query (when one is
      // engaged) in the banner's right slot — it's otherwise invisible
      // since the prompt area shows only the matched history entry.
      screen.setBannerSearchIndicator(
        dispatcher.state().historySearchQuery,
      );
      screen.setAttachments(dispatcher.state().attachments);
      screen.refreshPrompt();
    },
  });
  // Make Screen visible to closures that can run during the attach
  // handshake (notably adjustPendingTurns via conn.onNotification).
  screenRef = screen;

  // Marks the session read when the person can see this pane: on attach,
  // when a turn ends, and when the pane comes back into view. A pane with no
  // input for READ_IDLE_MS is left unread for an active client to mark.
  const READ_IDLE_MS = config.tui.readIdleSeconds * 1_000;
  let lastInputAt = Date.now();
  const isReadIdle = (now = Date.now()): boolean =>
    READ_IDLE_MS > 0 && now - lastInputAt > READ_IDLE_MS;
  const markReadIfSeen = (): void => {
    const sessionId = resolvedSessionId;
    if (sessionId === null || isReadIdle()) {
      return;
    }
    void paneInView({ terminalFocused: screen.isTerminalFocused(), host: terminalHost() }).then((seen) => {
      if (seen) {
        void markSessionRead(target, sessionId);
      }
    });
  };

  // Tells the daemon how long a person stays behind this pane, so a form no
  // client can show waits for one instead of being cancelled. A lease the
  // daemon expires on its own: going idle needs no message, only focus loss
  // sends an explicit away.
  const PRESENCE_UNLIMITED_IDLE_MS = 120_000;
  let presenceSentUntil = 0;
  let presenceSentSpan = 0;
  const sendPresence = (): void => {
    const sessionId = resolvedSessionId;
    if (sessionId === null || sessionId === "__new__") {
      return;
    }
    void paneInView({ terminalFocused: screen.isTerminalFocused(), host: terminalHost() }).then((seen) => {
      const now = Date.now();
      const left = READ_IDLE_MS > 0 ? lastInputAt + READ_IDLE_MS - now : PRESENCE_UNLIMITED_IDLE_MS;
      const span = seen && left > 0 ? left : null;
      presenceSentSpan = span ?? 0;
      presenceSentUntil = span === null ? 0 : now + span;
      void conn.request("hydra-acp/session/presence", { sessionId, presentForMs: span }).catch(() => undefined);
    });
  };
  // Input keeps the lease alive; resend only once half of it is used up.
  const refreshPresence = (now: number): void => {
    if (presenceSentUntil - now > presenceSentSpan / 2) {
      return;
    }
    sendPresence();
  };

  // Keep the plan block anchored at the bottom of its turn. Without this
  // the plan stays wherever it was first emitted (often near the top of
  // the turn, above all subsequent tool calls / agent text), forcing the
  // user to scroll up to see the current entries. The screen floats the
  // sticky block back to the tail on every append/upsert; each turn
  // boundary disarms it again, and renderPlanBlock re-arms when the next
  // plan event lands.
  screen.setStickyBottomKey("plan");

  // Slash-command completion. Built-ins listed here are TUI-only verbs
  // handled locally in handleBuiltinCommand (so they never reach the
  // daemon). /hydra verbs and the agent's own commands both arrive via
  // available_commands_update — the daemon merges its /hydra registry
  // with whatever the agent advertises, so we just consume that channel.
  const builtinCommands: AvailableCommand[] = [
    { name: "/help", description: "Show TUI built-in commands" },
    { name: "/quit", description: "Exit the TUI" },
    { name: "/clear", description: "Clear scrollback" },
    { name: "/auth", description: "Sign in again for this session's agent" },
    { name: "/sessions", description: "List sessions" },
    { name: "/resume", description: "Switch sessions (open the picker)" },
    {
      name: "/session",
      description: "Switch session: /session <id|next|prev> (no arg opens picker)",
    },
    {
      name: "/rename",
      description: "Rename this session (alias for /hydra title): /rename [title]",
    },
    {
      name: "/title",
      description: "Rename this session: /title [title] (no arg opens the field)",
    },
    {
      name: "/model",
      description: "Switch model: /model [model-id] (no arg opens the picker)",
    },
    {
      name: "/mode",
      description: "Switch mode: /mode [mode-id] (no arg opens the picker)",
    },
    {
      name: "/agent",
      description: "Switch agent: /agent [agent-id] (no arg opens the picker)",
    },
    { name: "/btw", description: "Run an ancillary forked session: /btw <prompt> (no args toggles the last overlay)" },
    {
      name: "/export",
      description: "Export this session as a markdown transcript: /export [path]",
    },
  ];
  // Seeded from the attach/new response _meta so the slash-completion
  // palette is populated before any history replay or live update.
  let agentCommands: AvailableCommand[] = initialCommands ?? [];
  // Available modes advertised by the agent. Used by Shift+Tab to cycle.
  let agentModes: AvailableMode[] = initialModes ?? [];
  // The unified config-options snapshot (model / mode / agent, plus
  // anything else the agent advertises), seeded from the session/new +
  // attach response and kept fresh by config_option_update notifications.
  // Drives every chooser and the /model, /mode and /agent commands.
  let agentConfigOptions: ConfigOption[] = initialConfigOptions ?? [];

  const allCommands = (): AvailableCommand[] => {
    const seen = new Set<string>();
    const out: AvailableCommand[] = [];
    for (const c of [...builtinCommands, ...agentCommands]) {
      if (seen.has(c.name)) {
        continue;
      }
      seen.add(c.name);
      out.push(c);
    }
    return out;
  };

  const currentCompletions = (): AvailableCommand[] => {
    const { buffer, row, col } = dispatcher.state();
    // Multi-line buffer (typical of pastes) is never a slash command.
    if (buffer.length > 1 || row !== 0) {
      return [];
    }
    const head = commandHead(buffer[0] ?? "", col);
    const matches = matchCommands(allCommands(), head);
    // An exact command name means the user is done picking.
    if (matches.length === 1 && commandWords(matches[0]!.name) === head) {
      return [];
    }
    return matches;
  };

  // File-path completions surfaced after the last Tab press. Held in this
  // closure (rather than recomputed by currentCompletions) because they're
  // a one-shot reaction to Tab — refreshCompletions prefers slash-command
  // matches, then these, and any non-Tab key clears them so the list doesn't
  // linger as the user keeps typing.
  let fileCompletions: CompletionItem[] = [];

  const refreshCompletions = (): void => {
    const slash = currentCompletions();
    if (slash.length > 0) {
      fileCompletions = [];
      screen.setCompletions(slash);
      return;
    }
    screen.setCompletions(fileCompletions);
  };

  const tryHandleCompletionKey = (ev: KeyEvent): boolean => {
    if (ev.type !== "key" || ev.name !== "tab") {
      if (ev.type === "key") {
        if (ev.name === "up" || ev.name === "down") {
          if (tabCompleter.step(ev.name === "down" ? 1 : -1)) {
            return true;
          }
        }
        if (ev.name === "enter" && tabCompleter.accept()) {
          return true;
        }
        if (
          (ev.name === "escape" || ev.name === "ctrl-c") &&
          tabCompleter.cancel()
        ) {
          return true;
        }
        // Backspace straight after a completion takes the expansion back.
        if (ev.name === "backspace" && tabCompleter.undo()) {
          return true;
        }
      }
      // Any other key dismisses a lingering list and ends a cycle.
      tabCompleter.reset();
      return false;
    }
    // Slash-command completion takes precedence when the first line is a
    // /command.
    const matches = currentCompletions();
    // Swallow Tab while the overlay is open, unless slash completion has a
    // candidate for it.
    if (screen.isOverlayOpen() && matches.length === 0) {
      return true;
    }
    if (matches.length > 0) {
      fileCompletions = [];
      const { buffer, col } = dispatcher.state();
      const next = computeTabCompletion({
        matches: matches.map((m) => m.name),
        firstLine: buffer[0] ?? "",
        col,
      });
      if (next === null) {
        return true;
      }
      dispatcher.replaceFirstLine(next);
      return true;
    }
    // Otherwise, try completing a file path under the cursor. Falling
    // through (returning false) lets the dispatcher handle Tab as indent.
    return tabCompleter.tab();
  };

  // "@token" -> cwd-relative file, recorded when Tab commits a mention.
  const completedMentions = new Map<string, MentionTarget>(savedDraft?.mentions);

  const buildPromptBlocks = (
    text: string,
    attachments: Attachment[],
  ): Array<Record<string, unknown>> => {
    const blocks: Array<Record<string, unknown>> = [];
    if (text.length > 0) {
      blocks.push({ type: "text", text });
    }
    for (const a of attachments) {
      blocks.push({ type: "image", data: a.data, mimeType: a.mimeType });
    }
    for (const link of mentionBlocks(text, completedMentions, resolvedCwd)) {
      blocks.push({ ...link });
    }
    return blocks;
  };

  // See "sessions" below; declared here because @-mentions read them first.
  let sessionRows: DiscoveredSession[] = viewPrefs.sessionRows;
  let sessionStreamHealthy = false;

  // The session stream's rows, once any have arrived; a full read only
  // before the first. Warmed now so the first "@" has sessions to offer.
  const sessionSource = createSessionSource(async () =>
    viewPrefs.sessionCursor !== undefined ? sessionRows : listSessions(target),
  );
  void sessionSource.get();

  const tabCompleter = createTabCompleter(
    {
      cwd: () => resolvedCwd,
      isRemote: () => sessionIsRemote,
      state: () => dispatcher.state(),
      replaceRange: (start, end, text) => {
        dispatcher.replaceRangeOnCurrentLine(start, end, text);
      },
      showListing: (items) => {
        fileCompletions = items;
      },
      recordMention: (token, mentioned) => {
        completedMentions.set(token, mentioned);
      },
    },
    {
      completeMention: (token, cwd) => {
        if (!token.startsWith("@")) {
          return null;
        }
        const sessions = sessionCandidates(
          token.slice(1).replace(/\\ /g, " "),
          sessionSource.get(),
          { excludeId: resolvedSessionId ?? undefined },
        );
        return completeAtMention(token, cwd, listProjectFiles, undefined, sessions);
      },
      completePath: completePathToken,
    },
  );

  // Idempotent. An in-flight answer is interrupted, not killed, so the fork
  // stays reusable; a fork that is no longer reusable is just dropped.
  stashBtw = (): void => {
    const side = currentSidechain;
    currentSidechain = null;
    btwStartGen += 1;
    const forkId = btwSessionId;
    btwSessionId = null;
    const buffer = btwBuffer;
    btwBuffer = null;
    if (forkId === null || buffer === null || resolvedSessionId === "__new__") {
      side?.cancel();
      return;
    }
    const state = screen.getBtwOverlayState();
    let style = state.style;
    let label = state.label;
    if (side) {
      void side.interrupt();
      style = "cancelled";
      label = "cancelled";
    }
    const prev = parkedSessions.take(resolvedSessionId);
    const evicted = parkedSessions.update(
      resolvedSessionId,
      {
        ...prev,
        btw: {
          forkId,
          buffer,
          seenSeq: btwSeenSeq,
          open: state.open,
          usage: state.usage,
          label,
          style,
        },
      },
      config.tui.parkedSessionsMax,
    );
    if (prev?.btw !== undefined && prev.btw.forkId !== forkId) {
      void killSession(target, prev.btw.forkId).catch(() => undefined);
    }
    killParkedForks(target, evicted.map(([, p]) => p));
  };

  const stashed = parked?.btw;
  if (stashed !== undefined) {
    btwSessionId = stashed.forkId;
    btwSeenSeq = stashed.seenSeq;
    btwBuffer = stashed.buffer;
    const restored = stashed.buffer;
    restored.on("changed", () => {
      if (restored === btwBuffer) {
        screen.setBtwOverlayContent(restored.getLines());
      }
    });
    screen.openBtwOverlay();
    screen.setBtwOverlayContent(restored.getLines());
    screen.setBtwOverlayMeta({ sessionId: stashed.forkId });
    if (stashed.usage !== undefined) {
      screen.setBtwOverlayMeta({ usage: stashed.usage });
    }
    screen.setBtwOverlayStatus({ label: stashed.label, style: stashed.style });
    if (!stashed.open) {
      screen.closeBtwOverlay();
    }
  }

  // Closing cancels an answer in progress but keeps the fork, so a bare
  // /btw can bring the conversation back.
  const dismissBtwOverlay = (): void => {
    if (currentSidechain) {
      void currentSidechain.interrupt();
      currentSidechain = null;
      screen.setBtwOverlayStatus({ label: "cancelled", style: "cancelled" });
    }
    screen.closeBtwOverlay();
  };

  // ESC / ^C always dismisses the btw overlay when it's open, regardless
  // of pane focus or dispatcher state. Runs before dispatcher.feed so we
  // don't rely on the dispatcher emitting a cancel effect — it only does
  // so in certain states (in-flight turn, prompt buffer non-empty, etc.),
  // which made ESC feel unresponsive to the overlay in other states.
  const tryHandleBtwCloseKey = (ev: KeyEvent): boolean => {
    if (!screen.isOverlayOpen()) {
      return false;
    }
    if (ev.type !== "key") {
      return false;
    }
    if (ev.name !== "escape" && ev.name !== "ctrl-c") {
      return false;
    }
    dismissBtwOverlay();
    return true;
  };

  // Scrollback reverse-search: ^r while scrolled back engages a search
  // overlay in the prompt area; subsequent ^r advances to the older match;
  // chars build the term; backspace edits it; ESC/^c cancels (restoring
  // baseline scroll); Enter accepts (keeping viewport on current match).
  // While search is active this predicate owns every keystroke so the
  // dispatcher / completion paths can't see them. Returns false when the
  // event isn't ours to handle (so normal routing continues).
  const tryHandleScrollbackSearchKey = (ev: KeyEvent): boolean => {
    if (!screen.isScrollbackSearchActive()) {
      // Not in search mode — only ^r when scrolled back kicks us in.
      if (ev.type === "key" && ev.name === "ctrl-r" && screen.isScrolledBack()) {
        screen.enterScrollbackSearch();
        screen.updateScrollbackSearchTerm("");
        return true;
      }
      return false;
    }
    // In search mode: own every key.
    if (ev.type === "char") {
      const term = screen.scrollbackSearchTerm() + ev.ch;
      screen.updateScrollbackSearchTerm(term);
      return true;
    }
    if (ev.type === "paste") {
      const term = screen.scrollbackSearchTerm() + ev.text.replace(/\n/g, " ");
      screen.updateScrollbackSearchTerm(term);
      return true;
    }
    if (ev.type === "key") {
      switch (ev.name) {
        case "ctrl-r":
          screen.advanceScrollbackSearch();
          return true;
        case "ctrl-s":
          screen.retreatScrollbackSearch();
          return true;
        case "backspace": {
          const term = screen.scrollbackSearchTerm();
          if (term.length === 0) {
            screen.cancelScrollbackSearch();
          } else {
            screen.updateScrollbackSearchTerm(term.slice(0, -1));
          }
          return true;
        }
        case "enter":
          screen.acceptScrollbackSearch();
          return true;
        case "escape":
        case "ctrl-c":
          screen.cancelScrollbackSearch();
          return true;
        default:
          // Swallow everything else so a stray arrow doesn't fall through
          // to the prompt dispatcher behind the overlay.
          return true;
      }
    }
    return true;
  };

  // Mouse half of the permission modal. Hover selects (so the keyboard and
  // the pointer agree on what Enter would submit), a click on an option
  // submits it, and the hint words do what they say. Every path lands on
  // resolvePermission, the same one the keys use, so the reply is sent once
  // and the modal is torn down identically.
  const onPermissionClick = (target: PermissionClickTarget): void => {
    if (!pendingPermission) {
      return;
    }
    const opts = pendingPermission.options;
    if (target.kind === "hint") {
      if (target.action === "cancel") {
        resolvePermission(null);
        return;
      }
      resolvePermission(opts[pendingPermission.selectedIndex]?.optionId ?? null);
      return;
    }
    const opt = opts[target.index];
    if (!opt) {
      return;
    }
    if (target.select === true) {
      pendingPermission.selectedIndex = target.index;
      refreshPermissionPrompt();
      return;
    }
    resolvePermission(opt.optionId);
  };

  // While a permission is pending the modal owns input: arrow keys navigate,
  // Enter submits, Esc cancels, 1–9 are quick-pick shortcuts. All other
  // keys are dropped so the user can't draft a prompt mid-decision.
  const tryHandlePermissionKey = (ev: KeyEvent): boolean => {
    if (!pendingPermission) {
      return false;
    }
    const opts = pendingPermission.options;
    if (ev.type === "key") {
      switch (ev.name) {
        case "up":
          pendingPermission.selectedIndex = Math.max(
            0,
            pendingPermission.selectedIndex - 1,
          );
          refreshPermissionPrompt();
          return true;
        case "down":
          pendingPermission.selectedIndex = Math.min(
            opts.length - 1,
            pendingPermission.selectedIndex + 1,
          );
          refreshPermissionPrompt();
          return true;
        case "enter": {
          const opt = opts[pendingPermission.selectedIndex];
          if (opt) {
            resolvePermission(opt.optionId);
          }
          return true;
        }
        case "escape":
        case "ctrl-c":
          resolvePermission(null);
          return true;
        default:
          return true;
      }
    }
    if (ev.type === "char" && /^[1-9]$/.test(ev.ch)) {
      const idx = parseInt(ev.ch, 10) - 1;
      const opt = opts[idx];
      if (opt) {
        resolvePermission(opt.optionId);
      }
      return true;
    }
    // Swallow anything else so it doesn't land in the prompt buffer behind
    // the modal.
    return true;
  };

  // User-configured hotkeys from tui.hotkeys. Runs after every other
  // modal/overlay interceptor and before dispatcher.feed, so a
  // configured hotkey PRE-EMPTS whatever the composer/dispatcher would
  // do with that key. Every ctrl-*/alt-* is bound to something (see
  // input.ts) — the least-painful choices are the keys most users don't
  // reach for: ctrl-y (yank), ctrl-underscore (undo composer),
  // alt-underscore (redo composer). Configuring ctrl-c/ctrl-d/ctrl-r/
  // etc. will happily disable the default behavior on that key.
  const tryHandleUserHotkey = (name: string): boolean => {
    const spec = config.tui.hotkeys[name];
    if (!spec) {
      return false;
    }
    if (spec.action !== undefined) {
      const effect: InputEffect = { type: spec.action };
      if (opts.readonly !== true || !isReadonlyForbiddenEffect(effect)) {
        handleEffect(effect);
      }
      return true;
    }
    runUserHotkey(
      { command: spec.command! },
      {
        sessionId: resolvedSessionId,
        cwd: execCwd(),
        agentId: resolvedAgentId || agentInfoName || "",
        baseUrl: target.baseUrl,
        tokenFile: paths.authToken(),
      },
      {
        notify: (msg) => screen.notify(msg),
        cwd: execCwd(),
        emitLines: (out) => {
          screen.appendLines(
            out.map((line) => {
              // Typed as Style rather than string: this mapper used to be
              // cast through `as never`, so a token that no longer existed
              // would have rendered unstyled instead of failing to compile.
              let bodyStyle: Style;
              switch (line.style) {
                case "meta":
                  // The command echo and exit status, not its output.
                  bodyStyle = "muted";
                  break;
                case "stderr":
                case "error":
                  bodyStyle = "tool-status-fail";
                  break;
                default:
                  bodyStyle = "notice";
              }
              return {
                prefix: "  ",
                body: line.text,
                bodyStyle,
              };
            }),
          );
        },
      },
    );
    return true;
  };

  // Display name for the agent. Order matters: `agentInfoName` is the
  // name from the ACP initialize response, and the TUI's ACP peer is the
  // DAEMON, not the agent — so that field reads "hydra" regardless of
  // which agent is actually running. The hydra-side agent id is the real
  // answer; agentInfoName is only a fallback for the degenerate case where
  // we never learned an id.
  //
  // One helper for every surface so the sessionbar and the sidebar can't
  // disagree (they did: the sidebar showed "hydra" while the sessionbar
  // showed "opencode").
  const agentLabel = (): string => resolvedAgentId || agentInfoName || "?";
  const sessionbarAgent = agentLabel();
  // Running usage snapshot — seeded from the daemon's attach _meta so the
  // sessionbar shows tokens/cost immediately on reopen, then merged in
  // place by the usage-update event handler.
  const usage: SessionListUsage = { ...(initialUsage ?? {}) };
  // The install / attach is done; release the pre-screen status line
  // before the alt-screen switch so any trailing OSC 9;4 progress
  // pulse is cleared on terminals that latch it across screens.
  installStatus.finalize();
  // runTuiApp engages the alt screen for the lifetime of the TUI
  // (so the picker lives in there too); skip the per-session toggle.
  // Held until the replay is in, so a session switch shows one complete
  // frame instead of the chrome filling in piece by piece.
  screen.pauseRepaint();
  screen.start({ skipFullscreen: true });
  screen.setHideThoughts(!viewPrefs.showThoughts);
  // Seed the sidebar from config. Gadget list and width first, so the
  // initial paint (if enabled) already has the user's column layout.
  // Slot contents for the three chrome rows (composer.top,
  // composer.bottom, sessionbar). Seeded before the first paint so the
  // bars never flash the built-in layout under a customised config.
  screen.setBarConfig({
    composer: config.tui.composer,
    sessionbar: config.tui.sessionbar,
  });
  // Same expansion Screen just did internally (pure, cheap) so the poller
  // sees the same set of script commands the render path will look up.
  const scriptCommands = collectScriptCommands(
    expandBarConfig({
      composer: config.tui.composer,
      sessionbar: config.tui.sessionbar,
    }),
    config.tui.scriptRefreshMs,
  );
  // Shared by the composer-bar and sidebar-gadget runners below: a
  // script's daemon token, the daemon's own URL, and (when a session is
  // resolved) the session id in the same form the REST API takes it in
  // (e.g. GET /v1/sessions/:id, see the internal call at ~L2881) — so a
  // script can scope its own calls to the session it's running under
  // rather than only ever seeing daemon-wide data.
  const scriptEnvFor = (command: string): Record<string, string> | undefined => {
    const token = scriptTokens.get(command);
    if (token === undefined) {
      return undefined;
    }
    const env: Record<string, string> = {
      HYDRA_ACP_TOKEN: token,
      HYDRA_ACP_DAEMON_URL: target.baseUrl,
    };
    if (resolvedSessionId !== null) {
      env.HYDRA_ACP_SESSION_ID = resolvedSessionId;
    }
    return env;
  };
  if (scriptCommands.size > 0) {
    const scriptRunner = createScriptRunner({
      cwd: execCwd,
      envFor: scriptEnvFor,
      onOutput: (command, output) => screen.setScriptOutput(command, output),
    });
    scriptTicker = setInterval(() => {
      scriptRunner.poll(scriptCommands, Date.now());
    }, 1_000);
    scriptTicker.unref?.();
    // Prime immediately rather than waiting out the first tick.
    scriptRunner.poll(scriptCommands, Date.now());
  }
  // Expanded once, up front: "..." stands in for the 11 builtins (same
  // sentinel relationship the composer bar's own "..." has to its side
  // defaults — see expandSidebarGadgets), so a config can insert one
  // process gadget without retyping the rest.
  const sidebarGadgets = expandSidebarGadgets(config.tui.sidebar.gadgets);
  // Register process gadgets with the renderer BEFORE building the poller
  // below — dueSidebarProcessCommands() calls isSidebarGadgetActive(),
  // which needs SidebarRenderer to already know these ids or the very
  // first "prime immediately" poll would see nothing as configured and
  // silently skip every command.
  screen.setSidebarProcessGadgets(collectSidebarGadgetConfigs(sidebarGadgets));
  screen.setSidebarGadgets(sidebarGadgets.map(sidebarGadgetId));
  // Sidebar process gadgets: same polling shape as the composer bar's, but
  // built directly on the shared runner (not bar/scripts.ts's wrapper) so
  // output keeps its newlines instead of being squashed to one line.
  const sidebarProcessCommands = collectSidebarGadgetCommands(
    sidebarGadgets,
    config.tui.scriptRefreshMs,
  );
  // Which gadget ids a command belongs to — a command shared by two
  // gadgets keeps running as long as at least one of them is active.
  // Matches the git/resources gadgets' own isSidebarGadgetActive gate:
  // a folded (or unconfigured) gadget's script shouldn't shell out for a
  // block nobody is currently reading.
  const sidebarCommandGadgetIds = new Map<string, string[]>();
  for (const gadget of collectSidebarGadgetConfigs(sidebarGadgets)) {
    const ids = sidebarCommandGadgetIds.get(gadget.script) ?? [];
    ids.push(gadget.id);
    sidebarCommandGadgetIds.set(gadget.script, ids);
  }
  const dueSidebarProcessCommands = (): Map<string, number> => {
    const due = new Map<string, number>();
    for (const [command, refreshMs] of sidebarProcessCommands) {
      const ids = sidebarCommandGadgetIds.get(command) ?? [];
      if (ids.some((id) => screen.isSidebarGadgetActive(id))) {
        due.set(command, refreshMs);
      }
    }
    return due;
  };
  if (sidebarProcessCommands.size > 0) {
    const sidebarProcessRunner = createProcessRunner({
      cwd: execCwd,
      envFor: scriptEnvFor,
      sanitize: sanitizeProcessOutput,
      onOutput: (command, output) => screen.setProcessOutput(command, output),
    });
    sidebarProcessTicker = setInterval(() => {
      sidebarProcessRunner.poll(dueSidebarProcessCommands(), Date.now());
    }, 1_000);
    sidebarProcessTicker.unref?.();
    sidebarProcessRunner.poll(dueSidebarProcessCommands(), Date.now());
  }
  // Seeded before the first paint too: a session whose history file is
  // already past the threshold should never flash the hints on its way to
  // collapsing them.
  syncHintsExhausted();
  screen.setSidebarWidth(config.tui.sidebar.width ?? null);
  screen.setSidebarBorder(config.tui.sidebar.border);
  screen.setSidebarSnapshot({
    ...parked?.sidebar?.data,
    lastTurnEndedAt,
    usage: { ...usage },
    model: initialModel ?? null,
    mode: initialMode ?? null,
    configOptions: sidebarConfigOptions(agentConfigOptions),
    // Strip the hydra_session_ prefix the way every other display of a
    // session id does (picker, exit hint, session info). Without this the
    // sidebar's id row was showing the prefix itself.
    sessionId: resolvedSessionId === null
      ? null
      : stripHydraSessionPrefix(resolvedSessionId),
    host: resolvedSessionId === null
      ? null
      : (parseForeignSessionId(resolvedSessionId)?.name ?? null),
    agent: sessionbarAgent,
    workspace:
      initialWorkspace === undefined
        ? null
        : { label: initialWorkspace.label, path: initialWorkspace.path },
  });
  screen.setSessionbar({
    agent: sessionbarAgent,
    // Show the PROJECT plus the workspace label, not the workspace path.
    // resolvedCwd is a hash directory under ~/.hydra-acp for an isolated
    // session, which names no project and so tells the reader nothing.
    cwd: resolvedCwd,
    remote: resolvedRemote,
    ...(initialWorkspace === undefined
      ? {}
      : {
          workspace: {
            label: initialWorkspace.label,
            path: initialWorkspace.path,
            sourceCwd: initialWorkspace.sourceCwd,
          },
        }),
    sessionId: resolvedSessionId,
    title: resolvedTitle,
    model: initialModel,
    usage: { ...usage },
  });
  // Surface initial snapshot state (delivered via _meta on attach) so a
  // late-joining or cold-resurrected client sees the current mode
  // immediately. The banner shows it; no need to also write it into
  // scrollback (that would re-noise every session start).
  if (initialMode) {
    screen.setBanner({ currentMode: initialMode });
  }
  void getPendingUpdate()
    .then((info) => {
      if (info) {
        screen.notify(`↑ ${formatUpdateNoticeLine(info)}`, 30_000);
      }
    })
    .catch(() => undefined);

  let finishSession: ((next: TuiOptions | null) => void) | null = null;
  const sessionDone = new Promise<TuiOptions | null>((resolve) => {
    finishSession = resolve;
  });
  // Send session/cancel to the daemon when the turn isn't ours to settle
  // locally. `turnsInFlight` only holds turns this TUI initiated; on
  // reattach mid-turn, or for a peer-initiated turn, it stays empty while
  // pendingTurns > 0. Sending cancel directly still works — the daemon
  // forwards it to the agent regardless of which client started the turn.
  const cancelRemoteTurn = (): void => {
    conn
      .notify("session/cancel", { sessionId: resolvedSessionId })
      .catch(() => undefined);
    // Deadline backstop. hydra-acp/cancel_failed only fires when the agent
    // answers the cancel with an error frame (opencode-shaped); claude-acp
    // accepts cancels it never honors, so the absence of an error is no
    // evidence the cancel worked. Without a deadline, a wedged agent-side
    // turn reduces every further ^C to a silent no-op with no escalation
    // ever offered. Mirrors the own-turn ack timer in runPrompt.
    if (remoteCancelAckTimer === null) {
      const cancelSentAt = Date.now();
      remoteCancelAckTimer = setTimeout(() => {
        remoteCancelAckTimer = null;
        if (pendingTurns === 0) {
          return;
        }
        // cancel_failed already warned and armed with the precise reason.
        if (lastCancelFailedAt >= cancelSentAt || forceStopArmed) {
          return;
        }
        forceStopArmed = true;
        screenRef?.appendLines([
          {
            prefix: "▲ ",
            prefixStyle: "tool-status-fail",
            body:
              "cancel not acknowledged by agent; the turn is still running. " +
              "Cancel again to force-stop (restarts the agent).",
            bodyStyle: "tool-status-fail",
          },
        ]);
      }, CANCEL_ACK_TIMEOUT_MS);
    }
  };
  // Escalation for a turn this TUI did not start. Reached once the agent has
  // explicitly told us the cancel failed (hydra-acp/cancel_failed) or once
  // the deadline in cancelRemoteTurn expired with the turn still pending;
  // both arm forceStopArmed and tell the user in as many words to "Cancel
  // again to force-stop". Before this existed that promise was broken: the
  // second ^C re-sent the same rejected session/cancel.
  const forceStopRemoteTurn = (): void => {
    forceStopArmed = false;
    if (screenRef !== null) {
      screenRef.appendLines([
        {
          prefix: "▲ ",
          prefixStyle: "tool-status-fail",
          body:
            "force-stopping agent — turn aborted; resumes on your next message…",
          bodyStyle: "tool-status-fail",
        },
      ]);
    }
    conn
      .request("hydra-acp/session/force_cancel", {
        sessionId: resolvedSessionId,
      })
      .catch(() => undefined);
  };
  // Optimistically reflect a just-issued cancel: drop the busy banner and
  // OS progress pulse now rather than waiting for the cancelled turn to
  // settle. Only when this is the sole outstanding turn — a peer/amend turn
  // still running keeps the pulse on, and adjustPendingTurns re-asserts busy
  // if one arrives while we're showing "cancelling".
  const markCancelling = (): void => {
    if (screenRef === null) {
      return;
    }
    if (pendingTurns !== 1) {
      return;
    }
    cancelling = true;
    screenRef.setBanner({
      status: "cancelling",
      elapsedMs: undefined,
      stalled: false,
    });
  };
  const sigintHandler = (): void => {
    const running = turnsInFlight[0];
    if (running) {
      running.cancel();
      markCancelling();
      return;
    }
    if (pendingTurns > 0) {
      if (forceStopArmed) {
        forceStopRemoteTurn();
      } else {
        cancelRemoteTurn();
      }
      markCancelling();
      return;
    }
    requestExit();
  };

  const requestExit = (): void => {
    stop(0);
  };
  // Open or close the global hotkey cheatsheet (^G). Toggling lets the
  // same key dismiss it without a second binding.
  const buildHelpEntries = (): ReadonlyArray<
    readonly [string, string] | null
  > => {
    const enqueueDesc = "enqueue prompt (sends now, or queues during a turn)";
    const amendDesc = "amend the in-flight turn (cancel + replace)";
    // Ctrl+Enter leads — it works universally (bare LF byte), unlike
    // Shift+Enter which depends on modifyOtherKeys / kitty-protocol
    // support that some terminals (libvte / gnome-terminal pre-0.78)
    // don't have.
    const head: Array<readonly [string, string] | null> =
      viewPrefs.defaultEnterAction === "amend"
        ? [
            ["Enter", amendDesc],
            ["Ctrl+Enter / Shift+Enter / ^S", enqueueDesc],
          ]
        : [
            ["Enter", enqueueDesc],
            ["Ctrl+Enter / Shift+Enter / ^S", amendDesc],
          ];
    return withHotkeyHelp([...head, ...HELP_ENTRIES_TAIL], config.tui.hotkeys);
  };

  const toggleHelpModal = (): void => {
    if (screen.isHelpPromptActive()) {
      screen.setHelpPrompt(null);
      return;
    }
    screen.setHelpPrompt({
      title: `Hotkeys · hydra-acp v${HYDRA_VERSION}`,
      entries: buildHelpEntries(),
      hint: "any key dismisses · /help lists commands",
    });
  };

  // Dismiss or act on the attach-time compaction prompt (y/n/d).
  const acceptCompaction = (): void => {
    compactionPromptActive = false;
    screen.setCompactionPrompt(null);
    // Optimistic visible feedback so the user sees something happened
    // — the daemon's phase:"started" broadcast may take a moment to
    // arrive (ephemeral-agent spawn), and this indicator flips to the
    // live one as soon as it does.
    screen.setCompactionIndicator("compaction queued...");
    const sid = resolvedSessionId;
    fetch(`${target.baseUrl}/v1/sessions/${encodeURIComponent(sid)}/compact`, {
      method: "POST",
      headers: { Authorization: `Bearer ${target.token}` },
    }).catch(() => undefined);
  };
  const declineCompaction = (): void => {
    compactionPromptActive = false;
    screen.setCompactionPrompt(null);
  };
  const cycleCompactionSelection = (delta: number): void => {
    const current = screen.compactionPromptSpec();
    if (!current) {
      return;
    }
    const n = current.options.length;
    if (n === 0) {
      return;
    }
    const next = ((current.selectedIndex + delta) % n + n) % n;
    if (next === current.selectedIndex) {
      return;
    }
    screen.setCompactionPrompt({ ...current, selectedIndex: next });
  };
  // Mouse counterpart to tryHandleCompactionPromptKey. `select` is a
  // hover (move the highlight); anything else commits, through the same
  // accept/decline the keys use.
  const onCompactionClick = (target: CompactionClickTarget): void => {
    if (!compactionPromptActive) {
      return;
    }
    const current = screen.compactionPromptSpec();
    if (!current) {
      return;
    }
    if (target.kind === "hint") {
      if (target.action === "cancel") {
        declineCompaction();
        return;
      }
      const selected = current.options[current.selectedIndex];
      if (selected?.key === "y") {
        acceptCompaction();
      } else {
        declineCompaction();
      }
      return;
    }
    const opt = current.options[target.index];
    if (!opt) {
      return;
    }
    if (target.select === true) {
      if (target.index !== current.selectedIndex) {
        screen.setCompactionPrompt({ ...current, selectedIndex: target.index });
      }
      return;
    }
    if (opt.key === "y") {
      acceptCompaction();
    } else {
      declineCompaction();
    }
  };
  const tryHandleCompactionPromptKey = (ev: KeyEvent): boolean => {
    if (!compactionPromptActive) {
      return false;
    }
    // Selection-based UX matches the permission prompt: arrows cycle,
    // Enter submits the highlighted option, 1/2 quick-pick by index,
    // y/n preserved as muscle-memory hotkeys, Esc cancels.
    if (ev.type === "key") {
      if (ev.name === "escape") {
        declineCompaction();
        return true;
      }
      if (ev.name === "up") {
        cycleCompactionSelection(-1);
        return true;
      }
      if (ev.name === "down") {
        cycleCompactionSelection(1);
        return true;
      }
      if (ev.name === "enter") {
        const current = screen.compactionPromptSpec();
        const selected = current?.options[current.selectedIndex];
        if (selected?.key === "y") {
          acceptCompaction();
        } else {
          declineCompaction();
        }
        return true;
      }
    }
    if (ev.type === "char") {
      const ch = ev.ch.toLowerCase();
      if (ch === "y" || ch === "1") {
        acceptCompaction();
        return true;
      }
      if (ch === "n" || ch === "2") {
        declineCompaction();
        return true;
      }
    }
    return true;
  };

  const tryHandleHelpKey = (ev: KeyEvent): boolean => {
    if (!screen.isHelpPromptActive()) {
      return false;
    }
    // Treat any key (other than re-pressing ^G, which toggles via the
    // dispatcher path) as dismissal. Swallow all input so a stray
    // keystroke can't leak into the prompt buffer behind the modal.
    if (ev.type === "key" && ev.name === "ctrl-g") {
      screen.setHelpPrompt(null);
      return true;
    }
    screen.setHelpPrompt(null);
    return true;
  };

  // Session-options modal (^O). Each entry maps a stable id to its
  // current on/off reading and a flip that applies the live side-effect.
  // Order here is the order shown in the dialog and the 1–9 quick-toggle
  // index, so keep it stable.
  const OPTION_IDS = [
    "tools",
    "plan",
    "thoughts",
    "diffs",
    "mouse",
    "enter",
    "sidebar",
    "theme",
  ] as const;
  type OptionId = (typeof OPTION_IDS)[number];
  let optionsSelectedIndex = 0;
  // Multi-row questions modal state. `openQuestionGroups` is the deduped
  // snapshot pulled from the clarifier at open time — identical questions
  // collapse into one group, and dispatch fans out on save.
  // `questionsSelectedValues[i]` is the index into group i's cycle ring;
  // `questionsCurrentRow` is the highlighted row.
  let openQuestionGroups: QuestionGroup[] | null = null;
  let questionsSelectedValues: number[] = [];
  // Parallel to openQuestionGroups: touched=true for any row the user has
  // cycled or dismissed. Save only dispatches touched rows. dismissed=true
  // routes the row to question/dismiss instead of question/answer.
  let questionsTouched: boolean[] = [];
  let questionsDismissed: boolean[] = [];
  let questionsCurrentRow = 0;

  // ── The form slot ───────────────────────────────────────────────
  //
  // The screen has one form modal, and four features want it: ^O options,
  // the ^Q questions list, the title field, and the config choosers. Who
  // holds it is explicit rather than inferred (this used to be
  // "refreshOptionsPrompt bails if openQuestionGroups is non-null", which
  // doesn't survive a fourth caller), and the live FormState lives here so
  // the key handler can hand it to the reducer.
  type FormOwner = "options" | "questions" | "title" | "chooser" | "elicitation";
  let formOwner: FormOwner | null = null;
  let form: FormState | null = null;

  const setForm = (owner: FormOwner, next: FormState): void => {
    if (owner !== "chooser") {
      // Another modal taking the slot ends whatever the chooser was
      // choosing; leaving the target set would outlive its form.
      chooserTarget = null;
    }
    formOwner = owner;
    form = next;
    screen.setFormPrompt(toFormSpec(next));
  };

  // Close only if `owner` still holds the slot: a stale async callback must
  // not tear down whatever took it over in the meantime.
  const closeForm = (owner: FormOwner): void => {
    if (formOwner !== owner) {
      return;
    }
    formOwner = null;
    form = null;
    // Drop the chooser's subject with it, so a stale target can't decide
    // what the next commit means. Pending picks go too: every close path
    // has already either applied them or discarded them on purpose.
    chooserTarget = null;
    pendingConfig = new Map();
    screen.setFormPrompt(null);
  };

  const optionValue = (id: OptionId): string => {
    switch (id) {
      case "tools":
        return viewPrefs.toolsExpanded ? "expanded" : "collapsed";
      case "plan":
        return viewPrefs.planExpanded ? "expanded" : "collapsed";
      case "thoughts":
        return viewPrefs.showThoughts ? "shown" : "hidden";
      case "diffs":
        return viewPrefs.showFileUpdates;
      case "mouse":
        return viewPrefs.mouseEnabled ? "on" : "off";
      case "enter":
        return viewPrefs.defaultEnterAction;
      case "sidebar":
        return screen.isSidebarVisible() ? "shown" : "hidden";
      case "theme":
        return activeThemeName;
    }
  };

  const optionLabel = (id: OptionId): string => {
    switch (id) {
      case "tools":
        return "Tools";
      case "plan":
        return "Plan";
      case "thoughts":
        return "Thoughts";
      case "diffs":
        return "File updates";
      case "mouse":
        return "Mouse capture";
      case "enter":
        return "Enter key";
      case "sidebar":
        return "Sidebar";
      case "theme":
        return "Theme";
    }
  };

  const buildOptionsSpec = (): FormState => ({
    title: "Session options",
    rows: OPTION_IDS.map((id) => ({
      id,
      kind: "select" as const,
      label: optionLabel(id),
      value: optionValue(id),
    })),
    cursor: optionsSelectedIndex,
    // Stated rather than inherited from the renderer's default, which predates
    // ←/→ and mentions neither direction. Same vocabulary as the ^Q questions
    // modal, which has cycled its rows this way all along.
    hints: [
      { label: "↑/↓ row" },
      { label: "←/→ cycle" },
      { label: "Enter next", action: "commit" },
      { label: "s save default", action: "save" },
      { label: "Esc close", action: "close" },
    ],
  });

  const refreshOptionsPrompt = (): void => {
    if (formOwner !== "options") {
      return;
    }
    setForm("options", buildOptionsSpec());
  };

  const toggleOptionsModal = (): void => {
    if (formOwner === "options") {
      closeForm("options");
      return;
    }
    optionsSelectedIndex = 0;
    setForm("options", buildOptionsSpec());
  };

  // Rebuild the questions form from the current modal state and push it to
  // the screen. Called after every key that changes either the highlighted
  // row or a row's selected value.
  const refreshQuestionsSpec = (): void => {
    if (openQuestionGroups === null) {
      return;
    }
    setForm(
      "questions",
      buildAllQuestionsSpec(
        openQuestionGroups,
        questionsSelectedValues,
        questionsDismissed,
        questionsCurrentRow,
      ),
    );
  };

  const closeQuestionsModal = (): void => {
    openQuestionGroups = null;
    questionsSelectedValues = [];
    questionsTouched = [];
    questionsDismissed = [];
    questionsCurrentRow = 0;
    closeForm("questions");
  };

  const toggleQuestionsModal = async (): Promise<void> => {
    if (openQuestionGroups !== null) {
      closeQuestionsModal();
      return;
    }
    try {
      const raw = await conn.request(CLARIFIER_QUESTION_LIST_METHOD, {
        sessionId: resolvedSessionId,
      });
      const res = raw as { questions: Question[] };
      const open = filterOpenQuestions(res.questions ?? []);
      if (open.length === 0) {
        screen.notify("no open questions");
        return;
      }
      const groups = groupQuestions(open);
      openQuestionGroups = groups;
      questionsCurrentRow = 0;
      questionsSelectedValues = groups.map((g) =>
        initialSelectedValueIndex(g.representative),
      );
      questionsTouched = groups.map(() => false);
      questionsDismissed = groups.map(() => false);
      refreshQuestionsSpec();
    } catch (err: unknown) {
      screen.notify("clarifier unavailable");
      writeDebugLine({
        src: "questions",
        step: "list_failed",
        error: (err as Error).message,
      });
    }
  };

  // Step to the next theme and apply it immediately.
  //
  // Two halves, because a theme reaches the screen by two routes. Every token
  // resolves at paint time, so row styles and chrome follow the redraw below.
  // Inline spans and syntax colours are baked into a body when it is parsed, so
  // those need re-parsing from source — which is what renderedAgentText and
  // renderedThoughts are retained for. Without that second half, switching from
  // dracula to terminal left every row containing a span holding dracula's
  // foreground while span-free rows used the terminal's own: one paragraph in
  // two colours, split at the first backtick.
  //
  // Tool blocks and diffs re-render too: their bodies carry cli-highlight's
  // syntax colours, baked the same way.
  // Re-apply the active theme in place. Shared by the picker's cycling and by a
  // terminal-driven background change, which differ only in what they changed
  // first.
  const reapplyTheme = (): void => {
    const active = themeChoices.find((t) => t.name === activeThemeName);
    if (active === undefined) {
      return;
    }
    setTheme(active.palette, {
      ...active.overrides,
      background: themeBackground,
      foreground: terminalForeground,
    });
    reparseScrollbackBlocks();
    reRenderAllTools();
    reRenderAllEditDiffs();
    rerenderPlan();
    // Everything on screen was painted with the old palette, including the
    // row cache, so this has to be a full redraw rather than a repaint.
    screen.fullRedraw();
    // Both paths into here can produce a mismatch: cycling onto the light half of
    // a pair, or the terminal itself going light under a dark theme.
    const mismatch = themeBackgroundMismatch(
      active.palette,
      activeThemeName,
      themeBackground,
    );
    if (mismatch !== undefined) {
      screen.notify(mismatch);
    }
  };

  // `step` is +1 for the next theme and -1 for the previous. With fifteen
  // builtins a one-way cycle means overshooting by one costs fourteen more
  // presses, which is the whole reason ←/→ exists on this row.
  const cycleTheme = (step: 1 | -1 = 1): void => {
    if (themeChoices.length === 0) {
      screen.notify("no themes available");
      return;
    }
    const next = stepTheme(
      themeChoices.map((t) => t.name),
      activeThemeName,
      step,
    );
    if (next === undefined) {
      return;
    }
    activeThemeName = next;
    reapplyTheme();
  };

  // The terminal told us its light/dark setting changed (mode 2031).
  //
  // The notification carries a bit; OSC 11 carries the colour the bands are
  // actually derived from. So this asks, and applies whichever arrives first: the
  // reply, or a timeout falling back to the bit. Applying the bit immediately and
  // refining on reply would be two redraws for one event.
  //
  // Config outranks all of this — a user who set tui.themeBackground has said what
  // their terminal is, and a terminal changing its mind does not overrule them. The
  // mode is not even enabled in that case, so this is belt and braces.
  let schemePending: ReturnType<typeof setTimeout> | null = null;
  const applyBackground = (color: Color): void => {
    if (schemePending !== null) {
      clearTimeout(schemePending);
      schemePending = null;
    }
    if (config.tui.themeBackground !== undefined) {
      return;
    }
    // Same colour: nothing derived from it would change, and a full redraw on
    // every spurious notification would be visible for no reason.
    if (
      themeBackground !== undefined &&
      themeBackground.kind === "rgb" &&
      color.kind === "rgb" &&
      themeBackground.r === color.r &&
      themeBackground.g === color.g &&
      themeBackground.b === color.b
    ) {
      return;
    }
    themeBackground = color;
    reapplyTheme();
  };
  const onSchemeChange = (scheme: ColorScheme): void => {
    if (config.tui.themeBackground !== undefined) {
      return;
    }
    if (schemePending !== null) {
      clearTimeout(schemePending);
    }
    schemePending = setTimeout(() => {
      schemePending = null;
      applyBackground(schemeBackground(scheme));
    }, 200);
    schemePending.unref?.();
    // The reply comes back through the stdin filter, which calls applyBackground
    // and cancels the timer above.
    writeControl("\u001b]11;?\u0007");
  };
  schemeChangeHook = onSchemeChange;
  backgroundReplyHook = applyBackground;
  // Ask to be told when the terminal's light/dark setting changes. Ignored by
  // terminals that do not implement mode 2031. Turned off in the teardown path.
  // Sent only once input is grabbed: terminals answer an enable immediately, and
  // a reply landing while the tty is cooked is echoed as literal `^[[?997;1n`.
  if (config.tui.themeBackground === undefined) {
    writeControl(SCHEME_REPORTS_ON);
  }

  /**
   * Advance an option's value.
   *
   * `step` is +1 for the next value and -1 for the previous. Every option but
   * the theme has exactly two values, where "previous" and "next" are the same
   * move, so they ignore it — which is why ←/→ works on every row rather than
   * only on the one that needed it.
   */
  const applyOptionToggle = (id: OptionId, step: 1 | -1 = 1): void => {
    switch (id) {
      case "tools":
        viewPrefs.toolsExpanded = !viewPrefs.toolsExpanded;
        // Global toggle wins over any per-block click overrides.
        toolsOverrides.clear();
        perToolExpanded.clear();
        reRenderAllTools();
        break;
      case "plan":
        viewPrefs.planExpanded = !viewPrefs.planExpanded;
        planOverride = null;
        rerenderPlan();
        break;
      case "thoughts":
        viewPrefs.showThoughts = !viewPrefs.showThoughts;
        screen.setHideThoughts(!viewPrefs.showThoughts);
        break;
      case "diffs":
        viewPrefs.showFileUpdates =
          viewPrefs.showFileUpdates === "diff" ? "edit" : "diff";
        // Global toggle wins over any per-block click overrides.
        editDiffOverrides.clear();
        // Re-converge every diff in scrollback (this turn and past turns)
        // to the new mode: "diff" surfaces full bodies, "edit" shrinks
        // them to one-line marks.
        reRenderAllEditDiffs();
        break;
      case "mouse": {
        const next = !screen.isMouseEnabled();
        screen.setMouseEnabled(next);
        viewPrefs.mouseEnabled = next;
        break;
      }
      case "enter":
        viewPrefs.defaultEnterAction =
          viewPrefs.defaultEnterAction === "amend" ? "enqueue" : "amend";
        break;
      case "sidebar":
        setSidebarVisible(!screen.isSidebarVisible());
        break;
      case "theme":
        cycleTheme(step);
        break;
    }
    refreshOptionsPrompt();
  };

  // Persist the selected option's current value as the config default
  // (the `s` key). Tools/Plan expand state is session-only — there's no
  // config field for it — so `s` there just says so. The rest map to a
  // tui.<key> written through the shared atomic setTuiConfigValue.
  const saveOption = (id: OptionId): void => {
    void (async (): Promise<void> => {
      try {
        switch (id) {
          case "tools":
          case "plan":
            screen.notify(`${optionLabel(id)} is session-only — not saved`);
            return;
          case "thoughts":
            await setTuiConfigValue("showThoughts", viewPrefs.showThoughts);
            break;
          case "diffs":
            await setTuiConfigValue(
              "showFileUpdates",
              viewPrefs.showFileUpdates,
            );
            break;
          case "mouse":
            await setTuiConfigValue("mouse", viewPrefs.mouseEnabled);
            break;
          case "enter":
            await setTuiConfigValue(
              "defaultEnterAction",
              viewPrefs.defaultEnterAction,
            );
            break;
          case "sidebar":
            // Only the `enabled` key: see setTuiSidebarEnabled for why the
            // resolved object must not be written back wholesale.
            await setTuiSidebarEnabled(screen.isSidebarVisible());
            break;
          case "theme":
            await setTuiConfigValue("theme", activeThemeName);
            break;
        }
        screen.notify(`saved default: ${optionLabel(id)} ${optionValue(id)}`);
      } catch (err) {
        screen.notify(
          `save failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    })();
  };

  // While the options modal is open it owns input: arrows navigate,
  // Enter / 1–9 cycle the selected row's value live (this session only),
  // `s` saves the selected value as the config default, Esc or ^O closes.
  // The modal stays open after Enter / `s`. Everything else is swallowed
  // so it can't leak into the prompt buffer behind the modal.
  const applyOptionsFormResult = (result: FormKeyResult): void => {
    const idAt = (row: number): OptionId | undefined => OPTION_IDS[row];
    switch (result.type) {
      case "row": {
        optionsSelectedIndex = result.row;
        // A digit both jumps and steps the row's value, which is how ^O has
        // always worked; arrows only move.
        const id = result.viaDigit === true ? idAt(result.row) : undefined;
        if (id) {
          applyOptionToggle(id);
        } else {
          refreshOptionsPrompt();
        }
        return;
      }
      case "cycle": {
        const id = idAt(result.row);
        if (id) {
          optionsSelectedIndex = result.row;
          applyOptionToggle(id, result.delta);
        }
        return;
      }
      case "advance": {
        const id = idAt(result.row);
        if (id) {
          applyOptionToggle(id);
        }
        return;
      }
      case "save": {
        const id = idAt(result.row);
        if (id) {
          saveOption(id);
        }
        return;
      }
      case "close":
      case "cancel":
        closeForm("options");
        return;
      default:
        return;
    }
  };

  const tryHandleOptionsFormKey = (ev: KeyEvent, state: FormState): boolean => {
    if (ev.type === "key") {
      if (ev.name === "ctrl-o") {
        closeForm("options");
        return true;
      }
      if (ev.name === "ctrl-d") {
        // Detach must always work, so close the modal and let ^D fall
        // through to the dispatcher's normal exit-on-empty-buffer path.
        closeForm("options");
        return false;
      }
    }
    applyOptionsFormResult(handleFormKey(state, ev));
    return true;
  };

  // ── Title rename field ──────────────────────────────────────────
  //
  // Double-clicking the sessionbar's title (or `/title` with no argument)
  // opens a one-row text form over the composer: the TUI's equivalent of
  // `t` in the picker, and the same PATCH /v1/sessions/:id underneath.
  const TITLE_ROW_ID = "title";

  const formTextValue = (state: FormState, id: string): string => {
    const row = state.rows.find((r) => r.id === id);
    return row?.kind === "text" ? row.editor.text : "";
  };

  const openTitleForm = (seed: string): void => {
    if (formOwner === "title") {
      // Already editing. A second double-click must not reseed the field
      // out from under what the user has typed.
      return;
    }
    if (opts.readonly === true) {
      screen.notify("view-only: rename disabled");
      return;
    }
    if (resolvedSessionId === "__new__") {
      screen.notify("no active session to rename");
      return;
    }
    setForm(
      "title",
      textForm({
        title: "Rename session",
        id: TITLE_ROW_ID,
        label: "title:",
        initial: seed,
        hints: [
          { label: "Enter save", action: "commit" },
          { label: "Esc cancel", action: "close" },
        ],
      }),
    );
  };

  const submitTitleForm = (state: FormState): void => {
    const title = formTextValue(state, TITLE_ROW_ID).trim();
    const sessionId = resolvedSessionId;
    closeForm("title");
    // An empty field cancels rather than clearing the title, matching the
    // picker (the daemon rejects a blank title with a 400 anyway).
    if (title.length === 0) {
      return;
    }
    // Fire and forget: the daemon serializes a live retitle behind any
    // in-flight turn, and the new title arrives back as a
    // session_info_update, so awaiting here would only freeze the field
    // (and time out mid-turn).
    void renameSession(target, sessionId, title).catch((err: Error) => {
      screen.notify(`rename failed: ${err.message}`);
    });
  };

  const applyTitleFormResult = (state: FormState, result: FormKeyResult): void => {
    switch (result.type) {
      case "commit":
        submitTitleForm(state);
        return;
      case "close":
      case "cancel":
        closeForm("title");
        return;
      case "edited":
        // The editor mutated in place; re-push so the screen sees the text.
        setForm("title", state);
        return;
      default:
        return;
    }
  };

  const tryHandleTitleFormKey = (ev: KeyEvent, state: FormState): boolean => {
    applyTitleFormResult(state, handleFormKey(state, ev));
    return true;
  };

  // ── Config-option choosers ──────────────────────────────────────
  //
  // Model, mode, agent and whatever else the agent advertises all arrive as
  // one uniform ConfigOption list, and one validated call sets any of them,
  // so they get one chooser. Every entry point (a slash command with no
  // argument, a sessionbar double-click) opens this; the resulting
  // config_option_update is what repaints the chrome, so nothing here
  // writes local state.
  // What the open chooser is choosing. "values" lists one dimension's
  // settings; "index" lists the dimensions themselves and drills into one.
  // An explicit union rather than a nullable id: both are choice-row forms
  // and only `commit` differs, so the discriminator is the whole difference.
  type ChooserTarget = { kind: "values"; configId: string } | { kind: "index" };
  let chooserTarget: ChooserTarget | null = null;
  // Index mode only: dimensions cycled but not yet applied. Nothing leaves
  // here until the dialog closes, see buildConfigIndexForm.
  let pendingConfig = new Map<string, string>();

  // Fuzzy-resolve an argument against a config option's values: exact id
  // first, then a unique case-insensitive prefix. Ambiguous prefixes return
  // null rather than silently picking the first hit. Shared by /model,
  // /mode and /agent, which all used to spell this out.
  const resolveConfigOptionValue = (
    opt: ConfigOption,
    arg: string,
  ): string | null => {
    const exact = opt.options.find((v) => v.value === arg);
    if (exact) {
      return exact.value;
    }
    const lc = arg.toLowerCase();
    const hits = opt.options.filter((v) =>
      v.value.toLowerCase().startsWith(lc),
    );
    return hits.length === 1 ? hits[0]!.value : null;
  };

  // Guard shared by every config write: the daemon needs a live session and
  // refuses under readonly, so say so here rather than surfacing an RPC
  // error the user can't act on.
  const configOptionFor = (configId: string): ConfigOption | null => {
    if (opts.readonly === true) {
      screen.notify(`view-only: ${configId} switching disabled`);
      return null;
    }
    if (resolvedSessionId === "__new__") {
      screen.notify("no active session yet");
      return null;
    }
    const opt = agentConfigOptions.find((o) => o.id === configId);
    if (!opt || opt.options.length === 0) {
      screen.notify(`no ${configId} option advertised for this session`);
      return null;
    }
    return opt;
  };

  const openConfigChooser = (configId: string): void => {
    if (
      formOwner === "chooser" &&
      chooserTarget?.kind === "values" &&
      chooserTarget.configId === configId
    ) {
      return;
    }
    const opt = configOptionFor(configId);
    if (!opt) {
      return;
    }
    chooserTarget = { kind: "values", configId };
    setForm("chooser", buildChooserForm(opt));
  };

  const openConfigIndex = (): void => {
    if (agentConfigOptions.length === 0) {
      screen.notify("no config options advertised for this session");
      return;
    }
    chooserTarget = { kind: "index" };
    pendingConfig = new Map();
    setForm("chooser", buildConfigIndexForm(agentConfigOptions, pendingConfig));
  };

  const refreshConfigIndex = (cursor: number): void => {
    setForm("chooser", {
      ...buildConfigIndexForm(agentConfigOptions, pendingConfig),
      cursor,
    });
  };

  // Fire every dimension the user actually changed, on close. A row arrowed
  // away and back holds a pending value equal to the live one; comparing
  // here rather than tracking "touched" means that costs nothing.
  const applyPendingConfig = (): void => {
    const live = new Map(agentConfigOptions.map((o) => [o.id, o.currentValue]));
    for (const [configId, value] of pendingConfig) {
      if (live.get(configId) !== value) {
        applyConfigOption(configId, value);
      }
    }
    pendingConfig = new Map();
  };

  const applyConfigOption = (configId: string, value: string): void => {
    screen.notify(`switching ${configId} to ${value}…`);
    void conn
      .request("session/set_config_option", {
        sessionId: resolvedSessionId,
        configId,
        value,
      })
      .catch((err: unknown) => {
        screen.notify(
          `${configId} switch failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  };

  // `s` on a chooser row. "agent" saves the top-level defaultAgent; every
  // other dimension (model, mode, effort, or whatever the agent
  // advertises) saves under sessionDefaults[agentId][configId] — the
  // generic per-agent config-default map bootstrapAgent seeds from.
  const saveConfigDefault = (configId: string, value: string): void => {
    void (async (): Promise<void> => {
      try {
        if (configId === "agent") {
          await setDefaultAgent(value);
        } else {
          const agentId = resolvedAgentId || agentInfoName || "";
          if (!agentId) {
            screen.notify(`can't save a ${configId} default without an agent`);
            return;
          }
          await setSessionDefaultForAgent(agentId, configId, value);
        }
        screen.notify(`saved default: ${configId} ${value}`);
      } catch (err) {
        screen.notify(
          `save failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    })();
  };

  const applyChooserFormResult = (
    state: FormState,
    result: FormKeyResult,
  ): void => {
    const target = chooserTarget;
    if (target === null) {
      return;
    }
    // On the index a row IS a dimension and its id is the configId; in a
    // value list the row id is the value being picked.
    const idAt = (row: number): string | undefined => state.rows[row]?.id;
    const optionAt = (row: number): ConfigOption | undefined => {
      const configId = idAt(row);
      return configId === undefined
        ? undefined
        : agentConfigOptions.find((o) => o.id === configId);
    };
    // What the index row is showing right now: the pending pick if the user
    // has cycled it, else what the session is on.
    const shownValue = (opt: ConfigOption): string =>
      pendingConfig.get(opt.id) ?? opt.currentValue;
    switch (result.type) {
      case "row":
        setForm("chooser", { ...state, cursor: result.row });
        return;
      case "filter": {
        const opt =
          target.kind === "values"
            ? agentConfigOptions.find((o) => o.id === target.configId)
            : undefined;
        if (opt) {
          setForm("chooser", buildChooserForm(opt, result.filter));
        }
        return;
      }
      // ←/→ (and a row click) only reach a select row, which is the index.
      case "cycle": {
        const opt = optionAt(result.row);
        if (!opt) {
          return;
        }
        pendingConfig.set(
          opt.id,
          cycleConfigValue(opt, shownValue(opt), result.delta),
        );
        refreshConfigIndex(result.row);
        return;
      }
      // Enter on the index. Not "cycle and move on" as it is in ^O: here it
      // means the same as Esc, which is what the hint says.
      case "advance":
        applyPendingConfig();
        closeForm("chooser");
        return;
      case "commit": {
        const value = idAt(result.row);
        if (target.kind !== "values" || value === undefined) {
          return;
        }
        closeForm("chooser");
        applyConfigOption(target.configId, value);
        return;
      }
      case "save": {
        // `s` both remembers the value as the default for future sessions
        // AND applies it to this one right now — saving alone was easy to
        // mistake for "done" and left the live session on its old value
        // until a later restart (with nothing to restore) surfaced it.
        if (target.kind === "values") {
          const value = idAt(result.row);
          if (value !== undefined) {
            saveConfigDefault(target.configId, value);
            closeForm("chooser");
            applyConfigOption(target.configId, value);
          }
          return;
        }
        // On the index, save+apply the dimension's shown value: the
        // pending pick if there is one, so `s` persists what the row
        // displays.
        const opt = optionAt(result.row);
        if (opt) {
          const value = shownValue(opt);
          saveConfigDefault(opt.id, value);
          if (value !== opt.currentValue) {
            applyConfigOption(opt.id, value);
          }
        }
        return;
      }
      case "close":
        // Esc abandons the pending picks. Enter is the only thing that
        // applies them, so leaving by any other door changes nothing --
        // which is what Esc means in every other dialog here.
        pendingConfig = new Map();
        closeForm("chooser");
        return;
      case "cancel":
        pendingConfig = new Map();
        closeForm("chooser");
        return;
      default:
        return;
    }
  };

  const tryHandleChooserKey = (ev: KeyEvent, state: FormState): boolean => {
    if (chooserTarget === null) {
      return false;
    }
    applyChooserFormResult(state, handleFormKey(state, ev));
    return true;
  };

  // One interceptor for the whole form slot: whoever owns it gets the key.
  // Only the ^O ^D pass-through returns false; every other key is
  // swallowed rather than leaking into the composer behind the modal.
  const tryHandleFormKey = (ev: KeyEvent): boolean => {
    const state = form;
    if (formOwner === null || state === null) {
      return false;
    }
    switch (formOwner) {
      case "questions":
        return tryHandleQuestionsKey(ev);
      case "options":
        return tryHandleOptionsFormKey(ev, state);
      case "title":
        return tryHandleTitleFormKey(ev, state);
      case "chooser":
        return tryHandleChooserKey(ev, state);
      case "elicitation":
        elicitations.handleKey(ev);
        return true;
    }
  };

  // Mouse half of the same slot. handleFormClick turns the gesture into the
  // very results a keypress produces, so each owner's apply function is
  // reached by exactly one path no matter how the user got there.
  const onFormClick = (target: FormClickTarget): void => {
    const state = form;
    if (formOwner === null || state === null) {
      return;
    }
    if (formOwner === "elicitation") {
      elicitations.handleClick(target);
      return;
    }
    for (const result of handleFormClick(state, target)) {
      switch (formOwner) {
        case "options":
          applyOptionsFormResult(result);
          break;
        case "title":
          applyTitleFormResult(state, result);
          break;
        case "chooser":
          applyChooserFormResult(state, result);
          break;
        case "questions":
          applyQuestionsResult(
            openQuestionGroups === null
              ? { type: "noop" }
              : mapFormResultToQuestions(
                  result,
                  openQuestionGroups,
                  questionsSelectedValues,
                  questionsTouched,
                  questionsDismissed,
                  resolvedSessionId,
                ),
          );
          break;
      }
    }
  };

  // Apply one clarifier outcome. The modal stays open after a cycle or a
  // dismiss so several rows can be set in one visit; save and discard close
  // it.
  const applyQuestionsResult = (result: QuestionsKeyResult): void => {
    switch (result.type) {
      case "noop":
        return;
      case "row":
        questionsCurrentRow = result.selectedRow;
        refreshQuestionsSpec();
        return;
      case "cycle":
        questionsCurrentRow = result.selectedRow;
        questionsSelectedValues[result.selectedRow] = result.newValueIndex;
        questionsTouched[result.selectedRow] = true;
        // Cycling out of dismiss-mode unsets the dismiss flag — user has
        // changed their mind and wants to commit a real answer instead.
        questionsDismissed[result.selectedRow] = false;
        refreshQuestionsSpec();
        return;
      case "dismiss-toggle": {
        const i = result.selectedRow;
        if (questionsDismissed[i]) {
          // Second press: un-dismiss back to untouched state.
          questionsDismissed[i] = false;
          questionsTouched[i] = false;
        } else {
          questionsDismissed[i] = true;
          questionsTouched[i] = true;
        }
        refreshQuestionsSpec();
        return;
      }
      case "discard":
        closeQuestionsModal();
        return;
      case "save": {
        const dispatches = result.dispatches;
        closeQuestionsModal();
        if (dispatches.length === 0) {
          return;
        }
        void (async (): Promise<void> => {
          let answered = 0;
          let dismissed = 0;
          let failed = 0;
          for (const action of dispatches) {
            try {
              await conn.request(action.method, action.params);
              if (action.type === "dismiss") {
                dismissed++;
              } else {
                answered++;
              }
            } catch (err: unknown) {
              failed++;
              writeDebugLine({
                src: "questions",
                step: "dispatch_failed",
                method: action.method,
                error: (err as Error).message,
              });
            }
          }
          const parts: string[] = [];
          if (answered > 0) {
            parts.push(`${answered} answered`);
          }
          if (dismissed > 0) {
            parts.push(`${dismissed} dismissed`);
          }
          if (failed > 0) {
            parts.push(`${failed} failed`);
          }
          if (parts.length > 0) {
            screen.notify(`clarifier: ${parts.join(", ")}`);
          }
        })();
        return;
      }
    }
  };

  // While the questions modal is open it owns input: ↑/↓ navigate rows,
  // ←/→/Enter cycle the current row's value through its ring, 1-9 jumps
  // to a row by index, Esc/^Q saves all touched rows, ^C discards. The
  // modal stays open after a cycle so several rows can be set in one
  // visit. Everything else is swallowed.
  const tryHandleQuestionsKey = (ev: KeyEvent): boolean => {
    if (openQuestionGroups === null) {
      return false;
    }
    applyQuestionsResult(
      handleQuestionsKey(
        ev,
        true,
        openQuestionGroups,
        questionsSelectedValues,
        questionsTouched,
        questionsDismissed,
        questionsCurrentRow,
        resolvedSessionId,
      ),
    );
    return true;
  };

  // handOff: another session replaces this one on the same pane, so the
  // pane's title, tab label and tokens stay put until it reports its own.
  const teardown = (handOff = false): void => {
    if (teardownStarted)
      return;
    // Set first so any inbound notification/request that lands between
    // here and stream.close() bails before touching the screen.
    teardownStarted = true;
    const draftText = dispatcher.expandedText();
    const draftAttachments = dispatcher.state().attachments;
    const scrollAnchor = screen.getScrollAnchor();
    killParkedForks(
      target,
      parkedSessions
        .update(
          resolvedSessionId,
          {
            draft:
              draftText.trim().length > 0 || draftAttachments.length > 0
                ? {
                    text: draftText,
                    attachments: [...draftAttachments],
                    mentions: new Map(completedMentions),
                  }
                : undefined,
            view:
              editDiffOverrides.size > 0 || perToolExpanded.size > 0
                ? {
                    editDiffs: new Map(editDiffOverrides),
                    toolsExpanded: new Set(perToolExpanded),
                  }
                : undefined,
            scroll: scrollAnchor.offset > 0 ? scrollAnchor : undefined,
          },
          config.tui.parkedSessionsMax,
        )
        .map(([, p]) => p),
    );
    elicitations.cancelAll();
    stopWatchingFocus?.();
    stopWatchingFocus = null;
    // Park the btw fork for when this session is shown again.
    stashBtw();
    process.off("SIGINT", sigintHandler);
    if (process.platform !== "win32") {
      process.off("SIGCONT", onSigCont);
    }
    // The elapsed-time setInterval ticks every second and calls
    // screen.setBanner(), which writes raw cursor-position escapes to
    // stdout. Left running, it both keeps the event loop alive (so the
    // process never exits) and scrambles the host shell after we've
    // left the alternate screen.
    if (sessionElapsedTimer !== null) {
      clearInterval(sessionElapsedTimer);
      sessionElapsedTimer = null;
    }
    // Synthesis poller — same cleanup pattern as the elapsed timer.
    stopSynthesisPoll();
    // Cold watch: unbounded by design, so teardown is the only thing that
    // stops it short of the session going warm. Left running it would keep
    // the event loop alive and reattach into a dead screen.
    stopColdWatch();
    for (const timer of amendPendingPaintTimers.values()) {
      clearTimeout(timer);
    }
    amendPendingPaintTimers.clear();
    // The sidebar's clock, which also drives the work-tree poll. The Screen
    // instance outlives a single session (runTuiApp creates it once and ^P
    // reuses it), so a surviving ticker would keep pushing this session's
    // snapshot into the next session's sidebar.
    stopSidebarTicker();
    killParkedForks(
      target,
      parkedSessions
        .update(
          resolvedSessionId,
          { sidebar: { data: screen.sidebarCarry(), savedAt: Date.now() } },
          config.tui.parkedSessionsMax,
        )
        .map(([, p]) => p),
    );
    lastScriptOutputs = screen.scriptOutputSnapshot();
    stopGitPoll();
    stopSessionStream();
    stopScheduleStream();
    if (scriptTicker !== null) {
      clearInterval(scriptTicker);
      scriptTicker = null;
    }
    if (sidebarProcessTicker !== null) {
      clearInterval(sidebarProcessTicker);
      sidebarProcessTicker = null;
    }
    if (remoteExecTmpDir !== null) {
      rmSync(remoteExecTmpDir, { recursive: true, force: true });
      remoteExecTmpDir = null;
    }
    if (!handOff) {
      screen.clearWindowTitle();
    }
    // runTuiApp owns alt-screen entry/exit for the whole TUI lifetime,
    // so don't toggle fullscreen here — that's done after the outer
    // runSession loop returns.
    screen.stop({ keepFullscreen: true, keepReport: handOff });
    saveHistory(historyFile, history).catch(() => undefined);
    void stream.close().catch(() => undefined);
  };
  const stop = (code = 0): void => {
    teardown();
    if (finishSession) {
      finishSession(null);
      finishSession = null;
    }
    if (code !== 0) {
      process.exit(code);
    }
  };

  // newInCwd (^N): skip the picker. Ask only for a cwd, defaulting to this
  // session's, and start a session there the way the picker's composer
  // would; any dismissal of the prompt leaves this session untouched.
  const switchSession = async (openFind = false, newInCwd = false): Promise<void> => {
    writeDebugLine({
      src: "switch-session",
      step: "entered",
      finishSessionNull: finishSession === null,
    });
    if (!finishSession) {
      // No active resume slot — the previous runSession's resolve has
      // already been called (we're in the brief window before the outer
      // loop spawns a new runSession), OR teardown ran. Either way, ^P
      // is a no-op in this state. Flag it so we can detect "stuck null"
      // (finishSession remains null indefinitely while the screen is
      // still up).
      return;
    }
    // Park the btw fork for when this session is shown again.
    stashBtw();
    // Tear down the synthesis poller when switching away from a session.
    stopSynthesisPoll();
    // Likewise the cold watch: it targets the session we're leaving, and a
    // survivor would reattach that one out from under the new session.
    stopColdWatch();
    screen.setSynthesisIndicator(null);
    // If the user has half-typed text in the prompt, snapshot it into
    // history before opening the picker. Picking a different session
    // tears down the dispatcher and loses the draft; even on abort the
    // user gets up-arrow recall.
    const pendingDraft = dispatcher.state().buffer.join("\n");
    if (pendingDraft.replace(/\s+$/, "").length > 0) {
      recordHistoryEntry(pendingDraft);
    }
    // Suspend the live screen but keep the daemon stream (and SIGINT
    // handler) alive — that way an aborted picker drops us right back
    // in the current session without a reconnect or history replay.
    // Updates that arrive while the picker is up land in the Screen's
    // in-memory state; repaints are deferred until we resume.
    // keepFullscreen=true: stay in the alt-screen buffer across the
    // picker round-trip so the user doesn't see a frame of the host
    // shell's main buffer flash between the warm session tearing down
    // and the picker painting from row 1. The picker's moveTo(1,1) +
    // eraseDisplayBelow simply overwrites the alt-screen buffer the
    // warm session was using; on return, screen.start() clears its
    // row-sig cache and repaints over the picker content.
    screen.pauseRepaint();
    screen.stop({ keepFullscreen: true });
    saveHistory(historyFile, history).catch(() => undefined);
    // Past this point the terminal is in cooked mode (screen.stop ran
    // grabInput(false)). Any throw / silent rejection before we either
    // (a) restart the screen, or (b) hand off to a new runSession via
    // `resume(nextOpts)`, would leave the user with a hung TUI: WS still
    // alive, but keyboard input not delivered. `handedOff` tracks the
    // hand-off branch so the finally below only restarts the screen on
    // the resume-warm-session branches (abort / cancel / back-out / any
    // exception bubbling from listSessions / pickSession / sub-prompts).
    let handedOff = false;
    // Set by the launcher-mode branch below and delivered by the finally,
    // once the screen this pane was already showing is back up. Notifying
    // from the branch itself would paint into a stopped screen.
    let launcherNotice: string | null = null;
    try {
      // Loop: the imported-first-launch action dialog's Esc returns
      // "back" to re-show the picker, same as the initial-picker flow.
      // Picker abort exits the loop and resumes the warm session.
      let resolvedChoice: { choice: PickerResult; sessions: DiscoveredSession[] } | null = null;
      let attachOverrides: { readonly?: boolean; cwd?: string; isFreshFork?: boolean; resumeHint?: { agentId: string; cwd: string; upstreamSessionId: string } } | null = null;
      // The composer's configDefaultAgent fallback must be the true
      // global default, not `config` (which already carries whatever
      // `.hydra-acp.json` overlay applied at launch cwd) — otherwise ^O
      // to a directory with no override of its own silently keeps
      // showing the launch directory's agent instead of re-evaluating.
      const globalConfig = await loadGlobalConfig();
      if (newInCwd) {
        const picked = await promptForImportCwd(term, undefined, {
          defaultCwd: resolvedCwd,
          title: "New session",
          intro: "Start a new session in:",
          overlay: true,
        });
        if (picked.kind !== "ok") {
          return;
        }
        // The overlay was drawn over this session's frame; clear it so
        // nothing reads as still interactive while the new one starts.
        term.moveTo(1, 1);
        term.eraseDisplayBelow();
        const installStatus = createInstallStatusLine(
          "Starting new session…",
          createTopRowInstallStatusSink(term),
        );
        installStatus.write("Starting new session…");
        let availableAgents: Awaited<ReturnType<typeof listAgents>> = [];
        try {
          availableAgents = await listAgents(target);
        } catch {
          // ignore
        }
        const composer = await composerAgentForCwd({
          cwd: picked.path,
          config: globalConfig,
          prefs: viewPrefs,
          ...(opts.explicitAgentId !== undefined
            ? { explicitAgentId: opts.explicitAgentId }
            : {}),
          availableAgents,
        });
        resolvedChoice = {
          choice: {
            kind: "new",
            cwd: picked.path,
            ...(composer.agentId !== undefined ? { agentId: composer.agentId } : {}),
            ...(composer.model !== undefined ? { model: composer.model } : {}),
            ...(opts.newHost !== undefined ? { host: opts.newHost } : {}),
            installStatus,
          },
          sessions: [],
        };
      }
      while (resolvedChoice === null) {
        // Picker manages its own interactive-only filter; ask the daemon
        // for everything and let prefs.filters.includeNonInteractive decide
        // what to render.
        const sessions = await listSessions(target, { includeNonInteractive: true });
        let availableAgents: Awaited<ReturnType<typeof listAgents>> = [];
        try {
          availableAgents = await listAgents(target);
        } catch {
          // ignore
        }
        const availableHosts = await listRemoteNames(target);
        const hostInfo = await fetchHostInfo(target, availableHosts);
        // The composer's top-right "agent•model" reflects what a fresh
        // session from this composer would use. opts.agentId (the
        // attached session's agent) only seeds the initial label — it is
        // not a statement about any other directory, so ^O's cwd change
        // must not carry it forward; see resolveComposerForCwd below.
        const resolveComposerForInitialCwd = (
          forCwd: string,
        ): Promise<{ agentId?: string; model?: string; notice?: string }> =>
          composerAgentForCwd({
            cwd: forCwd,
            config: globalConfig,
            prefs: viewPrefs,
            ...(opts.explicitAgentId !== undefined
              ? { explicitAgentId: opts.explicitAgentId }
              : {}),
            ...(opts.agentId !== undefined
              ? { fallbackAgentId: opts.agentId }
              : {}),
            availableAgents,
          });
        // ^O moved the picker to a different directory — resolve strictly
        // from that directory's own config (falling through to the
        // configured global default), never from the session we happened
        // to be attached to when the picker opened.
        const resolveComposerForCwd = (
          forCwd: string,
        ): Promise<{ agentId?: string; model?: string; notice?: string }> =>
          composerAgentForCwd({
            cwd: forCwd,
            config: globalConfig,
            prefs: viewPrefs,
            ...(opts.explicitAgentId !== undefined
              ? { explicitAgentId: opts.explicitAgentId }
              : {}),
            availableAgents,
          });
        const { agentId: composerAgentId, model: composerModel } =
          await resolveComposerForInitialCwd(resolvedCwd);
        const choice: PickerResult = await pickSession(term, {
          cwd: resolvedCwd,
          sessions,
          config,
          target,
          currentSessionId: resolvedSessionId,
          prefs: pickerPrefs,
          ...(openFind ? { openFind: true } : {}),
          ...(composerAgentId ? { composerAgentId } : {}),
          ...(composerModel ? { composerModel } : {}),
          ...(availableAgents.length > 0 ? { availableAgents } : {}),
          ...(availableHosts.length > 0 ? { availableHosts } : {}),
          ...(availableHosts.length > 0 ? { hostInfo } : {}),
          ...(opts.newHost !== undefined ? { composerHost: opts.newHost } : {}),
          onComposerAgentChange: (agentId, model) => {
            rememberComposerAgent(viewPrefs, agentId, model);
          },
          onCwdChange: resolveComposerForCwd,
        });
        if (choice.kind === "abort") {
          // finally restarts the screen.
          return;
        }
        if (choice.kind === "exit") {
          // Current session was killed/deleted from inside the picker, so
          // there's nothing to resume to. Exit hydra entirely. stop(0)
          // tears the screen down itself, so suppress the finally's
          // restart by marking the hand-off taken.
          handedOff = true;
          stop(0);
          return;
        }
        if (choice.kind === "new") {
          resolvedChoice = { choice, sessions };
          break;
        }
        if (choice.kind === "fork") {
          // Fork-choice from the picker never carries an installStatus
          // handle (only "new" / "attach" do), so no finalize needed
          // here — but runForkFlow renders its own interactive dialogs,
          // so if that ever changes it belongs here.
          const decided = await runForkFlow(term, target, choice, sessions);
          if (decided.kind === "cancel") {
            return;
          }
          if (decided.kind === "back") {
            continue;
          }
          // Synthesize an attach pick targeting the fresh fork id so the
          // existing attach plumbing below switches us into the new
          // session.
          const synthetic: PickerResult = {
            kind: "attach",
            sessionId: decided.ctx.sessionId,
            ...(decided.ctx.agentId ? { agentId: decided.ctx.agentId } : {}),
          };
          resolvedChoice = { choice: synthetic, sessions };
          attachOverrides = {
            readonly: false,
            cwd: decided.ctx.cwd,
            isFreshFork: true,
          };
          if (decided.ctx.resumeHint !== undefined) {
            attachOverrides.resumeHint = decided.ctx.resumeHint;
          }
          break;
        }
        // attach: route imported-first-launch picks through the action /
        // cwd wizard. cancel aborts the switch (resume warm session);
        // back loops to re-show the picker.
        const chosen = sessions.find((s) => s.sessionId === choice.sessionId);
        // A session can carry BOTH remote and importedFromMachine at
        // once — e.g. a federated peer's own session that it itself
        // imported from somewhere, its old provenance rides through
        // the merge unchanged. remote wins: this entry is live and
        // stays live on the peer, so it must attach-forward, never
        // trigger the local-import wizard just because it also has
        // import baggage from the peer's own history.
        const isImportedFirstLaunch =
          chosen !== undefined &&
          !!chosen.importedFromMachine &&
          !chosen.remote &&
          !chosen.upstreamSessionId &&
          choice.readonly !== true;
        if (!isImportedFirstLaunch) {
          // Same dead-cwd repair as the initial-picker path: a local
          // session whose recorded cwd is gone can't be resumed (the agent
          // is pinned to it), so prompt for a new cwd and forward a resume
          // hint with an empty upstreamSessionId to reseed there.
          if (
            target.isLocal &&
            chosen &&
            !chosen.importedFromMachine &&
            !chosen.remote &&
            choice.readonly !== true
          ) {
            const v = await validateLocalCwd(chosen.cwd);
            if (!v.ok) {
              choice.installStatus?.finalize();
              delete choice.installStatus;
              const r = await promptForImportCwd(term, chosen, {
                defaultCwd: expandHome(config.defaultCwd),
                title: "Working directory missing — choose cwd",
                intro:
                  "This session's working directory no longer exists. Pick a new one:",
              });
              if (r.kind === "cancel") {
                return;
              }
              if (r.kind === "back") {
                continue;
              }
              resolvedChoice = { choice, sessions };
              attachOverrides = {
                readonly: false,
                cwd: r.path,
                resumeHint: {
                  agentId: choice.agentId ?? chosen.agentId ?? "",
                  cwd: r.path,
                  upstreamSessionId: "",
                },
              };
              break;
            }
          }
          resolvedChoice = { choice, sessions };
          break;
        }
        // Use a local opts shim so the helper can flip readonly without
        // mutating the warm session's opts (which still owns the current
        // session). We translate the shim back into attachOverrides.
        const opsShim: TuiOptions = { ...opts, readonly: false };
        // runImportedFirstLaunchFlow renders its own dialog on top of
        // the alt screen — release the picker frame first.
        choice.installStatus?.finalize();
        delete choice.installStatus;
        const decided = await runImportedFirstLaunchFlow(term, target, chosen, choice, opsShim);
        if (decided.kind === "cancel") {
          return;
        }
        if (decided.kind === "back") {
          continue;
        }
        resolvedChoice = { choice, sessions };
        attachOverrides = {
          readonly: opsShim.readonly === true,
          cwd: decided.ctx.cwd,
        };
        if (decided.ctx.resumeHint !== undefined) {
          attachOverrides.resumeHint = decided.ctx.resumeHint;
        }
      }
      const { choice } = resolvedChoice;
      // LAUNCHER MODE: hand the pick to the terminal host and stay put.
      //
      // Intercepted here, after every interactive repair above has already
      // run (fork flow, imported first launch, dead-cwd prompt) and settled
      // on one choice. Those dialogs belong in the pane the user is looking
      // at, so they stay local; only the final "become this session" step
      // is redirected. Placing the interception earlier would have to
      // reimplement each of them.
      //
      // Deliberately BEFORE the teardown below: we are not handing off, and
      // the finally restores this pane to the session it was already
      // showing. One press, one jump — ^t remains the key that leaves the
      // picker up for fanning several sessions out.
      if (
        opts.terminalHostLauncher &&
        (choice.kind === "attach" || choice.kind === "new")
      ) {
        // Nothing downstream will consume the handle now, and the picker
        // frame it paints into is gone.
        choice.installStatus?.finalize();
        delete choice.installStatus;
        launcherNotice = await dispatchToTerminalHost(
          choice,
          resolvedChoice.sessions,
          attachOverrides?.cwd ?? resolvedCwd,
        );
        return;
      }
      // The user is actually switching: finish the teardown and let the
      // outer loop attach the chosen session. From here on, every code
      // path hands off to a new runSession via resume() — set handedOff
      // before resume() because resume() reenters the outer loop and a
      // subsequent throw must not retry to restart this dead screen.
      const resume = finishSession;
      finishSession = null;
      // teardown() is idempotent — screen.stop / stream.close above may
      // already have run on this path, but SIGCONT removal and timer
      // cleanup have not. Route through the shared teardown so all three
      // hand-off sites (^P picker, alt+n/p cycle, /session <id>) shed the
      // same listener/timer set.
      teardown();
      handedOff = true;
      if (choice.kind === "new") {
        const { sessionId: _drop, agentId: _dropAgent, ...rest } = opts;
        void _drop;
        void _dropAgent;
        // Fresh session is never read-only; explicitly clear so a viewer
        // that pressed ^P → New doesn't inherit readonly into the new
        // session's WS attach.
        //
        // agentId is also dropped so ensureAgentForNew re-shows the picker
        // (highlighted on viewPrefs.lastChosenAgent) rather than silently
        // reusing the previous session's agent. config.defaultAgent, if
        // set, still short-circuits the picker as before.
        const nextOpts: TuiOptions = {
          ...rest,
          cwd: choice.cwd ?? resolvedCwd,
          forceNew: true,
          readonly: false,
        };
        delete nextOpts.isFreshFork;
        if (choice.prompt !== undefined) {
          nextOpts.initialPrompt = choice.prompt;
          saveDraftToGlobalHistory(choice.prompt);
        }
        if (choice.attachments && choice.attachments.length > 0) {
          nextOpts.initialAttachments = choice.attachments;
        }
        // Composer's click-to-switch-agent modal returned a picked
        // agent (and its default model). Forward on nextOpts so the
        // new session spawns with the user's choice — otherwise the
        // {sessionId, agentId} spread above (which dropped agentId)
        // would let ensureAgentForNew re-prompt.
        if (choice.agentId !== undefined) {
          nextOpts.agentId = choice.agentId;
          if (choice.agentExplicit) {
            rememberComposerAgent(viewPrefs, choice.agentId, choice.model);
          }
        }
        if (choice.model !== undefined) {
          nextOpts.model = choice.model;
        }
        if (choice.host !== undefined) {
          nextOpts.newHost = choice.host;
        } else {
          delete nextOpts.newHost;
        }
        // Hand the still-live picker frame to the next runSession so
        // "Starting new session…" + agent-install progress paint into
        // its composer-status row. runSession consumes the handle
        // exactly once and finalizes after attach completes.
        if (choice.installStatus !== undefined) {
          nextOpts.installStatus = choice.installStatus;
        }
        if (newInCwd) {
          nextOpts.returnToSessionId = resolvedSessionId;
        }
        resume(nextOpts);
        return;
      }
      // Read-only is per-session; default off on a picker-driven switch.
      // The picker's `v` keystroke and the action dialog's view option
      // are the only ways to re-enter read-only.
      if (choice.kind !== "attach") {
        // Unreachable — the loop only escapes on "attach" or "new", and
        // "new" returned above. Belt-and-suspenders for the type
        // narrowing.
        return;
      }
      const nextOpts: TuiOptions = {
        ...opts,
        sessionId: choice.sessionId,
        cwd: attachOverrides?.cwd ?? resolvedCwd,
        readonly: attachOverrides?.readonly ?? (choice.readonly === true),
      };
      if (choice.agentId !== undefined) {
        nextOpts.agentId = choice.agentId;
      }
      // The launch-label hints must describe the TARGET session, not ride
      // along from the one being left: re-resolve the row from the
      // picker's own list, and drop it when the target isn't there (a
      // just-created fork, whose id postdates the list).
      const targetRow = resolvedChoice.sessions.find(
        (s) => s.sessionId === choice.sessionId,
      );
      if (targetRow !== undefined) {
        nextOpts.resolved = targetRow;
      } else {
        delete nextOpts.resolved;
      }
      if (attachOverrides?.isFreshFork === true) {
        nextOpts.isFreshFork = true;
      } else {
        delete nextOpts.isFreshFork;
      }
      if (attachOverrides?.resumeHint !== undefined) {
        nextOpts.resumeHint = attachOverrides.resumeHint;
      } else {
        // Clear any stale hint inherited from the current session's opts —
        // it was for the previous attach, not the new one.
        delete nextOpts.resumeHint;
      }
      if (choice.jumpToRecordedAt !== undefined) {
        nextOpts.jumpToRecordedAt = choice.jumpToRecordedAt;
      } else {
        // Same staleness hazard as resumeHint above — ...opts carries the
        // current session's jump target (if it had one), which means
        // nothing for whatever we're switching to.
        delete nextOpts.jumpToRecordedAt;
      }
      // Same hand-off as the "new" branch: keep the picker's status row
      // live across the runSession boundary so "Resuming session…" and
      // any cold-agent-install progress paint into it. Undefined when
      // the branches above finalized eagerly (fork / cwd-missing /
      // imported-first-launch).
      if (choice.installStatus !== undefined) {
        nextOpts.installStatus = choice.installStatus;
      } else {
        delete nextOpts.installStatus;
      }
      resume(nextOpts);
    } finally {
      // If we exit without handing off (abort, cancel, back-out, or any
      // thrown rejection from listSessions / pickSession / sub-prompts),
      // resume the warm session — restoring raw mode along with it.
      // finishSession check guards against the choice.kind === "exit"
      // path where stop(0) cleared it (and screen too).
      if (!handedOff && finishSession) {
        screen.start({ skipFullscreen: true });
        screen.resumeRepaint();
        if (launcherNotice) {
          screen.notify(launcherNotice);
        }
      }
    }
  };

  const cycleLiveSession = async (direction: "next" | "prev" = "next"): Promise<boolean> => {
    if (!finishSession)
      return false;
    const live = await sessionsWantingAttention();
    const current = sessionRows.find((s) => s.sessionId === resolvedSessionId);
    const nextId = stepLiveSession(
      live.map((s) => ({ id: s.sessionId, createdAt: s.createdAt })),
      { id: resolvedSessionId, createdAt: current?.createdAt },
      direction,
    );
    const next = live.find((s) => s.sessionId === nextId);
    if (!next)
      return false;
    attachSessionRow(next);
    return true;
  };

  const attachSessionRow = (next: DiscoveredSession): void => {
    if (!finishSession)
      return;
    const resume = finishSession;
    finishSession = null;
    // Full teardown: without it, SIGCONT/timer/screen listeners registered
    // by this runSession iteration would leak on every alt+n/alt+p cycle
    // (each retaining the whole closure through the persistent process
    // reference). See teardown() below.
    teardown(true);
    // A plain attach, cold unread sessions included: it revives them ready
    // to work, and Alt+K parks one again.
    const nextOpts: TuiOptions = {
      ...opts,
      sessionId: next.sessionId,
      cwd: resolvedCwd,
      readonly: false,
      resolved: next,
    };
    if (next.agentId !== undefined)
      nextOpts.agentId = next.agentId;
    delete nextOpts.isFreshFork;
    resume(nextOpts);
  };

  // Alt+K: send this session cold and move on to the next live one, or the picker.
  const parkSession = async (): Promise<void> => {
    if (opts.readonly === true) {
      screen.notify("view-only: cannot park this session");
      return;
    }
    if (pendingTurns > 0) {
      screen.notify("a turn is running; cancel it before parking");
      return;
    }
    await killSession(target, resolvedSessionId);
    // Started with ^N: go back to where that was pressed, cold or not,
    // rather than to whichever session sorts next.
    if (returnToSessionId !== undefined && returnToSessionId !== resolvedSessionId) {
      const back =
        sessionRows.find((s) => s.sessionId === returnToSessionId) ??
        (await listSessions(target, { includeNonInteractive: true }).catch(() => [])).find(
          (s) => s.sessionId === returnToSessionId,
        );
      if (back !== undefined) {
        attachSessionRow(back);
        return;
      }
    }
    if (!(await cycleLiveSession("next")))
      await switchSession();
  };

  const togglePriority = async (): Promise<void> => {
    const row = sessionRows.find((s) => s.sessionId === resolvedSessionId);
    const raise = (row?.priority ?? 0) <= 0;
    await setSessionPriority(target, resolvedSessionId, raise ? 1 : null);
    screen.notify(raise ? "priority: high" : "priority: normal");
  };

  // A rewind dropped turns this screen shows, and the scrollback cannot
  // be cut at a turn (its lines carry no messageIds). Reopening the same
  // session rebuilds the transcript from a full replay, the way a session
  // switch does, keeping whatever was in the composer.
  reopenAfterRewind = async (): Promise<void> => {
    if (!finishSession) {
      return;
    }
    const resume = finishSession;
    finishSession = null;
    const draft = dispatcher.state();
    teardown(true);
    const nextOpts: TuiOptions = {
      ...opts,
      sessionId: resolvedSessionId,
      cwd: resolvedCwd,
      initialDraft: { text: draft.buffer.join("\n"), attachments: draft.attachments },
    };
    delete nextOpts.resumeHint;
    delete nextOpts.isFreshFork;
    delete nextOpts.jumpToRecordedAt;
    resume(nextOpts);
  };

  const switchToSessionById = async (idArg: string): Promise<void> => {
    if (!finishSession)
      return;
    const sessions = await listSessions(target, { includeNonInteractive: true });
    const needle = idArg.trim();
    if (!needle) {
      screen.notify("usage: /session <id|next|prev>");
      return;
    }
    // Accept the short form (what the picker and `sessions list` show)
    // as well as the canonical hydra_session_<tail> id. Mirrors the way
    // `--session <id>` is resolved by SessionManager.resolveCanonicalId.
    const candidates = needle.startsWith(HYDRA_SESSION_PREFIX)
      ? [needle]
      : [needle, HYDRA_SESSION_PREFIX + needle];
    let match = sessions.find((s) => candidates.includes(s.sessionId));
    if (!match) {
      const prefixed = sessions.filter((s) =>
        candidates.some((c) => s.sessionId.startsWith(c)),
      );
      if (prefixed.length === 1) {
        match = prefixed[0];
      } else if (prefixed.length > 1) {
        screen.notify(`ambiguous session id: ${needle} (${prefixed.length} matches)`);
        return;
      }
    }
    if (!match) {
      screen.notify(`no session matches: ${needle}`);
      return;
    }
    if (match.sessionId === resolvedSessionId) {
      screen.notify("already on that session");
      return;
    }
    // Same invariant switchSession enforces for the picker (app.ts ~5908):
    // what "become this session" means in launcher mode must not depend on
    // which code path asked for it.
    if (opts.terminalHostLauncher) {
      const notice = await dispatchToTerminalHost(
        { kind: "attach", sessionId: match.sessionId },
        sessions,
        match.cwd ?? resolvedCwd,
      );
      screen.notify(notice);
      return;
    }
    const resume = finishSession;
    finishSession = null;
    // Same reason as cycleLiveSession: full teardown to avoid leaking
    // SIGCONT/timer/screen listeners across a session hand-off.
    teardown(true);
    const nextOpts: TuiOptions = {
      ...opts,
      sessionId: match.sessionId,
      cwd: match.cwd ?? resolvedCwd,
      readonly: false,
      resolved: match,
    };
    if (match.agentId !== undefined)
      nextOpts.agentId = match.agentId;
    delete nextOpts.resumeHint;
    delete nextOpts.isFreshFork;
    resume(nextOpts);
  };

  const toggleOption = (id: OptionId): void => {
    applyOptionToggle(id);
    screen.notify(`${optionLabel(id)}: ${optionValue(id)}`);
  };

  const nextWaitingSession = async (): Promise<void> => {
    const rows = await sessionsWantingAttention();
    const current = sessionRows.find((s) => s.sessionId === resolvedSessionId);
    const nextId = stepLiveSession(
      rows
        .filter((s) => s.awaitingInput === true)
        .map((s) => ({ id: s.sessionId, createdAt: s.createdAt })),
      { id: resolvedSessionId, createdAt: current?.createdAt },
      "next",
    );
    const next = rows.find((s) => s.sessionId === nextId);
    if (!next) {
      screen.notify("no other session is waiting on you");
      return;
    }
    attachSessionRow(next);
  };

  const copyText = async (text: string | null, what: string): Promise<void> => {
    if (!text) {
      screen.notify(`no ${what} to copy`);
      return;
    }
    const result = await writeClipboard(text);
    screen.notify(result.ok ? `copied ${what}` : `copy failed: ${result.reason}`);
  };

  // Rewinding discards history, so it takes a second press to go ahead.
  let rewindArmedAt = 0;
  const rewindLast = async (): Promise<void> => {
    const draft = dispatcher.state();
    if (pendingTurns > 0) {
      screen.notify("a turn is running; cancel it before rewinding");
      return;
    }
    if (draft.buffer.join("").length > 0 || draft.attachments.length > 0) {
      screen.notify("clear the draft before rewinding");
      return;
    }
    const resp = await fetch(
      `${target.baseUrl}/v1/sessions/${encodeURIComponent(resolvedSessionId)}/history`,
      { headers: { Authorization: `Bearer ${target.token}` } },
    );
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    const entries = (await resp.text())
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { method: string; params?: unknown });
    const rewind = findLastPromptRewind(entries);
    if (rewind === null) {
      screen.notify("cannot rewind: no earlier turn, or the last prompt cannot be restored");
      return;
    }
    if (Date.now() - rewindArmedAt > REWIND_CONFIRM_MS) {
      rewindArmedAt = Date.now();
      const preview = rewind.text.replace(/\s+/g, " ").slice(0, 40);
      screen.notify(`press again to rewind: ${preview}`);
      return;
    }
    rewindArmedAt = 0;
    // The reopen that follows a rewind carries the composer across.
    dispatcher.setBuffer(rewind.text, rewind.attachments);
    screen.refreshPrompt();
    try {
      await conn.request("hydra-acp/session/rewind", {
        sessionId: resolvedSessionId,
        keepThrough: rewind.keepThrough,
      });
    } catch (err) {
      dispatcher.setBuffer("", []);
      screen.refreshPrompt();
      throw err;
    }
  };

  const handleEffect = (effect: InputEffect): void => {
    switch (effect.type) {
      case "toggle-tools":
        toggleOption("tools");
        return;
      case "toggle-plan":
        toggleOption("plan");
        return;
      case "toggle-diffs":
        toggleOption("diffs");
        return;
      case "toggle-mouse":
        toggleOption("mouse");
        return;
      case "toggle-enter-action":
        toggleOption("enter");
        return;
      case "rename-session":
        openTitleForm(screen.sessionTitle() ?? "");
        return;
      case "choose-model":
        openConfigChooser("model");
        return;
      case "export-transcript":
        handleBuiltinCommand("/export");
        return;
      case "next-waiting-session":
        void nextWaitingSession().catch((err: Error) => {
          screen.notify(`switch failed: ${err.message}`);
        });
        return;
      case "copy-last-reply":
        void copyText(replyTracker.text(), "reply");
        return;
      case "copy-last-code-block":
        void copyText(lastCodeBlock(replyTracker.text()), "code block");
        return;
      case "rewind-last":
        void rewindLast().catch((err: Error) => {
          screen.notify(`rewind failed: ${err.message}`);
        });
        return;
      case "send":
        // viewPrefs.defaultEnterAction == "amend" swaps the meaning of
        // the two send routes: Enter goes through the amend path and
        // Shift+Enter enqueues. The dispatcher doesn't know about the
        // pref; the swap happens here so the input layer stays a pure
        // state machine. Seeded from config; the ^O dialog flips it live.
        if (viewPrefs.defaultEnterAction === "amend") {
          steerPrompt(effect.text, effect.attachments, effect.displayText);
        } else {
          enqueuePrompt(effect.text, effect.attachments, effect.displayText);
        }
        return;
      case "amend":
        if (viewPrefs.defaultEnterAction === "amend") {
          enqueuePrompt(effect.text, effect.attachments, effect.displayText);
        } else {
          steerPrompt(effect.text, effect.attachments, effect.displayText);
        }
        return;
      case "queue-edit": {
        const mid = queueMessageIdAt(effect.index);
        if (!mid) {
          return;
        }
        if (runningCommands.has(mid)) {
          screen.notify("that command is already running; ^C on it cancels");
          return;
        }
        const blocks = buildPromptBlocks(effect.text, effect.attachments);
        // Fire-and-forget the wire request; daemon broadcasts
        // prompt_queue_updated on success, which refreshes the chip.
        // If the entry started or got cancelled between Up-arrow and
        // Enter, hydra returns already_running / not_found — surface
        // those quietly so the user knows the edit didn't land.
        conn
          .request("hydra-acp/prompt/update", {
            sessionId: resolvedSessionId,
            messageId: mid,
            prompt: blocks,
          })
          .then((raw) => {
            const res = raw as UpdatePromptResult;
            if (res.updated || res.reason === "ok") {
              // The prompt_queue/updated broadcast refreshes pending.text
              // but has no wire concept of displayText, so the eventual
              // scrollback echo would otherwise still show the pre-edit
              // text. Apply the as-typed text here, once the edit is
              // confirmed to have landed.
              const pending = ownPendingByMid.get(mid);
              if (pending) {
                pending.text = effect.text;
                pending.displayText = effect.displayText ?? effect.text;
                pending.attachments = effect.attachments;
              }
            } else {
              screen.notify(`queue edit skipped (${res.reason})`);
            }
          })
          .catch((err: Error) => {
            screen.notify(`queue edit failed: ${err.message}`);
          });
        return;
      }
      case "queue-remove": {
        const mid = queueMessageIdAt(effect.index);
        if (!mid) {
          return;
        }
        conn
          .request("hydra-acp/prompt/cancel", {
            sessionId: resolvedSessionId,
            messageId: mid,
          })
          .then((raw) => {
            const res = raw as CancelPromptResult;
            if (res.reason === "not_cancellable") {
              screen.notify("that command can't be cancelled");
            } else if (!res.cancelled && res.reason !== "ok") {
              screen.notify(`queue cancel skipped (${res.reason})`);
            }
          })
          .catch((err: Error) => {
            screen.notify(`queue cancel failed: ${err.message}`);
          });
        return;
      }
      case "cancel": {
        // Defensive backstop — tryHandleBtwCloseKey claims ESC/^C before
        // the dispatcher in normal flows, but if a synthetic cancel
        // effect arrives some other way, still dismiss the overlay.
        if (screen.isOverlayOpen()) {
          dismissBtwOverlay();
          return;
        }
        // Escape (prefill=true) wants the cancelled prompt put back into
        // the buffer so the user can edit and resubmit — but only when
        // nothing else is queued behind it and the buffer is empty (we
        // never overwrite text the user has typed). Plain ^C skips this.
        const runningTurn = turnsInFlight[0];
        if (effect.prefill && runningTurn) {
          const waitingEmpty = queueCache.size === 0;
          const bufferEmpty = dispatcher
            .state()
            .buffer.every((line) => line === "");
          if (waitingEmpty && bufferEmpty) {
            pendingPrefill = {
              text: runningTurn.text,
              attachments: runningTurn.attachments,
            };
          }
        }
        if (runningTurn) {
          runningTurn.cancel();
        } else if (pendingTurns > 0) {
          cancelRemoteTurn();
        }
        markCancelling();
        // ^C stops only the in-flight turn. Queued prompts stay put —
        // the daemon's queue picks the next one up once the cancelled
        // turn settles. Use Up + ^C / Enter to drop a specific queued
        // entry via hydra-acp/prompt/cancel.
        return;
      }
      case "exit":
        requestExit();
        return;
      case "plan-toggle":
        void handleModeToggle(effect.on);
        return;
      case "redraw-banner":
        screen.setBanner({});
        return;
      case "redraw":
        screen.fullRedraw();
        return;
      case "scroll-to-top":
        screen.scrollToTop();
        return;
      case "scroll-to-bottom":
        screen.scrollToBottom();
        return;
      case "switch-session":
        void switchSession().catch((err: unknown) => {
          writeDebugLine({
            src: "switch-session-failed",
            stack: err instanceof Error ? (err.stack ?? err.message) : String(err),
          });
        });
        return;
      case "new-session-in-cwd":
        void switchSession(false, true).catch((err: unknown) => {
          writeDebugLine({
            src: "switch-session-failed",
            stack: err instanceof Error ? (err.stack ?? err.message) : String(err),
          });
        });
        return;
      case "next-live-session":
        void cycleLiveSession("next").catch(() => undefined);
        return;
      case "prev-live-session":
        void cycleLiveSession("prev").catch(() => undefined);
        return;
      case "park-session":
        void parkSession().catch((err: Error) => {
          screen.notify(`park failed: ${err.message}`);
        });
        return;
      case "toggle-priority":
        void togglePriority().catch((err: Error) => {
          screen.notify(`priority failed: ${err.message}`);
        });
        return;
      case "toggle-options":
        toggleOptionsModal();
        return;
      case "toggle-sidebar":
        setSidebarVisible(!screen.isSidebarVisible());
        return;
      case "toggle-questions":
        toggleQuestionsModal();
        return;
      case "toggle-thoughts":
        viewPrefs.showThoughts = !viewPrefs.showThoughts;
        screen.setHideThoughts(!viewPrefs.showThoughts);
        screen.notify(
          viewPrefs.showThoughts ? "thoughts shown" : "thoughts hidden",
        );
        return;
      case "show-help":
        toggleHelpModal();
        return;
      case "escalate-search":
        // Prompt-history reverse-search ran out (no match, or the user
        // walked past the oldest match). Hand the query off to the
        // screen's scrollback search so they can keep walking through
        // session scrollback for the same term — the prompt area
        // turns into the search overlay with their typed text as the
        // search input.
        screen.enterScrollbackSearch();
        screen.updateScrollbackSearchTerm(effect.query);
        return;
      case "attachment-request":
        void handleClipboardAttachment(effect.source);
        return;
      case "edit-in-editor":
        void handleEditInEditor();
        return;
    }
  };

  // ^X: same suspend/resume contract as the double-click open-file path
  // (screen.stop() / screen.start() around runForegroundChild), but the
  // payload is the composer's own draft rather than a file on disk.
  const handleEditInEditor = async (): Promise<void> => {
    const edited = await editTextInEditor(dispatcher.expandedText(), {
      suspend: () => screen.stop(),
      resume: () => screen.start(),
      notify: (message) => screen.notify(message),
    });
    if (edited === null) {
      return;
    }
    dispatcher.setBuffer(edited, dispatcher.state().attachments);
    screen.setAttachments(dispatcher.state().attachments);
    screen.refreshPrompt();
  };

  // Resolves each dropped token — either an absolute path on disk
  // (reads the file) or a base64 data: URI (decodes in place) — and
  // pushes the survivors onto the dispatcher. Banner-notifies on any
  // rejection so the user knows why a chip didn't appear.
  const handleAttachmentPaths = async (tokens: string[]): Promise<void> => {
    if (!agentAcceptsImages) {
      screen.notify("agent does not accept image attachments");
      return;
    }
    let added = 0;
    for (const token of tokens) {
      if (token.startsWith("data:")) {
        const parsed = parseDataUriImage(token);
        if (!parsed) {
          screen.notify("unsupported data: URI");
          continue;
        }
        if (parsed.sizeBytes > MAX_ATTACHMENT_BYTES) {
          screen.notify(
            `image too large (${formatSize(parsed.sizeBytes)}, max ${formatSize(MAX_ATTACHMENT_BYTES)})`,
          );
          continue;
        }
        dispatcher.addAttachment({
          mimeType: parsed.mimeType,
          data: parsed.data,
          name: "pasted image",
          sizeBytes: parsed.sizeBytes,
        });
        added++;
        continue;
      }
      const mimeType = mimeFromExtension(token);
      if (!mimeType) {
        screen.notify(`unsupported image type: ${path.basename(token)}`);
        continue;
      }
      try {
        const buf = await fs.readFile(token);
        if (buf.length > MAX_ATTACHMENT_BYTES) {
          screen.notify(
            `image too large (${formatSize(buf.length)}, max ${formatSize(MAX_ATTACHMENT_BYTES)})`,
          );
          continue;
        }
        dispatcher.addAttachment({
          mimeType,
          data: buf.toString("base64"),
          name: path.basename(token),
          sizeBytes: buf.length,
        });
        added++;
      } catch (err) {
        screen.notify(
          `cannot read ${path.basename(token)}: ${(err as Error).message}`,
        );
      }
    }
    if (added > 0) {
      screen.setAttachments(dispatcher.state().attachments);
      screen.refreshPrompt();
    }
  };

  const handleClipboardAttachment = async (
    source: "clipboard" | "primary" = "clipboard",
  ): Promise<void> => {
    // PRIMARY (middle-click) is text-only and mirrors a terminal's
    // select-to-paste; CLIPBOARD (ctrl-v) tries an image first.
    const result =
      source === "primary"
        ? await readPrimarySelection()
        : await readClipboard();
    if (!result.ok) {
      screen.notify(result.reason);
      return;
    }
    if (result.kind === "image") {
      if (!agentAcceptsImages) {
        screen.notify("agent does not accept image attachments");
        return;
      }
      dispatcher.addAttachment(result.attachment);
      screen.setAttachments(dispatcher.state().attachments);
      screen.refreshPrompt();
      return;
    }
    // Text: route through the same paste path as bracketed paste so
    // multi-line content splits at \n into the buffer instead of being
    // treated as a series of Enter presses.
    const effects = dispatcher.feed({ type: "paste", text: result.text });
    for (const effect of effects) {
      handleEffect(effect);
    }
    screen.refreshPrompt();
  };

  // Per-chip view of a queued entry, derived from the prompt array on the
  // wire. text/attachmentCount are pre-computed once at add/update time so
  // refreshQueueDisplay doesn't re-walk the prompt blocks on every render.
  interface QueueChipEntry {
    messageId: string;
    text: string;
    attachmentCount: number;
    // Set while the daemon is holding this entry back because the agent is
    // mid-way through a turn it started by itself. Without the marker the
    // chip just sits there looking stuck. The reason is already spelled out
    // in scrollback by the "agent resumed" header, so the chip only needs
    // to say that it's waiting on purpose.
    held?: boolean;
  }

  const formatQueueChipText = (entry: QueueChipEntry): string => {
    const body = entry.attachmentCount > 0
      ? `${entry.text} · ${entry.attachmentCount} img`
      : entry.text;
    return entry.held ? `|| ${body}` : body;
  };

  // Convert a wire-shaped prompt array (the session/prompt prompt blocks)
  // into the chip-display shape. Mirrors the on-send projection so a chip
  // for a self-originated entry matches what the user typed.
  const chipFromPrompt = (
    messageId: string,
    prompt: unknown,
  ): QueueChipEntry => {
    const blocks = Array.isArray(prompt) ? prompt : [];
    let text = "";
    let attachmentCount = 0;
    for (const raw of blocks) {
      if (!raw || typeof raw !== "object") continue;
      const b = raw as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string") {
        text += b.text;
      } else if (b.type === "image") {
        attachmentCount += 1;
      }
    }
    return {
      messageId,
      text: sanitizeSingleLine(text),
      attachmentCount,
    };
  };

  // Server-driven view of the daemon-owned prompt queue. Populated by
  // hydra-acp/prompt_queue/added notifications and by the queue snapshot
  // delivered on attach (_meta["hydra-acp"].queue). Entries are removed
  // by prompt_queue_removed regardless of reason — once gone, the chip
  // disappears whether the entry started, was cancelled, or abandoned.
  //
  // The cache holds ALL user-visible entries (self + peers) so two TUIs
  // on the same session see each other's queues. The chip row renders
  // straight from this map; the dispatcher's queue-edit / queue-remove
  // index into it by insertion order to resolve a slot to its messageId
  // for the wire request.
  const queueCache = new Map<string, QueueChipEntry>();

  // Listed after the queue. They share its rows so Up + ^C cancels them too.
  const runningCommands = new RunningCommands<QueueChipEntry>(() => {
    if (!teardownStarted && screenRef && dispatcherRef) {
      refreshQueueDisplay();
    }
  });
  const editableRows = (): QueueChipEntry[] => [
    ...queueCache.values(),
    ...runningCommands.rows(),
  ];
  const adoptRunningCommands = (list: unknown[]): void => {
    const rows = new Map<string, QueueChipEntry>();
    for (const raw of list) {
      const command = (raw ?? {}) as { messageId?: unknown; prompt?: unknown };
      if (typeof command.messageId === "string") {
        rows.set(command.messageId, chipFromPrompt(command.messageId, command.prompt));
      }
    }
    runningCommands.reset(rows);
  };

  // Deferred-echo plumbing. Own prompts are NOT echoed to scrollback at
  // submit time — they're held here until hydra signals the prompt has
  // actually been forwarded upstream (prompt_queue_removed{started}).
  // Otherwise a prompt typed while another turn runs would land in
  // scrollback as if it had started, even though the chip area shows it
  // as queued.
  interface PendingEcho {
    // Wire form (paste placeholders expanded) — what the daemon sees.
    text: string;
    // As-typed form with paste placeholders intact — used to render the
    // scrollback echo so a large paste stays compact. Falls back to
    // `text` when no placeholders were involved.
    displayText: string;
    attachments: Attachment[];
    messageId?: string;
    // True once the prompt actually started processing and we flushed
    // the user-text to scrollback. Used by runPrompt's finally to
    // gate the synthesized turn-complete: a prompt cancelled while
    // still in the queue never started a turn, so there's nothing
    // to mark complete and rendering "stopped (cancelled): <text>"
    // for a never-run prompt is just noise.
    flushed: boolean;
  }
  // Own prompts awaiting their prompt_queue_added confirmation from hydra,
  // in send order. See takeEchoFor for how one is matched.
  const pendingEchoes: PendingEcho[] = [];
  // Echoes that have already been bound to a messageId. Held here
  // until prompt_queue_removed for that messageId tells us to flush
  // (started) or drop (cancelled / abandoned).
  const ownPendingByMid = new Map<string, PendingEcho>();
  // Stash the user-text echo for later flush, holding a reference so the
  // caller can splice the entry out on error even if other prompts have
  // been pushed behind it in the meantime.
  const pushPendingEcho = (
    echoText: string,
    echoDisplayText: string | undefined,
    echoAttachments: Attachment[],
  ): { echo: PendingEcho; popEcho: () => void } => {
    const echo: PendingEcho = {
      text: echoText,
      displayText: echoDisplayText ?? echoText,
      attachments: echoAttachments,
      flushed: false,
    };
    pendingEchoes.push(echo);
    const popEcho = (): void => {
      const idx = pendingEchoes.indexOf(echo);
      if (idx >= 0) {
        pendingEchoes.splice(idx, 1);
      }
      if (echo.messageId !== undefined) {
        ownPendingByMid.delete(echo.messageId);
      }
    };
    return { echo, popEcho };
  };
  // messageIds that were the target of a hydra-acp/prompt/amend — used
  // by runPrompt's finally to synthesize a turn-complete with
  // amended: true so the cancelled turn renders as "stopped (amended)"
  // instead of "stopped (cancelled)". The daemon broadcasts
  // prompt_amended to the originator (unlike turn_complete itself which
  // excludes the originator), so by the time the session/prompt
  // response returns, this set already has the id.
  const amendedMessageIds = new Set<string>();
  // The echo currently associated with the visible tools block. Set
  // by the prompt_queue_removed{started} handler immediately after it
  // flushes user-text to scrollback; cleared by any subsequent
  // user-text render (peer prompt, replay, or our own next queued
  // prompt). runPrompt's finally consults this to decide whether to
  // fire its synthetic turn-complete: if a newer prompt has already
  // taken over the block, freezing it would render as "thought · 0s"
  // — the bug we're avoiding here.
  let currentTurnEcho: PendingEcho | null = null;

  const refreshQueueDisplay = (): void => {
    const entries = editableRows();
    const running = runningCommands.rows();
    const displayTexts = [
      ...[...queueCache.values()].map(formatQueueChipText),
      ...running.map((e) => `running: ${e.text}`),
      ...pendingSteers.map((e) => sanitizeSingleLine(e.displayText)),
    ];
    const queued = displayTexts.length - running.length;
    screen.setQueuedPrompts(displayTexts);
    screen.setBanner({ queued });
    screen.setSidebarSnapshot({ queued });
    if (dispatcher.setQueue(entries.map((e) => e.text), entries.map((e) => e.messageId))) {
      screen.notify("the entry you were editing is gone; back to your draft");
      screen.setAttachments(dispatcher.state().attachments);
      screen.refreshPrompt();
    }
  };

  // Resolve a queue-display slot index to the messageId hydra knows it
  // by. Returns undefined if the index has been spliced out from under
  // the dispatcher (e.g. the entry started or was cancelled between
  // the Up-arrow render and the user's Enter / ^C).
  const queueMessageIdAt = (index: number): string | undefined => {
    return editableRows()[index]?.messageId;
  };

  // Hydrate the cache from the attach-response queue snapshot so the
  // chip row reflects daemon state immediately, not just after the
  // first live prompt_queue_added arrives. Skips the in-flight head
  // (position 0) — that prompt's user-text is already in scrollback
  // history; only waiting entries get visible chips.
  adoptRunningCommands(initialRunningCommands ?? []);
  if (initialQueue && initialQueue.length > 0) {
    for (const entry of initialQueue) {
      if (entry.position === 0) {
        // In-flight head. The live "started" notification already fired
        // before we attached, so capture the head's messageId here so
        // Shift+Enter amend doesn't silently degrade to a regular send.
        currentHeadMessageId = entry.messageId;
        continue;
      }
      queueCache.set(
        entry.messageId,
        chipFromPrompt(entry.messageId, entry.prompt),
      );
    }
    if (queueCache.size > 0) {
      refreshQueueDisplay();
    }
  }

  const enqueuePrompt = (
    text: string,
    attachments: Attachment[],
    displayText?: string,
  ): void => {
    // Sending a prompt always snaps the view to the bottom — the user
    // wants to see their own input and the agent's reply.
    screen.scrollToBottom();
    if (handleBuiltinCommand(text)) {
      return;
    }
    recordHistoryEntry(text, displayText);
    void runPrompt(text, attachments, displayText);
  };

  // Shift+Enter route. Three cases:
  //   1. Daemon doesn't advertise prompt.amending → fall through to a
  //      regular send. The chord still works on older daemons.
  //   2. No in-flight head (currentHeadMessageId undefined) → also a
  //      regular send. Nothing to amend.
  //   3. Head is in flight → fire hydra-acp/prompt/amend with the head
  //      as targetMessageId. On target_completed, surface a "send
  //      anyway?" affordance instead of silently submitting; the user
  //      can re-press Shift+Enter or Enter to confirm.
  const amendPrompt = (
    text: string,
    attachments: Attachment[],
    displayText?: string,
  ): void => {
    screen.scrollToBottom();
    if (handleBuiltinCommand(text)) {
      return;
    }
    recordHistoryEntry(text, displayText);
    if (!daemonSupportsAmend || currentHeadMessageId === undefined) {
      void runPrompt(text, attachments, displayText);
      return;
    }
    const target = currentHeadMessageId;
    const blocks = buildPromptBlocks(text, attachments);
    // Mirror runPrompt's pendingEcho dance — the typed text only flushes
    // to scrollback when prompt_queue_removed{started} fires for the
    // amendment's messageId. Without this, the user's input would be
    // invisible: amend_prompt doesn't drive runPrompt, and the daemon
    // broadcasts prompt_received for M2 excluding the originator (us).
    const { echo, popEcho } = pushPendingEcho(text, displayText, attachments);
    turnReplies.sent();
    conn
      .request("hydra-acp/prompt/amend", {
        sessionId: resolvedSessionId,
        targetMessageId: target,
        prompt: blocks,
      })
      .then((raw) => {
        const res = raw as {
          amended: boolean;
          reason: string;
          messageId?: string;
        };
        const startedTurn = res.amended && res.reason === "ok";
        const countTurn = turnReplies.settle(startedTurn);
        if (startedTurn) {
          // The amendment will run as a fresh turn (M2). Increment
          // pendingTurns so the banner stays busy through the
          // transition; the wire turn_complete for M2 — now included
          // for amend-originated entries via the daemon's wasAmend
          // flag — will decrement it back when M2 ends.
          if (countTurn) {
            adjustPendingTurns(1, "self");
          }
          return;
        }
        // Daemon didn't accept the amend → echo will never bind to a
        // messageId, so it'd sit in the FIFO forever and steal the next
        // unrelated prompt's binding. Pop it.
        popEcho();
        if (res.reason === "target_completed") {
          screen.notify(
            "previous response finished — press Enter to send as a new turn",
          );
          // Restore the typed text so the user can re-send via Enter.
          dispatcher.setBuffer(text, attachments);
          screen.refreshPrompt();
          return;
        }
        if (res.reason === "target_cancelled") {
          screen.notify("amend skipped — previous turn was cancelled");
          dispatcher.setBuffer(text, attachments);
          screen.refreshPrompt();
          return;
        }
        if (res.reason === "target_not_found") {
          screen.notify("amend skipped — no matching prompt");
          dispatcher.setBuffer(text, attachments);
          screen.refreshPrompt();
          return;
        }
      })
      .catch((err: Error) => {
        turnReplies.settle(false);
        popEcho();
        screen.notify(`amend failed: ${err.message}`);
        dispatcher.setBuffer(text, attachments);
        screen.refreshPrompt();
      });
  };

  // "Interrupt the current turn with this text" — the entry point for
  // both defaultEnterAction routes that used to call amendPrompt
  // directly. Prefers the daemon's _session/steering (mid-turn steering)
  // over amendPrompt's cancel-and-resubmit: when a turn is running and
  // the live agent supports it, the daemon injects into the SAME turn
  // instead of killing and restarting it. amendPrompt remains the
  // fallback — for a daemon build that predates this method, and for a
  // live MethodNotFound from one that hasn't picked it up yet.
  const steerPrompt = (
    text: string,
    attachments: Attachment[],
    displayText?: string,
  ): void => {
    screen.scrollToBottom();
    if (handleBuiltinCommand(text)) {
      return;
    }
    recordHistoryEntry(text, displayText);
    if (!daemonSupportsSteering) {
      amendPrompt(text, attachments, displayText);
      return;
    }
    const blocks = buildPromptBlocks(text, attachments);
    const { echo, popEcho } = pushPendingEcho(text, displayText, attachments);
    turnReplies.sent();
    conn
      .request("_session/steering", {
        sessionId: resolvedSessionId,
        prompt: blocks,
      })
      .then((raw) => {
        const res = raw as {
          outcome?: string;
          detached?: boolean;
          immediate?: boolean;
        };
        const countTurn = turnReplies.settle(
          res.outcome === "startedNewTurn" && res.detached !== true,
        );
        if (res.outcome === "injected") {
          if (res.immediate === true) {
            // A daemon slash command dispatched out-of-band: the daemon
            // broadcast the echo to everyone, us included, so drop the
            // local pending copy instead of double-rendering it.
            popEcho();
            return;
          }
          // Nothing was enqueued server-side — no prompt_queue_added/
          // removed pair will ever arrive for this echo. Flush it here,
          // mirroring exactly what prompt_queue_removed{started} does
          // for the normal path.
          const idx = pendingEchoes.indexOf(echo);
          if (idx >= 0) {
            pendingEchoes.splice(idx, 1);
          }
          pendingSteers.push(echo);
          refreshQueueDisplay();
          return;
        }
        if (res.outcome === "startedNewTurn") {
          // Either amendOnHead's cancel-resubmit or an idle enqueue ran
          // server-side — both genuinely create a new queue entry, so
          // leave the echo in pendingEchoes; prompt_queue_added/removed
          // will bind and flush it exactly like enqueuePrompt's flow.
          //
          // `detached` means the daemon handed the work to its
          // unsolicited-turn machinery instead, and that emits a
          // _hydra_turn_started / _hydra_turn_ended pair we already count
          // below. Counting here too would book the same turn twice, and
          // the second increment has nothing to settle it.
          if (countTurn) {
            adjustPendingTurns(1, "self");
          }
          return;
        }
        // "failed" (native forward errored — resolved, not thrown, per
        // codex-acp's own convention) or an unrecognized outcome.
        popEcho();
        screen.notify("steering failed");
        dispatcher.setBuffer(text, attachments);
        screen.refreshPrompt();
      })
      .catch((err: Error & { code?: number }) => {
        turnReplies.settle(false);
        if (err.code === -32601) {
          // Stale daemon that hasn't picked up _session/steering yet.
          popEcho();
          amendPrompt(text, attachments, displayText);
          return;
        }
        popEcho();
        screen.notify(`steering failed: ${err.message}`);
        dispatcher.setBuffer(text, attachments);
        screen.refreshPrompt();
      });
  };

  // Handles Shift+Tab: cycles through agentModes and sets the mode on the
  // agent via session/set_mode. When no modes are advertised, we have
  // nothing to cycle through — agents typically reject empty modeId.
  const handleModeToggle = async (_on: boolean): Promise<void> => {
    if (agentModes.length === 0) {
      screen.notify("no modes advertised by agent");
      return;
    }
    const currentMode = screen.currentModeId();
    const idx = agentModes.findIndex((m) => m.id === currentMode);
    const nextIdx = idx === -1 ? 0 : (idx + 1) % agentModes.length;
    const newModeId = agentModes[nextIdx]?.id;
    if (!newModeId) {
      return;
    }
    screen.setBanner({ currentMode: newModeId });
    try {
      await conn.request("session/set_mode", {
        sessionId: resolvedSessionId,
        modeId: newModeId,
      });
    } catch (err) {
      screen.notify(`set_mode failed: ${(err as Error).message}`);
    }
  };

  // Returns true if the input was a TUI built-in slash command and was
  // handled locally; the caller should skip enqueueing / sending it.
  const signInForSession = async (): Promise<void> => {
    if (opts.readonly === true) {
      screen.notify("view-only: login disabled");
      return;
    }
    if (authInProgress || pendingTurns > 0) {
      screen.notify("Use /auth once the current turn or login has finished.");
      return;
    }
    authInProgress = true;
    try {
      const message = await recoverSessionAuth({
        isLocal: target.isLocal,
        agentId: resolvedAgentId,
        sessionId: resolvedSessionId,
        request: (method, params) => conn.request(method, params),
        showBanner: (methods, authenticate) =>
          promptAuthRequiredBanner(term, resolvedAgentId, {
            description: "Sign in for this session using its configured account and environment.",
          }, methods, { authenticate }),
        suspend: () => screen.stop(),
        resume: () => screen.start(),
      });
      if (message) {
        screen.appendLines([{ prefix: "  ", body: message, bodyStyle: "notice" }]);
      }
    } catch (err: unknown) {
      screen.notify(`login failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      authInProgress = false;
    }
  };

  const handleBuiltinCommand = (text: string): boolean => {
    // Trim trailing whitespace only — a leading space (or a multi-line
    // paste whose first line is blank) should escape slash-command
    // handling so pasted paths like "/tmp/foo" go through as prompts.
    const trimmed = text.replace(/\s+$/, "");
    if (!trimmed.startsWith("/") || trimmed.includes("\n")) {
      return false;
    }
    const space = trimmed.indexOf(" ");
    const cmd = space === -1 ? trimmed : trimmed.slice(0, space);
    switch (cmd) {
      case "/quit":
      case "/exit":
        requestExit();
        return true;
      case "/clear":
        toolStates.clear();
        exitPlanStates.clear();
        toolCallOrder.length = 0;
        sessionEditedByTool.clear();
        toolsBlockStartedAt = null;
        toolsBlockEndedAt = null;
        toolsBlockStopReason = null;
        renderedEditDiffs.clear();
        editDiffOverrides.clear();
        renderedTools.clear();
        toolsOverrides.clear();
        renderedThoughts.clear();
        renderedAgentText.clear();
        collapsedThoughtRuns.clear();
        screen.clearScrollback();
        return true;
      case "/help": {
        const lines: FormattedLine[] = [
          { prefix: "  ", body: "Built-in commands:", bodyStyle: "local-heading" },
        ];
        for (const c of builtinCommands) {
          lines.push({
            prefix: "  ",
            body: `  ${c.name.padEnd(12)} ${c.description ?? ""}`,
            bodyStyle: "local-item",
          });
        }
        if (agentCommands.length > 0) {
          lines.push({
        prefix: "  ",
        body: "Agent commands:",
        bodyStyle: "local-heading",
      });
          for (const c of agentCommands) {
            lines.push({
              prefix: "  ",
              body: `  ${c.name.padEnd(12)} ${c.description ?? ""}`,
              bodyStyle: "local-item",
            });
          }
        }
        screen.appendLines(lines);
        return true;
      }
      // Every switchable session dimension the daemon advertises goes
      // through one path: no argument opens the chooser, an argument is
      // fuzzy-resolved and set directly. The resulting config_option_update
      // repaints the chrome either way.
      case "/agent":
      case "/model":
      case "/mode": {
        const configId = cmd.slice(1);
        const arg = space === -1 ? "" : trimmed.slice(space + 1).trim();
        if (!arg) {
          openConfigChooser(configId);
          return true;
        }
        const opt = configOptionFor(configId);
        if (!opt) {
          return true;
        }
        const resolvedArg = resolveConfigOptionValue(opt, arg);
        if (resolvedArg === null) {
          screen.notify(`unknown ${configId}: ${arg}`);
          return true;
        }
        if (resolvedArg === opt.currentValue) {
          screen.notify(`already on ${configId} ${resolvedArg}`);
          return true;
        }
        applyConfigOption(configId, resolvedArg);
        return true;
      }
      case "/hydra": {
        // `/hydra config` is the DAEMON's verb, not ours: it is advertised
        // by the daemon's command registry, every other client gets the
        // text rendering of it, and its grammar can grow without this file
        // hearing about it. So the interception is deliberately narrow.
        //
        //   /hydra config        the dimensions, as a picker
        //   /hydra config <id>   that dimension's values, as a picker
        //
        // and ONLY when <id> is a config option the session is currently
        // advertising. Anything else -- a third argument, an unrecognized
        // word, a verb this build has never heard of -- falls through to
        // the daemon, which owns the answer. That keeps the coupling down
        // to "these ids exist right now", which is protocol data we
        // already hold, rather than a second copy of the verb's grammar.
        const rest = space === -1 ? "" : trimmed.slice(space + 1).trim();
        const parts = rest.length > 0 ? rest.split(/\s+/) : [];
        if (parts[0] !== "config" || parts.length > 2) {
          return false;
        }
        if (parts.length === 1) {
          openConfigIndex();
          return true;
        }
        if (!agentConfigOptions.some((o) => o.id === parts[1])) {
          return false;
        }
        openConfigChooser(parts[1]!);
        return true;
      }
      case "/title": {
        // The dialog-shaped sibling of /rename: no argument opens the same
        // field the sessionbar double-click does, an argument renames
        // straight away. /rename keeps its prompt-queue echo and history
        // recall; this one is silent.
        const arg = space === -1 ? "" : trimmed.slice(space + 1).trim();
        if (!arg) {
          openTitleForm(screen.sessionTitle() ?? "");
          return true;
        }
        if (opts.readonly === true) {
          screen.notify("view-only: rename disabled");
          return true;
        }
        void renameSession(target, resolvedSessionId, arg).catch(
          (err: Error) => {
            screen.notify(`rename failed: ${err.message}`);
          },
        );
        return true;
      }
      case "/auth": {
        void signInForSession();
        return true;
      }
      case "/sessions":
        // Defer to a future implementation — for now, hint that the daemon
        // CLI provides this view.
        screen.appendLines([
          {
            prefix: "  ",
            body: "Run `hydra-acp sessions` (or `hydra sessions`) for the full list.",
            bodyStyle: "notice",
          },
        ]);
        return true;
      case "/resume":
        // Same destination as the switch-session hotkey: suspend the live
        // session and open the picker.
        void switchSession().catch((err: unknown) => {
          writeDebugLine({
            src: "switch-session-failed",
            stack: err instanceof Error ? (err.stack ?? err.message) : String(err),
          });
        });
        return true;
      case "/session": {
        const arg = space === -1 ? "" : trimmed.slice(space + 1).trim();
        if (!arg) {
          void switchSession().catch((err: unknown) => {
          writeDebugLine({
            src: "switch-session-failed",
            stack: err instanceof Error ? (err.stack ?? err.message) : String(err),
          });
        });
          return true;
        }
        if (arg === "next" || arg === "prev") {
          void cycleLiveSession(arg).catch((err: Error) => {
            screen.notify(`session ${arg} failed: ${err.message}`);
          });
          return true;
        }
        void switchToSessionById(arg).catch((err: Error) => {
          screen.notify(`session switch failed: ${err.message}`);
        });
        return true;
      }
      case "/rename": {
        // Alias for the daemon-side `/hydra title` command. Rewrite to the
        // wire form and send it like any agent slash command, but keep the
        // user's literal "/rename …" as the scrollback echo + history entry
        // so up-arrow recall re-aliases rather than surfacing the
        // expansion.
        const arg = space === -1 ? "" : trimmed.slice(space + 1).trim();
        const wire = arg.length > 0 ? `/hydra title ${arg}` : "/hydra title";
        recordHistoryEntry(trimmed, trimmed);
        void runPrompt(wire, [], trimmed);
        return true;
      }
      case "/btw": {
        // Fork a new ancillary session and stream its updates into an
        // overlay pane (not the main transcript).  Does NOT enqueue onto
        // the main prompt queue — it targets a different sessionId so it
        // dispatches immediately even when the main turn is in flight.
        const prompt = space === -1 ? "" : trimmed.slice(space + 1).trim();
        if (!prompt) {
          // No-arg /btw toggles the overlay: visible → hide (same as ESC),
          // hidden-with-history → reopen, otherwise nothing to toggle and
          // we ask for a prompt.
          if (screen.isOverlayOpen()) {
            dismissBtwOverlay();
            return true;
          }
          if (screen.reopenBtwOverlay()) {
            return true;
          }
          screen.appendLines([
            { prefix: "  ", body: "/btw requires a prompt", bodyStyle: "notice-error" },
          ]);
          return true;
        }
        // Must have an active session to fork from.
        if (resolvedSessionId === "__new__") {
          screen.appendLines([
            { prefix: "  ", body: "no active session to fork", bodyStyle: "notice-error" },
          ]);
          return true;
       }
        // Generation-stamp this invocation. A rapid second /btw before
        // the first runBtwSidechain promise resolves bumps the gen; the
        // first promise's .then() then sees a stale gen and aborts the
        // emitter it would otherwise have installed, preventing a leaked
        // fork.
        btwStartGen += 1;
        const myGen = btwStartGen;
        const reuseSessionId = screen.isOverlayOpen() ? btwSessionId : null;
        let interrupted = Promise.resolve();
        if (currentSidechain) {
          if (reuseSessionId !== null) {
            interrupted = currentSidechain.interrupt();
          } else {
            currentSidechain.cancel();
          }
          currentSidechain = null;
        }
        if (reuseSessionId === null && btwSessionId !== null) {
          void killSession(target, btwSessionId).catch(() => undefined);
          btwSessionId = null;
        }
        screen.openBtwOverlay();
        screen.setBtwOverlayStatus({ label: "busy", style: "busy" });
        // A continued fork keeps the pane's earlier exchanges.
        if (reuseSessionId === null || btwBuffer === null) {
          const fresh = new BtwOverlayBuffer({
            getMaxWidth: () => {
              const w = screen.width();
              return w > 0 ? w : undefined;
            },
          });
          fresh.on("changed", () => {
            // A superseded buffer must not repaint over the current one.
            if (fresh === btwBuffer) {
              screen.setBtwOverlayContent(fresh.getLines());
            }
          });
          btwBuffer = fresh;
        }
        const buffer = btwBuffer;
        // Running usage snapshot for the btw fork, fed by usage_update
        // session/update events. Mirrors how the main sessionbar tracks
        // usage; the formatted string lands in the overlay header.
        const btwUsage: SessionListUsage = {};
        // Echo the user's prompt at the top of the overlay so it reads
        // like a mini-conversation, rendered with the same "│ " gutter
        // the main transcript uses for user messages. The daemon excludes
        // the originator from prompt_received broadcasts so the only way
        // this lands in the overlay is by us seeding it ourselves.
        buffer.append({
          sessionUpdate: "prompt_received",
          prompt: [{ type: "text", text: prompt }],
        });
        const appendOverlayMessage = (text: string): void => {
          buffer.append({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text },
          });
        };
        const sidechainOpts: SidechainOptions = {};
        if (reuseSessionId !== null) {
          sidechainOpts.reuseSessionId = reuseSessionId;
        }
        const sourceSessionId = resolvedSessionId;
        if (reuseSessionId === null) {
          btwSeenSeq = undefined;
        }
        let sendingThroughSeq: number | undefined;
        sidechainOpts.agentContext = async (sideId) => {
          const progress = await loadParentProgress(target, sourceSessionId, sideId, btwSeenSeq);
          sendingThroughSeq = progress?.throughSeq;
          return progress?.context;
        };
        void interrupted.then(() => runBtwSidechain(target, sourceSessionId, prompt, sidechainOpts)).then(
          (emitter) => {
            // Superseded by a newer /btw — discard this emitter so it
            // doesn't clobber the active one.
            if (myGen !== btwStartGen) {
              // A reused fork now belongs to the newer /btw.
              if (reuseSessionId !== null) {
                void emitter.interrupt();
              } else {
                emitter.cancel();
              }
              return;
            }
            currentSidechain = emitter;
            btwSessionId = emitter.sessionId;
            screen.setBtwOverlayMeta({ sessionId: emitter.sessionId });
            emitter.on("event", (ev) => {
              if (myGen !== btwStartGen) {
                return;
              }
              if (ev.kind === "update") {
                buffer.append(ev.update);
                // Tap usage_update events into the overlay header. Other
                // event kinds carry visible content that the buffer
                // already renders into the overlay body.
                const mapped = mapUpdate(ev.update);
                if (mapped && mapped.kind === "usage-update") {
                  let dirty = false;
                  if (mapped.used !== undefined && btwUsage.used !== mapped.used) {
                    btwUsage.used = mapped.used;
                    dirty = true;
                  }
                  if (mapped.size !== undefined && btwUsage.size !== mapped.size) {
                    btwUsage.size = mapped.size;
                    dirty = true;
                  }
                  if (
                    mapped.costAmount !== undefined &&
                    btwUsage.costAmount !== mapped.costAmount
                  ) {
                    btwUsage.costAmount = mapped.costAmount;
                    dirty = true;
                  }
                  if (
                    mapped.costCurrency !== undefined &&
                    btwUsage.costCurrency !== mapped.costCurrency
                  ) {
                    btwUsage.costCurrency = mapped.costCurrency;
                    dirty = true;
                  }
                  if (dirty) {
                    screen.setBtwOverlayMeta({ usage: { ...btwUsage } });
                  }
                }
              } else if (ev.kind === "completed") {
                // Clean completion: keep the session for a follow-up.
                screen.setBtwOverlayStatus({ label: "done", style: "done" });
                btwSeenSeq = sendingThroughSeq ?? btwSeenSeq;
                currentSidechain = null;
              } else if (ev.kind === "cancelled") {
                // Cancelled mid-turn — the side session's state is
                // ambiguous (the agent saw an interrupted prompt). Don't
                // reuse it. sidechain.cancel() already killed the
                // daemon-side fork; just drop our reference.
                screen.setBtwOverlayStatus({ label: "cancelled", style: "cancelled" });
                currentSidechain = null;
                btwSessionId = null;
              } else if (ev.kind === "errored") {
                screen.setBtwOverlayStatus({ label: "errored", style: "errored" });
                appendOverlayMessage(`btw errored: ${ev.error.message}`);
                // Errored sessions are unsafe to reuse — kill it.
                if (btwSessionId !== null) {
                  const dead = btwSessionId;
                  void killSession(target, dead).catch(() => undefined);
                }
                currentSidechain = null;
                btwSessionId = null;
              }
            });
          },
        ).catch((err) => {
          if (myGen !== btwStartGen) {
            return;
          }
          // Startup failure (e.g. WS connect, fork HTTP error) — surface
          // it in the overlay and main transcript so the user isn't left
          // wondering why /btw produced no visible output.
          const msg = err instanceof Error ? err.message : String(err);
          screen.setBtwOverlayStatus({ label: "errored", style: "errored" });
          appendOverlayMessage(`btw startup failed: ${msg}`);
          screen.appendLines([
            {
              prefix: "  ",
              body: `btw startup failed: ${msg}`,
              bodyStyle: "tool-status-fail",
            },
          ]);
        });
        return true;
      }
      case "/export": {
        // Write a markdown transcript of the current session to disk.
        // Mirrors `hydra-acp sessions transcript <id> --out <file>`: hits
        // the daemon's GET /v1/sessions/:id/transcript route (which uses
        // the same bundleToMarkdown renderer as the CLI). Argument is an
        // optional destination path; with no arg we derive a timestamped
        // filename in the current working directory.
        if (resolvedSessionId === "__new__") {
          screen.appendLines([
            { prefix: "  ", body: "no active session to export", bodyStyle: "notice-error" },
          ]);
          return true;
        }
        const arg = space === -1 ? "" : trimmed.slice(space + 1).trim();
        const sid = resolvedSessionId;
        void (async () => {
          try {
            const resp = await fetch(
              `${target.baseUrl}/v1/sessions/${encodeURIComponent(sid)}/transcript`,
              { headers: { Authorization: `Bearer ${target.token}` } },
            );
            if (!resp.ok) {
              const text = await resp.text().catch(() => "");
              screen.appendLines([
                {
                  prefix: "  ",
                  body: `/export failed: HTTP ${resp.status} ${text}`.trim(),
                  bodyStyle: "notice-error",
                },
              ]);
              return;
            }
            const body = await resp.text();
            const stamp = new Date().toISOString().replace(/[:.]/g, "-");
            const defaultName = `hydra-${stripHydraSessionPrefix(sid)}-${stamp}.md`;
            const target_path = arg.length > 0 ? expandHome(arg) : defaultName;
            const resolved = path.resolve(target_path);
            await fs.mkdir(path.dirname(resolved), { recursive: true });
            await fs.writeFile(resolved, body, { encoding: "utf8", mode: 0o600 });
            screen.appendLines([
              { prefix: "  ", body: `Wrote ${resolved}`, bodyStyle: "notice-ok" },
            ]);
          } catch (err) {
            screen.appendLines([
              {
                prefix: "  ",
                body: `/export failed: ${(err as Error).message}`,
                bodyStyle: "notice-error",
              },
            ]);
          }
        })();
        return true;
      }
      default:
        // Not a built-in — fall through so the agent can handle it.
        return false;
    }
  };

  // Fire a user prompt over the wire. Replaces the old local-queue
  // worker: hydra serializes for us, so we send eagerly and let the
  // daemon's prompt_queue_* notifications drive the chip area. The
  // user-text echo into scrollback is DEFERRED: we hold the text +
  // attachments in `pendingEchoes` (a FIFO matched against incoming
  // prompt_queue_added events with our originator) and only flush to
  // scrollback when prompt_queue_removed{started} for our messageId
  // arrives — i.e. when hydra actually forwards the prompt upstream
  // to the agent. That way a prompt typed during another in-flight
  // turn shows up in the chip row as queued and does not appear in
  // scrollback until it really starts processing.

  const runPrompt = async (
    text: string,
    attachments: Attachment[],
    displayText?: string,
  ): Promise<void> => {
    const userBlocks = buildPromptBlocks(text, attachments);

    // Our own prompt revives a cold session. Left armed, the watch sees
    // that revival as somebody else's and replays our prompt back to us.
    const wasColdWatching = coldWatchTimer !== null;
    stopColdWatch();
    adjustPendingTurns(1, "self");
    const { echo, popEcho } = pushPendingEcho(text, displayText, attachments);

    // Each new turn starts un-escalated: the first cancel is always a soft
    // session/cancel; only a failed/ignored one arms the force-stop.
    //
    // Only when this prompt is the sole outstanding turn. forceStopArmed is
    // one flag shared by every cancel path, so resetting it unconditionally
    // let a prompt queued BEHIND a running turn silently revoke an escalation
    // already offered for that turn. That is the common shape, not a corner:
    // a wedged turn is exactly when the user types the next message while
    // waiting, and doing so put force-stop permanently out of reach, leaving
    // ^C to soft-cancel the queued entry forever. Measured on a turn that sat
    // 1081s past its last output: cancel at T+0, escalation armed at T+4,
    // prompt queued at T+7 disarmed it, and the turn only died when the
    // agent's own 30s backstop fired. The all-settled branch in
    // adjustPendingTurns is what legitimately disarms this.
    if (pendingTurns === 1) {
      forceStopArmed = false;
    }
    let softCancelSent = false;
    let settled = false;
    let cancelAckTimer: NodeJS.Timeout | null = null;
    const warnLine = (body: string): void => {
      const screenReady =
        typeof screenRef !== "undefined" && screenRef !== null;
      if (!screenReady) return;
      screenRef!.appendLines([
        { prefix: "▲ ", prefixStyle: "tool-status-fail", body, bodyStyle: "tool-status-fail" },
      ]);
    };
    let forceStopRequested = false;
    const entry = {
      text,
      attachments,
      cancel: () => {
        // Escalation: a prior cancel was rejected/ignored. Tear the agent
        // down to actually stop the turn; the session resumes (via
        // session/load) on the next message.
        if (forceStopArmed) {
          forceStopArmed = false;
          forceStopRequested = true;
          warnLine("force-stopping agent — turn aborted; resumes on your next message…");
          conn
            .request("hydra-acp/session/force_cancel", {
              sessionId: resolvedSessionId,
            })
            .catch((err) => {
              warnLine(`force-stop failed: ${(err as Error).message}`);
            });
          return;
        }
        if (softCancelSent) {
          return;
        }
        softCancelSent = true;
        conn.notify("session/cancel", { sessionId: resolvedSessionId }).catch(
          () => undefined,
        );
        // Backstop: if the turn is still in flight after the window and we
        // didn't already get an explicit cancel_failed, the agent silently
        // ignored the cancel. Warn + arm the force-stop escalation.
        const cancelSentAt = Date.now();
        cancelAckTimer = setTimeout(() => {
          if (settled) return;
          if (lastCancelFailedAt >= cancelSentAt) return;
          forceStopArmed = true;
          warnLine(
            "cancel not acknowledged by agent — the turn is still running. Cancel again to force-stop (restarts the agent).",
          );
        }, CANCEL_ACK_TIMEOUT_MS);
      },
    };
    turnsInFlight.push(entry);
    let stopReason: string | undefined;
    let authenticationFailed = false;
    try {
      const response = (await conn.request("session/prompt", {
        sessionId: resolvedSessionId,
        prompt: userBlocks,
      })) as { stopReason?: unknown; _meta?: Record<string, unknown> };
      if (response && typeof response.stopReason === "string") {
        stopReason = response.stopReason;
      }
      const hydraMeta = response?._meta?.["hydra-acp"] as
        | { immediate?: boolean }
        | undefined;
      if (hydraMeta?.immediate === true) {
        // A busy daemon dispatched this slash command out-of-band: no
        // prompt_queue events will ever bind this echo, and the daemon
        // broadcast its own echo to everyone, us included. Drop the
        // local pending copy.
        popEcho();
      }
    } catch (err) {
      authenticationFailed = !forceStopRequested && isSessionAuthError(err);
      // The send didn't make it through hydra → there will never be a
      // prompt_queue_added for this echo. Splice it out wherever it
      // sits (still in FIFO, or already bound to a messageId).
      const idx = pendingEchoes.indexOf(echo);
      if (idx >= 0) {
        pendingEchoes.splice(idx, 1);
      }
      if (echo.messageId !== undefined) {
        ownPendingByMid.delete(echo.messageId);
      }
      if (wasColdWatching) {
        startColdWatch();
      }
      // A force-stop tears the agent down, so the in-flight prompt may
      // reject with a transport error before the daemon's cancelled
      // response lands. Render it as a clean cancellation, not a failure.
      if (forceStopRequested) {
        screen.appendLines([
          {
            prefix: "▲ ",
            prefixStyle: "tool-status-fail",
            body: "turn force-stopped",
            bodyStyle: "tool-status-fail",
          },
        ]);
      } else {
        screen.appendLines([
          {
            prefix: "× ",
            prefixStyle: "tool-status-fail",
            body: authenticationFailed
              ? "Authentication required. Opening login for this session's configured account. Use /auth to reopen it."
              : (err as Error).message,
            bodyStyle: "tool-status-fail",
          },
        ]);
      }
    } finally {
      // Drop this turn only. Nulling a shared slot here also erased the entry
      // of any prompt queued behind it, which then ran with no cancel closure
      // at all.
      settled = true;
      const at = turnsInFlight.indexOf(entry);
      if (at >= 0) {
        turnsInFlight.splice(at, 1);
      }
      // Every cancel path drives the head. Where this turn WAS the head and
      // another own turn inherits it, the successor has not ignored a cancel
      // yet, so it starts un-escalated: otherwise its first ^C would skip the
      // soft cancel and restart the agent outright. The all-settled branch in
      // adjustPendingTurns covers the case where nothing inherits.
      if (at === 0 && turnsInFlight.length > 0) {
        forceStopArmed = false;
      }
      if (cancelAckTimer !== null) {
        clearTimeout(cancelAckTimer);
        cancelAckTimer = null;
      }
      adjustPendingTurns(-1);
      // Daemon broadcasts turn_complete to other clients but excludes
      // the originator. Synthesize it locally so the streaming buffer
      // resets and a separator lands before the next turn — but ONLY
      // if the prompt actually started AND the live tools block still
      // belongs to this echo. When the daemon dispatches the next
      // queued prompt before our session/prompt response returns, the
      // next prompt's user-text handler has already replaced the live
      // block (and frozen ours in passing); firing turn-complete here
      // would re-freeze the new turn's block at near-zero elapsed —
      // the "thought · 0s" symptom we're avoiding.
      if (echo.flushed && currentTurnEcho === echo) {
        // If this turn was the cancellation half of an amend, the daemon
        // sent us a prompt_amended notification (originator NOT excluded)
        // before this session/prompt response returned. The synthesized
        // turn-complete carries amended: true so the tools block freezes
        // as "stopped (amended)" instead of "stopped (cancelled)".
        const wasAmended =
          echo.messageId !== undefined &&
          amendedMessageIds.has(echo.messageId);
        if (wasAmended && echo.messageId !== undefined) {
          amendedMessageIds.delete(echo.messageId);
        }
        const tc: RenderEvent = { kind: "turn-complete" };
        if (stopReason !== undefined) {
          tc.stopReason = stopReason;
        }
        if (wasAmended) {
          tc.amended = true;
        }
        appendRender(tc);
        currentTurnEcho = null;
      }
      // Escape-cancel staged this. Apply only if the buffer is still
      // empty — the user may have started typing while the cancelled
      // turn was settling, and we don't want to clobber that draft.
      if (pendingPrefill !== null) {
        const { text: pt, attachments: pa } = pendingPrefill;
        pendingPrefill = null;
        const bufferEmpty = dispatcher
          .state()
          .buffer.every((line) => line === "");
        if (bufferEmpty) {
          dispatcher.setBuffer(pt, pa);
          screen.refreshPrompt();
        }
      }
    }
    if (authenticationFailed) {
      await signInForSession();
    }
  };

  // toolCallId → merged state for the per-call row inside the current
  // turn's tools block. Cleared at turn boundaries (the block gets
  // frozen into scrollback first) so each turn starts fresh.
  const toolStates = new Map<string, ToolLineState>();
  anyToolRunning = () => {
    for (const state of toolStates.values()) {
      if (isRunningStatus(state.status)) {
        return true;
      }
    }
    return false;
  };
  // toolCallId → the edit diff that was rendered into scrollback for it,
  // in render order. Unlike toolStates this survives turn boundaries (the
  // editdiff: scrollback blocks do too), so the ^O "File updates" toggle
  // can re-converge every past diff to the new mode. Cleared only when
  // scrollback itself is cleared (/clear).
  const renderedEditDiffs = new Map<string, EditDiff>();
  // Per-block expand overrides set by clicking an edit-diff block. Keyed by
  // toolCallId; true = force the full "diff" body, false = force the
  // one-line "edit" mark. Layered over viewPrefs.showFileUpdates for that
  // one block. Cleared when the global ^O File-updates toggle fires.
  const editDiffOverrides = new Map<string, boolean>(parked?.view?.editDiffs);
  // toolCallId → Claude ExitPlanMode plan + latest status. Lives until
  // turn end (cleared alongside toolStates) so a permission resolution
  // landing as a tool_call_update can amend the rendered block in place.
  const exitPlanStates = new Map<string, ExitPlanState>();
  // Ordered toolCallIds for the current turn — drives the rolling
  // "most recent K" window in the tools block and is the source of
  // truth for the "ran N tools" header count.
  const toolCallOrder: string[] = [];
  // SESSION-scoped edited-file contributions, one entry per mutating tool
  // call, keyed by toolCallId and in first-seen order. Deliberately not
  // derived from toolStates/toolCallOrder at render time: those are
  // per-turn and get wiped on turn-complete and on each new prompt, so the
  // sidebar's "edited" gadget emptied out the instant a turn finished.
  // Keying by toolCallId (rather than appending) makes the late diff
  // resolution — the deferred `toolContent: "references"` fetch lands well
  // after the call completes — an overwrite instead of a double count.
  // Cleared only by /clear, which is the user asking for a clean slate.
  const sessionEditedByTool = new Map<string, SidebarEditedFile[]>();
  // Latest todo list seen from a todowrite tool call. Latest-wins, not
  // accumulated: each call carries the COMPLETE list, so merging would
  // resurrect entries the agent has dropped.
  let sessionTodos: PlanEntry[] = [];
  // Per-turn key for the tools block. A fresh key each turn (rather than a
  // single reused "tools") lets every turn's frozen block stay individually
  // addressable for click-to-expand. Bumped in startToolsBlock; the live
  // block upserts under it, and the freeze sites clear it.
  let toolsBlockSeq = 0;
  let currentToolsKey = `tools:${toolsBlockSeq}`;
  // Snapshot of every frozen tools block, keyed by its per-turn key, so a
  // click on a past turn can re-render it at a different expand level even
  // after toolStates/toolCallOrder are wiped. Mirrors renderedEditDiffs.
  // Cleared only when scrollback itself is cleared (/clear).
  const renderedTools = new Map<
    string,
    {
      order: string[];
      states: Map<string, ToolLineState>;
      startedAt: number;
      endedAt: number;
      stopReason: string | null;
      rowOwners: (string | null)[];
    }
  >();
  // Per-block expand overrides set by clicking a tools block. Keyed by the
  // per-turn tools key; value is the desired expanded state. Layered over
  // viewPrefs.toolsExpanded for that one block. Cleared when the global ^O
  // Tools toggle fires (global wins).
  const toolsOverrides = new Map<string, boolean>();
  // Per-tool expansion state: a Set of toolCallIds whose detail is expanded.
  // Cleared by the global ^O Tools toggle only — NOT by header-click or turn
  // boundary so a user can still click into a past turn's tool after a reset.
  const perToolExpanded = new Set<string>(parked?.view?.toolsExpanded);
  // Maps tools:N key → an array whose length equals the number of lines in
  // that block's render, where each entry is either the toolCallId for that
  // row or null for the header line. Populated by buildToolsLines; used by
  // handleBlockClick to resolve (key, rowOffset) → toolCallId. Snapshot
  // blocks store their own rowOwners so click resolution works on past turns.
  const rowOwners = new Map<string, (string | null)[]>();
  // Retained thought text, keyed by thought block key, so a click can
  // re-render the block collapsed/expanded even after closeThought wipes
  // the live buffer (the lines stay painted in scrollback). Cleared on
  // /clear. Mirrors renderedTools / renderedEditDiffs.
  const renderedThoughts = new Map<string, { text: string; workerTaskId?: string }>();
  // The markdown source of every agent block painted this session, keyed by
  // block key. The same retention renderedThoughts has, for the same reason:
  // some things can only be fixed by re-parsing, and a block's source is gone
  // the moment closeAgentText wipes the buffer.
  //
  // What needs it: inline `code` spans, link colours and syntax highlighting are
  // baked into a FormattedLine's body when it is parsed, so a theme swap cannot
  // reach them by repainting — a row keeps the palette it was parsed under.
  // Switching from dracula to terminal left every row containing a span on
  // dracula's white (a span's closer restores the row's base) while span-free
  // rows fell back to the terminal's own foreground: one paragraph in two
  // colours, split at the first backtick. Markdown table layout and wrapping are
  // baked in at parse time too, so a resize wants this as much as a swap does.
  const renderedAgentText = new Map<string, string>();
  // Collapsed thought runs, keyed by the run's lead (first) thought key →
  // the full ordered list of thought keys folded behind the single
  // "▸ Thoughts" line. A run is the maximal set of visually-contiguous
  // thought blocks (split only by tool calls, which update in place
  // elsewhere). Clicking the lead "Thoughts" line expands it back to all
  // its blocks. Cleared on /clear.
  const collapsedThoughtRuns = new Map<string, string[]>();
  // Wall-clock bounds for the active tools block. startedAt is set on
  // the first tool call of the turn; endedAt is set when the turn
  // completes and freezes the block (header switches from "Xs" to
  // "took Xs"). Both null when there's no live block.
  let toolsBlockStartedAt: number | null = null;
  let toolsBlockEndedAt: number | null = null;
  // Captured at turn-end from turn-complete.stopReason. When set to
  // anything other than "end_turn" the frozen tools block renders as
  // `stopped (<reason>) · Xs` in red instead of the usual dim
  // `thought · Xs`, so a cancel/refusal/max_tokens turn is visibly distinct.
  let toolsBlockStopReason: string | null = null;
  // Last plan snapshot seen this turn, retained so turn-complete with a
  // non-success stopReason can re-render the keyed "plan" block in its
  // stopped state (header red, in-progress entries dimmed) before the
  // splice point goes stale.
  let lastPlanEvent: Extract<RenderEvent, { kind: "plan" }> | null = null;
  // Fingerprint of the plan currently painted under the "plan" key, kept
  // across turn boundaries on purpose: it's what lets the next turn tell a
  // verbatim re-send (adopt the existing block) from a real update (start a
  // new one). Agents that re-emit an unchanged plan every turn used to
  // produce one identical block per turn.
  let planFingerprint: string | null = null;
  // True when the "plan" key is still tracked but the block it points at was
  // painted in an earlier turn. Set at each turn boundary in place of the
  // clearKey that used to happen there.
  let planKeyStale = false;
  // Per-block expand override for the live plan, set by clicking it. true =
  // expanded, false = collapsed, null = follow the global ^O Plan setting.
  // Plans don't persist across turns, so this only ever affects the live
  // block; it's reset at each turn boundary alongside lastPlanEvent.
  let planOverride: boolean | null = null;
  // How many recent tool rows the collapsed view shows; older ones get
  // rolled into the "N hidden" counter in the header. 0 disables the
  // cap so every tool row stays visible.
  const TOOLS_COLLAPSED_LIMIT = config.tui.maxToolItems;
  // Same for the plan. Plumbed into formatEvent so the agent's plan
  // updates and the turn-end stopped re-render share the cap. Computed
  // per render so the ^O "Plan" toggle (viewPrefs.planExpanded) can lift
  // the cap live — expanded → Infinity (show every entry), else the
  // configured maxPlanItems window.
  const PLAN_VISIBLE_LIMIT = config.tui.maxPlanItems;
  const planFormatOptions = (): { maxPlanItems: number } => {
    const expanded = planOverride ?? viewPrefs.planExpanded;
    return { maxPlanItems: expanded ? Infinity : PLAN_VISIBLE_LIMIT };
  };
  // Paint (or repaint in place) the turn's task list as the keyed "plan"
  // block. Shared by the two channels agents use to report the same thing:
  // the spec-native `plan` session update, and a `todowrite` tool call whose
  // rawInput carries the identical list. Which one you get is the agent's
  // choice and not a stable one — the same opencode build sends `plan` in
  // one session and only todowrite in the next — so routing both here is
  // what keeps the transcript from silently losing the block. See
  // sidebar/todos.ts for the wire shapes.
  const renderPlanBlock = (event: Extract<RenderEvent, { kind: "plan" }>): void => {
    const fingerprint = _planFingerprint(event.entries);
    if (planKeyStale) {
      // First plan event of a new turn. An unchanged list adopts the block
      // painted earlier (sticky below then floats it to the tail of this
      // turn, so there's still exactly one plan block); anything else
      // forgets the key so this event appends a new block and leaves the
      // old one frozen where it was.
      planKeyStale = false;
      const action = _planBlockAction({
        stale: true,
        hasKey: screen.hasKey("plan"),
        prevFingerprint: planFingerprint,
        fingerprint,
      });
      if (action === "fresh") {
        screen.clearKey("plan");
      }
    }
    planFingerprint = fingerprint;
    const lines = formatEvent(event, planFormatOptions());
    if (lines.length > 0) {
      // Leading blank stays part of the keyed block so it floats with the
      // plan when sticky bumps it back to the tail — keeping the visual gap
      // between the plan and whatever's above it. ensureSeparator is taught
      // to skip when the sticky block already starts with this blank, so
      // other code paths don't stack a second one on top.
      screen.upsertLines("plan", [{ body: "" }, ...lines]);
    }
    // While the plan still has open entries it anchors to the bottom of the
    // turn (the sticky float bumps it back below any tool calls / agent text
    // that lands afterward). Once every entry is checked off the plan is
    // historical: drop the sticky float so further activity appends below
    // it. We keep the upsert key tracked so a redundant all-completed
    // snapshot (some agents send the same plan more than once) still splices
    // in place — clearing the key here was the cause of duplicate plan
    // blocks. If the agent later re-opens an entry, the next event flips
    // sticky back on.
    const allComplete =
      event.entries.length > 0 &&
      event.entries.every((e) => (e.status ?? "pending") === "completed");
    screen.setStickyBottomKey(allComplete ? null : "plan");
  };

  // Re-render the current turn's plan block under the active expand
  // setting. Driven by the ^O "Plan" toggle. A no-op once the turn ended
  // (lastPlanEvent is cleared and the block frozen) — only the live plan
  // can change its window.
  const rerenderPlan = (): void => {
    if (lastPlanEvent === null) {
      return;
    }
    const lines = formatEvent(lastPlanEvent, planFormatOptions());
    if (lines.length > 0) {
      screen.upsertLines("plan", [{ body: "" }, ...lines]);
    }
  };

  // Buffered text + a stable key for the current agent utterance. Agent
  // chunks accumulate here; on each chunk the whole buffer is re-parsed
  // through parseAgentMarkdown and upserted as one keyed block — same
  // pattern @hydra-acp/browser uses. The block "closes" (key forgotten)
  // when any interrupting event (tool call, plan, thought, turn end, peer
  // prompt) lands, so the next agent_text starts a fresh block below.
  let agentBuffer = "";
  let agentKey: string | null = null;
  let agentSeq = 0;
  // Worker owning the currently-open agentKey block (undefined for the
  // foreground turn). A chunk from a different worker must not merge into
  // this buffer — see the worker-mismatch check at the agent-text handler.
  let agentBlockWorkerTaskId: string | undefined;
  // Whether the open block is the daemon's own text rather than the agent's.
  let agentBlockSynthetic = false;

  const renderAgentBlock = (): void => {
    if (agentKey === null) {
      return;
    }
    const w = screen.width();
    const lines = parseAgentMarkdown(
      agentBuffer,
      w > 0 ? { maxWidth: w } : undefined,
    );
    if (lines.length === 0) {
      return;
    }
    screen.upsertLines(agentKey, lines);
  };

  const appendAgentText = (text: string, workerTaskId?: string): void => {
    if (text.length === 0) {
      return;
    }
    if (agentKey === null) {
      // Starting a new agent utterance — drop a blank separator above so
      // the new block reads as visually distinct from prior content.
      // appendStreaming would do this for us in the old streaming-line
      // model, but we bypass that path for markdown rendering.
      screen.ensureSeparator();
      agentKey = `agent:${agentSeq}`;
      agentSeq += 1;
      agentBuffer = "";
      agentBlockWorkerTaskId = workerTaskId;
    }
    agentBuffer += text;
    renderedAgentText.set(agentKey, agentBuffer);
    renderAgentBlock();
  };

  const closeAgentText = (): void => {
    agentKey = null;
    agentBuffer = "";
    agentBlockWorkerTaskId = undefined;
    agentBlockSynthetic = false;
  };

  // A closed block of daemon text placed after everything on screen, while
  // the agent's live block above it keeps growing.
  const appendDaemonAside = (text: string): void => {
    const w = screen.width();
    const lines = parseAgentMarkdown(
      text.trim(),
      w > 0 ? { maxWidth: w } : undefined,
    );
    if (lines.length === 0) {
      return;
    }
    screen.ensureSeparator();
    const key = `agent:${agentSeq}`;
    agentSeq += 1;
    renderedAgentText.set(key, text.trim());
    screen.upsertLines(key, lines);
  };

  // Parallel buffered-rerender for thought blocks. Same pattern as agent
  // text: chunks accumulate, whole buffer is re-parsed on each chunk,
  // result upserted as one keyed block. bodyStyle "thought" is preserved
  // on every line so the ^T hide-thoughts filter keeps working.
  let thoughtBuffer = "";
  let thoughtKey: string | null = null;
  let thoughtSeq = 0;
  // Worker owning the currently-open thoughtKey block — same purpose as
  // agentBlockWorkerTaskId above.
  let thoughtBlockWorkerTaskId: string | undefined;

  // The single dim line a collapsed thought run folds down to. Keeps
  // bodyStyle "thought" so the ^T hide-thoughts filter still drops it; the
  // ▸ marker hints a click expands it back to the full thinking.
  const thinkingLine = (): FormattedLine => ({
    prefix: "  ",
    body: "▸ Thoughts",
    bodyStyle: "thought",
  });

  const renderThoughtBlock = (): void => {
    if (thoughtKey === null)
      return;
    if (thoughtBuffer.length === 0)
      return;
    const lines = parseThoughtMarkdown(thoughtBuffer);
    if (lines.length === 0)
      return;
    screen.upsertLines(thoughtKey, lines);
  };

  // Full (expanded) lines for a thought block from retained text.
  const expandedThoughtLines = (key: string): FormattedLine[] => {
    const entry = renderedThoughts.get(key);
    if (entry === undefined)
      return [];
    const lines = parseThoughtMarkdown(entry.text);
    if (entry.workerTaskId) {
      lines.unshift({
        prefix: "  ",
        body: `[T${entry.workerTaskId}] `,
        bodyStyle: "muted",
      });
    }
    return lines;
  };

  const appendThought = (text: string, workerTaskId?: string): void => {
    if (text.length === 0)
      return;
    if (thoughtKey === null) {
      // Tag the leading separator "thought" so the ^T hide-thoughts filter
      // drops the gap above the block along with its body — otherwise the
      // blank survives the filter and stacks up between visible content.
      screen.ensureSeparator("thought");
      thoughtKey = `thought:${thoughtSeq}`;
      thoughtSeq += 1;
      thoughtBuffer = "";
      thoughtBlockWorkerTaskId = workerTaskId;
    }
    thoughtBuffer += text;
    renderedThoughts.set(thoughtKey, { text: thoughtBuffer, workerTaskId });
    renderThoughtBlock();
  };

  const closeThought = (): void => {
    thoughtBlockWorkerTaskId = undefined;
    thoughtKey = null;
    thoughtBuffer = "";
  };

  // Reference to the module-level pure renderer (avoids re-declaring the
  // logic inside this closure).
  const buildToolsLines = (args: Parameters<typeof _buildToolsLines>[0]): ReturnType<typeof _buildToolsLines> =>
    _buildToolsLines({ ...args, collapsedLimit: TOOLS_COLLAPSED_LIMIT });

  // Whether the tools block for `key` should render expanded: a per-block
  // click override wins; otherwise the global ^O Tools setting applies.
  const toolsExpandedFor = (key: string): boolean =>
    toolsOverrides.get(key) ?? viewPrefs.toolsExpanded;

  // Set while replay defers per-event renders of the live tools block.
  let toolsBlockDirty = false;

  // Per-event render. Replay skips it: each call rebuilds and re-wraps the
  // whole block, so a turn with N tool events costs O(N^2). The turn-end
  // and settle paths render the final state once.
  const renderToolsBlockForEvent = (): void => {
    if (!attachSettled) {
      toolsBlockDirty = true;
      return;
    }
    renderToolsBlock();
  };

  const flushToolsBlock = (): void => {
    if (toolsBlockDirty) {
      renderToolsBlock();
    }
  };

  // Render the live (current-turn) tools block under its per-turn key.
  const renderToolsBlock = (): void => {
    toolsBlockDirty = false;
    if (toolsBlockStartedAt === null) {
      return;
    }
    const { lines, rowOwners: owners } = buildToolsLines({
      order: toolCallOrder,
      states: toolStates,
      startedAt: toolsBlockStartedAt,
      endedAt: toolsBlockEndedAt,
      stopReason: toolsBlockStopReason,
      expanded: toolsExpandedFor(currentToolsKey),
      perToolExpanded,
    });
    screen.upsertLines(currentToolsKey, lines);
    rowOwners.set(currentToolsKey, owners);
  };

  // Re-render a frozen tools snapshot in place (click-to-expand on a past
  // turn). No-op if we don't have a snapshot for the key.
  const renderToolsBlockFor = (key: string): void => {
    const snap = renderedTools.get(key);
    if (!snap) {
      return;
    }
    const { lines, rowOwners: owners } = buildToolsLines({
      order: snap.order,
      states: snap.states,
      startedAt: snap.startedAt,
      endedAt: snap.endedAt,
      stopReason: snap.stopReason,
      expanded: toolsExpandedFor(key),
      perToolExpanded,
    });
    screen.upsertLines(key, lines);
    rowOwners.set(key, owners);
  };

  // Re-render every tools block (live + frozen snapshots) under the current
  // global setting. Driven by the ^O Tools toggle, which must reach past
  // turns too. The live block re-renders only if its key isn't also a
  // snapshot (a frozen turn whose key collides — it won't, keys are unique).
  const reRenderAllTools = (): void => {
    if (toolsBlockStartedAt !== null && !renderedTools.has(currentToolsKey)) {
      renderToolsBlock();
    }
    for (const key of renderedTools.keys()) {
      renderToolsBlockFor(key);
    }
  };

  // Capture the just-frozen tools block so a later click can re-render it.
  // Called at each freeze site right before the turn-boundary reset wipes
  // the live state.
  const snapshotToolsBlock = (): void => {
    if (toolsBlockStartedAt === null) {
      return;
    }
    renderedTools.set(currentToolsKey, {
      order: [...toolCallOrder],
      states: new Map(toolStates),
      startedAt: toolsBlockStartedAt,
      endedAt: toolsBlockEndedAt ?? Date.now(),
      stopReason: toolsBlockStopReason,
      rowOwners: rowOwners.get(currentToolsKey) ?? [],
    });
  };

  // Anchor a fresh tools block at the current bottom of scrollback so the
  // user has a visible "agent is working" indicator from the moment a turn
  // starts — even if no tool calls fire for a while. Called from the
  // user-text handler so it fires for both our own prompts (synthesized
  // via runPrompt) and peers' prompts (broadcast by the daemon).
  // `anchor` is the daemon recordedAt of the prompt_received that opened
  // this turn. Supplying it makes a replayed turn's header report the real
  // duration; without it a historical turn reads "took 0s" because the
  // block was anchored at replay time.
  const startToolsBlock = (anchor?: number): void => {
    flushToolsBlock();
    toolsBlockSeq += 1;
    currentToolsKey = `tools:${toolsBlockSeq}`;
    toolsBlockStartedAt = anchor ?? Date.now();
    toolsBlockEndedAt = null;
    toolsBlockStopReason = null;
    renderToolsBlock();
  };

  // Extract result text from a `content[]` array (ACP content blocks).
  // Returns parts as either inline strings or blob refs (hashes from the
  // lean "references" mode, where the daemon swaps `text` for
  // `{ __hydraBlob, bytes }` so large file Reads don't bloat history).
  // Callers stitch inline parts immediately and fetch refs on demand.
  // Returns null when no content was found at all.
  function extractResultText(
    rawUpdate: unknown,
  ): Array<{ text: string } | { hash: string }> | null {
    if (!rawUpdate || typeof rawUpdate !== "object") {
      return null;
    }
    const u = rawUpdate as Record<string, unknown>;
    const content = Array.isArray(u.content) ? u.content : undefined;
    const parts: Array<{ text: string } | { hash: string }> = [];
    const pushFromText = (v: unknown): void => {
      if (typeof v === "string") {
        parts.push({ text: sanitizeWireText(v) });
        return;
      }
      if (v && typeof v === "object") {
        const blob = v as { __hydraBlob?: unknown };
        if (typeof blob.__hydraBlob === "string") {
          parts.push({ hash: blob.__hydraBlob });
        }
      }
    };
    for (const block of content ?? []) {
      if (!block || typeof block !== "object") {
        continue;
      }
      const b = block as Record<string, unknown>;
      // ACP canonical ToolCallContent wrapper:
      //   { type: "content", content: { type: "text", text: "..." | blobRef } }
      if (b.type === "content" && b.content && typeof b.content === "object") {
        const inner = b.content as Record<string, unknown>;
        if (inner.text !== undefined) {
          pushFromText(inner.text);
          continue;
        }
      }
      // Bare ContentBlock shape: { type: "text", text: "..." | blobRef }
      if (b.type === "text" && b.text !== undefined) {
        pushFromText(b.text);
        continue;
      }
      // Last-resort fallback: bare { text: "..." } with no type field.
      if (b.text !== undefined) {
        pushFromText(b.text);
      }
    }
    // Non-ACP fallback: agents that never populate `content[]` put the tool
    // body in `rawOutput` instead (Cursor: `content` for a file read,
    // `stdout`/`stderr` for a shell call). Only consulted when the
    // canonical carrier yielded nothing, so conforming agents are
    // unaffected. Values may be blob refs — the same lean-references
    // splice handles them.
    if (parts.length === 0) {
      for (const v of extractRawOutputResultValues(u)) {
        pushFromText(v);
      }
    }
    return parts.length > 0 ? parts : null;
  }

  const countLines = (text: string): number => {
    const trimmed = text.endsWith("\n") ? text.slice(0, -1) : text;
    return trimmed.length === 0 ? 0 : trimmed.split("\n").length;
  };

  const TERMINAL_OUTPUT_CAP = 256 * 1024;

  // Pi streams shell output as `_meta.terminal_output.data` deltas and puts
  // nothing in content[]; accumulate them so the row can expand and count.
  const appendTerminalOutput = (
    state: ToolLineState,
    rawUpdate: unknown,
  ): boolean => {
    const meta = (rawUpdate as { _meta?: { terminal_output?: { data?: unknown } } })
      ?._meta;
    const data = meta?.terminal_output?.data;
    if (typeof data !== "string" || data.length === 0) {
      return false;
    }
    const acc = ((state.terminalOutput ?? "") + sanitizeWireText(data)).slice(
      0,
      TERMINAL_OUTPUT_CAP,
    );
    state.terminalOutput = acc;
    const { text, truncated } = truncateResultText(acc);
    state.resultText = text;
    state.resultTruncated = truncated;
    state.outputLineCount = countLines(acc);
    return true;
  };

  const applyResultParts = (
    state: ToolLineState,
    parts: Array<{ text: string } | { hash: string }>,
  ): void => {
    const joined = parts
      .map((p) => ("text" in p ? p.text : ""))
      .join("\n");
    if (joined.length === 0) {
      return;
    }
    const { text, truncated } = truncateResultText(joined);
    state.resultText = text;
    state.resultTruncated = truncated;
    state.outputLineCount = countLines(joined);
  };

  // Per-tool guard so a content-blob fetch isn't issued twice when the
  // same tool_call_update is re-emitted (status pings).
  const fetchingToolBlobs = new Set<string>();

  const resolveBlobsAndUpdate = (
    id: string,
    parts: Array<{ text: string } | { hash: string }>,
  ): void => {
    const hasRefs = parts.some((p) => "hash" in p);
    if (!hasRefs || fetchingToolBlobs.has(id)) {
      return;
    }
    fetchingToolBlobs.add(id);
    (async () => {
      const resolved: Array<{ text: string } | { hash: string }> =
        await Promise.all(
          parts.map(async (p) => {
            if ("text" in p) {
              return p;
            }
            const fetched = await fetchToolContent(p.hash);
            return { text: fetched ?? "" };
          }),
        );
      fetchingToolBlobs.delete(id);
      // toolStates is cleared at turn boundaries, so by the time a
      // fetch resolves the live map may not have this tool anymore.
      // Find the state in any frozen snapshot too — snapshots clone the
      // map shallowly, so the ToolLineState reference is shared with
      // toolStates while live, and survives the clear inside snapshots.
      let target = toolStates.get(id);
      if (!target) {
        for (const snap of renderedTools.values()) {
          const s = snap.states.get(id);
          if (s) {
            target = s;
            break;
          }
        }
      }
      if (!target) {
        return;
      }
      applyResultParts(target, resolved);
      if (toolStates.has(id)) {
        renderToolsBlock();
      }
      for (const [key, snap] of renderedTools) {
        if (snap.states.has(id)) {
          renderToolsBlockFor(key);
        }
      }
      screen.repaintNow();
    })().catch(() => {
      fetchingToolBlobs.delete(id);
    });
  };

  // Fold one tool call into the session-scoped edited-file map. Safe — and
  // expected — to call repeatedly for the same id: the entry is keyed by
  // toolCallId and replaced, so re-folding upgrades it (a diff resolving
  // after completion adds the line counts) without counting the file twice.
  // A call that stops qualifying is removed rather than left stale.
  //
  // Takes the state by value where the caller has it. recordToolCall works
  // on a state object it only inserts into `toolStates` at the very end, so
  // a lookup by id here misses any call whose FIRST event already carries a
  // terminal status — which is what an incremental reattach replay delivers
  // for a tool call that started before the disconnect. That miss was
  // permanent, because the entry is only ever folded on the transition into
  // a terminal state.
  const noteEditedFile = (
    toolCallId: string,
    known?: ToolLineState,
  ): void => {
    const state = known ?? toolStates.get(toolCallId);
    if (state === undefined) {
      return;
    }
    const entries = editedFilesFromTool(
      state,
      renderedEditDiffs.get(toolCallId) ?? state.editDiff,
      resolvedCwd,
    );
    if (entries.length === 0) {
      sessionEditedByTool.delete(toolCallId);
      return;
    }
    sessionEditedByTool.set(toolCallId, entries);
  };

  const recordToolCall = (
    id: string,
    title: string | undefined,
    status: string | undefined,
    errorText: string | undefined,
    editDiff: EditDiff | undefined,
    detail: string | undefined,
    detailFull: string | undefined,
    locations: import("../core/render-update.js").ToolCallLocation[] | undefined,
    workerTaskId?: string,
    rawUpdate?: unknown,
    rawKind?: string,
    recordedAt?: number,
    isStart = false,
  ): void => {
    const wasNew = !toolStates.has(id);
    const existing = toolStates.get(id);
    const state: ToolLineState = existing ?? {
      initialTitle: title ?? "tool",
      latestTitle: title ?? "tool",
      status: status ?? "pending",
      // Prefer the daemon's record time so a replayed call reports the
      // duration it actually took. Falls back to now for state-kind
      // updates and daemons predating _meta.recordedAt.
      startedAt: recordedAt ?? Date.now(),
    };
    if (!existing && workerTaskId !== undefined) {
      state.workerTaskId = workerTaskId;
    }
    // First-wins: the kind arrives on the initial tool_call, and updates
    // don't re-send it.
    if (rawKind !== undefined && state.rawKind === undefined) {
      state.rawKind = rawKind;
    }
    if (existing && title !== undefined) {
      state.latestTitle = title;
    }
    // Keep the first non-empty detail (the command/path from the initial
    // tool_call); later "updated" pings rarely re-send it.
    if (detail !== undefined && state.detail === undefined) {
      state.detail = detail;
    }
    if (detailFull !== undefined && state.detailFull === undefined) {
      state.detailFull = detailFull;
    }
    // Locations carry richer info than detailFull (an array of
    // {path,line} rather than a single clipped string) and updates can
    // genuinely refine them as the agent works through a file, so we
    // replace rather than first-wins.
    if (locations !== undefined && locations.length > 0) {
      state.locations = locations;
    }
    if (existing && status !== undefined) {
      state.status = status;
    }
    if (!existing) {
      state.status = status ?? "pending";
    }
    // Freeze the duration the first time the call reaches a terminal
    // status; a started-but-not-yet-ended call keeps ticking live.
    if (state.endedAt === undefined && isTerminalToolStatus(state.status)) {
      state.endedAt = recordedAt ?? Date.now();
      // A replayed call can arrive already-terminal, in which case the
      // synthesized start (above) and end land in the same tick. Trust
      // the stamps but never render a negative duration.
      if (state.startedAt !== undefined && state.endedAt < state.startedAt) {
        state.endedAt = state.startedAt;
      }
      // A tool just finished: the edited-files list may have grown and the
      // work tree may have moved. Refresh rather than wait out the poll.
      onSidebarRelevantChange();
    }
    if (errorText !== undefined) {
      state.errorText = errorText;
    }
    if (editDiff !== undefined) {
      state.editDiff = editDiff;
    }
    // Outcome counts ride on rawOutput, which the mapped event doesn't
    // carry for the initial tool_call — read it off the raw update so both
    // paths behave the same. Latest-wins: the count only arrives on the
    // completion update.
    if (rawUpdate !== undefined) {
      const patched = extractPatchedFiles(rawUpdate);
      if (patched.length > 0) {
        state.patchedFiles = patched;
      }
      const stats = readEditStats(rawUpdate);
      if (stats !== undefined) {
        state.editStats = stats;
      }
      const summary = extractToolResultSummary(rawUpdate);
      if (summary !== undefined) {
        state.resultSummary = summary;
      }
    }
    // Extract and store resultText from the raw update's content[].
    // Latest-replaces: every tool_call_update carries a snapshot of all
    // content blocks, so we rebuild and overwrite on each call. Inline
    // text shows immediately; blob refs (lean references mode) are
    // fetched asynchronously and spliced in once they arrive.
    if (rawUpdate !== undefined) {
      appendTerminalOutput(state, rawUpdate);
      const extracted = extractResultText(rawUpdate);
      if (extracted !== null) {
        applyResultParts(state, extracted);
        if (extracted.some((p) => "hash" in p)) {
          resolveBlobsAndUpdate(id, extracted);
        }
      }
    }
    toolStates.set(id, state);
    // Fold into the session-scoped edited-file list on EVERY update, not
    // just on the transition to a terminal status. The path arrives
    // piecemeal: agents emit the initial tool_call with empty rawInput and
    // no locations, and only name the file in a follow-up update (the same
    // invariant history-aggregate.ts:122 calls out). Folding once, at one
    // specific moment, meant a write-style call — whose only path source is
    // that later locations[] and which carries no diff — never contributed
    // a row. Re-folding is idempotent by construction.
    noteEditedFile(id, state);
    // todowrite carries its list in rawInput, which the mapped event
    // doesn't expose — so read it off the raw update here. Null means "not
    // a todo payload"; an empty array is a real event (the agent cleared
    // its list) and must clear the gadget.
    const todos = parseTodoWrite(rawUpdate);
    if (todos !== null) {
      sessionTodos = todos;
      onSidebarRelevantChange();
      // Also paint the transcript block, exactly as an ACP `plan` update
      // would. An agent that reports its task list through todowrite gets
      // the same checklist as one that reports it through `plan`, rather
      // than the list existing only in the sidebar while the transcript
      // shows an inscrutable "todowrite" tool row. Keyed upsert, so the
      // repeated snapshots a todo list generates splice in place instead of
      // stacking. Deliberately does NOT touch lastPlanEvent: that drives
      // the sidebar's source precedence, where a real `plan` update must
      // keep winning over scraped todos.
      if (todos.length > 0) {
        renderPlanBlock({ kind: "plan", entries: todos });
      }
    }
    if (wasNew) {
      // The block is normally anchored by startToolsBlock on the user-text
      // event; this fallback covers replay/edge cases where a tool call
      // arrives without a preceding prompt visible to us. Must bump the
      // per-turn key too (like startToolsBlock) — otherwise this turn's
      // tools splice into the previous turn's frozen-but-still-keyed block,
      // and the eventual startToolsBlock then renders a second block.
      //
      // Only a genuine tool_call (isStart) anchors a fresh block, though.
      // A tool_call_update for an id we've never seen start is not a new
      // call, it's the tail of one whose start fell outside the replay
      // window (still-armed background exec on reattach, most often) —
      // treating it as "a turn just began" wedges the block open forever,
      // since no turn boundary anchored at the real start will ever arrive
      // to freeze it. Still recorded below so the tool's own state
      // resolves; just not given a block to live in.
      if (
        shouldAnchorToolsBlock({
          blockOpen: toolsBlockStartedAt !== null,
          isStart,
        })
      ) {
        toolsBlockSeq += 1;
        currentToolsKey = `tools:${toolsBlockSeq}`;
        toolsBlockStartedAt = Date.now();
        toolsBlockEndedAt = null;
        toolsBlockStopReason = null;
      }
      if (toolsBlockStartedAt !== null) {
        toolCallOrder.push(id);
      }
      // A tool just STARTED: the running gadget should show it now, not up
      // to a second later when the ticker next fires. Deliberately not
      // onSidebarRelevantChange() — that also kicks a git poll, and a tool
      // starting says nothing about the work tree.
      if (screen.isSidebarVisible()) {
        refreshSidebarSnapshot();
      }
    }
  };

  // Drop a separate scrollback block under the tool row when the user
  // has opted in via `tui.showFileUpdates`. Keyed by toolCallId so a
  // re-render against the same id amends in place.
  //
  // Only fires once a tool reaches status="completed" — failed/rejected/
  // cancelled edits leave no trace in scrollback. The diff payload is
  // pulled from ToolLineState, where recordToolCall stashes whatever
  // arrived via the initial tool_call's rawInput, so a completion update
  // with no content[] of its own still finds it.
  // Fetch one externalized tool-content body over the WS connection (the
  // lean "references" path). Null on any error so callers degrade to "".
  const fetchToolContent = async (hash: string): Promise<string | null> => {
    try {
      const res = (await conn.request("hydra-acp/session/tool_content", {
        sessionId: resolvedSessionId,
        hash,
      })) as { content?: unknown };
      return typeof res?.content === "string" ? res.content : null;
    } catch {
      return null;
    }
  };

  // In-flight guard so a deferred diff isn't fetched twice if the user
  // toggles it rapidly.
  const fetchingDiffs = new Set<string>();

  const isDeferredDiff = (diff: EditDiff): boolean =>
    diff.oldRef !== undefined ||
    diff.newRef !== undefined ||
    diff.patchRef !== undefined;

  // A diff delivered in references mode carries oldRef/newRef instead of
  // body text. Fetch the blob(s), splice the content in, and re-render the
  // block with the real diff.
  const resolveDeferredDiff = (toolCallId: string, diff: EditDiff): void => {
    if (fetchingDiffs.has(toolCallId)) {
      return;
    }
    if (!isDeferredDiff(diff)) {
      return;
    }
    fetchingDiffs.add(toolCallId);
    void (async () => {
      let [oldText, newText] = await Promise.all([
        diff.oldRef ? fetchToolContent(diff.oldRef.hash) : Promise.resolve(diff.oldText),
        diff.newRef ? fetchToolContent(diff.newRef.hash) : Promise.resolve(diff.newText),
      ]);
      let patchFailed = false;
      if (diff.patchRef) {
        const patch = await fetchToolContent(diff.patchRef.hash);
        if (patch === null) {
          patchFailed = true;
        } else {
          ({ oldText, newText } = parseUnifiedPatch(patch));
        }
      }
      // A required blob came back null → the fetch failed. Show an error
      // in place of the body but keep the diff deferred so a later click /
      // scroll-into-view retries, rather than silently collapsing to empty.
      const failed =
        patchFailed ||
        (diff.oldRef !== undefined && oldText === null) ||
        (diff.newRef !== undefined && newText === null);
      if (failed) {
        fetchingDiffs.delete(toolCallId);
        const out = withHeaderLine(
          toolCallId,
          diff,
          formatEditDiffBlock(diff, "diff", { deferredStatus: "error" }),
        );
        if (out.length > 0) {
          screen.upsertLines(`editdiff:${toolCallId}`, out);
          screen.repaintNow();
        }
        return;
      }
      const resolved: EditDiff = {
        ...(diff.path !== undefined ? { path: diff.path } : {}),
        oldText: oldText ?? "",
        newText: newText ?? "",
      };
      renderedEditDiffs.set(toolCallId, resolved);
      const st = toolStates.get(toolCallId);
      if (st?.editDiff) {
        st.editDiff = resolved;
      }
      // The diff we just fetched carries the line counts the gadget row
      // shows, so re-fold this call now that they're known.
      noteEditedFile(toolCallId);
      fetchingDiffs.delete(toolCallId);
      // Re-render at whatever mode the block is currently showing.
      const override = editDiffOverrides.get(toolCallId);
      const mode =
        override === undefined
          ? viewPrefs.showFileUpdates
          : override
            ? "diff"
            : "edit";
      if (mode !== "none") {
        renderEditDiffBlock(toolCallId, resolved, mode === "diff" ? "diff" : "edit");
        screen.repaintNow();
      }
    })();
  };

  // Upsert a diff block at the given mode, kicking off a lazy fetch when an
  // expanded diff is still in deferred (references) form.
  // format.ts is pure, so it links the edit-diff header's path with no
  // line number. The line has to come from disk (locations[0].line when the
  // agent supplied one, else anchoring the first changed snippet line in
  // the file), so it's baked into the link's #L fragment here instead.
  // Cached per toolCallId: blocks re-render on resize and sidebar toggles,
  // and firstChangedFileLine reads the file each time.
  const editDiffLineCache = new Map<string, number | null>();
  const withHeaderLine = (
    toolCallId: string,
    diff: EditDiff,
    lines: FormattedLine[],
  ): FormattedLine[] => {
    let lineNum = editDiffLineCache.get(toolCallId);
    if (lineNum === undefined) {
      const loc = toolStates.get(toolCallId)?.locations?.[0];
      lineNum = loc?.line ?? firstChangedFileLine(diff);
      editDiffLineCache.set(toolCallId, lineNum);
    }
    if (lineNum === null) {
      return lines;
    }
    return lines.map((l) =>
      l.links === undefined
        ? l
        : {
            ...l,
            links: l.links.map((lk) => ({ ...lk, url: `${lk.url}#L${lineNum}` })),
          },
    );
  };

  const renderEditDiffBlock = (
    toolCallId: string,
    diff: EditDiff,
    mode: "edit" | "diff",
  ): void => {
    const key = `editdiff:${toolCallId}`;
    const out = withHeaderLine(toolCallId, diff, formatEditDiffBlock(diff, mode));
    if (out.length === 0) {
      screen.removeKey(key);
      return;
    }
    screen.upsertLines(key, out);
    if (mode === "diff" && isDeferredDiff(diff)) {
      // Don't fetch yet — register for a "became visible" callback so the
      // body is pulled only when this diff is actually on screen (lazy even
      // in showFileUpdates="diff", where many diffs render off-screen).
      screen.notifyWhenVisible(key);
    }
  };

  // Fired by the screen when a registered (deferred) diff block scrolls into
  // view: pull its body and re-render. Guarded by resolveDeferredDiff's
  // in-flight set + the diff turning non-deferred after the fetch.
  const handleBlockVisible = (key: string): void => {
    if (!key.startsWith("editdiff:")) {
      return;
    }
    const id = key.slice("editdiff:".length);
    const diff = renderedEditDiffs.get(id);
    if (diff && isDeferredDiff(diff)) {
      resolveDeferredDiff(id, diff);
    }
  };

  // A multi-file patch renders one block per file, keyed by a derived id so
  // each block keeps its own click override and retained payload.
  const maybeRenderEditDiff = (toolCallId: string): void => {
    const state = toolStates.get(toolCallId);
    // The call's diff block is only its first file; the patch list names them all.
    const patched = state?.patchedFiles !== undefined ? patchedFileDiffs(state.patchedFiles) : [];
    if (patched.length === 0) {
      renderEditDiffFor(toolCallId, state?.editDiff, state?.status);
    }
    patched.forEach((diff, i) => {
      renderEditDiffFor(`${toolCallId}#${i}`, diff, state?.status);
    });
  };

  const renderEditDiffFor = (
    toolCallId: string,
    editDiff: EditDiff | undefined,
    status: string | undefined,
  ): void => {
    const key = `editdiff:${toolCallId}`;
    // Decide the mode this id should render at; null means "show nothing".
    const globalMode = viewPrefs.showFileUpdates;
    let mode: "edit" | "diff" | null;
    if (globalMode === "none" || !editDiff || status !== "completed") {
      mode = null;
    } else {
      // A per-block click override forces this id's mode; otherwise the
      // global mode applies. Every completed edit gets its own clickable
      // "▸ Edited <path>" mark that expands to its own diff.
      const override = editDiffOverrides.get(toolCallId);
      mode =
        override !== undefined
          ? override
            ? "diff"
            : "edit"
          : globalMode === "diff"
            ? "diff"
            : "edit";
    }
    if (mode === null) {
      screen.removeKey(key);
      return;
    }
    const diff = editDiff!;
    // Remember the payload so a later ^O mode toggle can re-render this
    // diff even after the turn boundary wipes toolStates/toolCallOrder.
    renderedEditDiffs.set(toolCallId, diff);
    noteEditedFile(toolCallId);
    renderEditDiffBlock(toolCallId, diff, mode);
  };

  // Re-converge every diff ever rendered this scrollback to the current
  // showFileUpdates mode. Driven by the ^O "File updates" toggle, which
  // must affect past turns too — those diffs still sit in scrollback but
  // their toolStates are long gone, so we rebuild from renderedEditDiffs.
  // Unconditional per mode (no turn-scoped prose/dedup gating): diff →
  // full body, edit → one-line mark, none → removed.
  const reRenderAllEditDiffs = (): void => {
    const globalMode = viewPrefs.showFileUpdates;
    for (const [toolCallId, diff] of renderedEditDiffs) {
      const key = `editdiff:${toolCallId}`;
      // A surviving per-block override forces that block's mode; otherwise
      // the global mode applies (and "none" removes the block).
      const override = editDiffOverrides.get(toolCallId);
      const mode = override === undefined ? globalMode : override ? "diff" : "edit";
      if (mode === "none") {
        screen.removeKey(key);
        continue;
      }
      renderEditDiffBlock(toolCallId, diff, mode === "diff" ? "diff" : "edit");
    }
  };

  // ── Sidebar ──────────────────────────────────────────────────────────
  //
  // Showing or hiding the sidebar changes screen.width(), and several
  // formatters bake that width into the FormattedLines they emit
  // (markdown tables in parseAgentMarkdown, unified diffs, tool detail
  // truncation). Re-wrapping alone would leave those blocks sized for the
  // old width, so a layout change re-renders exactly the blocks that are
  // width-sensitive. This is also wired to terminal resize via
  // Screen.onLayoutChange, which fixes the same latent staleness that
  // resize has always had.
  // Re-parse every agent and thought block in scrollback from its retained
  // source — see renderedAgentText for what is baked in at parse time and so
  // cannot be fixed by repainting.
  //
  // Thought runs currently folded behind a "▸ Thoughts" line are skipped: their
  // blocks are not on screen, and re-upserting their bodies would unfold them.
  // They pick the new theme up when a click expands them, which re-parses.
  const reparseScrollbackBlocks = (): void => {
    const w = screen.width();
    const opts = w > 0 ? { maxWidth: w } : undefined;
    for (const [key, text] of renderedAgentText) {
      const lines = parseAgentMarkdown(text, opts);
      if (lines.length > 0) {
        screen.upsertLines(key, lines);
      }
    }
    const folded = new Set<string>();
    for (const run of collapsedThoughtRuns.values()) {
      for (const key of run) {
        folded.add(key);
      }
    }
    for (const key of renderedThoughts.keys()) {
      if (folded.has(key)) {
        continue;
      }
      const lines = expandedThoughtLines(key);
      if (lines.length > 0) {
        screen.upsertLines(key, lines);
      }
    }
  };

  const reflowWidthSensitiveBlocks = (): void => {
    // Nothing to do when the content width didn't change. A sidebar in
    // overlay mode floats over the transcript instead of narrowing it, so
    // re-formatting every block would be pure work for an identical result.
    if (screen.isSidebarOverlay()) {
      return;
    }
    reRenderAllTools();
    reRenderAllEditDiffs();
    rerenderPlan();
    // Every agent and thought block, not just the live one: their wrapping and
    // table layout were baked at the old width too. This used to reflow only the
    // block still being streamed, which left everything above it sized for the
    // previous terminal width.
    reparseScrollbackBlocks();
  };

  // ── git status polling ───────────────────────────────────────────────
  //
  // Only runs while the sidebar is visible AND the git gadget is in the
  // configured list: shelling out every few seconds to feed a hidden
  // gadget is exactly the kind of cost a relevance predicate is supposed
  // to avoid. A tool completing also nudges a poll, so an edit shows up
  // without waiting out the interval.
  let gitPollInFlight = false;

  // git reports paths relative to the repo toplevel, which is not
  // necessarily the session cwd, so resolve once and cache. null means
  // "not a repo" / lookup failed, in which case file rows are omitted
  // (a path we can't make absolute isn't safe to hand to an editor).
  let gitTopLevel: string | null = null;

  const runGitStatus = (cwd: string): void => {
    execFile(
      "git",
      ["status", "--porcelain=v2", "--branch"],
      { cwd, timeout: 3_000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        gitPollInFlight = false;
        // Not a repo, git missing, or the call timed out: null means the
        // gadget reports itself irrelevant and contributes no rows.
        screen.setSidebarSnapshot({
          git: err ? null : parseGitPorcelainV2(stdout, gitTopLevel),
        });
      },
    );
  };

  const pollGitOnce = (): void => {
    if (gitPollInFlight || resolvedCwd === null) {
      return;
    }
    if (sessionIsRemote) {
      // resolvedCwd names a directory on the peer, not this machine —
      // running git here would report on whatever (possibly unrelated)
      // repo happens to sit at that path locally. Same-shaped hazard as
      // tryOpenPathString's guard; git: null reports the gadget
      // irrelevant rather than showing a confidently wrong status.
      screen.setSidebarSnapshot({ git: null });
      return;
    }
    const cwd = resolvedCwd;
    gitPollInFlight = true;
    if (gitTopLevel !== null) {
      runGitStatus(cwd);
      return;
    }
    // Resolve the repo root BEFORE the first status parse — running the
    // two concurrently would leave the first poll's file rows empty
    // (paths can't be absolutized yet), so the sidebar would show counts
    // for a full poll interval before any row became clickable. A failure
    // here still runs the status call: counts are useful on their own,
    // and the next poll retries the lookup.
    execFile(
      "git",
      ["rev-parse", "--show-toplevel"],
      { cwd, timeout: 3_000 },
      (err, stdout) => {
        if (!err) {
          gitTopLevel = stdout.trim() || null;
        }
        runGitStatus(cwd);
      },
    );
  };

  // ── sessions ─────────────────────────────────────────────────────────
  //
  // One copy of the session list, pushed over the daemon's
  // /v1/sessions/stream and carried across switches with its cursor, so a
  // switch resumes with only what changed instead of reading every record
  // again. The sidebar, the next/prev cycle and @-mentions all read it. A
  // slow poll backstops the stream; against a daemon without the stream the
  // poll is the only source, at its fast cadence.
  let sessionsPollInFlight = false;

  const setSessionRows = (rows: DiscoveredSession[], cursor: number): void => {
    sessionRows = rows;
    viewPrefs.sessionRows = rows;
    viewPrefs.sessionCursor = cursor;
  };

  // Cold sessions still worth a row: a turn nobody has read, or marked high
  // priority. Only unread ones join the next/prev cycle; priority never
  // clears by itself, so the cycle would wake that session on every lap.
  // Priority doesn't count for a passive import: the picker hides those by
  // default, so there'd be no obvious place to clear it.
  const keptCold = (s: DiscoveredSession, forCycle: boolean): boolean =>
    s.unread === true ||
    (!forCycle && (s.priority ?? 0) > 0 && !isPassiveImport(s));

  const sidebarRows = (): DiscoveredSession[] =>
    sessionRows.filter(
      (s) => s.status !== "cold" || s.sessionId === resolvedSessionId || keptCold(s, false),
    );

  const cycleRows = (): DiscoveredSession[] =>
    sessionRows.filter((s) => s.status !== "cold" || keptCold(s, true));

  const publishLiveSessions = (): void => {
    const entries: SidebarLiveSession[] = [];
    for (const s of sidebarRows()) {
      entries.push({
        sessionId: s.sessionId,
        current: s.sessionId === resolvedSessionId,
        cold: s.status === "cold",
        createdAt: s.createdAt,
        // Titles are what the picker shows and what the user named the
        // work; the short id is only a fallback for the untitled.
        label:
          s.title !== undefined && s.title.length > 0
            ? s.title
            : stripHydraSessionPrefix(s.sessionId),
        // Independent axes, forwarded as they come off the wire rather
        // than collapsed: a session can be mid-turn AND blocked on a
        // permission prompt at the same time, and an armed background
        // task outlives the turn that started it.
        busy: s.busy === true,
        armed: (s.armedTasks ?? 0) > 0,
        blocked: s.awaitingInput === true,
        unread: s.unread === true,
      });
    }
    screen.setSidebarSnapshot({ liveSessions: entries });
  };

  const publishIfShown = (): void => {
    if (viewPrefs.sidebarVisible && screen.isSidebarGadgetActive("sessions")) {
      publishLiveSessions();
    }
  };

  let sessionStreamAbort: AbortController | null = null;

  // Runs for the whole session, not only while the sidebar shows it: the
  // cycle and @-mentions read the same rows.
  const startSessionStream = (): void => {
    if (sessionStreamAbort !== null) {
      return;
    }
    const abort = new AbortController();
    sessionStreamAbort = abort;
    const since = viewPrefs.sessionCursor;
    // The first frame of each connection holds every warm row, like a
    // `since` page, so warm rows it leaves out are gone. Later frames are
    // deltas.
    let firstOfConnection = true;
    void streamSessionPages(target, {
      ...(since !== undefined ? { since } : {}),
      signal: abort.signal,
      onFrame: (frame) => {
        sessionStreamHealthy = true;
        for (const id of frame.removed) {
          killParkedForks(target, [parkedSessions.take(id)].filter((p) => p !== undefined));
        }
        let rows: DiscoveredSession[];
        if (firstOfConnection) {
          const resumed = viewPrefs.sessionCursor !== undefined;
          rows = mergeSessionListPage(sessionRows, frame, resumed);
        } else {
          rows = mergeSessionStreamFrame(sessionRows, frame);
        }
        firstOfConnection = false;
        setSessionRows(rows, frame.cursor);
        publishIfShown();
      },
      onDisconnect: () => {
        sessionStreamHealthy = false;
        firstOfConnection = true;
      },
    }).then((outcome) => {
      if (outcome === "unsupported") {
        sessionStreamHealthy = false;
      }
    });
  };

  let scheduleStreamAbort: AbortController | null = null;

  const startScheduleStream = (): void => {
    if (scheduleStreamAbort !== null) {
      return;
    }
    const abort = new AbortController();
    scheduleStreamAbort = abort;
    const schedules = new Map<string, ScheduleView>();
    let firstOfConnection = true;
    void streamSchedules(target, {
      signal: abort.signal,
      onFrame: (frame) => {
        if (firstOfConnection) {
          schedules.clear();
          firstOfConnection = false;
        }
        for (const schedule of frame.schedules) {
          schedules.set(schedule.id, schedule);
        }
        for (const id of frame.removed) {
          schedules.delete(id);
        }
        screen.setSidebarSnapshot({
          scheduled: scheduledFor(schedules.values(), resolvedSessionId),
        });
      },
      onDisconnect: () => {
        firstOfConnection = true;
      },
    });
  };

  const stopScheduleStream = (): void => {
    scheduleStreamAbort?.abort();
    scheduleStreamAbort = null;
    screen.setSidebarSnapshot({ scheduled: [] });
  };

  const stopSessionStream = (): void => {
    sessionStreamAbort?.abort();
    sessionStreamAbort = null;
    sessionStreamHealthy = false;
  };

  const refreshSessions = async (): Promise<void> => {
    const since = viewPrefs.sessionCursor;
    const page = await listSessionsPage(target, since !== undefined ? { since } : {});
    setSessionRows(mergeSessionListPage(sessionRows, page, since !== undefined), page.cursor);
    publishIfShown();
  };

  // What the next/prev cycle steps through. With the stream up the rows are
  // already here, so a hop costs no request.
  const sessionsWantingAttention = async (): Promise<DiscoveredSession[]> => {
    if (!sessionStreamHealthy) {
      await refreshSessions();
    }
    return cycleRows();
  };

  const pollSessionsOnce = (): void => {
    if (sessionsPollInFlight) {
      return;
    }
    sessionsPollInFlight = true;
    void refreshSessions()
      .catch(() => {
        // Daemon unreachable or slow: keep the last known list rather than
        // blanking the block, which would read as "no other sessions".
      })
      .finally(() => {
        sessionsPollInFlight = false;
      });
  };

  // ── resource sampling ────────────────────────────────────────────────
  //
  // Two trees: this TUI process, and the agent's. The agent is a child of
  // the DAEMON, not of us, so its pid has to come off the wire
  // (SessionListEntry.agentPid) — there is no local parent/child link to
  // follow.
  //
  // Only meaningful against a LOCAL daemon. Against a remote one the pid
  // belongs to another machine's process table, where it either doesn't
  // exist or — worse — names an unrelated local process. So the agent row
  // is omitted unless the daemon is on this host.
  const RESOURCE_LABEL_TUI = "hydra";
  const RESOURCE_LABEL_AGENT = "agent";
  let procPrevious: ProcSample | null = null;
  let procSampleInFlight = false;
  // Baseline for this process's own CPU accounting, kept separately from the
  // external sample because it comes from Node's counters rather than the
  // process table.
  let selfCpuPrevious: NodeJS.CpuUsage | null = null;
  let selfCpuPreviousAt: number | null = null;
  let agentPid: number | null = null;
  let agentPidFetchInFlight = false;

  // A daemon reached over loopback is this machine's; anything else is
  // another host's process table.
  const daemonIsLocal = ((): boolean => {
    try {
      const host = new URL(target.baseUrl).hostname;
      return (
        host === "127.0.0.1" ||
        host === "localhost" ||
        host === "::1" ||
        host === "[::1]"
      );
    } catch {
      return false;
    }
  })();

  const refreshAgentPid = (): void => {
    if (agentPidFetchInFlight || resolvedSessionId === null) {
      return;
    }
    // With the session stream up, the warm set is complete and its rows
    // change whenever the agent is swapped or restarted, so the pid needs no
    // request of its own. A session absent from the set has no live agent.
    if (sessionStreamHealthy) {
      const row = sessionRows.find(
        (s) => s.sessionId === resolvedSessionId && s.status !== "cold",
      );
      agentPid = typeof row?.agentPid === "number" ? row.agentPid : null;
      return;
    }
    agentPidFetchInFlight = true;
    void (async (): Promise<void> => {
      try {
        const res = await fetch(
          `${target.baseUrl}/v1/sessions/${encodeURIComponent(resolvedSessionId)}`,
          { headers: { Authorization: `Bearer ${target.token}` } },
        );
        if (res.ok) {
          const data = (await res.json()) as { agentPid?: number };
          agentPid = typeof data.agentPid === "number" ? data.agentPid : null;
        }
      } catch {
        // Daemon unreachable: leave the last known pid alone. treeUsage
        // drops the row on its own once the process is gone.
      } finally {
        agentPidFetchInFlight = false;
      }
    })();
  };

  const sampleResources = (): void => {
    if (procSampleInFlight) {
      return;
    }
    procSampleInFlight = true;
    void (async (): Promise<void> => {
      try {
        const rows: SidebarProcUsage[] = [];

        // This process, measured from the inside. Never sampled externally:
        // an external sampler is our own child, so it lands in our tree and
        // charges its own cost to us — the monitor would be measuring
        // itself. Node's counters are exact and free.
        const nowCpu = process.cpuUsage();
        const nowAt = Date.now();
        rows.push({
          label: RESOURCE_LABEL_TUI,
          rssBytes: process.memoryUsage.rss(),
          cpuFraction: selfCpuFraction(
            nowCpu,
            selfCpuPrevious,
            selfCpuPreviousAt === null ? 0 : nowAt - selfCpuPreviousAt,
          ),
          processes: 1,
        });
        selfCpuPrevious = nowCpu;
        selfCpuPreviousAt = nowAt;

        // The agent tree needs an outside view: it is a child of the daemon,
        // not of us. /proc on Linux, ps elsewhere — see core/proc-sample.ts.
        // Read the pid ONCE. sampleTrees only fills RSS for the pids in the
        // trees it was asked for, so if refreshAgentPid lands mid-await and
        // treeUsage then sums a different root, every process in that tree
        // has an unfilled rssBytes of 0 — the row reads "0B" for a live
        // agent. An agent swap (/hydra restart, forceCancel) makes that a
        // real sequence, not a theoretical one.
        const sampledPid = agentPid;
        if (sampledPid !== null) {
          const current = await sampleTrees([sampledPid]);
          const agent = treeUsage(current, procPrevious, sampledPid);
          if (agent !== null) {
            rows.push({ label: RESOURCE_LABEL_AGENT, ...agent });
          }
          procPrevious = current;
        }
        // A first sample has no CPU baseline, so keep any carried reading.
        const shown = screen.sidebarCarry().resources;
        for (const row of rows) {
          row.cpuFraction ??= shown.find((s) => s.label === row.label)?.cpuFraction;
        }
        screen.setSidebarSnapshot({ resources: rows });
      } finally {
        procSampleInFlight = false;
      }
    })();
  };

  const startResourceSampling = (): void => {
    if (!screen.isSidebarGadgetActive("resources")) {
      return;
    }
    // First sample establishes the CPU baselines; readings appear on the
    // second one (the gadget renders "–" until then rather than claiming 0%).
    procPrevious = null;
    selfCpuPrevious = null;
    selfCpuPreviousAt = null;
    if (daemonIsLocal) {
      // The carried row gets the agent into the first sample.
      const row = sessionRows.find((s) => s.sessionId === resolvedSessionId);
      agentPid = row?.agentPid ?? null;
      refreshAgentPid();
    }
    sampleResources();
  };

  const stopResourceSampling = (): void => {
    procPrevious = null;
    selfCpuPrevious = null;
    selfCpuPreviousAt = null;
    agentPid = null;
    screen.setSidebarSnapshot({ resources: [] });
  };

  // Prime the work-tree state once when the column opens; the recurring
  // poll rides the sidebar ticker's slow tick from then on.
  const startLiveSessionsPoll = (): void => {
    if (!screen.isSidebarGadgetActive("sessions")) {
      return;
    }
    // Paint what the stream last left; it keeps the rows current.
    publishLiveSessions();
  };

  const stopLiveSessionsPoll = (): void => {
    screen.setSidebarSnapshot({ liveSessions: [] });
  };

  const startGitPoll = (): void => {
    if (!screen.isSidebarGadgetActive("git")) {
      return;
    }
    pollGitOnce();
  };

  const stopGitPoll = (): void => {
    screen.setSidebarSnapshot({ git: null });
  };

  // The sidebar's clock. Painting is demand-driven — state changes call
  // scheduleRepaint and the RepaintScheduler coalesces them — so anything
  // that advances on its own needs a timer to mark it dirty. This is that
  // timer, and it is the ONLY periodic work the column does: the git poll
  // rides on it as a counter rather than owning a second interval.
  //
  // 1 Hz while a turn is in flight (the thinking counter reads seconds);
  // every SIDEBAR_SLOW_TICKS while quiet, because waking the renderer once
  // a second to redraw a still screen is exactly the churn the repaint
  // throttle exists to prevent. The idle counter's DISPLAY is quantized to
  // match (see shortDuration callers in gadgets.ts) so it never shows a
  // precision this cadence can't keep current.
  //
  // Not folded into sessionElapsedTimer, which would be the obvious home:
  // that timer is started and cleared with the turn, so it doesn't exist
  // while idle — precisely when the idle counter needs ticking.
  const SIDEBAR_SLOW_TICKS = 5;
  // The sessions list is one cheap in-memory daemon query and carries the
  // state dots (blocked, busy, unread), so it polls faster than the rest.
  const LIVE_SESSIONS_TICKS = 2;
  // With the stream up the poll is only a backstop.
  const LIVE_SESSIONS_BACKSTOP_TICKS = 30;
  let sidebarTicker: NodeJS.Timeout | null = null;
  let sidebarTickCount = 0;

  const startSidebarTicker = (): void => {
    if (sidebarTicker !== null) {
      return;
    }
    sidebarTickCount = 0;
    sidebarTicker = setInterval(() => {
      sidebarTickCount++;
      const slowTick = sidebarTickCount % SIDEBAR_SLOW_TICKS === 0;
      if (sessionBusySince !== null || slowTick) {
        refreshSidebarSnapshot();
      }
      // Work tree polling shares the slow tick. A dedicated 5s interval
      // bought nothing: both wake for the same reason and both end in one
      // coalesced repaint.
      if (slowTick && screen.isSidebarGadgetActive("git")) {
        pollGitOnce();
      }
      if (
        sidebarTickCount %
          (sessionStreamHealthy
            ? LIVE_SESSIONS_BACKSTOP_TICKS
            : LIVE_SESSIONS_TICKS) ===
          0 &&
        screen.isSidebarGadgetActive("sessions")
      ) {
        pollSessionsOnce();
      }
      if (slowTick && screen.isSidebarGadgetActive("resources")) {
        // The agent pid can change under us (agent swap, crash-restart), so
        // re-read it alongside the sample rather than caching it for the
        // session's life.
        if (daemonIsLocal) {
          refreshAgentPid();
        }
        sampleResources();
      }
    }, 1_000);
    sidebarTicker.unref?.();
  };

  const stopSidebarTicker = (): void => {
    if (sidebarTicker !== null) {
      clearInterval(sidebarTicker);
      sidebarTicker = null;
    }
  };

  // Called from the paths that can change derived sidebar content (plan
  // updates, tool completion, turn boundaries). No-op when the sidebar is
  // hidden, so none of these paths pay for a feature that's off.
  const onSidebarRelevantChange = (): void => {
    if (!screen.isSidebarVisible()) {
      return;
    }
    refreshSidebarSnapshot();
    if (screen.isSidebarGadgetActive("git")) {
      pollGitOnce();
    }
  };

  const setSidebarVisible = (visible: boolean, opts: { clear?: boolean } = {}): void => {
    // Record the intent, not the outcome: a too-narrow terminal suppresses
    // the column, but the user still asked for it and a later session on a
    // wider terminal should honor that.
    viewPrefs.sidebarVisible = visible;
    screen.setSidebarVisible(visible);
    reflowWidthSensitiveBlocks();
    refreshSidebarSnapshot();
    if (screen.isSidebarSuppressed()) {
      // The sidebar is on but self-suppressed because the terminal is too
      // narrow to give it columns. Say so, otherwise ^S looks broken.
      screen.notify("sidebar needs a wider terminal (80+ columns)");
    } else if (visible && screen.isSidebarOverlay()) {
      // Wide column: it covers the transcript rather than reflowing it.
      // Worth saying once, because the transcript's right-hand side
      // disappearing looks like corruption if you don't know why.
      screen.notify("sidebar overlaying transcript (too wide to reflow)");
    }
    if (opts.clear === false) {
      screen.redraw();
    } else {
      screen.fullRedraw();
    }
    if (visible) {
      startGitPoll();
      startLiveSessionsPoll();
      startResourceSampling();
      startSidebarTicker();
    } else {
      stopGitPoll();
      stopLiveSessionsPoll();
      stopResourceSampling();
      stopSidebarTicker();
    }
  };

  // Collect the derived parts of the snapshot (the parts that aren't
  // pushed incrementally from their own event handlers) and hand them to
  // Screen. Cheap enough to call on any state change; Screen only
  // schedules a repaint when the sidebar is actually visible.
  const refreshSidebarSnapshot = (): void => {
    screen.setSidebarSnapshot({
      busySince: sessionBusySince,
      lastTurnEndedAt: lastTurnEndedAt,
      queued: queueCache.size + pendingSteers.length,
      plan: planEntriesForSidebar(),
      editedFiles: editedFilesForSidebar(),
      running: runningTools(toolCallOrder, toolStates, resolvedCwd),
      sessionId:
        resolvedSessionId === null
          ? null
          : stripHydraSessionPrefix(resolvedSessionId),
      agent: agentLabel(),
    });
  };

  // The gadget takes whichever source the agent actually uses. ACP `plan`
  // updates win when present (spec-native, and an agent sending them is
  // stating the list authoritatively); otherwise fall back to the todos
  // scraped off todowrite tool calls, which is what every agent on disk
  // really emits. See sidebar/todos.ts.
  const planEntriesForSidebar = (): PlanEntry[] => {
    if (lastPlanEvent !== null && lastPlanEvent.entries.length > 0) {
      return lastPlanEvent.entries;
    }
    return sessionTodos;
  };

  const editedFilesForSidebar = (): SidebarEditedFile[] =>
    collapseEditedFiles([...sessionEditedByTool.values()].flat());

  // Route a left-click on a keyed scrollback block to a per-block
  // expand/collapse toggle. Only the clicked block changes; the global ^O
  // settings are untouched. Unknown keys (agent text, thoughts, etc.) are
  // ignored. Each toggle flips relative to what the block currently shows.
  // Locate the first changed line of an edit inside the file on disk.
  // For Claude-style Edit / str_replace tools, oldText/newText are
  // snippets, so walking the common prefix only tells you where the
  // change is *within the snippet* — useless as a file line. After the
  // edit lands, the changed line from newText exists in the file at
  // its real location, so we anchor on it: take the first line of
  // newText that differs from oldText, then grep the file for that
  // exact line and return its 1-based position. Returns null when the
  // file can't be read, the diff is missing a path, the anchor is
  // empty (pure whitespace / blank line), or no match is found —
  // letting the caller fall back to opening at the file top.
  const firstChangedFileLine = (
    diff: import("../core/render-update.js").EditDiff,
  ): number | null => {
    if (!diff.path) {
      return null;
    }
    if (sessionIsRemote) {
      // diff.path resolves against resolvedCwd, which names a directory
      // on the peer — reading it here risks the same silent
      // wrong-machine hit as the guards above, for a file that (unlike
      // the click-to-open path) nothing downstream will ever actually
      // open. null is the same "anchor not found" outcome withHeaderLine
      // already handles: the link keeps its plain path, no #L fragment.
      return null;
    }
    const oldLines = sanitizeWireText(diff.oldText).split("\n");
    const newLines = sanitizeWireText(diff.newText).split("\n");
    let start = 0;
    const minLen = Math.min(oldLines.length, newLines.length);
    while (start < minLen && oldLines[start] === newLines[start]) {
      start++;
    }
    const anchor = newLines[start];
    if (!anchor) {
      return null;
    }
    const filePath = path.isAbsolute(diff.path)
      ? diff.path
      : path.resolve(resolvedCwd, diff.path);
    let content: string;
    try {
      content = readFileSync(filePath, "utf8");
    } catch {
      return null;
    }
    const fileLines = content.split("\n");
    for (let i = 0; i < fileLines.length; i++) {
      if (fileLines[i] === anchor) {
        return i + 1;
      }
    }
    return null;
  };

  const handleBlockClick = (
    key: string,
    rowOffset: number,
    subKey: string | null = null,
  ): void => {
    if (key.startsWith("editdiff:")) {
      const id = key.slice("editdiff:".length);
      const diff = renderedEditDiffs.get(id);
      if (!diff) {
        return;
      }
      // Current shown state: an existing override, else the global mode
      // ("diff" counts as expanded, "edit" as collapsed). Flip it.
      const current =
        editDiffOverrides.get(id) ?? viewPrefs.showFileUpdates === "diff";
      editDiffOverrides.set(id, !current);
      // Past-turn diffs have no live toolState; re-render from the retained
      // payload. maybeRenderEditDiff handles the live turn, but using the
      // retained-payload path uniformly is simpler and correct for both.
      const next = !current ? "diff" : "edit";
      renderEditDiffBlock(id, diff, next);
      screen.repaintNow();
      return;
    }
    if (key === "plan") {
      if (lastPlanEvent === null) {
        return;
      }
      const current = planOverride ?? viewPrefs.planExpanded;
      planOverride = !current;
      rerenderPlan();
      screen.repaintNow();
      return;
    }
    if (key.startsWith("tools:")) {
      // The header row carries no hoverSubKey; every tool row does. Fall
      // back to rowOffset only for callers that don't supply a subKey
      // (tests) — rowOffset counts wrapped rows, so it mis-resolves as
      // soon as a tool row wraps.
      const headerClick = subKey === null && rowOffset === 0;
      if (headerClick) {
        const current = toolsOverrides.get(key) ?? viewPrefs.toolsExpanded;
        toolsOverrides.set(key, !current);
        if (key === currentToolsKey && toolsBlockStartedAt !== null) {
          renderToolsBlock();
        } else {
          renderToolsBlockFor(key);
        }
        screen.repaintNow();
        return;
      }
      // Per-tool click: the row's subKey IS the toolCallId; rowOwners is
      // only consulted for the no-subKey fallback.
      const toolCallId = subKey ?? rowOwners.get(key)?.[rowOffset];
      if (!toolCallId) {
        return;
      }
      toggleToolExpansion(toolCallId, perToolExpanded);
      // Same live-vs-frozen split the header branch makes: the in-flight
      // block has no renderedTools snapshot yet, so renderToolsBlockFor
      // would silently no-op and the click would look dead.
      if (key === currentToolsKey && toolsBlockStartedAt !== null) {
        renderToolsBlock();
      } else {
        renderToolsBlockFor(key);
      }
      screen.repaintNow();
      return;
    }
    if (key.startsWith("thought:")) {
      if (!renderedThoughts.has(key)) {
        return;
      }
      // Clicking the lead line of an already-collapsed run expands it:
      // restore the lead block's full content and unfold the trailing
      // (hidden) blocks back into view.
      const collapsedRun = collapsedThoughtRuns.get(key);
      if (collapsedRun !== undefined) {
        collapsedThoughtRuns.delete(key);
        screen.setRunCollapsed(collapsedRun, false, expandedThoughtLines(key));
        screen.repaintNow();
        return;
      }
      // Otherwise fold the whole visually-contiguous run of thoughts (split
      // only by tool calls, which render elsewhere) behind a single
      // "Thoughts" line anchored at the run's first block.
      const run = screen.contiguousRun(key, new Set(renderedThoughts.keys()));
      if (run.length === 0) {
        return;
      }
      const anchor = run[0]!;
      collapsedThoughtRuns.set(anchor, run);
      screen.setRunCollapsed(run, true, [thinkingLine()]);
      screen.repaintNow();
      return;
    }
  };

  const replyTracker = new ReplyTracker();
  applyRenderEvent = (
    event: RenderEvent,
    rawUpdate?: unknown,
    recordedAt?: number,
    seq?: number,
  ): void => {
    if (event.kind === "available-commands") {
      agentCommands = event.commands;
      refreshCompletions();
      return;
    }
    if (event.kind === "available-modes") {
      agentModes = event.modes;
      return;
    }
    if (event.kind === "config-options") {
      // PoC: drive the agent indicator entirely from the unified config
      // snapshot. The agent option's currentValue is authoritative; reflect
      // it into the sessionbar the same way the session_info_update path
      // does (the two arrive together today, so this is belt-and-braces).
      agentConfigOptions = event.options;
      screen.setSidebarSnapshot({
        configOptions: sidebarConfigOptions(event.options),
      });
      const agentOpt = event.options.find((o) => o.id === "agent");
      if (
        agentOpt &&
        agentOpt.currentValue &&
        agentOpt.currentValue !== resolvedAgentId
      ) {
        resolvedAgentId = agentOpt.currentValue;
        screen.setSessionbar({ agent: agentOpt.currentValue });
        screen.setSidebarSnapshot({ agent: agentLabel() });
      }
      // opencode 1.15.13+ advertises its mode list inside the unified
      // config snapshot rather than via available_modes_update. Map the
      // `mode` option's value list into agentModes so Shift+Tab cycling
      // works without relying on the spec-shape broadcast.
      const modeOpt = event.options.find((o) => o.id === "mode");
      if (modeOpt) {
        agentModes = modeOpt.options.map((v) => ({
          id: v.value,
          name: v.name ?? v.value,
          ...(v.description !== undefined ? { description: v.description } : {}),
        }));
      }
      return;
    }
    if (event.kind === "mode-changed") {
      screen.setBanner({ currentMode: event.mode || undefined });
      screen.setSidebarSnapshot({ mode: event.mode || null });
      return;
    }
    if (event.kind === "session-info") {
      if (event.title !== undefined) {
        screen.setSessionbar({ title: event.title });
      }
      if (event.agentId !== undefined && event.agentId !== resolvedAgentId) {
        resolvedAgentId = event.agentId;
        screen.setSessionbar({ agent: event.agentId });
        screen.setSidebarSnapshot({ agent: agentLabel() });
      }
      // A pending /hydra agent switch reuses the compaction banner slot:
      // a string names the target while synthesis runs, null clears it
      // once the swap lands (the agentId update above reflects the new
      // agent, so a "switched to" toast mirrors compaction's "compacted").
      if (event.pendingAgentSwap !== undefined) {
        if (typeof event.pendingAgentSwap === "string") {
          screen.setCompactionIndicator(
            `switching to ${event.pendingAgentSwap}...`,
          );
        } else {
          screen.setCompactionIndicator(null);
          if (event.agentId !== undefined) {
            screen.notify(`switched to ${event.agentId}`, 2000);
          }
        }
      }
      return;
    }
    if (event.kind === "usage-update") {
      let changed = false;
      if (event.used !== undefined && usage.used !== event.used) {
        usage.used = event.used;
        changed = true;
      }
      if (event.size !== undefined && usage.size !== event.size) {
        usage.size = event.size;
        changed = true;
      }
      if (
        event.costAmount !== undefined &&
        usage.costAmount !== event.costAmount
      ) {
        usage.costAmount = event.costAmount;
        changed = true;
      }
      if (
        event.costCurrency !== undefined &&
        usage.costCurrency !== event.costCurrency
      ) {
        usage.costCurrency = event.costCurrency;
        changed = true;
      }
      if (changed) {
        screen.setSessionbar({ usage: { ...usage } });
        screen.setSidebarSnapshot({ usage: { ...usage } });
      }
      return;
    }
    if (!renderingOlder) {
      if (event.kind === "user-text") {
        replyTracker.userText();
      } else if (event.kind === "agent-text" && event.workerTaskId === undefined) {
        replyTracker.agentText(event.text);
      } else if (event.kind === "tool-call") {
        replyTracker.toolCall();
      }
    }
    if (event.kind === "user-text") {
      // Fold peer prompts into the local prompt history so up-arrow
      // walks them. Own prompts were already recorded by enqueuePrompt
      // before runPrompt fired — appendEntry's consecutive dedup keeps
      // the own-prompt user-text echo (synthesized from
      // prompt_queue_removed{started}) from creating a duplicate entry.
      // Skipped during the initial attach-replay drain; replayed user-
      // text gets merged via mergeReplayedEntries instead.
      if (livePeerHistoryRecording) {
        recordHistoryEntry(event.text);
      }
      // Render the user prompt first, then anchor the "thinking…" tools
      // block directly below it. The order matters — startToolsBlock
      // appends to the bottom of scrollback, so if we called it before
      // emitting user-text the block would land above the prompt and the
      // chronology would read backwards.
      closeAgentText();
      closeThought();
      // The previous turn's tools block may still be live: that happens
      // when hydra dispatches the next prompt (queued or peer) before
      // the previous turn's local synthetic turn-complete fires. Freeze
      // it in place now — with elapsed time but no stopReason, since the
      // reason hasn't reached us yet — so the prior "thinking · Xs"
      // header transitions to a frozen "thought · Xs" / "took Xs" trace
      // before this new turn replaces it.
      if (toolsBlockStartedAt !== null) {
        toolsBlockEndedAt = recordedAt ?? Date.now();
        renderToolsBlock();
      }
      // Any pending ownership belongs to the prior turn; clear it so
      // peer/replay user-texts don't accidentally keep an old echo
      // associated with the new block. Our own queued prompts re-stamp
      // currentTurnEcho in the prompt_queue_removed{started} handler
      // immediately after appendRender returns.
      currentTurnEcho = null;
      screen.ensureSeparator();
      const formatted = formatEvent(event);
      if (formatted.length > 0) {
        // Tags the turn-opening line so a later scrollToTurnAt can find it —
        // see the FormattedLine.recordedAt doc comment.
        if (recordedAt !== undefined) {
          formatted[0]!.recordedAt = recordedAt;
        }
        if (
          seq !== undefined &&
          (rawUpdate as { sessionUpdate?: unknown } | undefined)?.sessionUpdate === "prompt_received"
        ) {
          formatted[0]!.seq = seq;
        }
        screen.appendLines(formatted);
      }
      // Defensive turn-boundary cleanup. The turn-complete handler
      // normally clears these, but the daemon's broadcastTurnComplete
      // sits behind `await agent.connection.request("session/prompt")`
      // and gets skipped if the request throws (agent crash, network
      // blip, daemon restart) — leaving the prompt recorded without a
      // matching turn_complete. When that unbalanced seed history is
      // replayed at attach, the previous turn's plan keyed block stays
      // anchored mid-scrollback, so we mark the key stale rather than
      // keeping it live, and disarm sticky below. renderPlanBlock only
      // splices into that old anchor for a verbatim re-send, and re-arms
      // sticky when it does, which floats the block down to the tail
      // instead of leaving it spliced far above the viewport. The tools
      // block uses a per-turn key (bumped in startToolsBlock), so the next
      // turn anchors fresh regardless — we snapshot it (for
      // click-to-expand) but keep its keyedBlocks entry so a click can
      // still re-render it in place.
      snapshotToolsBlock();
      planKeyStale = true;
      screen.setStickyBottomKey(null);
      lastPlanEvent = null;
      planOverride = null;
      toolStates.clear();
      exitPlanStates.clear();
      toolCallOrder.length = 0;
      toolsBlockEndedAt = null;
      startToolsBlock(recordedAt);
      // Force an immediate paint past the content-repaint throttle. The
      // user-text event is the user's "I just sent this" signal — they
      // need to see their prompt + the thinking indicator without
      // waiting for the next throttled paint window. Otherwise a fast
      // text-only turn can complete inside one throttle window and the
      // user never sees a thinking indicator at all.
      screen.redraw();
      return;
    }
    if (event.kind === "agent-text") {
      // Daemon text (a command's echo or reply, a notice) must not share a
      // block with the agent's: it would land mid-word and be parsed as part
      // of the agent's markdown, or swallow the answer that follows it.
      const isSynthetic =
        (
          (rawUpdate as { _meta?: Record<string, unknown> } | undefined)
            ?._meta?.["hydra-acp"] as { synthetic?: boolean } | undefined
        )?.synthetic === true;
      if (isSynthetic && (thoughtKey !== null || (agentKey !== null && !agentBlockSynthetic))) {
        appendDaemonAside(event.text);
        return;
      }
      if (!isSynthetic && agentBlockSynthetic) {
        closeAgentText();
      }
      closeThought();
      // A chunk from a different worker than the one that opened this
      // block (foreground turn vs. a background Agent() task, or two
      // distinct background tasks) must not merge into it — their chunks
      // can genuinely interleave in time, since a background task can run
      // for minutes alongside several foreground turns.
      if (agentKey !== null && agentBlockWorkerTaskId !== event.workerTaskId) {
        closeAgentText();
      }
      if (agentKey === null) {
        maybeEmitWorkerHeader(event.workerTaskId);
      }
      appendAgentText(event.text, event.workerTaskId);
      agentBlockSynthetic = isSynthetic && agentKey !== null;
      return;
    }
    if (event.kind === "agent-thought") {
      // Thoughts are buffered and re-parsed through parseThoughtMarkdown on
      // each chunk — same pattern as agent text — so markdown (bold, code)
      // renders correctly. We always upsert even when thoughts are hidden;
      // setHideThoughts() filters at draw time so toggling ^T reveals lines
      // that streamed in while hidden.
      closeAgentText();
      // Same worker-mismatch guard as agent-text above.
      if (thoughtKey !== null && thoughtBlockWorkerTaskId !== event.workerTaskId) {
        closeThought();
      }
      if (thoughtKey === null) {
        maybeEmitWorkerHeader(event.workerTaskId);
      }
      appendThought(event.text, event.workerTaskId);
      return;
    }
    if (event.kind === "exit-plan-mode") {
      closeAgentText();
      closeThought();
      const existing = exitPlanStates.get(event.toolCallId);
      const merged: ExitPlanState = {
        plan: event.plan ?? existing?.plan ?? "",
        status: event.status ?? existing?.status,
      };
      exitPlanStates.set(event.toolCallId, merged);
      // No plan body and none on file yet — skip until a payload carrying
      // `plan` arrives. A bare status update before any body has been
      // seen would otherwise render an empty block.
      if (merged.plan.length === 0) {
        return;
      }
      const lines = formatExitPlanMode(merged);
      if (lines.length > 0) {
        screen.upsertLines(event.toolCallId, lines);
      }
      return;
    }
    if (event.kind === "tool-call") {
      // A subagent's own tool call (Task-tool `parentToolUseId` set) is
      // concurrent background noise multiplexed into this stream, not a
      // sequential interruption of the foreground turn — closing the
      // in-progress text/thought block here would freeze it mid-word the
      // instant the subagent's next chunk lands.
      if (event.parentToolUseId === undefined) {
        closeAgentText();
        closeThought();
      }
      if (!toolStates.has(event.toolCallId)) {
        maybeEmitWorkerHeader(event.workerTaskId);
      }
      recordToolCall(
        event.toolCallId,
        event.title,
        event.status,
        undefined,
        event.editDiff,
        event.detail,
        event.detailFull,
        event.locations,
        event.workerTaskId,
        rawUpdate,
        event.rawKind,
        recordedAt,
        true,
      );
      renderToolsBlockForEvent();
      maybeRenderEditDiff(event.toolCallId);
      return;
    }
    if (event.kind === "plan") {
      // The agent emits a full plan snapshot each time entries get added
      // or checked off; render it as a single mutating block so the
      // scrollback doesn't accumulate one copy per update.
      closeAgentText();
      closeThought();
      lastPlanEvent = event;
      onSidebarRelevantChange();
      renderPlanBlock(event);
      return;
    }
    // The agent restarted itself after a background task finished, so this
    // turn has no prompt above it. Without a header the work just appears
    // under the previous prompt as a second, unexplained block. See
    // PROTOCOL.md "Agent-initiated turns".
    //
    // Counted into pendingTurns like any other turn. The daemon already
    // treats the session as busy here (turnStartedAt is set, the session
    // list reads BUSY), and without mirroring that the composer and sidebar
    // fall through to Ready / idle at the exact moment work starts: the
    // armed task is consumed by this resumption, so the "Waiting" label
    // goes away and nothing replaces it.
    //
    // Routed through adjustPendingTurns rather than poking the banner
    // directly so the banner, sidebar, elapsed clock and dispatcher all
    // move together. Safe to increment because Layer 1 guarantees a
    // matching turn_ended: on silence, on a real prompt superseding it, and
    // on session close. The local flag keeps the pairing honest if one goes
    // missing (a daemon restart mid-turn leaves an unbalanced turn_started
    // in history), and the turn-boundary drift reconcile mops that up.
    if (event.kind === "turn-started") {
      if (!event.unsolicited) {
        return;
      }
      closeAgentText();
      closeThought();
      screen.ensureSeparator();
      screen.appendLines(formatEvent(event));
      if (!unsolicitedTurnOpen) {
        unsolicitedTurnOpen = true;
        adjustPendingTurns(1, "agent", event.cause ?? null);
      }
      return;
    }
    if (event.kind === "turn-ended") {
      if (!event.unsolicited) {
        return;
      }
      closeAgentText();
      closeThought();
      // Freeze the header. Nothing else will: the turn-complete handler is
      // the only other place that stops the elapsed ticker, and it never
      // runs for these turns.
      if (toolsBlockStartedAt !== null && toolsBlockEndedAt === null) {
        toolsBlockEndedAt = recordedAt ?? Date.now();
        renderToolsBlock();
      }
      if (unsolicitedTurnOpen) {
        unsolicitedTurnOpen = false;
        adjustPendingTurns(-1);
      }
      return;
    }
    if (event.kind === "tool-call-update") {
      // See the matching check in "tool-call" above.
      if (event.parentToolUseId === undefined) {
        closeAgentText();
        closeThought();
      }
      recordToolCall(
        event.toolCallId,
        event.title,
        event.status,
        event.errorText,
        event.editDiff,
        event.detail,
        event.detailFull,
        event.locations,
        event.workerTaskId,
        rawUpdate,
        undefined,
        recordedAt,
      );
      if (event.upstreamInterrupted) {
        upstreamInterruptedSeen = true;
      }
      renderToolsBlockForEvent();
      maybeRenderEditDiff(event.toolCallId);
      return;
    }
    if (event.kind === "model-changed") {
      // Sessionbar reflects live state; scrollback still gets the line
      // below for a visible audit trail.
      screen.setSessionbar({ model: event.model });
      screen.setSidebarSnapshot({ model: event.model });
    }
    const formatted = formatEvent(event);
    if (formatted.length > 0) {
      screen.appendLines(formatted);
    }
    if (event.kind === "turn-complete") {
      // Clear here (not in handleSessionUpdate) so own-prompt turns —
      // whose wire turn_complete the daemon excludes from the originator
      // and which runPrompt synthesizes locally via appendRender — also
      // clear the tracked head id.
      currentHeadMessageId = undefined;
      // The plan upsert is keyed by "plan" so within a turn each update
      // splices in place. Reset that key at the turn boundary so the next
      // turn's first plan event appends as a fresh block below — otherwise
      // it would splice into the previous turn's plan, possibly far up in
      // (or off the top of) scrollback.
      closeAgentText();
      closeThought();
      // Substitute "amended" for the stopReason when the daemon flagged
      // this turn as cancel-due-to-amend. Downstream renderers (plan
      // stopped-state, tools block header, "turn ended" warning) display
      // whatever string they see, so "amended" reads as a softer, more
      // informative transition than "cancelled".
      //
      // Override end_turn → error when any tool in this turn carried the
      // upstream-interrupted signature. Opencode's retry loop reports
      // its failed sub-task but still returns stopReason=end_turn, which
      // would otherwise paint the turn as a clean finish despite the
      // hidden failure. The amended substitution wins over the error
      // override since an amend-cancel is a deliberate user action.
      let effectiveStopReason = event.amended
        ? "amended"
        : event.stopReason;
      if (
        !event.amended &&
        upstreamInterruptedSeen &&
        (effectiveStopReason === undefined || effectiveStopReason === "end_turn")
      ) {
        effectiveStopReason = "error";
      }
      // Repaint the plan one last time with stopped=true when the turn
      // ended on a non-success reason (cancelled, refused, max_tokens, …).
      // Header flips to red and any in_progress rows dim — so a cancelled
      // plan stops looking like it's still busy. Must happen before the
      // key goes stale so the upsert lands on the existing scrollback
      // block.
      if (
        lastPlanEvent !== null &&
        effectiveStopReason !== undefined &&
        effectiveStopReason !== "end_turn"
      ) {
        const lines = formatEvent(
          {
            ...lastPlanEvent,
            stopped: true,
            amended: event.amended === true,
          },
          planFormatOptions(),
        );
        if (lines.length > 0) {
          screen.upsertLines("plan", [{ body: "" }, ...lines]);
        }
      }
      lastPlanEvent = null;
      planOverride = null;
      // The block stays keyed but now belongs to a past turn, so the next
      // plan event can adopt it if the agent re-sends the same list.
      // Sticky goes off until then: with the key still live, an armed
      // sticky would drag this turn's plan down past the next turn's
      // prompt echo and tool rows before we know the agent still cares
      // about it. renderPlanBlock re-arms on the next plan event.
      planKeyStale = true;
      screen.setStickyBottomKey(null);
      // Freeze the tools block (header switches from live "Xs" to
      // "took Xs"). The next turn uses a fresh per-turn key, so we keep
      // this block's keyedBlocks entry — a click can then re-render it in
      // place from the snapshot. If no tool ever fired this turn the
      // block is just a thinking-indicator with no info worth keeping;
      // splice it out of scrollback entirely.
      if (toolsBlockStartedAt !== null) {
        // Always freeze the block at turn end — even when no tool ever
        // fired — so the user has a visible "agent thought for Xs"
        // trace. Removing the placeholder for tool-less turns made the
        // turn look indistinguishable from one where the TUI silently
        // dropped events.
        toolsBlockEndedAt = recordedAt ?? Date.now();
        toolsBlockStopReason = effectiveStopReason ?? null;
        renderToolsBlock();
        snapshotToolsBlock();
      } else if (
        effectiveStopReason !== undefined &&
        effectiveStopReason !== "end_turn" &&
        effectiveStopReason !== "amended"
      ) {
        // Defense-in-depth: a non-success turn ended but we have no tools
        // block to freeze (typically because a reconnect-recovery-failed
        // path already cleared it, or because the turn arrived from a
        // path that never started one). Without this the failure would
        // be invisible — exactly the "looks like it succeeded" trap.
        // Amended turns are skipped: the user-text replacement below
        // already conveys the action, no warning needed.
        screen.appendLines([
          {
            prefix: "▲ ",
            prefixStyle: "tool-status-fail",
            body: `turn ended: ${effectiveStopReason}`,
            bodyStyle: "tool-status-fail",
          },
        ]);
      }
      toolStates.clear();
      exitPlanStates.clear();
      toolCallOrder.length = 0;
      toolsBlockStartedAt = null;
      toolsBlockEndedAt = null;
      toolsBlockStopReason = null;
      upstreamInterruptedSeen = false;
      screen.ensureSeparator();
      // Drift reconcile. At a real turn boundary with no queued prompt,
      // no own prompt awaiting (turnsInFlight), and no in-flight head id,
      // pendingTurns MUST be 0. Anything higher is accumulated desync —
      // typically a turn_complete that never reached us (e.g. lost during
      // a daemon restart while a turn was in flight; markClosed's
      // fire-and-forget history append can race a SIGTERM). Snap to 0 so
      // the banner returns to ready instead of staying stuck on "busy".
      if (
        shouldDriftSnap({
          pendingTurns,
          queueSize: queueCache.size,
          ownTurnInFlight: turnsInFlight.length > 0,
          hasInFlightHead: currentHeadMessageId !== undefined,
          replayDraining,
          amended: event.amended === true,
        })
      ) {
        adjustPendingTurns(-pendingTurns);
      }
    }
  };

  // What handleSessionUpdate consumes without rendering, dropped from
  // older history for the same reason.
  const OLDER_HISTORY_SKIP_KINDS = new Set([
    ...STATE_UPDATE_KINDS,
    "permission_resolved",
    "elicitation_resolved",
  ]);
  let olderHistoryBusy = false;
  let olderHistoryExhausted = false;
  // Scrolling up past the top of scrollback. Attach replays only the live
  // history file (and scrollback trims its own head), so older turns come
  // a page at a time from the daemon, which reads its archives. They are
  // drawn by the same renderer into a staging buffer that is spliced in on
  // top, with the renderer's per-turn state set aside so the live turn
  // carries on untouched.
  const loadOlderHistory = async (): Promise<void> => {
    if (olderHistoryBusy || teardownStarted) {
      return;
    }
    // Resume from the oldest turn opener whose seq we know. Anything above
    // it on screen is a partial turn the page will draw whole.
    const anchor = screen.firstSeqLine();
    const beforeSeq = anchor?.seq ?? oldestSeenSeq;
    if (olderHistoryExhausted || beforeSeq === undefined) {
      screen.notify("start of session history");
      return;
    }
    olderHistoryBusy = true;
    let page: Awaited<ReturnType<typeof fetchHistoryPage>>;
    try {
      page = await fetchHistoryPage(target, resolvedSessionId, beforeSeq, OLDER_HISTORY_PAGE_TURNS);
    } catch (err) {
      screen.notify(`couldn't load older history: ${err instanceof Error ? err.message : String(err)}`);
      olderHistoryBusy = false;
      return;
    }
    olderHistoryBusy = false;
    if (teardownStarted) {
      return;
    }
    if (!page.hasMore) {
      olderHistoryExhausted = true;
    }
    if (page.entries.length === 0) {
      screen.notify("start of session history");
      return;
    }
    const pageOldest = oldestEntrySeq(page.entries);
    if (pageOldest !== undefined && (oldestSeenSeq === undefined || pageOldest < oldestSeenSeq)) {
      oldestSeenSeq = pageOldest;
    }
    renderOlderEntries(page.entries, anchor?.line);
  };

  const renderOlderEntries = (
    entries: Parameters<typeof renderableUpdates>[0],
    keepFrom: FormattedLine | undefined,
  ): void => {
    const saved = {
      lastWorkerTaskId,
      agentBuffer,
      agentKey,
      agentBlockWorkerTaskId,
      agentBlockSynthetic,
      thoughtBuffer,
      thoughtKey,
      thoughtBlockWorkerTaskId,
      toolStates: new Map(toolStates),
      exitPlanStates: new Map(exitPlanStates),
      toolCallOrder: [...toolCallOrder],
      toolsBlockStartedAt,
      toolsBlockEndedAt,
      toolsBlockStopReason,
      currentToolsKey,
      upstreamInterruptedSeen,
      unsolicitedTurnOpen,
      lastPlanEvent,
      planOverride,
      planKeyStale,
      planFingerprint,
      currentTurnEcho,
      currentHeadMessageId,
      livePeerHistoryRecording,
      replayDraining,
    };
    lastWorkerTaskId = undefined;
    closeAgentText();
    closeThought();
    toolStates.clear();
    exitPlanStates.clear();
    toolCallOrder.length = 0;
    toolsBlockStartedAt = null;
    toolsBlockEndedAt = null;
    toolsBlockStopReason = null;
    upstreamInterruptedSeen = false;
    unsolicitedTurnOpen = false;
    lastPlanEvent = null;
    planOverride = null;
    planKeyStale = false;
    planFingerprint = null;
    currentTurnEcho = null;
    livePeerHistoryRecording = false;
    replayDraining = true;
    renderingOlder = true;
    const lineCountBefore = screen.lineCount();
    screen.beginPrepend();
    try {
      let lastRecordedAt: number | undefined;
      for (const { update, recordedAt, seq } of renderableUpdates(entries, OLDER_HISTORY_SKIP_KINDS)) {
        const event = mapUpdate(update, { cwd: resolvedCwd });
        if (event) {
          applyRenderEvent?.(event, update, recordedAt, seq);
        }
        lastRecordedAt = recordedAt ?? lastRecordedAt;
      }
      // A page can end mid-turn when it meets the start of the attach
      // replay. Freeze that block at its last recorded moment rather than
      // leave it reading as still running.
      if (toolsBlockStartedAt !== null && toolsBlockEndedAt === null) {
        toolsBlockEndedAt = lastRecordedAt ?? toolsBlockStartedAt;
        renderToolsBlock();
        snapshotToolsBlock();
      }
    } finally {
      screen.endPrepend(keepFrom);
      renderingOlder = false;
      lastWorkerTaskId = saved.lastWorkerTaskId;
      agentBuffer = saved.agentBuffer;
      agentKey = saved.agentKey;
      agentBlockWorkerTaskId = saved.agentBlockWorkerTaskId;
      agentBlockSynthetic = saved.agentBlockSynthetic;
      thoughtBuffer = saved.thoughtBuffer;
      thoughtKey = saved.thoughtKey;
      thoughtBlockWorkerTaskId = saved.thoughtBlockWorkerTaskId;
      toolStates.clear();
      for (const [k, v] of saved.toolStates) {
        toolStates.set(k, v);
      }
      exitPlanStates.clear();
      for (const [k, v] of saved.exitPlanStates) {
        exitPlanStates.set(k, v);
      }
      toolCallOrder.length = 0;
      toolCallOrder.push(...saved.toolCallOrder);
      toolsBlockStartedAt = saved.toolsBlockStartedAt;
      toolsBlockEndedAt = saved.toolsBlockEndedAt;
      toolsBlockStopReason = saved.toolsBlockStopReason;
      currentToolsKey = saved.currentToolsKey;
      upstreamInterruptedSeen = saved.upstreamInterruptedSeen;
      unsolicitedTurnOpen = saved.unsolicitedTurnOpen;
      lastPlanEvent = saved.lastPlanEvent;
      planOverride = saved.planOverride;
      planKeyStale = saved.planKeyStale;
      planFingerprint = saved.planFingerprint;
      currentTurnEcho = saved.currentTurnEcho;
      currentHeadMessageId = saved.currentHeadMessageId;
      livePeerHistoryRecording = saved.livePeerHistoryRecording;
      replayDraining = saved.replayDraining;
      onSidebarRelevantChange();
    }
    // Room for the usual amount of new output before trimming eats into
    // what the user just asked to see.
    const added = screen.lineCount() - lineCountBefore;
    if (added > 0) {
      screen.setMaxScrollbackLines(screen.lineCount() + config.tui.maxScrollbackLines);
    }
  };

  // Drain anything that arrived during the attach handshake (history replay,
  // early usage updates, etc.) into the freshly initialized screen. Pause
  // repaints while draining so a long session doesn't visibly scroll
  // chunk-by-chunk; one repaint at the end shows the final state.
  const buffered = bufferedEvents;
  bufferedEvents = [];
  // Capture replayed user-text in attach order so peer prompts from
  // other clients show up under up-arrow even when this TUI has never
  // typed in the session. livePeerHistoryRecording is still false here
  // so the drain itself doesn't double-record; the merge below folds
  // these in with set-based dedup against existing history.
  const replayedPromptTexts: string[] = [];
  for (const { event } of buffered) {
    if (event.kind === "user-text" && typeof event.text === "string") {
      replayedPromptTexts.push(event.text);
    }
  }
  // Open the session stream now rather than after the drain, so its first
  // frame arrives while the replay renders instead of after it.
  publishIfShown();
  startSessionStream();
  startScheduleStream();
  screen.pauseRepaint();
  // Open the column before the replay so the transcript is laid out at its
  // final width once, instead of painting full width and then reflowing
  // (and clearing the screen) when the sidebar appears.
  screen.setSidebarCollapsed(viewPrefs.sidebarCollapsed);
  if (viewPrefs.sidebarVisible) {
    setSidebarVisible(true, { clear: false });
  }
  replayDraining = true;
  try {
    for (const { event, rawUpdate, recordedAt, seq } of buffered) {
      applyRenderEvent(event, rawUpdate, recordedAt, seq);
    }
    // Still inside the repaint pause, so this lands in the same first
    // frame as the replay instead of visibly jumping after attach.
    if (jumpToRecordedAt !== undefined) {
      screen.scrollToTurnAt(jumpToRecordedAt);
    } else if (parked?.scroll !== undefined) {
      screen.restoreScrollAnchor(parked.scroll);
    }
  } finally {
    replayDraining = false;
    screen.resumeRepaint();
  }
  screen.setOnScrollPastTop(() => {
    void loadOlderHistory();
  });
  if (replayedPromptTexts.length > 0) {
    const merged = mergeReplayedEntries(history, replayedPromptTexts);
    if (merged !== history) {
      history = merged;
      // Replayed prompts arrive expanded (the daemon stores wire form).
      // Mirror them into displayHistory so the dispatcher walk sees the
      // same set of entries — they show as full text on recall, which is
      // the best we can do without paste-id context from another process.
      displayHistory = mergeReplayedEntries(displayHistory, replayedPromptTexts);
      dispatcher.setHistory(buildCombinedHistory(globalHistory, displayHistory));
      saveHistory(historyFile, history).catch(() => undefined);
      syncHintsExhausted();
    }
  }
  livePeerHistoryRecording = true;

  // The sidebar is opened before the replay (above), from viewPrefs, not
  // config or the Screen. Every session builds a fresh Screen, so asking
  // the Screen always answers "hidden"; config ignores the ^S toggle, which
  // made it asymmetric across session switches.

  // Attach-time compaction work — two independent concerns share one
  // GET /compact/status call:
  //   A. If compaction is ACTIVE on the daemon (compactionState.status
  //      is requested/running/swap_pending/swap_deferred), seed the
  //      status-line indicator so re-attaching to an in-flight compaction
  //      shows "compacting..." right away rather than waiting for the
  //      next phase broadcast. This runs on every attach.
  //   B. If shouldCompact is true AND this attach woke the session up
  //      (cold → warm), surface the "compact?" prompt. Re-attaches to
  //      an already-hot session don't re-prompt.
  void (async () => {
    try {
      const compactInfoRes = await fetch(
        `${target.baseUrl}/v1/sessions/${encodeURIComponent(resolvedSessionId)}/compact/status`,
        { headers: { Authorization: `Bearer ${target.token}` } },
      );
      if (!compactInfoRes.ok) {
        return;
      }
      const compactInfo = (await compactInfoRes.json()) as {
        shouldCompact?: boolean;
        approxTokens?: number;
        currentUsage?: { used?: number; size?: number };
        compactionState?: { status?: string; attempts?: number } | null;
        pendingAgentSwap?: string;
      };
      // (A) Seed the indicator from the live compactionState, or from a
      // pending /hydra agent swap. Mirrors the phase → text mapping in
      // handleCompactionUpdate and the pendingAgentSwap branch of the
      // session-info handler, so the visible state is identical whether
      // sourced from broadcast or from this read. A pending agent swap
      // takes the same banner slot as compaction text and, like the live
      // push (emitSwapPhase never calls broadcastCompactionPhase for a
      // swap job), takes priority over it.
      if (typeof compactInfo.pendingAgentSwap === "string") {
        screen.setCompactionIndicator(
          `switching to ${compactInfo.pendingAgentSwap}...`,
        );
      } else {
        const status = compactInfo.compactionState?.status;
        if (status === "requested" || status === "running") {
          screen.setCompactionIndicator("compacting...");
        } else if (status === "swap_pending" || status === "swap_deferred") {
          screen.setCompactionIndicator("compaction queued (waiting for idle)");
        }
      }
      // (B) The prompt only fires on a fresh wake. Gated to avoid
      // nagging on every re-attach.
      if (!attachJustResurrected) {
        return;
      }
      if (compactInfo.shouldCompact !== true) {
        return;
      }
      // Phrase the prompt from whichever signal the daemon decided on.
      // Agent-reported usage is both the decision and the pair already
      // on the status bar, so the prompt and the bar agree by
      // construction. approxTokens is the weaker estimate the daemon
      // itself falls back to, and it measures a different quantity: the
      // history above the compaction watermark alone, which is
      // legitimately near zero for a session whose last compaction
      // covered everything on disk while the agent still holds all of it.
      const used = compactInfo.currentUsage?.used;
      const size = compactInfo.currentUsage?.size;
      const message =
        typeof used === "number" && typeof size === "number" && size > 0
          ? `This session is using ${formatTokens(used)} of its ${formatTokens(size)} token context window.`
          : `This session has ~${formatApproxTokens(compactInfo.approxTokens ?? 0)} tokens of history above the compaction watermark.`;
      compactionPromptActive = true;
      screen.setCompactionPrompt({
        message,
        options: [
          { label: "Compact now", key: "y" },
          { label: "Not now", key: "n" },
        ],
        selectedIndex: 0,
      });
    } catch {
      // Non-fatal: silently skip on any error.
    }
  })();

  // Attach-time session-record read — mirrors the compaction block above,
  // and like it, two concerns share the one GET:
  //   A. If this session is a synthesis fork that's still in progress, seed
  //      the banner indicator and start a periodic poller so the user sees
  //      state transitions (completion / failure) without re-attaching.
  //   B. Seed the sidebar's idle baseline. Replayed turn_completes are
  //      historical and deliberately don't stamp lastTurnEndedAt, so
  //      without this the counter would sit on "ready" for a session that
  //      last ran hours ago. `updatedAt` is the history file's mtime — the
  //      moment the session last did anything — which for an idle session
  //      is the end of its last turn.
  void (async () => {
    try {
      const res = await fetch(
        `${target.baseUrl}/v1/sessions/${encodeURIComponent(resolvedSessionId)}`,
        { headers: { Authorization: `Bearer ${target.token}` } },
      );
      if (!res.ok) {
        return;
      }
      const data = (await res.json()) as {
        forkSynthesisState?: "running" | "failed";
        updatedAt?: string;
      };
      // Only when the replay actually contained a finished turn (a session
      // that has never been prompted has no last-turn time and should keep
      // reading "ready"), and only if nothing has happened since — a turn
      // that started or ended while this request was in flight is newer
      // than anything the daemon told us here.
      if (
        replayedTurnEndSeen &&
        lastTurnEndedAt === null &&
        sessionBusySince === null &&
        typeof data.updatedAt === "string"
      ) {
        const endedAt = Date.parse(data.updatedAt);
        if (Number.isFinite(endedAt)) {
          lastTurnEndedAt = endedAt;
          screen.setSidebarSnapshot({ lastTurnEndedAt });
        }
      }
      if (data.forkSynthesisState === "running") {
        screen.setSynthesisIndicator("synthesizing context…");
        startSynthesisPoll();
      } else if (data.forkSynthesisState === "failed") {
        screen.setSynthesisIndicator("▲ synthesis failed");
        screen.notify("synthesis failed — fork still usable via recall", 8000);
      }
    } catch {
      // Non-fatal: silently skip on any error.
    }
  })();

  // Mid-turn reattach reconcile. History replay incremented pendingTurns
  // for the unmatched prompt_received, but adjustPendingTurns ran before
  // screenRef was set so the busy banner / elapsed timer transition was
  // skipped. Now that the screen is up, force the busy state using the
  // daemon's authoritative recordedAt as sessionBusySince so the elapsed
  // counter shows real turn duration, not time-since-reattach. The live
  // turn_complete will arrive normally and decrement pendingTurns 1 → 0,
  // which clears the banner via the existing transition.
  if (initialTurnStartedAt !== undefined && pendingTurns > 0) {
    sessionBusySince = initialTurnStartedAt;
    screen.setBanner({
      status: "busy",
      elapsedMs: Date.now() - initialTurnStartedAt,
    });
    if (sessionElapsedTimer === null) {
      sessionElapsedTimer = startSessionElapsedTimer();
    }
    // Only anchor a fresh tools block if the replay didn't already leave
    // one live. The busy turn's replayed user-text calls startToolsBlock,
    // so its tool rows are already rendered under the current per-turn
    // key; a second startToolsBlock here would bump to a new key and
    // paint a duplicate empty block below the replayed one. (Harmless
    // before per-turn keys, when both calls shared the constant "tools"
    // key and the second just re-anchored the same block in place.)
    if (toolsBlockStartedAt === null) {
      startToolsBlock(initialTurnStartedAt);
    }
    // Anchor the tools header's elapsed clock to the daemon's authoritative
    // turn start rather than the reattach moment, so the tools "Xs" matches
    // the banner elapsed. Normally redundant now: a replayed prompt_received
    // carries the same value as _meta recordedAt and startToolsBlock already
    // used it. Kept as the backstop for the cases where no prompt_received
    // reaches us — historyPolicy "none"/"pending_only", or a turn we
    // originated ourselves (the daemon excludes the originator from that
    // broadcast).
    toolsBlockStartedAt = initialTurnStartedAt;
    renderToolsBlock();
  } else if (initialTurnStartedAt === undefined && pendingTurns > 0) {
    // Daemon says idle but local replay counted unmatched user-text
    // events. The daemon's turnStartedAt is authoritative — any
    // mismatch is local accounting error (e.g. a malformed historical
    // entry). Snap pendingTurns to 0 so the prompt queue can drain.
    adjustPendingTurns(-pendingTurns);
  }

  // Seed the armed-task clock from the attach response. Armed state is
  // otherwise push-only — applyArmedTasks had exactly one caller, the
  // armed_tasks_updated handler — so a client that boots while a task is
  // already armed showed nothing until the next arm/release, and one that
  // reattached after the session closed kept a clock from the previous
  // incarnation indefinitely. Runs unconditionally: passing null is what
  // clears a stale value, and applyArmedTasks no-ops when nothing moved.
  // The list seeds the same way and for the same reason. `[]` from the
  // daemon is meaningful (nothing is running, clear the panel); absent
  // means the daemon predates the field, so leave the gadget untouched
  // rather than blanking it.
  applyArmedTasks(
    initialArmedSince ?? null,
    initialArmedTaskList === undefined
      ? undefined
      : toSidebarArmedTasks(initialArmedTaskList),
  );

  // Not before the banner is reconciled, or a running session flashes "ready".
  screen.resumeRepaint();

  // Everything from here on is live. Set after the reconcile above, not
  // after the replay drain: that snap-to-zero is still accounting for
  // history, and stamping the idle clock off it would date the session's
  // last turn to the moment we attached.
  attachSettled = true;
  setReportReplaying(false);
  flushToolsBlock();
  markReadIfSeen();
  sendPresence();
  // A pane coming back into view has now been seen. herdr does not forward
  // focus reports to the pane, so its own focus events stand in there.
  const focusGained = (focused: boolean): void => {
    if (focused) {
      lastInputAt = Date.now();
      markReadIfSeen();
    }
    sendPresence();
  };
  const stopInputWatch = screen.onInput(() => {
    const now = Date.now();
    const wasIdle = isReadIdle(now);
    if (!wasIdle && now - lastInputAt < 1000) {
      return;
    }
    lastInputAt = now;
    if (wasIdle) {
      markReadIfSeen();
    }
    refreshPresence(now);
  });
  const stopTerminalFocus = screen.onTerminalFocusChange(focusGained);
  const stopHostFocus = terminalHost()?.onFocusChange?.(focusGained);
  stopWatchingFocus = (): void => {
    stopInputWatch();
    stopTerminalFocus();
    stopHostFocus?.();
  };

  // Tear down volatile in-flight UI state ahead of a reconnect attach.
  // Deliberately leaves the tools block live (toolsBlockStartedAt stays
  // populated) so a replayed or live turn_complete can finalize it with
  // the real stopReason. Previously we eagerly froze the block here with
  // stopReason=null, which made a turn that actually errored on the
  // daemon look like a benign "thought · 0s" — the live turn_complete
  // arriving later was silently dropped because toolsBlockStartedAt had
  // been cleared.
  const resetInFlightUiState = (): void => {
    if (pendingPermission) {
      const resolve = pendingPermission.resolve;
      pendingPermission = null;
      screen.setPermissionPrompt(null);
      resolve({ outcome: { outcome: "cancelled" } });
    }
    elicitations.cancelAll();
    closeAgentText();
    closeThought();
  };

  // Force-finalize an in-flight tools block as recovery-failed. Used when
  // onReconnect can't get an incremental replay (daemon fell back to
  // "full") and we can no longer trust the locally-tracked turn state.
  // Renders the block as red "stopped (reconnect-recovery-failed) · Xs"
  // so the user sees that something went wrong even though we don't have
  // a real stopReason from the daemon.
  const markToolsBlockRecoveryFailed = (): void => {
    if (toolsBlockStartedAt === null) {
      return;
    }
    toolsBlockEndedAt = Date.now();
    toolsBlockStopReason = "reconnect-recovery-failed";
    renderToolsBlock();
    snapshotToolsBlock();
    toolStates.clear();
    exitPlanStates.clear();
    toolCallOrder.length = 0;
    toolsBlockStartedAt = null;
    toolsBlockEndedAt = null;
    toolsBlockStopReason = null;
  };

  // Disconnect signal arrives the moment the underlying WS drops and a
  // reconnect is queued. Flag the banner so the user has feedback while
  // we retry; the prompt queue keeps accepting input and ResilientWsStream
  // buffers outbound sends until the new connection is live.
  onDisconnectHook = (err): void => {
    writeDebugLine({
      src: "reconnect",
      step: "disconnect",
      message: err?.message,
    });
    screen.setBanner({ status: "disconnected", elapsedMs: undefined });
  };

  // Re-attach after a reconnect. Uses stream.request directly (bypassing
  // conn / the connectGate) because we need this handshake to complete
  // BEFORE the resilient stream flushes its outbound queue — otherwise a
  // prompt the user typed while the daemon was down could race the
  // attach. When we have a lastSeenMessageId we ask for
  // historyPolicy:"after_message" so the daemon replays only the events
  // we missed during the outage; if the daemon falls back to "full"
  // (cutoff messageId not in history) we'd duplicate scrollback, so
  // notifications fired during the attach are parked in
  // reconnectReplayBuffer and only flushed when appliedPolicy confirms
  // an incremental replay.
  // `skipInitialize` is set by the cold watch, which reuses this whole
  // reattach path on a socket that never dropped and is therefore already
  // initialized.
  onReconnect = async (opts?: {
    skipInitialize?: boolean;
    beforeReplay?: () => void;
  }): Promise<void> => {
    const skipInitialize = opts?.skipInitialize === true;
    writeDebugLine({
      src: "reconnect",
      step: "begin",
      sessionId: resolvedSessionId,
      skipInitialize,
    });
    // Refresh target.baseUrl / target.wsUrl / target.token from the
    // pidfile + token file on every reconnect for local daemons. The WS
    // layer's resolvers (wsUrl, subprotocols above) already re-read
    // these per attempt for the WS transport itself, but target.baseUrl
    // and target.token were captured once at runSession entry and are
    // used by every HTTP path (listSessions for ^P picker,
    // /v1/sessions/.../compact, /v1/sessions/.../export, fork/kill/info
    // endpoints). If `hydra daemon restart` lands on a different
    // ephemeral loopback port, or the service token got rotated, those
    // HTTP calls all reject against the stale URL/token — making ^P
    // silently do nothing (or 403) while WS-driven UI keeps working.
    // Mutate in place so every downstream reference (closures, helper
    // calls) picks up the fresh values without rewiring.
    if (target.isLocal) {
      try {
        const fresh = await resolveLocalTarget(await loadConfig());
        if (
          fresh.baseUrl !== target.baseUrl ||
          fresh.wsUrl !== target.wsUrl ||
          fresh.token !== target.token
        ) {
          writeDebugLine({
            src: "reconnect",
            step: "target-refresh",
            oldBase: target.baseUrl,
            newBase: fresh.baseUrl,
          });
          target.baseUrl = fresh.baseUrl;
          target.wsUrl = fresh.wsUrl;
          target.display = fresh.display;
          target.token = fresh.token;
        }
      } catch (err) {
        // Best-effort: if the pidfile read fails the stale URL stays in
        // place and downstream HTTP calls will surface the error in their
        // own catch paths. The WS reconnect itself still succeeds.
        writeDebugLine({
          src: "reconnect",
          step: "target-refresh-failed",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
    resetInFlightUiState();
    const initReq: JsonRpcRequest = {
      jsonrpc: "2.0",
      id: `tui-reinit-${nanoid()}`,
      method: "initialize",
      params: {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          ...elicitationCapability,
        },
        clientInfo: { name: "hydra-acp-tui", version: HYDRA_VERSION },
      },
    };
    if (!skipInitialize) {
      writeDebugLine({ src: "reconnect", step: "initialize-send" });
      try {
        await stream.request(initReq);
        writeDebugLine({ src: "reconnect", step: "initialize-ok" });
      } catch (err) {
        writeDebugLine({
          src: "reconnect",
          step: "initialize-fail",
          message: (err as Error).message,
        });
      }
    }
    // Either cursor qualifies. They're normally set together (every
    // recordable frame carries both), but keying only on the messageId
    // would silently drop to historyPolicy:"none" — replaying nothing at
    // all — if we ever held a seq without one.
    const useAfterMessage =
      lastSeenMessageId !== undefined || lastSeenSeq !== undefined;
    const attachReq: JsonRpcRequest = {
      jsonrpc: "2.0",
      id: `tui-reattach-${nanoid()}`,
      method: "session/attach",
      params: {
        sessionId: resolvedSessionId,
        historyPolicy: useAfterMessage ? "after_message" : "none",
        ...(useAfterMessage && lastSeenMessageId !== undefined
          ? { afterMessageId: lastSeenMessageId }
          : {}),
        // Exact cursor when the daemon stamps one; the daemon prefers it
        // over afterMessageId, which can only name a whole message and so
        // cannot express "I stopped part-way through this reply". Both go
        // out (PROTOCOL.md recommends it) so a daemon predating seq still
        // gets a cursor it understands.
        ...(useAfterMessage && lastSeenSeq !== undefined
          ? { afterSeq: lastSeenSeq }
          : {}),
        clientInfo: { name: "hydra-acp-tui", version: HYDRA_VERSION },
        ...(() => {
          const meta: Record<string, unknown> = {};
          if (upstreamSessionId !== undefined) {
            meta.resume = {
              upstreamSessionId,
              agentId: resolvedAgentId,
              cwd: resolvedCwd,
            };
          }
          if (config.tui.toolContent === "references") {
            meta.toolContent = "references";
          }
          return Object.keys(meta).length > 0
            ? { _meta: { [HYDRA_META_KEY]: meta } }
            : {};
        })(),
      },
    };
    // Arm the buffer BEFORE we send attach. The daemon delivers replay via
    // notify() inside its attach handler (daemon/acp-ws.ts:197-199), so
    // notifications start landing before stream.request returns. Without
    // the buffer they'd render as live events, and we couldn't undo them
    // if appliedPolicy came back as "full".
    reconnectReplayBuffer = [];
    let appliedPolicy: string | undefined;
    let attachErr: Error | undefined;
    let fields: ReattachResponseFields | undefined;
    writeDebugLine({
      src: "reconnect",
      step: "attach-send",
      useAfterMessage,
      lastSeenMessageId,
      lastSeenSeq,
    });
    try {
      const resp = await stream.request(attachReq);
      writeDebugLine({
        src: "reconnect",
        step: "attach-resp",
        hasError: Boolean(resp.error),
      });
      if (resp.error) {
        throw new Error(resp.error.message);
      }
      fields = parseReattachResponse(resp.result);
      appliedPolicy = fields.appliedPolicy;
      // Refresh ownClientId from the reattach response. The daemon mints
      // a fresh clientId on every session/attach, including transparent
      // reconnects — without this update the cached id goes stale, the
      // own-prompt FIFO binding at the prompt_queue_added handler stops
      // matching, and typed prompts no longer echo to scrollback. See
      // reconnect-state.ts.
      if (fields.clientId !== undefined) {
        ownClientId = fields.clientId;
      }
    } catch (err) {
      attachErr = err as Error;
      writeDebugLine({
        src: "reconnect",
        step: "attach-fail",
        message: attachErr.message,
      });
    }
    const buffered = reconnectReplayBuffer ?? [];
    reconnectReplayBuffer = null;
    if (attachErr) {
      // Reattach failed entirely — drop any buffered events (we can't
      // trust them in isolation) and surface the failure. Mark any
      // in-flight tools block as recovery-failed so a turn that was
      // running on the daemon doesn't keep counting forever.
      markToolsBlockRecoveryFailed();
      screen.appendLines([
        {
          prefix: "  ",
          body: `reattach failed: ${attachErr.message}`,
          bodyStyle: "tool-status-fail",
        },
      ]);
    } else if (useAfterMessage && appliedPolicy !== "after_message") {
      // Daemon couldn't find our afterMessageId and fell back to a full
      // replay. Discarding the buffer keeps scrollback consistent
      // (no duplicated history); the warning makes the gap visible.
      // Any in-flight tools block is now unknown to us — freeze it
      // loudly rather than leave it counting up against stale state.
      markToolsBlockRecoveryFailed();
      screen.appendLines([
        {
          prefix: "▲ ",
          prefixStyle: "tool-status-fail",
          body: "reconnect couldn't replay events since last seen — scrollback may be incomplete",
          bodyStyle: "tool-status-fail",
        },
      ]);
    } else {
      // Either incremental replay landed cleanly, or we never had a
      // messageId to anchor on (first reconnect of a fresh session) and
      // the daemon returned no replay. Flush whatever showed up.
      if (buffered.length > 0) {
        opts?.beforeReplay?.();
      }
      replayDraining = true;
      try {
        for (const params of buffered) {
          handleSessionUpdate(params);
        }
      } finally {
        replayDraining = false;
      }
    }
    // Our own reattach already brought the session back (session/attach
    // cold-resurrects), so the watch has nothing left to ride. Without
    // this, a daemon restart — which broadcasts session/closed on the way
    // down and arms the watch, then gets a transport reconnect on the way
    // up — leaves the poll running to discover a warm session up to
    // COLD_WATCH_POLL_MS later and announce our own recovery as somebody
    // else's. A failed attach leaves it armed on purpose: nothing else
    // retries, so the poll stays the backstop.
    if (!attachErr) {
      stopColdWatch();
    }
    // Reconcile pendingTurns against the daemon's authoritative state.
    // The daemon's turnStartedAt is the source of truth: if it's defined
    // we're mid-turn (even when local accounting missed the prompt_received
    // — e.g. own-originator path where session/prompt rejected during the
    // disconnect and runPrompt's finally cleared pendingTurns); if it's
    // undefined we're idle (even when local accounting has stale +1s left
    // over from a daemon-restart-dropped turn_complete). Skip when fields
    // is undefined (attach errored) — we have no authoritative signal.
    if (fields) {
      adoptRunningCommands(fields.runningCommands ?? []);
      const reconcile = computeAttachReconcile({
        daemonTurnStartedAt: fields.turnStartedAt,
        pendingTurns,
      });
      if (reconcile.pendingTurnsDelta !== 0) {
        // No origin on purpose: the daemon's turnStartedAt says a turn is
        // running, not who started it, so this adopts a turn without
        // attribution. Reports as unknown rather than inheriting whatever
        // the last turn we did see was.
        adjustPendingTurns(reconcile.pendingTurnsDelta);
      }
      if (reconcile.banner === "busy" && reconcile.busySince !== undefined) {
        sessionBusySince = reconcile.busySince;
        screen.setBanner({
          status: "busy",
          elapsedMs: Date.now() - reconcile.busySince,
        });
        if (sessionElapsedTimer === null) {
          sessionElapsedTimer = startSessionElapsedTimer();
        }
      } else {
        screen.setBanner({ status: "ready", elapsedMs: undefined });
      }
      // Resync the armed-task clock the same way, and for the same reason:
      // the daemon's view is authoritative and ours can only be stale. The
      // session we just reattached to may be a NEW Session object (crash,
      // force-cancel, resurrect) whose armed map starts empty without ever
      // broadcasting that, so a client holding an armedSince from the
      // previous incarnation would show "running" forever. Gated on the
      // count being reported at all: an older daemon omits both fields, and
      // treating that silence as zero would clear a genuinely live badge.
      if (fields.armedTasks !== undefined) {
        applyArmedTasks(
          fields.armedTasks > 0 ? (fields.armedSince ?? null) : null,
          fields.armedTaskList === undefined
            ? undefined
            : toSidebarArmedTasks(fields.armedTaskList),
        );
      }
    } else {
      screen.setBanner({
        status: pendingTurns > 0 ? "busy" : "ready",
        elapsedMs: pendingTurns > 0 ? 0 : undefined,
      });
    }
    writeDebugLine({ src: "reconnect", step: "end" });
  };

  // With ResilientWsStream this only fires once we've exhausted reconnect
  // attempts. The banner reflects intermediate disconnect/reconnect cycles
  // via onDisconnect/onConnect; only here is the connection truly dead.
  conn.onClose((err) => {
    if (err) {
      paint(term, "notice-error", `\nconnection lost: ${err.message}\n`);
    }
    stop(err ? 1 : 0);
  });

  process.on("SIGINT", sigintHandler);

  // Anything wrong with the theme, reported once the transcript exists. Held
  // until here rather than written to stderr at load time, which the alt-screen
  // switch would have wiped.
  if (pendingThemeProblems.length > 0) {
    screen.appendLines(
      pendingThemeProblems.map((problem): FormattedLine => ({
        prefix: "  ",
        body: `theme: ${problem}`,
        bodyStyle: "notice-error",
      })),
    );
    pendingThemeProblems = [];
  }
  // The banner, not the transcript — unlike the problems above. A malformed theme
  // file is a fact about the config that should stay on screen until read; this is
  // advice about a choice, and the same advice the ^O path already delivers
  // through screen.notify. Two routes for one message meant it appeared in two
  // different places depending on how you got there. Longer than the default
  // dwell, since nobody is watching the banner in the first seconds of startup.
  if (pendingThemeNotices.length > 0) {
    screen.notify(pendingThemeNotices.join(" · "), 10_000);
    pendingThemeNotices = [];
  }

  // Composer prompt typed in the picker before the session existed.
  // Fire it once, now that screen.start() and the dispatcher are wired
  // up. Guarded by sessionId === "__new__" so a resume/restart that
  // accidentally inherits opts.initialPrompt is a no-op.
  if (
    (ctx.sessionId === "__new__" || ctx.freshOnRemote === true) &&
    (opts.initialPrompt ||
      (opts.initialAttachments && opts.initialAttachments.length > 0))
  ) {
    enqueuePrompt(opts.initialPrompt ?? "", opts.initialAttachments ?? []);
    // Later switches spread opts, so ^N would send these again.
    delete opts.initialPrompt;
    delete opts.initialAttachments;
  }

  if (
    opts.readonly !== true &&
    pendingTurns === 0 &&
    finishSession !== null &&
    replayNeedsSessionAuth(buffered.map(({ event }) => event))
  ) {
    await signInForSession();
  }

  return await sessionDone;
}

// A prompt typed in the picker is only recorded once its session is up, so a
// failed agent start would lose it. Write it to the global history as soon as
// the picker returns it; runSession's later record dedups against this line.
function saveDraftToGlobalHistory(prompt: string): void {
  appendHistoryLine(paths.globalTuiHistoryFile(), prompt).catch(
    () => undefined,
  );
}

async function resolveSession(
  term: termkit.Terminal,
  config: HydraConfig,
  target: RemoteTarget,
  opts: TuiOptions,
  pickerPrefs: PickerPrefs,
  viewPrefs: ViewPrefs,
): Promise<SessionContext | null> {
  let cwd = opts.cwd ?? process.cwd();
  if (opts.sessionId) {
    const ctx: SessionContext = {
      sessionId: opts.sessionId,
      agentId: opts.agentId ?? "",
      cwd,
    };
    if (opts.resumeHint !== undefined) {
      ctx.resumeHint = opts.resumeHint;
    }
    if (opts.resolved !== undefined) {
      ctx.resolved = opts.resolved;
    }
    if (opts.isFreshFork === true) {
      ctx.isFreshFork = true;
    }
    const foreignOwner = foreignCwdOwner(opts.resolved);
    if (foreignOwner !== undefined) {
      ctx.remote = foreignOwner;
    }
    if (opts.jumpToRecordedAt !== undefined) {
      ctx.jumpToRecordedAt = opts.jumpToRecordedAt;
    }
    return ctx;
  }
  if (opts.forceNew) {
    // --new bypasses the picker, so there's no list to fall back to:
    // both Esc (back) and ^C (cancel) from the agent prompt exit all.
    const agentStep = await ensureAgentForNew(term, target, opts, viewPrefs);
    if (agentStep !== "ok") {
      return null;
    }
    return await newCtxForHost(target, opts, cwd, config);
  }
  if (opts.resume) {
    // If this pane has a sticky per-tty pointer at a session the
    // daemon still knows about, prefer that over the cwd-based
    // "most recent" guess. The pane's own history is a stronger
    // signal than "any session that touched this directory", and
    // the pointer's session may live under a different cwd, so we
    // query the unfiltered session list to find it.
    const sticky = readStickyHydraSession();
    if (sticky) {
      const allSessions = await listSessions(target, { all: true, includeNonInteractive: true });
      const match = allSessions.find((s) => s.sessionId === sticky);
      if (match) {
        return {
          sessionId: match.sessionId,
          agentId: match.agentId ?? "",
          cwd: match.cwd ?? cwd,
          resolved: match,
        };
      }
    }
    const sessions = await listSessions(target, { cwd, all: true });
    const recent = pickMostRecent(sessions, cwd);
    if (!recent) {
      paint(term, "cli-warn", `No sessions found for ${cwd}.\n`);
      return null;
    }
    return {
      sessionId: recent.sessionId,
      agentId: recent.agentId ?? "",
      cwd,
      resolved: recent,
    };
  }
  // Smart default: show every warm session plus up to PICKER_COLD_LIMIT
  // most-recently-touched cold ones so the list stays scannable even with
  // a deep on-disk history. The picker defaults its cursor to
  // "New session" so just pressing Enter creates a fresh one.
  // Outer loop: the action dialog's Esc returns "back" to re-show the
  // picker so the user isn't trapped after pressing Enter on the wrong
  // imported row. Every other picker exit path resolves the function.
  // The composer's configDefaultAgent fallback must be the true global
  // default, not `config` (which already carries whatever
  // `.hydra-acp.json` overlay applied at launch cwd) — otherwise ^O to a
  // directory with no override of its own silently keeps showing the
  // launch directory's agent instead of re-evaluating.
  const globalConfig = await loadGlobalConfig();
  while (true) {
    // Picker manages its own interactive-only filter; ask for everything.
    const sessions = await listSessions(target, { includeNonInteractive: true });
    // Fetch the agent list once so the picker's click-to-switch-agent
    // modal has something to show. Best-effort: if the daemon is
    // unreachable we omit — the click just becomes a no-op.
    let availableAgents: Awaited<ReturnType<typeof listAgents>> = [];
    try {
      availableAgents = await listAgents(target);
    } catch {
      // ignore
    }
    const availableHosts = await listRemoteNames(target);
    const hostInfo = await fetchHostInfo(target, availableHosts);
    // opts.agentId (the attached session's agent) only seeds the initial
    // label. ^O moving the picker to a different directory must resolve
    // strictly from that directory's own config, never from the session
    // we happened to be attached to when the picker opened.
    const resolveComposerForInitialCwd = (
      forCwd: string,
    ): Promise<{ agentId?: string; model?: string; notice?: string }> =>
      composerAgentForCwd({
        cwd: forCwd,
        config: globalConfig,
        prefs: viewPrefs,
        ...(opts.explicitAgentId !== undefined
          ? { explicitAgentId: opts.explicitAgentId }
          : {}),
        ...(opts.agentId !== undefined ? { fallbackAgentId: opts.agentId } : {}),
        availableAgents,
      });
    const resolveComposerForCwd = (
      forCwd: string,
    ): Promise<{ agentId?: string; model?: string; notice?: string }> =>
      composerAgentForCwd({
        cwd: forCwd,
        config: globalConfig,
        prefs: viewPrefs,
        ...(opts.explicitAgentId !== undefined
          ? { explicitAgentId: opts.explicitAgentId }
          : {}),
        availableAgents,
      });
    const { agentId: composerAgentId, model: composerModel } =
      await resolveComposerForInitialCwd(cwd);
    const choice: PickerResult = await pickSession(term, {
      cwd,
      sessions,
      config,
      target,
      prefs: pickerPrefs,
      ...(opts.pickerSelect !== undefined
        ? { currentSessionId: opts.pickerSelect }
        : {}),
      ...(composerAgentId ? { composerAgentId } : {}),
      ...(composerModel ? { composerModel } : {}),
      ...(availableAgents.length > 0 ? { availableAgents } : {}),
      ...(availableHosts.length > 0 ? { availableHosts } : {}),
      ...(availableHosts.length > 0 ? { hostInfo } : {}),
      ...(opts.newHost !== undefined ? { composerHost: opts.newHost } : {}),
      onComposerAgentChange: (agentId, model) => {
        rememberComposerAgent(viewPrefs, agentId, model);
      },
      onCwdChange: resolveComposerForCwd,
      ...(opts.initialPrompt !== undefined
        ? { initialPrompt: opts.initialPrompt }
        : {}),
      ...(opts.initialAttachments && opts.initialAttachments.length > 0
        ? { initialAttachments: opts.initialAttachments }
        : {}),
    });
    if (choice.kind === "abort" || choice.kind === "exit") {
      return null;
    }
    if (choice.kind === "new") {
      // Composer's click-to-switch-agent picker can override the seed
      // that came in on opts.agentId. Take it here so ensureAgentForNew
      // (below) short-circuits, and downstream session/new uses it.
      if (choice.agentId !== undefined) {
        opts.agentId = choice.agentId;
        if (choice.agentExplicit) {
          rememberComposerAgent(viewPrefs, choice.agentId, choice.model);
        }
      }
      if (choice.model !== undefined) {
        opts.model = choice.model;
      }
      if (choice.host !== undefined) {
        opts.newHost = choice.host;
      } else {
        delete opts.newHost;
      }
      if (choice.prompt !== undefined) {
        opts.initialPrompt = choice.prompt;
        saveDraftToGlobalHistory(choice.prompt);
      }
      if (choice.attachments && choice.attachments.length > 0) {
        opts.initialAttachments = choice.attachments;
      }
      if (choice.cwd !== undefined) {
        cwd = choice.cwd;
        opts.cwd = choice.cwd;
      }
      // If no agent is configured, choose one before creating the
      // session. Esc (back) re-shows the picker — opts.initialPrompt is
      // preserved above, so the composer re-opens with the typed text.
      // ^C (cancel) tears down the launch.
      //
      // The picker deferred its terminal cleanup so the launch/install
      // status paints into its still-visible frame. If ensureAgentForNew
      // has to render its own dialog, we can't share the screen with
      // it — finalize the deferred cleanup first (via `beforeUi`) so the
      // agent picker starts on a clean terminal, then drop the handle
      // so runSession falls back to the stdout-redraw sink.
      let installStatus = choice.installStatus;
      const agentStep = await ensureAgentForNew(term, target, opts, viewPrefs, () => {
        if (installStatus) {
          installStatus.finalize();
          installStatus = undefined;
        }
      });
      if (agentStep === "cancel") {
        if (installStatus) {
          installStatus.finalize();
        }
        return null;
      }
      if (agentStep === "back") {
        if (installStatus) {
          installStatus.finalize();
        }
        continue;
      }
      const ctx = await newCtxForHost(target, opts, cwd, config);
      if (installStatus) {
        ctx.installStatus = installStatus;
      }
      return ctx;
    }
    if (choice.kind === "fork") {
      const decided = await runForkFlow(term, target, choice, sessions);
      if (decided.kind === "cancel") {
        return null;
      }
      if (decided.kind === "back") {
        continue;
      }
      return decided.ctx;
    }
    // Propagate the picker's view-only choice (set by `v`) onto opts so
    // the WS attach payload picks it up. The runtime opts is the same
    // object referenced by the attach call later in runSession — without
    // this mutation, first-launch `v` opens non-readonly even though the
    // picker returned readonly:true.
    opts.readonly = choice.readonly === true;
    // Picker may have deferred its cleanup so "Resuming session…" can
    // paint in the composer-adjacent status row. Any branch below that
    // renders an interactive dialog (imported-first-launch, cwd-missing
    // prompt) MUST finalize the handle before it draws — otherwise the
    // sub-dialog collides with the still-visible picker frame. On the
    // straight-through path we propagate the handle into ctx so
    // runSession keeps painting into the picker until the alt-screen
    // switch wipes it.
    let installStatus = choice.installStatus;
    const finalizePicker = (): void => {
      if (installStatus) {
        installStatus.finalize();
        installStatus = undefined;
      }
    };
    // First-launch-on-this-machine for an imported session: route through
    // the fork-vs-view dialog (and on fork-local, a cwd dialog). Cancel
    // tears down the TUI; back returns here to re-show the picker.
    const chosen = sessions.find((s) => s.sessionId === choice.sessionId);
    // See the sibling check further down for why `!chosen.remote` is
    // required here too: a federated entry can carry importedFromMachine
    // from the peer's own history, and remote must win — it's live and
    // stays live on the peer, never a local-import candidate.
    const isImportedFirstLaunch =
      chosen !== undefined &&
      !!chosen.importedFromMachine &&
      !chosen.remote &&
      !chosen.upstreamSessionId &&
      !opts.readonly;
    if (isImportedFirstLaunch) {
      finalizePicker();
      const decided = await runImportedFirstLaunchFlow(term, target, chosen, choice, opts);
      if (decided.kind === "cancel") {
        return null;
      }
      if (decided.kind === "back") {
        continue;
      }
      return decided.ctx;
    }
    // A local session whose recorded cwd no longer exists (e.g. a `cat`
    // session whose /tmp sandbox was cleaned up) can't be resumed: the
    // agent's own session is pinned to that dir (claude-acp fails with
    // `Path "…" does not exist`). Prompt for a replacement cwd, defaulting
    // to the configured defaultCwd, and forward it as a resume hint with
    // an empty upstreamSessionId so the daemon reseeds a fresh agent
    // session there and replays history. Only for local, non-imported,
    // non-readonly picks — remote daemons own a cwd we can't stat here.
    if (
      target.isLocal &&
      chosen &&
      !chosen.importedFromMachine &&
      !chosen.remote &&
      !opts.readonly
    ) {
      const v = await validateLocalCwd(chosen.cwd);
      if (!v.ok) {
        finalizePicker();
        const r = await promptForImportCwd(term, chosen, {
          defaultCwd: expandHome(config.defaultCwd),
          title: "Working directory missing — choose cwd",
          intro: "This session's working directory no longer exists. Pick a new one:",
        });
        if (r.kind === "cancel") {
          return null;
        }
        if (r.kind === "back") {
          continue;
        }
        const agentId = choice.agentId ?? chosen.agentId ?? "";
        const repairedCtx: SessionContext = {
          sessionId: choice.sessionId,
          agentId,
          cwd: r.path,
          resumeHint: {
            agentId,
            cwd: r.path,
            upstreamSessionId: "",
          },
        };
        if (choice.jumpToRecordedAt !== undefined) {
          repairedCtx.jumpToRecordedAt = choice.jumpToRecordedAt;
        }
        return repairedCtx;
      }
    }
    const ctx: SessionContext = {
      sessionId: choice.sessionId,
      agentId: choice.agentId ?? "",
      cwd,
    };
    if (installStatus) {
      ctx.installStatus = installStatus;
    }
    if (chosen !== undefined) {
      ctx.resolved = chosen;
    }
    const chosenForeignOwner = foreignCwdOwner(chosen);
    if (chosenForeignOwner !== undefined) {
      ctx.remote = chosenForeignOwner;
    }
    if (choice.jumpToRecordedAt !== undefined) {
      ctx.jumpToRecordedAt = choice.jumpToRecordedAt;
    }
    return ctx;
  }
}

// Action-then-cwd wizard for imported-first-launch sessions. Returned
// shape is a small sum type so the caller can either commit
// (kind:"ctx"), bail entirely (kind:"cancel"), or re-show the picker
// (kind:"back").
type ImportedFirstLaunchDecision =
  | { kind: "ctx"; ctx: SessionContext }
  | { kind: "cancel" }
  | { kind: "back" };

async function runImportedFirstLaunchFlow(
  term: termkit.Terminal,
  target: RemoteTarget,
  chosen: DiscoveredSession,
  choice: PickerResult & { kind: "attach" },
  opts: TuiOptions,
): Promise<ImportedFirstLaunchDecision> {
  // Inner loop: cwd dialog's Esc returns "back" to re-show the action
  // dialog. Action dialog's Esc bubbles out as "back" so the picker
  // re-shows.
  while (true) {
    const action = await promptForImportAction(term, chosen);
    if (action === "cancel") {
      return { kind: "cancel" };
    }
    if (action === "back") {
      return { kind: "back" };
    }
    if (action === "view") {
      // Mirror the picker's `v` path: flip opts.readonly so the WS
      // attach payload sets readonly:true (daemon takes the viewer
      // path, no agent resurrect). The runtime opts is the same
      // object referenced by the attach call later in runSession.
      opts.readonly = true;
      const agentId = choice.agentId ?? chosen.agentId ?? "";
      const viewCtx: SessionContext = {
        sessionId: choice.sessionId,
        agentId,
        cwd: chosen.cwd,
      };
      // This flow only runs for a dormant import (see isImportedFirstLaunch's
      // gate above), so chosen.cwd is still the exporting machine's raw
      // path — never touched, since import only copies the conversation
      // record, not the project's files. The "view" action skips the
      // fork-cwd prompt entirely, so nothing else will mark it foreign.
      const viewForeignOwner = foreignCwdOwner(chosen);
      if (viewForeignOwner !== undefined) {
        viewCtx.remote = viewForeignOwner;
      }
      if (choice.jumpToRecordedAt !== undefined) {
        viewCtx.jumpToRecordedAt = choice.jumpToRecordedAt;
      }
      return { kind: "ctx", ctx: viewCtx };
    }
    // action === "fork-local"
    const picked = await resolveForkAgent(
      term,
      target,
      choice.agentId ?? chosen.agentId ?? "",
    );
    if (picked.kind === "cancel") {
      return { kind: "cancel" };
    }
    if (picked.kind === "back") {
      continue;
    }
    const cwdResult = await promptForImportCwd(term, chosen);
    if (cwdResult.kind === "cancel") {
      return { kind: "cancel" };
    }
    if (cwdResult.kind === "back") {
      continue;
    }
    const agentId = picked.agentId;
    return {
      kind: "ctx",
      ctx: {
        sessionId: choice.sessionId,
        agentId,
        cwd: cwdResult.path,
        // Empty upstreamSessionId → import-reseed path for a never-launched
        // imported session.
        resumeHint: { agentId, cwd: cwdResult.path, upstreamSessionId: "" },
      },
    };
  }
}

// Forking inherits the source session's agent. If that agent isn't
// available on this host (absent from /v1/agents — the same condition the
// daemon's getAgent rejects at resurrect), prompt for a local replacement
// using the shared agent picker. Best-effort: a fetch failure, empty list,
// or unknown source agent leaves the source agent unchanged so the flow
// proceeds exactly as before.
async function resolveForkAgent(
  term: termkit.Terminal,
  target: RemoteTarget,
  sourceAgentId: string,
): Promise<
  | { kind: "ok"; agentId: string; changed: boolean }
  | { kind: "back" }
  | { kind: "cancel" }
> {
  if (!sourceAgentId) {
    return { kind: "ok", agentId: sourceAgentId, changed: false };
  }
  let agents;
  try {
    agents = await listAgents(target);
  } catch {
    return { kind: "ok", agentId: sourceAgentId, changed: false };
  }
  if (agents.length === 0 || agents.some((a) => a.id === sourceAgentId)) {
    return { kind: "ok", agentId: sourceAgentId, changed: false };
  }
  const result = await promptForAgent(term, agents, sourceAgentId, {
    title: "Agent not available here",
    intro: `Source agent "${sourceAgentId}" isn't installed on this machine — pick a local agent to fork to:`,
  });
  if (result.kind === "cancel") {
    return { kind: "cancel" };
  }
  if (result.kind === "back") {
    return { kind: "back" };
  }
  return { kind: "ok", agentId: result.agentId, changed: true };
}

// Picker's `f` keystroke landed here. If the source was imported from
// another machine and has never been launched locally, ask the user for
// a local cwd (the source's recorded cwd may not exist here) — same
// dialog runImportedFirstLaunchFlow uses for the launch path. Otherwise
// inherit the source's cwd. Then POST /v1/sessions/:id/fork and route
// the caller to attach against the new session id.
async function runForkFlow(
  term: termkit.Terminal,
  target: RemoteTarget,
  choice: PickerResult & { kind: "fork" },
  sessions: DiscoveredSession[],
): Promise<ImportedFirstLaunchDecision> {
  const source = sessions.find((s) => s.sessionId === choice.sourceSessionId);
  const isForeignNeverLaunched =
    !!choice.sourceImportedFromMachine && !choice.sourceUpstreamSessionId;
  let cwd = choice.sourceCwd;

  const picked = await resolveForkAgent(
    term,
    target,
    choice.sourceAgentId ?? source?.agentId ?? "",
  );
  if (picked.kind === "cancel") {
    return { kind: "cancel" };
  }
  if (picked.kind === "back") {
    return { kind: "back" };
  }
  const chosenAgentId = picked.changed ? picked.agentId : undefined;

  if (isForeignNeverLaunched) {
    if (!source) {
      // Source row vanished between picker close and lookup — re-show
      // the picker so the user can pick again.
      return { kind: "back" };
    }
    const cwdResult = await promptForImportCwd(term, source);
    if (cwdResult.kind === "cancel") {
      return { kind: "cancel" };
    }
    if (cwdResult.kind === "back") {
      return { kind: "back" };
    }
    cwd = cwdResult.path;
  }
  const agentId = chosenAgentId ?? choice.sourceAgentId ?? "";
  let result;
  try {
    result = await forkSession(target, choice.sourceSessionId, {
      ...(isForeignNeverLaunched ? { cwd } : {}),
      ...(chosenAgentId ? { agentId: chosenAgentId } : {}),
    });
  } catch (err) {
    paint(term, "notice-error", `\nfork failed: ${(err as Error).message}\n`);
    return { kind: "cancel" };
  }
  return {
    kind: "ctx",
    ctx: {
      sessionId: result.sessionId,
      agentId,
      cwd,
      isFreshFork: true,
      // For foreign-never-launched forks, the daemon stamped the chosen
      // cwd onto meta.json via the POST body, but the very first attach
      // still goes through the import-reseed path (upstreamSessionId=""),
      // and the resume hint is what makes attachManagerHooks persist
      // the local cwd over the bundle's recorded one.
      ...(isForeignNeverLaunched
        ? {
            resumeHint: {
              agentId,
              cwd,
              upstreamSessionId: "",
            },
          }
        : {}),
    },
  };
}

async function fetchHostInfo(
  target: RemoteTarget,
  hosts: string[],
): Promise<Record<string, HostInfo>> {
  const infos = await Promise.all(hosts.map((h) => fetchRemoteInfo(target, h)));
  const out: Record<string, HostInfo> = {};
  hosts.forEach((h, i) => {
    const info = infos[i];
    if (info) {
      out[h] = info;
    }
  });
  return out;
}

// A new session on a federated peer is created up front over REST (the
// ACP session/new path is local-only) and entered as an attach.
async function newCtxForHost(
  target: RemoteTarget,
  opts: TuiOptions,
  cwd: string,
  config: HydraConfig,
): Promise<SessionContext> {
  const local = newCtx(opts, cwd, config);
  if (opts.newHost === undefined) {
    return local;
  }
  const created = await createSessionOnRemote(target, {
    remote: opts.newHost,
    // The picker's cwd is a path on this machine; the peer resolves its own.
    ...(opts.agentId !== undefined ? { agentId: opts.agentId } : {}),
  });
  return {
    ...local,
    sessionId: created.sessionId,
    agentId: created.agentId ?? local.agentId,
    remote: opts.newHost,
    freshOnRemote: true,
  };
}

function newCtx(
  opts: TuiOptions,
  cwd: string,
  config: HydraConfig,
): SessionContext {
  return {
    sessionId: "__new__",
    agentId: opts.agentId ?? config.defaultAgent ?? "",
    cwd,
  };
}

// When a new session is about to spawn an agent and the user has neither
// passed --agent nor configured a default, surface the agent picker.
// Returns "ok" once opts.agentId is set (either it already was, a default
// is configured, or the user just chose one), "back" if the user pressed
// Esc, or "cancel" on ^C/^D. On a successful pick, `s` also persists the
// choice as config.defaultAgent. A fetch failure is non-fatal: we leave
// opts.agentId unset and let the daemon fall back to its schema default.
// Record an agent/model choice made in the picker composer's
// click-to-switch label into the session-wide prefs container, so it seeds
// the next picker open (and the next agent prompt's highlighted row)
// regardless of what the user does with the picker afterwards. Model is
// cleared when the new agent has no configured default, otherwise a stale
// model from the previous agent would keep painting in the label.
function rememberComposerAgent(
  viewPrefs: ViewPrefs,
  agentId: string,
  model: string | undefined,
): void {
  viewPrefs.lastChosenAgent = agentId;
  if (model === undefined) {
    delete viewPrefs.lastChosenModel;
    return;
  }
  viewPrefs.lastChosenModel = model;
}

async function ensureAgentForNew(
  term: termkit.Terminal,
  target: RemoteTarget,
  opts: TuiOptions,
  viewPrefs: ViewPrefs,
  // Fired exactly once, immediately before promptForAgent renders its
  // interactive dialog. Used by the picker "new" path to finalize the
  // deferred picker cleanup (releasing its painted rows) so the agent
  // prompt doesn't collide with the still-visible picker frame.
  beforeUi?: () => void,
): Promise<"ok" | "back" | "cancel"> {
  if (opts.agentId) {
    return "ok";
  }
  if (await hasConfiguredDefaultAgent()) {
    return "ok";
  }
  let agents;
  try {
    agents = await listAgents(target);
  } catch {
    return "ok";
  }
  if (agents.length === 0) {
    return "ok";
  }
  if (beforeUi) {
    beforeUi();
  }
  const config = await loadConfig();
  // Prefer the in-process last pick over config.defaultAgent (which is
  // unset on this path anyway, since hasConfiguredDefaultAgent() gated
  // above) so the second+ prompt in a launch lands on the user's most
  // recent choice instead of the hardcoded fallback.
  const preferred = viewPrefs.lastChosenAgent ?? config.defaultAgent;
  const result = await promptForAgent(term, agents, preferred);
  if (result.kind === "cancel") {
    return "cancel";
  }
  if (result.kind === "back") {
    return "back";
  }
  opts.agentId = result.agentId;
  const chosenAgentEntry = agents.find((a) => a.id === result.agentId);
  rememberComposerAgent(
    viewPrefs,
    result.agentId,
    mergeInheritedAgentValues(config.sessionDefaults, {
      id: result.agentId,
      extendsChain: chosenAgentEntry?.extendsChain,
    })?.value.model,
  );
  if (result.persist) {
    try {
      await setDefaultAgent(result.agentId);
    } catch {
      // Persisting is best-effort — the session still launches with the
      // chosen agent via opts.agentId even if the config write fails.
    }
  }
  return "ok";
}

// Records every session/update the TUI receives, paired with the
// RenderEvent kind we mapped it to (or null when the mapper rejected the
// shape), so a user reporting "thoughts/tools aren't rendering" has a
// ready artifact to share. Backed by the shared tui.log writer.
function debugLogUpdate(update: unknown, event: RenderEvent | null): void {
  writeDebugLine({
    src: "session/update",
    update,
    event: event === null ? null : { kind: event.kind },
  });
}
