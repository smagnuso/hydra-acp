// Screen layer: owns terminal-kit setup, layout, and the live render of
// scrollback + prompt + sessionbar + banner. Receives `KeyEvent`s from the
// user and delegates them to an `InputDispatcher` (held by the app), then
// redraws.

import { FocusTracker } from "./focus-tracker.js";
import { completionWindow } from "./tab-cycle.js";
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join as joinPath, resolve as resolvePath, sep } from "node:path";
import stringWidth from "string-width";
import type { Terminal } from "terminal-kit";
import { RepaintScheduler, RowPainter } from "./screen/painter.js";
import { layoutRow } from "./bar/layout.js";
import type {
  BarAction,
  FieldGroup,
  HitRegion,
  LayoutResult,
} from "./bar/layout.js";
import { SLOT_STYLES, expandBarConfig, resolveSide } from "./bar/slots.js";
import type { SlotName } from "./bar/slots.js";
import { formatUsage, transientGroup } from "./bar/fields.js";
import { DEFAULT_HINT_ITEMS, isRemoteSession } from "./bar/types.js";
import type {
  BarLayoutConfig,
  FieldContext,
  HintItem,
  SessionInfo,
  UsageState,
} from "./bar/types.js";
import type { BarSideConfig, ProcessGadgetEntry } from "../core/config.js";
import {
  DEFAULT_COMPOSER_BOTTOM_LEFT,
  DEFAULT_COMPOSER_BOTTOM_RIGHT,
  DEFAULT_COMPOSER_TOP_LEFT,
  DEFAULT_COMPOSER_TOP_RIGHT,
  DEFAULT_SESSIONBAR_LEFT,
  DEFAULT_SESSIONBAR_RIGHT,
} from "../core/config.js";
import { SidebarRenderer } from "./sidebar/registry.js";
import { createProcessGadget } from "./sidebar/process-gadget.js";
import type { SidebarCarry } from "./sidebar/carry.js";
import { emptySnapshot } from "./sidebar/types.js";
import type { SidebarBorder, SidebarSnapshot } from "./sidebar/types.js";
import wrapAnsi from "wrap-ansi";
import { formatAgentWithModel, formatCost } from "../core/agent-display.js";
import { splitCommandLine } from "../core/command-line.js";
import { resolveSpawnTarget } from "../core/windows-command.js";
import { isPathInside, pathKey, paths, shortenHomePath } from "../core/paths.js";
import { HYDRA_SESSION_PREFIX } from "../core/session.js";
import { formatSize, parseImageDropPaste } from "./attachments.js";
import {
  reportBanner,
  reportPermission,
  reportSessionbar,
  setReportSuspended,
} from "./term-host/report.js";
import { publishReportedCwd, restoreReportedCwd } from "./terminal-user-var.js";
import { fileUrlForPath, formatElapsed, formatWallClock } from "./format.js";
import type { FormattedLine, Style } from "./format.js";

export { formatElapsed, formatWallClock };
import type {
  Attachment,
  InputDispatcher,
  KeyEvent,
  KeyName,
} from "./input.js";
import { KEYNAME_CHORD_TABLE } from "./input.js";
import { ChordMatcher, withUserChords } from "./chord.js";
import {
  columnToOffset,
  columnToOffsetFromSegments,
  displayWidth,
  segmentGraphemes,
} from "./column-mapping.js";
import { type ClipboardTarget, writeClipboard } from "./clipboard.js";
import { prevGraphemeOffset } from "../core/width.js";
import { runForegroundChild } from "./foreground-run.js";
import { type OpenFilePlan, planOpenFile } from "./open-file-plan.js";
import { withSync } from "./sync.js";
import {
  paint,
  resolveHovered,
  resolveStyle,
  SGR_RESET,
  styleCarriesInlineSgr,
} from "./theme/index.js";
import { SCHEME_REPORTS_OFF } from "./theme/sense.js";
import { depthForTerminal } from "./theme/capability.js";

// An SGR sequence, i.e. a CSI ending in "m". Deliberately not any escape:
// OSC 8 hyperlinks are also escapes but never carried a style command, so
// they must not trigger the trailing reset.
const SGR_PATTERN = /\x1b\[[0-9;]*m/;
const SGR_GLOBAL = /\x1b\[[0-9;]*m/g;
import { keyTraceEnabled, writeDebugLine } from "./debug-log.js";
import { OscKeyLeakFilter } from "./osc-key-leak.js";
import { InputRecorder, printable } from "./input-recorder.js";

// Anything shaped like part of a palette reply that is still in the input after
// filtering: a colour spec, or the `4;N;` head of one.
const SUSPECT_REPLY =
  /rgb:[0-9a-fA-F]{1,4}\/[0-9a-fA-F]{1,4}|(?:^|[^0-9])(?:4;\d{1,3}|1[01]);(?:rgb:|#[0-9a-fA-F]{6})/;
import type { ChromeActionTarget } from "./chrome-action.js";
import {
  ALT_SCREEN_LEAVE,
  AUTOWRAP_OFF,
  AUTOWRAP_ON,
  BRACKETED_PASTE_OFF,
  BRACKETED_PASTE_ON,
  DECCKM_OFF,
  DECPAM_OFF,
  FOCUS_IN,
  FOCUS_OUT,
  FOCUS_TRACK_OFF,
  FOCUS_TRACK_ON,
  FORMAT_OTHER_KEYS_OFF,
  FORMAT_OTHER_KEYS_ON,
  KITTY_KBD_POP,
  KITTY_KBD_PUSH,
  MODIFY_OTHER_KEYS_OFF,
  MODIFY_OTHER_KEYS_ON,
  MOUSE_ANY_MOTION_OFF,
  MOUSE_BUTTON_OFF,
  MOUSE_SGR_OFF,
  MOUSE_URXVT_OFF,
  MOUSE_X10_OFF,
  PASTE_END,
  PASTE_START,
  POINTER_SHAPE_DEFAULT,
  POINTER_SHAPE_POINTER,
  SELECTIVE_MOUSE_OFF,
  SELECTIVE_MOUSE_PROBE,
  SELECTIVE_MOUSE_WHEEL_ONLY,
  SHOW_CURSOR,
  writeControl,
} from "./ansi.js";

// Maximum gap, in milliseconds, between two left-button presses on the
// same cell that still counts as a double-click for word-snap selection.
const DOUBLE_CLICK_MAX_MS = 500;
// Same-cell tolerance for double-click: presses within this many cells
// (Chebyshev distance) of the prior release still qualify. A strict 0
// would defeat the gesture on terminals that wobble by a single column.
const DOUBLE_CLICK_MAX_DIST = 1;
// Grace period between the pointer leaving the composer's bottom rule and
// the revealed help hints collapsing again. Long enough to cross the row
// on the way somewhere else without the hints flickering.
const HINT_HOVER_HIDE_MS = 700;
// ASCII-word-character regex for double-click word snap. We deliberately
// restrict to ASCII for this version (per spec), Unicode word boundary
// expansion would require ICU or per-codepoint category tables. Hyphen
// and colon are included so hyphenated / colon-joined identifiers
// ("foo-bar", "state-of-the-art", "std::vector", "namespace:thing")
// snap as a single word, matching what most terminals and editors do.
const ASCII_WORD_RE = /[A-Za-z0-9_:\-]/;
// Trailing / leading connector punctuation that we allow *inside* a word
// but strip from the boundaries. A double-click on "note:" should still
// select "note", and "foo-" at end of a sentence shouldn't grab the dash.
const WORD_EDGE_TRIM_RE = /[:\-]/;
// Path-token characters scanned for the double-click "open file" gesture.
// Wider than ASCII_WORD_RE: includes the filesystem separators, dots,
// hyphens, tildes, and pluses that appear in real paths. The optional
// `:<linenumber>` suffix is matched separately after the token boundary.
const PATH_TOKEN_RE = /[A-Za-z0-9_./\-~+@]/;
// Windows paths also use a backslash, which is a legal filename character
// on POSIX and so only counts there as a separator.
const WIN_PATH_TOKEN_RE = /[A-Za-z0-9_./\\\-~+@]/;

// True when s[i] is the colon of a drive-letter prefix ("C:\" or "C:/"): a
// lone letter, then ":", then a separator, with the letter not tacked onto a
// longer word. The colon is not a path character, so without this a scan
// stops there and drops the drive. Windows only; a colon is legal in a POSIX
// filename and the scan must not eat one there.
export function isDriveColonAt(s: string, i: number): boolean {
  if (process.platform !== "win32" || s[i] !== ":") {
    return false;
  }
  if (!/[A-Za-z]/.test(s[i - 1] ?? "")) {
    return false;
  }
  if (s[i + 1] !== "\\" && s[i + 1] !== "/") {
    return false;
  }
  const before = s[i - 2];
  return before === undefined || !WIN_PATH_TOKEN_RE.test(before);
}
// Wider still: characters permitted anywhere in a URI (RFC 3986 unreserved
// + reserved + percent-encoding + common query/fragment punctuation).
// Used by the double-click URL-snap gesture to grab a whole bare URL.
// Deliberately excludes whitespace and matched-pair delimiters (`<>` `""`
// `` `` ``) that reliably bracket URLs in prose without being part of them.
const URL_CHAR_RE = /[A-Za-z0-9._~:/?#\[\]@!$&'()*+,;=%\-]/;
// Trailing punctuation to strip from a URL run — sentence terminators and
// common bracket/quote closers that snuck into the greedy run because
// URL_CHAR_RE includes them for the path/query interior.
const URL_TRAILING_PUNCT_RE = /[.,;:!?)\]}'"]/;
// Matches hydra://sessions/<id> URLs (with optional host:port prefix and
// #turn-<n> fragment). Used by the click handler to switch sessions.
const HYDRA_SESSION_URL_RE =
  /^hydra:\/\/(?:[^/\s]+\/)?sessions\/([A-Za-z0-9_-]+)(?:#turn-(\d+))?$/;
// Shape gate for the bare-token session double-click gesture. Session
// ids on disk match /^[A-Za-z0-9_-]+$/ (see core/session-store), but
// short/leading-punctuation tokens are common non-session words in
// scrollback ("foo", "-v"); the leading-alnum + length-8 gate keeps the
// statSync probe from firing on every double-clicked word.
const SESSION_ID_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,}$/;

export interface ScreenOptions {
  // Script slot output to show until each command has run again.
  scriptOutputs?: ReadonlyMap<string, string>;
  term: Terminal;
  dispatcher: InputDispatcher;
  onKey: (events: KeyEvent[]) => void;
  // tui.hotkeys keys, so chords among them are recognized.
  hotkeys?: string[];
  // Invoked with the keyed-block key under a left-click, when full mouse
  // capture is on and the click lands on a row owned by an upserted block
  // (e.g. "tools:3", "plan", "editdiff:<id>"). Lets the app toggle a
  // single block's expand/collapse. `rowOffset` is the 0-based index of
  // the clicked terminal row within that block (0 = top line of the
  // block). Clicks on unkeyed rows are ignored.
  // `subKey` is the row's hoverSubKey when it has one (tool rows carry
  // their toolCallId). Prefer it over rowOffset: rowOffset counts WRAPPED
  // rows, so it desyncs from a block's logical row map as soon as any row
  // wraps.
  onBlockClick?: (key: string, rowOffset: number, subKey: string | null) => void;
  // Fired when a sidebar gadget is folded or unfolded from a title click.
  // `collapsed` is the NEW state. Lets the caller stop/start that gadget's
  // polling immediately rather than leaving an unfolded gadget showing
  // stale data until its next scheduled tick.
  onSidebarCollapseChange?: (gadget: string, collapsed: boolean) => void;
  // Invoked on a double-click that lands on a row owned by a keyed
  // block, BEFORE the screen's own open-file scan of the row text.
  // Lets the app override the gesture with authoritative knowledge of
  // what the block is showing (e.g. a tool call's recorded file path,
  // an edit-diff block's target). Return true to claim the gesture —
  // the screen then skips its own path-token scan and the word-snap
  // copy fallback. Return false to fall through to the default
  // double-click handling. Coordinates match onBlockClick.
   // Invoked when the double-click gesture resolves to a hydra session id
   // — either because the click landed inside a hydra://sessions/<id>
   // link span, or because the bare token under the cursor matched the
   // session id shape AND a session record for it exists on disk. The
   // app switches to that session. Return true to claim the gesture
   // (skip word-snap copy); return false/undefined to fall through.
   onHydraLinkClick?: (sessionId: string) => boolean;
  // Invoked for every mouse button-press, drag-motion, and button-release
  // event while mouse capture is on. Wheel events are NOT routed here —
  // they continue to drive scrollback internally. Coordinates are 1-based
  // (terminal-kit native: top-left is x=1, y=1) and refer to the
  // physical terminal cell under the pointer. The caller maps that
  // cell back to scrollback content via the screen's row→line mapping
  // (see keyAtRow / mouseCellToScrollback).
  //
  // Press/release for buttons other than the left button are still
  // reported (kind "press" / "release" with button !== "left") so a
  // future right-click menu can hook in without further plumbing.
  // When mouse capture is off (selective wheel-only mode or no mouse),
  // this callback is never invoked.
  onMouse?: (ev: MouseEvent) => void;
  // Invoked when the pointer moves over a keyed block. Returning a non-null
  // Set of block keys widens the hover-highlight to every row whose
  // blockKey is in that Set (instead of just the row's own block). Used to
  // light up a whole thought run together — clicking any member expands
  // them all, so hover should preview that grouping. Return null/undefined
  // to use the default per-block scope.
  onHoverRun?: (key: string) => Set<string> | null | undefined;
  // Invoked once with a keyed-block key the first time any of its rows are
  // painted in the visible window, for blocks registered via
  // notifyWhenVisible(). Used to lazily load deferred content (e.g. fetch a
  // diff body only when it scrolls into view).
  onBlockVisible?: (key: string) => void;
  // Minimum ms between full-screen repaints driven by content events.
  // 0 disables throttling. User-action repaints (scroll, modal, resize,
  // /clear, ^L) bypass this regardless. Default 1000 (1 Hz).
  repaintThrottleMs?: number;
  // Cap on logical lines retained in scrollback. Oldest are dropped on
  // overflow. Default 10_000.
  maxScrollbackLines?: number;
  // When true, grabInput captures mouse events so the wheel can drive
  // scrollback. When false (default), the wheel does nothing but text
  // selection works with plain click-drag (no shift required).
  mouse?: boolean;
  // Whether the in-app text-selection feature is enabled. Independent
  // of `mouse` so users with conflicting muscle memory can opt out
  // even when mouse capture is on. When undefined, defaults to the
  // resolved value of `mouse` (selection follows capture). Downstream
  // interaction code reads this via isInAppSelectionEnabled().
  inAppSelection?: boolean;
  // Which selection buffer(s) an in-app copy targets ("primary" |
  // "clipboard" | "both"). Defaults to "both". Passed straight to
  // writeClipboard when a selection is finalized.
  selectionClipboard?: ClipboardTarget;
  // Optional command (string or pre-split argv, with %f / %n
  // placeholders) spawned when a double-click lands on a token that
  // names an existing file. See HydraConfig.tui.openFileCommand.
  // Undefined disables the gesture so the normal word-snap copy path
  // runs unchanged.
  openFileCommand?: string | readonly string[];
  // Where openFileCommand came from. "env" means it fell back to $VISUAL /
  // $EDITOR, whose contract is "block and own the terminal" (crontab -e,
  // git commit and visudo all depend on that), so those run in the
  // foreground. "config" means an explicit tui.openFileCommand, which
  // stays a detached background spawn. Defaults to "config" — the
  // conservative direction, since it's what every caller did before.
  openFileSource?: "config" | "env";
  // Overrides the openFileSource default in either direction. See
  // HydraConfig.tui.openFileInTerminal.
  openFileInTerminal?: boolean;
  // Test seam for the foreground path. Defaults to runForegroundChild.
  runForeground?: typeof runForegroundChild;
  // When true (default), emit OSC 9;4 progress-bar codes so the host
  // terminal can render an indeterminate busy indicator while a turn is
  // running (taskbar pulse on Windows Terminal, dock badge on Konsole,
  // etc.). When false, no progress sequences are written.
  progressIndicator?: boolean;
  // When true (default), the turn keys ease the viewport to their
  // destination over a few frames instead of jumping. Set false for a
  // hard cut — on a slow link the frames cost more than the continuity
  // buys, and tests want the offset settled synchronously.
  turnSlide?: boolean;
  // View-only mode. When true: the composer pane is suppressed (all
  // prompt rows return to scrollback), the OSC window title carries
  // " [VIEW ONLY]", and a "read-only" badge appears in the banner.
  // No keystroke can produce a prompt because the app's onKey gates
  // dispatcher.feed; the screen-side suppression is what removes the
  // visual affordance and frees the vertical real-estate.
  readonly?: boolean;
  // Invoked when the user presses Ctrl+Z (raw 0x1a byte) while not in a
  // bracketed paste. The Screen does not handle suspend itself — the
  // host (app.ts) is responsible for calling screen.stop(), raising
  // SIGTSTP, and screen.start()'ing on SIGCONT. Optional: when unset,
  // ^Z is silently dropped (it would otherwise be passed through as
  // a Ctrl+Z keystroke, which no current binding consumes).
  onSuspend?: () => void;
  // Fired when the content width changes (terminal resize, sidebar
  // toggle). Formatters bake screen.width() into their FormattedLines —
  // markdown tables, unified diffs, the btw overlay — so a width change
  // needs those blocks re-rendered, not merely re-wrapped. The handler
  // runs before the ensuing repaint.
  onLayoutChange?: () => void;
  // Fired when a click on a chrome-bar field resolves to an application
  // effect ("toggle-mode", "switch-session", "show-help", "detach").
  // The self-contained actions ("copy", "open") never reach here —
  // Screen owns the clipboard and tui.openFileCommand already.
  //
  // Routed through the app rather than handled locally so the dispatch
  // goes through the same readonly gate as the equivalent hotkey.
  onBarAction?: (action: BarAction, value: string) => void;
  // Fired when a click (or a wheel notch) inside the open form modal
  // resolves to a target. The app owns the form's state, so the screen
  // reports the gesture rather than acting on it, and the app funnels it
  // into the same handler the equivalent keypress uses.
  onFormClick?: (target: FormClickTarget) => void;
  // Fired when a click or hover resolves inside the permission modal. Same
  // split as onFormClick: the app owns the pending decision, so the screen
  // reports the gesture and the app applies it through the very path the
  // equivalent keypress uses.
  onPermissionClick?: (target: PermissionClickTarget) => void;
  // Same contract for the attach-time compaction prompt.
  onCompactionClick?: (target: CompactionClickTarget) => void;
  // Fired when the help cheatsheet is clicked. It dismisses on any key,
  // so a click on it is the same gesture by another input device.
  onHelpClick?: () => void;
}

interface BannerState {
  status: string;
  currentMode: string | undefined;
  hint: readonly HintItem[];
  // Set once the session has sent enough prompts for the hints to have
  // done their onboarding job; see tui.composer.hintTurns.
  hintsExhausted?: boolean;
  queued: number;
  // Elapsed time the current turn has been running, in milliseconds.
  // Surfaced as "running · 1m 30s" in the banner so the user has
  // continuous feedback that the agent is alive even when it falls
  // silent mid-thought.
  elapsedMs?: number;
  // True when the turn is busy but no session/update has arrived for
  // longer than the stall threshold (see STALL_THRESHOLD_MS in app.ts).
  // When set alongside status="busy", the dot+label paints red and the
  // word "stalled" replaces "busy" so a hung upstream is visible at a
  // glance rather than hiding behind a quietly-ticking elapsed clock.
  stalled?: boolean;
  // Epoch ms the oldest still-armed background task was armed. A modifier
  // on status="ready", not a status: the session is idle and will take a
  // prompt, but a job it started is still running and can restart it.
  // Renders as "Waiting Xs". See PROTOCOL.md "Agent-initiated turns".
  armedSince?: number;
}

// Re-exported from ./bar/types.js, where they live so the bar field
// registry can read them without importing screen.ts (which imports the
// registry). SessionInfo is the old SessionbarState: it feeds all three
// chrome rows, not just the sessionbar, and "sessionbar" now names a
// config slot.
export type { SessionInfo, UsageState } from "./bar/types.js";

export interface PermissionPromptSpec {
  title: string;
  // Single-line summary of what's being accessed (path / command / url).
  // Empty when the agent gave nothing beyond the title.
  detail?: string;
  options: Array<{ label: string }>;
  selectedIndex: number;
}

// One row of a form modal. See modal-form.ts for the state machine that
// drives these and for what each kind means to the user.
//
//   select  ` › 1. Label          value`   (^O, ^Q)
//   choice  ` › 1. • Label         note`   (a chooser; • marks the live one)
//   text    ` › label: field`              (the title rename)
export type FormRowSpec =
  | { kind: "select"; label: string; value: string }
  | { kind: "choice"; label: string; note?: string; current?: boolean }
  | { kind: "text"; label: string; text: string; cursor: number };

// What clicking a hint word does. Deliberately the same vocabulary the key
// reducer reports, so a click and the equivalent keypress run one code path.
export type FormHintAction =
  | "commit"
  | "close"
  | "cancel"
  | "save"
  | "dismiss";

// One segment of the hint footer. Segments without an action are legends
// for keys that have no click equivalent ("↑/↓ row"); the ones with an
// action are click targets, like the composer rule's help chunks.
export interface FormHintSpec {
  label: string;
  action?: FormHintAction;
}

// A resolved click inside the form modal, handed to ScreenOptions.onFormClick.
//
//   row    the user clicked (or wheeled onto) row `row`. `select: true` means
//          "move the cursor here, don't act", which is what the wheel does.
//          `caretOffset` is set when the click landed inside a text row's
//          field, and is an index into that row's full text.
//   hint   the user clicked a hint word.
export type FormClickTarget =
  | { kind: "row"; row: number; caretOffset?: number; select?: boolean }
  | { kind: "hint"; action: FormHintAction };

// A resolved click inside the permission modal.
//
//   option  the option row clicked (or hovered, with `select`). Without
//           `select` this SUBMITS that option.
//   hint    a hint word: submit the selection, or cancel.
export type PermissionClickTarget =
  | { kind: "option"; index: number; select?: boolean }
  | { kind: "hint"; action: "commit" | "cancel" };

// A resolved click inside the compaction modal. Same vocabulary as the
// permission modal's — the two share a layout and a decision shape.
export type CompactionClickTarget =
  | { kind: "option"; index: number; select?: boolean }
  | { kind: "hint"; action: "commit" | "cancel" };

// Per-row click geometry recorded at paint time.
interface FormRowHitInfo {
  row: number;
  // Text rows only: where the editable field starts on screen, the visible
  // slice, and the index into the full text that slice begins at (the field
  // scrolls under a long value, so screen column alone can't locate a caret).
  field?: { startCol: number; slice: string; sliceStart: number };
}

// Modal that takes over the prompt area with a titled list of rows and a
// hint footer: ^O session options, the ^Q questions list, the title field,
// the model / mode / agent choosers. The app owns all editing state and
// re-pushes a spec whenever anything changes; the screen only paints.
// Dismissed by passing null to setFormPrompt.
export interface FormPromptSpec {
  title: string;
  rows: FormRowSpec[];
  selectedIndex: number;
  // Bottom-line hint under the rows, rendered " · "-joined. When omitted,
  // the renderer uses the legacy ^O wording, the modal this widget was
  // originally built for.
  hints?: FormHintSpec[];
  // Total rows the modal may occupy, title and hint included. Longer lists
  // scroll inside the window rather than being cut off. Defaults to
  // DEFAULT_FORM_ROWS.
  maxRows?: number;
}

// Tiny modal used by the TUI to confirm a destructive exit (e.g. "agent
// is still working — interrupt before quitting?"). Two-line layout:
// the question, then a one-line hint listing the accepted keys.
export interface ConfirmPromptSpec {
  question: string;
  hint: string;
}

// Modal shown once per attach when the daemon's shouldCompact says
// yes AND this attach is what woke the session. Same arrow/enter +
// hotkey UX as the permission prompt so muscle memory transfers.
// Dismissed by Enter on the selected option, y/n quick-pick, or Esc.
export interface CompactionPromptSpec {
  // E.g. "This session is using 513.5k of its 1.0M token context window."
  message: string;
  options: Array<{ label: string; key: "y" | "n" }>;
  selectedIndex: number;
}

// Modal that displays a hotkey cheatsheet. `entries` is an ordered list
// of [keys, description] pairs (or null for a visual separator) and is
// rendered as a left-padded two-column block above the prompt area.
// The caller dismisses by passing null to setHelpPrompt.
export interface HelpPromptSpec {
  title: string;
  entries: ReadonlyArray<readonly [string, string] | null>;
  hint: string;
}

// Mouse event surfaced to the app via ScreenOptions.onMouse. Coordinates
// are 1-based (top-left cell is x=1, y=1) and refer to the physical
// terminal cell under the pointer. `kind` is normalized:
//   - "press"   button just went down
//   - "move"    pointer moved to a new cell. Fires for both
//               drag-motion (button held) and plain hover (no button)
//               — we grab in ?1003 any-motion mode so the screen can
//               drive OS pointer-shape on hover.
//   - "release" button just came up
// `button` is the button involved ("left" | "middle" | "right" | "other").
// For "move" events, `button` reflects the button being held during the
// drag as reported by the terminal. `name` is the raw terminal-kit
// event name in case the caller wants to disambiguate further.
export interface MouseEvent {
  kind: "press" | "move" | "release";
  button: "left" | "middle" | "right" | "other";
  // 1-based terminal cell (top-left is {x:1, y:1}).
  x: number;
  y: number;
  // Raw terminal-kit event name, e.g. "MOUSE_LEFT_BUTTON_PRESSED",
  // "MOUSE_DRAG", "MOUSE_LEFT_BUTTON_RELEASED".
  name: string;
}

export interface CompletionItem {
  name: string;
  description?: string;
  // The active candidate while Tab-cycling; drawn with the menu marker.
  selected?: boolean;
}

const SESSIONBAR_ROWS = 1;
// Banner row was its own line above the sessionbar; its contents
// (status, queued/scroll indicators, hint chunks, transient
// search/compaction toast) have all folded into the prompt-above
// separator. Kept as a named 0 so all the bottom-chrome math expressions
// still read coherently without an arithmetic rewrite.
const BANNER_ROWS = 0;
const SEPARATOR_ROWS = 1;
// One-row separator below the prompt and above the sessionbar. Holds the
// hint chunks (DEFAULT_HINT_ITEMS, until they retire) and the transient
// right-slot (search / compaction / synthesis toast). The top separator
// (above the prompt) carries status + sid + usage instead. Named
// BANNER_SEPARATOR_ROWS for backward compatibility with all the bottom-
// chrome row math expressions that already account for it.
const BANNER_SEPARATOR_ROWS = 1;
export const MAX_PROMPT_ROWS = 8;
// Sidebar column sizing. The gutter is the single blank column between
// the transcript and the sidebar body; it doubles as the region boundary
// the left pass pads to. Below MIN_SIDEBAR_HOST_WIDTH the sidebar
// suppresses itself rather than squeezing the transcript.
const SIDEBAR_MIN_WIDTH = 20;
const SIDEBAR_MAX_WIDTH = 36;
const SIDEBAR_GUTTER = 2;
// The rightmost terminal column the sidebar deliberately never writes.
// See sidebarReserved() for why.
const SIDEBAR_RIGHT_RESERVE = 1;
const MIN_SIDEBAR_HOST_WIDTH = 80;
// Columns of transcript the sidebar will never take, however wide it is
// configured to be. A column that covers everything is indistinguishable
// from a broken screen.
const MIN_VISIBLE_TRANSCRIPT = 12;
const MAX_QUEUED_ROWS = 5;
const MAX_PERMISSION_ROWS = 12;
// Rows a form modal takes when its spec doesn't say: title + 10 rows +
// hint, which is what the ^O modal has always occupied. Lists longer than
// the window scroll inside it.
const DEFAULT_FORM_ROWS = 12;
// A permission grant can't be taken back, and the modal appears unbidden
// mid-turn, so clicks landing within this long of it opening are treated as
// in-flight-toward-something-else rather than a decision.
const PERMISSION_CLICK_ARM_MS = 350;

// Hint footer for the permission modal, in the shared segment form so the
// clickable words are typed rather than sniffed out of prose.
const PERMISSION_HINTS: readonly FormHintSpec[] = [
  { label: "↑/↓ choose" },
  { label: "Enter submit", action: "commit" },
  { label: "Esc cancel", action: "cancel" },
  { label: "1-9 quick-pick" },
];

// Same, for the compaction modal.
const COMPACTION_HINTS: readonly FormHintSpec[] = [
  { label: "↑/↓ choose" },
  { label: "Enter submit", action: "commit" },
  { label: "Esc cancel", action: "cancel" },
  { label: "y/n quick-pick" },
];

// Never window a form down to a single row: below this the modal can't
// show enough context to navigate.
const MIN_FORM_WINDOW = 3;
const MAX_HELP_ROWS = 30;
const MAX_COMPLETION_ROWS = 6;
const MAX_CHIP_ROWS = 4;
const CONFIRM_PROMPT_ROWS = 2;
// message line + options line + hint line
// Compaction prompt is dynamic — see compactionRows() — but at least
// 5 (title + question + 2 options + hint). Kept here only for tests
// that need a baseline guard.
const COMPACTION_PROMPT_MIN_ROWS = 5;
void COMPACTION_PROMPT_MIN_ROWS;
// Default minimum interval between content-driven repaints (agent text
// chunks, tool/plan upserts, elapsed ticks). Without this we full-redraw
// 10–50× per second during streaming, which is wasteful and made flicker
// more visible. User-action repaints (scrolling, modal open/close, /clear)
// bypass the throttle. Override via `tui.repaintThrottleMs` in config.
const DEFAULT_CONTENT_REPAINT_THROTTLE_MS = 1000;
// Default cap on logical lines retained in scrollback. Override via
// `tui.maxScrollbackLines` in config.
const DEFAULT_MAX_SCROLLBACK_LINES = 10_000;

// Turn-jump slide. ~30ms frames each covering 45% of the distance left
// puts a one-page hop at roughly 5 frames / 150ms: fast enough not to
// feel like waiting, slow enough for the eye to lock onto the motion.
// Hops of SLIDE_MIN_ROWS or fewer skip the animation — below that the
// destination is already in view and the frames would only add latency.
const SLIDE_FRAME_MS = 30;
const SLIDE_EASE = 0.45;
const SLIDE_MIN_ROWS = 2;

// Recognise a chunk that is just a bare URL (optionally with a trailing
// newline). Some terminals deliver link drag-drops as raw keystrokes
// rather than bracketed paste; without this, each char would be typed
// and a trailing \n would submit the prompt before the URL was visible.
const BARE_URL_RE = /^(https?|ftp):\/\/\S+$/;
function matchBareUrl(text: string): string | null {
  const stripped = text.replace(/\r\n?$|\n$/, "");
  return BARE_URL_RE.test(stripped) ? stripped : null;
}

// Map a terminal-kit mouse-event name to its MouseEvent.button label.
// Drag/release-without-button (MOUSE_BUTTON_RELEASED, MOUSE_DRAG) default
// to "left" because that's overwhelmingly the held button — terminals
// report drag with the original button encoded in the SGR byte but
// terminal-kit collapses unknown buttons; refining this would require
// parsing the raw sequence ourselves.
// Terminal-kit decodes the SGR modifier byte and exposes shift / alt /
// ctrl as booleans on the mouse event's data payload. Safely read one
// of them without narrowing the whole `data: unknown` handleMouse
// receives — returns false when the flag or the payload is missing.
function mouseModifier(
  data: unknown,
  key: "shift" | "alt" | "ctrl",
): boolean {
  if (!data || typeof data !== "object") {
    return false;
  }
  const v = (data as Record<string, unknown>)[key];
  return v === true;
}

function mouseButtonFromEventName(name: string): MouseEvent["button"] {
  if (name.includes("LEFT")) {
    return "left";
  }
  if (name.includes("RIGHT")) {
    return "right";
  }
  if (name.includes("MIDDLE")) {
    return "middle";
  }
  if (name === "MOUSE_DRAG" || name === "MOUSE_BUTTON_RELEASED") {
    return "left";
  }
  return "other";
}

export class Screen {
  private term: Terminal;
  private dispatcher: InputDispatcher;
  private onKey: (events: KeyEvent[]) => void;
  private onSidebarCollapseChange?: (gadget: string, collapsed: boolean) => void;
  private onBlockClick:
    | ((key: string, rowOffset: number, subKey: string | null) => void)
    | undefined;
  private onHydraLinkClick:
    | ((sessionId: string) => boolean)
    | undefined;
  private onMouse: ((ev: MouseEvent) => void) | undefined;
  private onHoverRun:
    | ((key: string) => Set<string> | null | undefined)
    | undefined;
  private onBlockVisible: ((key: string) => void) | undefined;
  private onSuspend: (() => void) | undefined;
  private onLayoutChange: (() => void) | undefined;
  // Keyed blocks awaiting a one-shot "became visible" notification.
  private pendingVisibleKeys = new Set<string>();
  private lines: FormattedLine[] = [];
  // Tracks contiguous blocks of lines that callers may want to mutate in
  // place (e.g. tool-call rows that update from "pending" to "completed",
  // or the agent's plan as entries get checked off). Each block is keyed
  // by an opaque caller-chosen string and remembers its start index and
  // current line count so subsequent upserts splice in-place — adjusting
  // the starts of any later keyed blocks if the size changes.
  private keyedBlocks = new Map<string, { start: number; count: number }>();
  // When set, the named block is kept at the bottom of scrollback: any
  // subsequent append/upsert that lands new content after it triggers a
  // float that slides the sticky block back to the end. Used so the
  // agent's plan stays anchored at the bottom of the current turn even
  // as tool calls / agent text accumulate below it. Surviving past
  // `clearKey(stickyBottomKey)` is a no-op since the block is gone.
  private stickyBottomKey: string | null = null;
  private streamingActive = false;
  // When true, lines with bodyStyle="thought" are skipped at draw time
  // (they remain in `this.lines` so toggling back on reveals them again).
  // Set via setHideThoughts; the app drives this from the ^T hotkey and
  // the tui.showThoughts config.
  private hideThoughts = false;
  private lastPromptRows = 0;
  private queuedTexts: string[] = [];
  private lastQueueEditingIndex = -1;
  // Attachments on the current draft, pushed by the app whenever the
  // dispatcher mutates. The chip zone (drawAttachmentChipZone) renders
  // one text row per attachment, capped at MAX_CHIP_ROWS in the visible
  // zone; additional chips collapse into an overflow row.
  private attachments: Attachment[] = [];
  private repaintPaused = 0;
  private repaintPending = false;
  private contentRepaintThrottleMs: number;
  private readonly painter: RowPainter;
  private readonly scheduler: RepaintScheduler;
  private maxScrollbackLines: number;
  // Set between beginPrepend and endPrepend: the real scrollback, parked
  // while the renderer appends older history into an empty staging buffer.
  private prependStash: {
    lines: FormattedLine[];
    keyedBlocks: Map<string, { start: number; count: number }>;
    stickyBottomKey: string | null;
    streamingActive: boolean;
    scrollOffset: number;
  } | null = null;
  // Called when the user pushes up against the top of scrollback, so the
  // app can page in older history.
  private onScrollPastTop: (() => void) | null = null;
  // Rows the input that last pushed past the top asked to move. Applied
  // once the older history it triggered lands, so a wheel tick still moves
  // three rows rather than a page.
  private pastTopRows = 0;
  // Wrap memoization: each FormattedLine that lands in this.lines gets a
  // monotonic id assigned via trackLine(); wrapCache holds the pre-wrapped
  // FormattedLine[] for that id at wrapCacheWidth. Width changes flush the
  // whole cache; in-place body mutation (streaming) and splices invalidate
  // affected ids. Result: steady-state repaints only wrap newly-appended
  // lines, not the entire history.
  private nextLineId = 1;
  private lineIds = new WeakMap<FormattedLine, number>();
  private wrapCache = new Map<number, FormattedLine[]>();
  private wrapCacheWidth = 0;
  // Lines that get an id (so their wrapped chunks land in wrapOrigin and
  // are therefore selectable) but must NOT enter wrapCache. The btw
  // overlay wraps at term.width while the transcript wraps at
  // contentWidth(); wrapCache is keyed by id at a single wrapCacheWidth,
  // so sharing it across the two widths would either serve stale chunks
  // or flush the whole transcript cache on every paint. The overlay is
  // bounded by btwOverlayMaxHeight, so re-wrapping it each paint is cheap.
  private uncachedWrap = new WeakSet<FormattedLine>();
  // For each wrapped chunk (produced by wrapOne), record the source
  // line's id and the col offset where this chunk starts in the source
  // body. Used by the active-match highlight in scrollback search to
  // map currentMatch (sourceLineId, sourceCol) onto the wrapped chunk
  // that owns it without scanning the wrap cache.
  // sourceColEnd is set when the chunk's source window doesn't equal
  // sourceColOffset + chunk.body.length. That happens for ansi-flagged
  // (syntax-highlighted) lines whose continuation chunks carry a synthetic
  // SGR prefix injected by wrap-ansi that isn't at that byte position in
  // the source. When undefined, chunkStart + chunk.body.length is used.
  private wrapOrigin = new WeakMap<
    FormattedLine,
    {
      sourceLineId: number;
      sourceColOffset: number;
      sourceColEnd?: number;
      // Number of leading spaces in line.body that are pure display
      // padding (hanging-indent for wrapped bullet/ordered items). They
      // don't correspond to any source position, so col↔source mappings
      // that read/write line.body offsets must subtract/add this shift.
      bodyDisplayShift?: number;
    }
  >();
  // Per-row signature cache + repaint throttle state live in the
  // shared RowPainter / RepaintScheduler (src/tui/screen/painter.ts);
  // see paintRow() / scheduleRepaint() below for the local delegates.
  // Sidebar (^S). A fixed-width column down the right edge of the
  // scrollback region only — rows 1..scrollbackBottom. The prompt, both
  // separators and the sessionbar stay full terminal width so prompt
  // editing is never narrowed. Toggling it changes contentWidth(), which
  // reflows the transcript exactly the way a terminal resize does.
  private sidebarVisible = false;
  private sidebarConfiguredWidth: number | null = null;
  private sidebarRenderer = new SidebarRenderer();
  private sidebarBorder: SidebarBorder = "frame";
  private sidebarSnapshot: SidebarSnapshot = emptySnapshot();
  // Row → openable file path for the sidebar column, rebuilt on every
  // sidebar paint. Backs double-click-to-open on git and edited-file rows.
  // Keyed by terminal row; entries for rows the column no longer covers
  // are dropped when the map is rebuilt.
  private sidebarRowPaths = new Map<number, string>();
  // Typed row-scoped double-click targets, recorded alongside
  // sidebarRowPaths. Takes precedence over the path when a row has both.
  private sidebarRowDoubleActions = new Map<number, ChromeActionTarget>();
  // Row → markdown-link spans (a process gadget's [text](url) output),
  // rebuilt alongside sidebarRowPaths. Checked before sidebarRowPaths on
  // double-click — see handleSidebarPress.
  private sidebarRowLinks = new Map<
    number,
    Array<{ start: number; end: number; url: string }>
  >();
  // Row → click regions, in absolute terminal columns. Rebuilt on every
  // sidebar paint alongside sidebarRowPaths. Two kinds: a pager arrow
  // (carries the target `index`) and a title row's fold toggle.
  private sidebarRowActions = new Map<
    number,
    Array<{
      start: number;
      end: number;
      gadget: string;
      index?: number;
      collapse?: true;
    }>
  >();
  // Per-gadget page index for the paginated list gadgets. Survives repaints
  // and gadget data changes; the renderer clamps it against the live item
  // count, so a list that shrinks under a high page just shows its last
  // page instead of going blank.
  private sidebarPages: Record<string, number> = {};
  // Gadgets the user has folded to their title row. Not cleared when the
  // column is hidden — it's a preference, not view state, and app.ts
  // mirrors it into ViewPrefs so it survives a session switch.
  private sidebarCollapsed = new Set<string>();
  // Independent double-click chain for the sidebar. The transcript's
  // chain (lastLeftClick) is bound to resolved source anchors, which the
  // sidebar has none of, and this also has to work with in-app selection
  // switched off.
  private lastSidebarClick: { x: number; y: number; t: number } | null = null;
  // Sidebar scroll window. `offset` counts rows hidden above the top of
  // the column; `overflowRows` is how many rows don't fit, recomputed on
  // every sidebar paint (gadgets come and go on their own, so an offset
  // that was valid last frame can be stale now).
  private sidebarScrollOffset = 0;
  private sidebarOverflowRows = 0;
  private permissionPrompt: PermissionPromptSpec | null = null;
  private formPrompt: FormPromptSpec | null = null;
  // Click targets inside the form modal, recorded by drawFormPrompt the
  // same way barHits is: the renderer already knows the geometry, so
  // hit-testing re-deriving it would be a second source of truth.
  private formRowHits = new Map<number, FormRowHitInfo>();
  private formHintHits: Array<{
    row: number;
    start: number;
    end: number;
    action: FormHintAction;
  }> = [];
  // Inclusive terminal-row span the modal occupies, so a click anywhere
  // inside it can be claimed (and never anchor a selection behind it).
  private formRegion: { top: number; bottom: number } | null = null;
  private formPressHit: FormClickTarget | null = null;
  // Top row of the form's scroll window, and the form identity it belongs
  // to. Held across paints so the list doesn't move under the pointer; a
  // different form (or a changed row count) re-centres on its selection.
  private formWindowTop = 0;
  private formWindowKey: string | null = null;
  // Permission modal click targets, recorded at paint time like the form's.
  private permissionRowHits = new Map<number, number>();
  private permissionHintHits: Array<{
    row: number;
    start: number;
    end: number;
    action: "commit" | "cancel";
  }> = [];
  private permissionRegion: { top: number; bottom: number } | null = null;
  private permissionPressHit: PermissionClickTarget | null = null;
  // When the modal appeared. A permission grant is not undoable, and this
  // modal arrives unbidden mid-turn, so a click that was already travelling
  // toward the transcript must not land on "Allow always". Clicks inside
  // this window are dropped; hover and the keyboard are unaffected.
  private permissionArmedAt = 0;
  private confirmPrompt: ConfirmPromptSpec | null = null;
  private compactionPrompt: CompactionPromptSpec | null = null;
  // Compaction modal click targets. Same shape as the permission modal's:
  // it borrows that modal's layout, so it borrows its mouse rules too.
  private compactionRowHits = new Map<number, number>();
  private compactionHintHits: Array<{
    row: number;
    start: number;
    end: number;
    action: "commit" | "cancel";
  }> = [];
  private compactionRegion: { top: number; bottom: number } | null = null;
  private compactionPressHit: CompactionClickTarget | null = null;
  // Like permissionArmedAt: this prompt appears unbidden right after
  // attach, so a click already on its way to the transcript must not
  // land on "Compact now".
  private compactionArmedAt = 0;
  private helpRegion: { top: number; bottom: number } | null = null;
  private helpPressed = false;
  private helpPrompt: HelpPromptSpec | null = null;
  private completions: CompletionItem[] = [];
  // Scrollback offset: 0 = pinned to bottom (live), N = N wrapped lines
  // above the bottom. Mouse wheel and PgUp/PgDn adjust this; new content
  // pushes the view down naturally when at 0.
  private scrollOffset = 0;
  // Scrollback search state. While active the prompt area is taken over
  // by a single-row search input (drawSearchPrompt) and matches in the
  // visible scrollback are rendered with a background-highlight style.
  // baselineScroll captures the scrollOffset at the moment the user
  // engaged search so cancel can restore the view.
  private scrollbackSearch: {
    term: string;
    matchIndex: number;
    matches: Array<{ lineIdx: number; col: number }>;
    baselineScroll: number;
  } | null = null;
  // Lowercased search term used by drawScrollback to drive per-row
  // highlight rendering. Mirrors scrollbackSearch?.term but cached as a
  // separate field so the per-row signature can include it cheaply.
  private scrollbackHighlight: string | null = null;
  // Turn-jump pulse: the SOURCE lines of the prompt the last turn jump
  // landed on, blinked in inverse video for a few hundred ms so the eye
  // can find the landing spot without scanning. Source lines, not wrapped
  // rows — drawScrollback re-derives the wrapped chunks through the wrap
  // cache, which returns the same objects the paint slice holds, so
  // matching is by identity and a blank row inside a multi-line prompt
  // still blinks with the rest of it.
  // Turn-jump slide. While slideTimer is live the viewport is easing
  // toward slideTarget a few rows per frame; anything else that moves the
  // viewport must cancel it first or the two will fight over scrollOffset.
  private slideTarget = 0;
  private slideTimer: ReturnType<typeof setInterval> | null = null;
  private readonly slideEnabled: boolean;
  // Source-anchored selection region. Stored in normalized form
  // (start <= end by sourceLineId, then by offset) so renderers don't
  // re-normalize on every row. Selection points are {sourceLineId,
  // offset} (T5 model) — stable across scroll and re-wrap, so the
  // highlight stays attached to the same characters as the viewport
  // moves. Cleared only by clearSelection(); scroll/resize do not
  // disturb it.
  private selection: {
    startLineId: number;
    startOffset: number;
    endLineId: number;
    endOffset: number;
  } | null = null;
  // Per-paint cache mapping each selected source line's id to the
  // selected [start,end) offset window within that line (full body for
  // interior lines) plus whether the selection continues past it.
  // Rebuilt at the top of drawScrollback so selectionRangeForChunk is an
  // O(1) lookup that never orders by raw line id — ids are NOT monotonic
  // with display order (upsertLines reassigns higher ids to re-rendered
  // streaming blocks that keep their original, higher-up slot).
  private selectionRenderBounds:
    | Map<number, { start: number; end: number; toEnd: boolean }>
    | null = null;
   // Right-side banner slot. Four sources, in priority order:
   //   1. Active scrollback search term (auto, from this.scrollbackSearch)
   //   2. External search indicator pushed by the app while prompt-
   //      history reverse-search is active (gives that mode visible
   //      feedback for its otherwise-hidden query)
   //   3. Transient notification set via notify(), auto-cleared after
   //      durationMs
   //   4. Persistent compaction status indicator (set via
   //      setCompactionIndicator); stays until explicitly cleared or
   //      replaced by a transient notify() call that takes priority.
   private bannerNotification: string | null = null;
   private bannerNotificationTimer: NodeJS.Timeout | null = null;
   private bannerSearchIndicator: string | null = null;
   private compactionIndicator: string | null = null;
    private synthesisIndicator: string | null = null;
    private workspaceIndicator: string | null = null;
    // Bottom-of-screen "btw" overlay pane. Closed by default; when open,
    // reserves `btwOverlayHeight` rows from the bottom (1 separator + 1
  // header + height-2 content). The main scrollback area shrinks to make
  // room. Rendered purely with termkit helpers — no ACP knowledge.
  private btwOverlayOpen = false;
  // Maximum height the overlay can grow to. Actual height auto-sizes to
  // 1 (header) + content rows. When content is empty AND overlay is open,
  // the overlay reserves zero rows and the prompt-above separator carries
  // the btw label instead (see drawPromptSeparator).
  private btwOverlayMaxHeight = 12;
  private btwOverlayLines: FormattedLine[] = [];
  // Rows the overlay's content window sits above the tail, same
  // rows-from-bottom convention scrollOffset uses for the transcript. Zero
  // means "follow the live tail". Clamped at draw time against whatever
  // the buffer can actually supply.
  private btwOverlayScroll = 0;
  // Rows the overlay occupied on the last frame, recorded at draw time so
  // the wheel hit-test can't drift from the geometry the painter used.
  // Null whenever the pane reserved no rows.
  private btwOverlayRegion: {
    top: number;
    bottom: number;
    contentRows: number;
  } | null = null;
  private btwOverlayLabel = "";
  private btwOverlayStatus: "busy" | "done" | "cancelled" | "errored" = "busy";
  // Session id of the forked btw fork and a running usage snapshot,
  // rendered into the overlay header alongside the [<label>]. Reset on
  // open/close so a previous fork's numbers don't bleed into the next
  // /btw invocation. Kept here rather than recomputed from the buffer
  // because usage_update events carry no visible representation and
  // would otherwise be discarded.
  private btwOverlaySessionId: string | null = null;
  private btwOverlayUsage: UsageState | undefined = undefined;
  // Which pane is the ESC target. Drives the visual focus indicator on the
  // overlay header and, when "btw", dims the main input prompt to signal
  // that ESC will act on the overlay (T7). Typing always goes to the main
  // buffer regardless of focus.
  private focusedPane: "main" | "btw" = "main";

  private banner: BannerState = {
    status: "ready",
    currentMode: undefined,
    hint: DEFAULT_HINT_ITEMS,
    queued: 0,
  };
  // Click hit-regions for the three chrome rows, keyed by terminal row.
  // Rebuilt by every drawBar so layout shifts (status changes, queued
  // count, a resize) keep the regions accurate. Written outside the
  // paintRow signature check: a row skipped as unchanged still owns its
  // regions.
  private barHits = new Map<number, HitRegion[]>();
  // Region id under the pointer, or null. Drives both the hover token
  // swap in drawBar and the OS pointer shape.
  private hoveredBarHit: string | null = null;
  // Which terminal row the composer's bottom rule was last painted on,
  // and where on it the help hints live. Re-read on every paint rather
  // than cached: a multi-line draft grows the composer and moves the row,
  // and the hints' own width moves the column.
  //
  // A span, not a hit region, is what drives the help-hint reveal. A
  // collapsed hint has no chunk to hover; giving it one would mean giving
  // it visible text, and any id'd region spanning the fill would be
  // claimed by handleBarPress across the whole rule. The span also has no
  // gaps, where `hoveredBarHit === null` on the pad columns between two
  // fields would oscillate.
  //
  // hintZoneStart is where the right-hand group *would* begin once
  // revealed, so it does not move when the reveal lands — see drawBar.
  private composerBottomRow: number | null = null;
  private hintZoneStart: number | null = null;
  private hintHoverReveal = false;
  // Leaving the rule hides on a delay, so crossing off it on the way to
  // another target doesn't flap the row. Entering is immediate; only the
  // hide is deferred, and re-entering cancels a pending one.
  private hintHoverHideTimer: NodeJS.Timeout | null = null;
  // Two flags, not one, because they retire differently: the pointer
  // leaving the rule clears only the hover reveal, while a keyboard reveal
  // has to survive pointer motion elsewhere (you pressed the chord without
  // touching the mouse). A submitted prompt clears both.
  private hintKeyReveal = false;
  // Armed by a press on a bar region; a release on the same region
  // completes the click.
  private barPressHit: HitRegion | null = null;
  // Double-click chain for the bars. Separate from the transcript's
  // (which is anchored to source lines the bars do not have) and from
  // the sidebar's, for the same reason.
  private lastBarClick: { id: string; t: number } | null = null;
  private onBarAction: ScreenOptions["onBarAction"];
  private onFormClick: ScreenOptions["onFormClick"];
  private onPermissionClick: ScreenOptions["onPermissionClick"];
  private onCompactionClick: ScreenOptions["onCompactionClick"];
  private onHelpClick: ScreenOptions["onHelpClick"];
  private hoveredBlockKey: string | null = null;
  private hoveredSubKey: string | null = null;
  // Expanded set of block keys that should all paint hovered when the
  // pointer is on any one of them. Populated by onHoverRun (e.g. a
  // contiguous thought run). null = scope to just hoveredBlockKey.
  private hoveredRunKeys: Set<string> | null = null;
  private sessionbar: SessionInfo = { agent: "?", cwd: "?", sessionId: "?" };
  // Slot contents for the three chrome rows. Seeded with the built-in
  // layout so a Screen constructed without config (tests, the shim)
  // still renders the shipped bars; app.ts overwrites it from
  // tui.composer / tui.sessionbar.
  private barConfig: BarLayoutConfig = {
    composer: {
      top: {
        left: DEFAULT_COMPOSER_TOP_LEFT,
        right: DEFAULT_COMPOSER_TOP_RIGHT,
      },
      bottom: {
        left: DEFAULT_COMPOSER_BOTTOM_LEFT,
        right: DEFAULT_COMPOSER_BOTTOM_RIGHT,
      },
    },
    sessionbar: {
      left: DEFAULT_SESSIONBAR_LEFT,
      right: DEFAULT_SESSIONBAR_RIGHT,
    },
  };
  // Cached stdout of `script` slot entries, keyed by the literal command
  // string. Populated by app.ts's script poller via setScriptOutput; read
  // synchronously by resolveSide() through FieldContext.scriptOutputs.
  private scriptOutputs: Map<string, string>;
  private lastWindowTitle: string | null = null;
  // Last cwd reported via OSC 7; suppresses redundant writes when
  // setSessionbar fires for an unrelated field.
  private lastReportedCwd: string | null = null;
  private resizeHandler: () => void;
  private keyHandler: (name: string, _matches: string[], data: { isCharacter?: boolean }) => void;
  private mouseHandler: (name: string, data: unknown) => void;
  // Cell of the most recent left-button press, used to qualify a block
  // click: we only toggle a block when the release lands on the same cell
  // (a clean click), so a press-drag-release (text selection, even within
  // one block) never toggles. Cleared on release.
  private pressCell: { x: number; y: number } | null = null;
  // Source-anchored origin of the active drag gesture. Set on left-button
  // press when in-app selection is on, used as the anchor passed to
  // setSelection on every subsequent drag motion. Cleared on release.
  private selectionAnchor: { sourceLineId: number; offset: number } | null = null;
  // True iff a drag motion arrived between press and release. Drives
  // the finalize-vs-dismiss decision: dragStarted → copy; otherwise a
  // plain click clears any prior selection.
  private selectionDragStarted = false;
  // Click count this press is contributing to (1=single, 2=double,
  // 3=triple). Set during handleSelectionPress from the last-click chain
  // state and consumed by handleSelectionRelease when recording the new
  // chain tip on lastLeftClick. Defaults to 1 for a fresh chain.
  private pendingClickCount: number = 1;
  // Set when a press is recognised as the second click of a double-click
  // and the anchor lands on a word character. Causes release to finalize
  // (copy) without requiring a drag, and suppresses the block-click
  // toggle that would otherwise fire for a press+release on the same cell.
  private doubleClickPending = false;
  // Granularity a held-down drag extends by. Set on a double-click
  // word-snap ("word") or triple-click line-select ("line") press, reset
  // to "char" at the start of every press. Lets handleSelectionDrag keep
  // extending by whole words/lines when the button stays down after the
  // second/third click instead of freezing the selection at the initial
  // word/line until release.
  private selectionGranularity: "char" | "word" | "line" = "char";
  // Word bounds on the anchor source line captured at double-click press
  // time; the fixed end that a word-granularity drag always keeps fully
  // selected while the other end snaps to whatever word the pointer is
  // over.
  private selectionAnchorWordBounds:
    | { sourceLineId: number; start: number; end: number }
    | null = null;
  // Source line captured at triple-click press time; the fixed end that
  // a line-granularity drag always keeps fully selected.
  private selectionAnchorLineId: number | null = null;
  // Composer-local mirror of the scrollback selection gesture: press,
  // drag, and release over the prompt's own rows select a run of the
  // composer's buffer text (see resolveCellToPromptOffset). Supports the
  // same double-click-word / triple-click-line granularities as the
  // scrollback (see promptSelectionGranularity), just against buffer
  // rows/cols instead of source lines — the composer has no blocks to
  // snap to, so there's no equivalent of the scrollback's link/file/
  // session double-click dispatch.
  private promptSelectionAnchor: { row: number; col: number } | null = null;
  private promptSelectionDragStarted = false;
  private promptSelection: {
    startRow: number;
    startCol: number;
    endRow: number;
    endCol: number;
  } | null = null;
  // Granularity a held-down composer drag extends by. Set on a double-
  // click word-snap ("word") or triple-click line-select ("line") press,
  // reset to "char" at the start of every press. Mirrors
  // selectionGranularity for the scrollback gesture.
  private promptSelectionGranularity: "char" | "word" | "line" = "char";
  // Word bounds on the anchor row captured at double-click press time;
  // the fixed end a word-granularity drag always keeps fully selected.
  private promptSelectionAnchorWordBounds:
    | { row: number; start: number; end: number }
    | null = null;
  // Buffer row captured at triple-click press time; the fixed end a
  // line-granularity drag always keeps fully selected.
  private promptSelectionAnchorLineRow: number | null = null;
  // Set when a press is recognised as the second click of a double-click
  // and the anchor lands on a word character, or as the third click
  // (whole-line select). Causes release to finalize (copy) without
  // requiring a drag. Mirrors doubleClickPending for the scrollback
  // gesture.
  private promptDoubleClickPending = false;
  private promptPendingClickCount = 1;
  // Chain state for the composer's multi-click gestures — mirrors
  // lastLeftClick for the scrollback gesture, keyed by buffer row
  // instead of source line id.
  private promptLastLeftClick: {
    x: number;
    y: number;
    t: number;
    count: number;
    row: number | null;
  } | null = null;
  // Timestamp + cell of the most recent left-button release, used to
  // decide whether the next press qualifies as a double-click.
  // Chain state for multi-click gestures. `count` reflects how many
  // consecutive same-cell clicks landed within DOUBLE_CLICK_MAX_MS of
  // each other — 1 for a plain click, 2 for double (word snap), 3 for
  // triple (whole-line select). `sourceLineId` pins the chain to the
  // source line under the initial click; a follow-up press that resolves
  // to a different source line breaks the chain even when it lands on
  // the same screen cell (the case where scrollback shifted between
  // clicks). A break in the chain resets back to 1 on the next press.
  private lastLeftClick: {
    x: number;
    y: number;
    t: number;
    count: number;
    sourceLineId: number | null;
  } | null = null;
  // Last drag cell + ticker used to autoscroll while selecting past the
  // top/bottom edge of the visible scrollback area. Set when a drag
  // motion lands on row 1 or the last scrollback row; cleared on
  // release or when the drag moves away from the edge. The ticker
  // repeatedly scrolls by one row and re-runs the drag extension so
  // the selection grows even while the pointer is stationary.
  private autoscrollTimer: ReturnType<typeof setInterval> | null = null;
  private autoscrollCell: { x: number; y: number } | null = null;
  // Direction sign for the autoscroll ticker: +1 pans upward (older
  // content) when the drag is at the top edge, -1 pans downward
  // (newer content) at the bottom.
  private autoscrollDir: 1 | -1 = 1;
  // Single-click block toggles are deferred by DOUBLE_CLICK_MAX_MS so a
  // follow-up click on the same cell can override the gesture (e.g. open
  // a file path under the cursor) without first toggling the block and
  // then immediately untoggling it. The timer fires the toggle if no
  // double-click arrives in time; handleSelectionPress cancels it when
  // it does. Null when no toggle is pending.
  private pendingBlockClick:
    | {
        timer: ReturnType<typeof setTimeout>;
        key: string;
        rowOffset: number;
        subKey: string | null;
      }
    | null = null;
  private started = false;
  // Bracketed-paste-mode state. terminal-kit doesn't natively support
  // bracketed paste, so on start() we enable the mode in the terminal
  // (\x1b[?2004h) and wrap the stdin data listener with our own that
  // splits out paste content (delimited by \x1b[200~ … \x1b[201~) from
  // regular keystrokes. Paste content gets dispatched as a single
  // "paste" KeyEvent so input.ts can insert newlines into the buffer
  // instead of treating each \n as an Enter that submits the prompt.
  private terminalKitStdinHandler: ((chunk: Buffer) => void) | null = null;
  private pasteActive = false;
  // True while the terminal window has focus. Tracked via DECSET 1004
  // focus reporting; mouse button events are dropped when false so a
  // click that's only meant to focus the window doesn't accidentally
  // trigger an action. Defaults to true because terminals that don't
  // support 1004 never emit FOCUS_IN/OUT — we'd lock ourselves out
  // otherwise. Wheel and motion still pass through (natural scroll
  // works even on an unfocused window in most desktops).
  private readonly terminalFocusListeners = new Set<(focused: boolean) => void>();
  private readonly inputListeners = new Set<() => void>();
  private readonly focus = new FocusTracker();
  private pasteBuffer = "";
  private rawStdinHandler: (chunk: Buffer) => void;
  // Chord state for multi-keystroke bindings (Ctrl+X Ctrl+E, …). Every
  // mapped KeyName — whether it came from terminal-kit's own "key" event
  // or from our CSI-27/CSI-u raw-stdin interception — is routed through
  // dispatchKeyName() so a chord prefix is recognized no matter which of
  // the three paths produced it.
  private chordMatcher: ChordMatcher<string>;
  private mouseEnabled: boolean;
  // Last OS pointer-shape we asked the terminal to render via OSC 22.
  // Used to debounce writes so we only emit on transitions (entering
  // or leaving a clickable row) rather than every cell-crossing motion
  // event. Terminals that ignore OSC 22 silently swallow the write.
  private currentPointerShape: "default" | "pointer" = "default";
  // In-app selection feature flag. Mirrors the resolved config value
  // (see resolveInAppSelection in core/config.ts). Independent of
  // mouseEnabled; flipping mouse capture does NOT auto-flip this.
  private inAppSelectionEnabled: boolean;
  // Which selection buffer(s) a finalized copy targets. See ScreenOptions.
  private selectionClipboard: ClipboardTarget;
  private openFileCommand: readonly string[] | null;
  // Whether the open-file gesture hands the terminal to the editor and
  // waits, rather than spawning it detached. See ScreenOptions.
  private openFileForeground: boolean;
  private runForeground: typeof runForegroundChild;
  // Guards against a second foreground editor while one owns the tty.
  // Mostly theoretical (we aren't reading input while it runs) but the
  // spawn is not idempotent, so don't rely on that.
  private foregroundChildActive = false;
  private progressIndicatorEnabled: boolean;
  // Listeners registered on process via installEmergencyCleanup so an
  // ungraceful exit (SIGTERM, SIGHUP, uncaughtException) still restores
  // mouse capture / alt-screen / kitty stack / cursor visibility — the
  // graceful stop() path isn't guaranteed to run in those cases and
  // would otherwise leave the host terminal wedged.
  private emergencyCleanupInstalled = false;
  private onProcessExit: (() => void) | null = null;
  private onProcessSignal: ((sig: NodeJS.Signals) => void) | null = null;
  private onProcessUncaught: ((err: Error) => void) | null = null;
  // Selective Mouse Reporting (MasterBandit `CSI = w` / `CSI ? w`). Probed
  // on start() when mouseEnabled is false — terminals that support it let
  // us receive wheel-up/down without claiming the mouse for clicks (so the
  // host terminal still does native text selection on click+drag).
  private selectiveMouseSupported = false;
  private selectiveMouseProbing = false;
  private selectiveMouseProbeTimer: NodeJS.Timeout | null = null;
  // Last OSC 9;4 state we wrote (4 = paused/warning, 3 = indeterminate,
  // 0 = remove). Used to suppress redundant writes when setBanner runs but
  // `status` didn't actually change, and to re-emit on start() if a picker
  // round-trip cleared the host terminal's indicator.
  private lastProgressState: 0 | 3 | 4 = 0;

  // View-only mode. Set once at construction. When true, promptRows()
  // returns 0 (composer collapses, scrollback expands), drawPrompt()
  // bails before computing layout, and syncWindowTitle() appends
  // "[VIEW ONLY]" so the chrome makes the mode obvious.
  private readonly: boolean;

  constructor(opts: ScreenOptions) {
    this.term = opts.term;
    this.scriptOutputs = new Map(opts.scriptOutputs);
    this.dispatcher = opts.dispatcher;
    // Wrap the host's onKey so any keystroke (including pastes and
    // attachment drops, which arrive on the same channel) dismisses
    // the live selection before the dispatcher sees the event.
    // Spec: selection must clear on any keystroke.
    const hostOnKey = opts.onKey;
    this.onKey = (events) => {
      if (this.selection !== null && events.length > 0) {
        this.clearSelection();
      }
      if (this.promptSelection !== null && events.length > 0) {
        this.clearPromptSelection();
      }
      hostOnKey(events);
    };
    this.onBlockClick = opts.onBlockClick;
    this.onSidebarCollapseChange = opts.onSidebarCollapseChange;
    this.onHydraLinkClick = opts.onHydraLinkClick;
    this.onMouse = opts.onMouse;
    this.onBarAction = opts.onBarAction;
    this.onFormClick = opts.onFormClick;
    this.onPermissionClick = opts.onPermissionClick;
    this.onCompactionClick = opts.onCompactionClick;
    this.onHelpClick = opts.onHelpClick;
    this.onHoverRun = opts.onHoverRun;
    this.onBlockVisible = opts.onBlockVisible;
    this.onSuspend = opts.onSuspend;
    this.onLayoutChange = opts.onLayoutChange;
    this.contentRepaintThrottleMs =
      opts.repaintThrottleMs ?? DEFAULT_CONTENT_REPAINT_THROTTLE_MS;
    this.painter = new RowPainter(this.term);
    this.scheduler = new RepaintScheduler({
      isStarted: () => this.started,
      isRepaintPaused: () => this.repaintPaused > 0,
      markRepaintPending: () => {
        this.repaintPending = true;
      },
      throttleMs: () => this.contentRepaintThrottleMs,
      doRepaint: () => this.repaint(),
    });
    this.maxScrollbackLines =
      opts.maxScrollbackLines ?? DEFAULT_MAX_SCROLLBACK_LINES;
    this.mouseEnabled = opts.mouse ?? false;
    this.chordMatcher = new ChordMatcher(
      withUserChords(KEYNAME_CHORD_TABLE, opts.hotkeys ?? []),
    );
    this.inAppSelectionEnabled = opts.inAppSelection ?? this.mouseEnabled;
    this.selectionClipboard = opts.selectionClipboard ?? "both";
    // Normalize the openFileCommand union to a non-empty argv (or null
    // when disabled). The string form is split on whitespace outside
    // quotes, so a quoted editor path with spaces stays one token; the
    // array form is taken as given.
    // Purely option-driven: the $HYDRA_EDITOR / $VISUAL / $EDITOR fallback is resolved by
    // resolveOpenFileCommand at the config-wiring layer, not here, so
    // Screen's behavior doesn't shift with the ambient environment (it
    // gates the click-debounce path, which tests and users both notice).
    const ofc = opts.openFileCommand;
    const ofcArgv = typeof ofc === "string" ? splitCommandLine(ofc) : ofc;
    this.openFileCommand = ofcArgv && ofcArgv.length > 0 ? ofcArgv : null;
    this.openFileForeground =
      opts.openFileInTerminal ?? opts.openFileSource === "env";
    this.runForeground = opts.runForeground ?? runForegroundChild;
    this.progressIndicatorEnabled = opts.progressIndicator ?? true;
    this.slideEnabled = opts.turnSlide ?? true;
    this.readonly = opts.readonly ?? false;
    this.resizeHandler = () => {
      // A resize changes contentWidth, so width-baked blocks are stale.
      // Drop the row cache (the terminal cleared it for us anyway) and
      // let the app re-render before we paint.
      this.painter.clearCache();
      this.sidebarRenderer.invalidate();
      this.onLayoutChange?.();
      this.repaint();
    };
    this.keyHandler = (name, _matches, data) => this.handleKey(name, data);
    this.mouseHandler = (name, data) => this.handleMouse(name, data);
    this.rawStdinHandler = (chunk) => {
      this.inputRecorder.record(chunk.toString("binary"));
      this.handleRawStdin(chunk);
    };
  }

  // Starts (or resumes) the screen's painting + input pipeline. When
  // called fresh from the process entrypoint (no opts), enters the
  // alternate screen buffer and saves the host shell's cursor for
  // later restore. When resuming from a picker that ran with
  // `keepFullscreen: true` (`skipFullscreen: true`), we don't toggle
  // fullscreen — re-emitting CSI ? 1049 h while already in alt would
  // (a) clear the alt buffer, briefly showing black before our repaint
  // lands, and (b) overwrite the cursor save with the picker's last
  // cursor position, which then becomes wrong on final exit.
  start(opts: { skipFullscreen?: boolean } = {}): void {
    if (this.started) {
      return;
    }
    this.started = true;
    // Resume terminal-host reporting: this pane is presenting a
    // session again.
    setReportSuspended(false);
    if (!opts.skipFullscreen) {
      this.term.fullscreen(true);
    }
    // Entering the alternate screen buffer gives us a blank slate. Drop
    // the per-row sig cache (and frame-size / window-title shadows) so the
    // upcoming repaint actually emits every row — without this, a
    // stop/start round-trip (e.g. the session picker) leaves paintRow
    // short-circuiting against signatures from the previous run and the
    // screen stays blank until something forces a fullRedraw.
    this.painter.clearCache();
    this.lastWindowTitle = null;
    // Disable auto-wrap (DECAWM). Our row painter assumes each row starts
    // with a moveTo + eraseLineAfter, so any character that overflows the
    // right margin should be clipped, not wrapped onto the next physical
    // row. Without this, a wide-unicode body whose visible width exceeds
    // our wrap budget would bleed onto the row below, and paintRow's
    // sig-based skip can leave that bleed uncleared indefinitely.
    writeControl(AUTOWRAP_OFF);
    // mouse: "motion" enables wheel + button-press/release + drag
    // motion AND hover-without-button (xterm DEC mode ?1003). The
    // motion stream lets handleMouse update the OS pointer-shape
    // (OSC 22) as the user moves over clickable rows, giving a
    // browser-style "hand" affordance on terminals that honor it
    // (kitty, wezterm, ghostty, foot, xterm). ?1003 only fires when
    // the pointer crosses a cell boundary, so the wire cost is bounded
    // by mouse-velocity — fine on modern terminals.
    // Skip mouse capture when disabled via config so click-drag text
    // selection works without shift; the trade-off is wheel scrollback.
    if (this.mouseEnabled) {
      this.term.grabInput({ mouse: "motion" });
    } else {
      this.term.grabInput(true);
    }
    writeDebugLine({ src: "grab", site: "screen.start", on: true });
    this.term.hideCursor(false);
    this.term.on("key", this.keyHandler);
    if (this.mouseEnabled) {
      this.term.on("mouse", this.mouseHandler);
    }
    this.term.on("resize", this.resizeHandler);
    this.installBracketedPaste();
    this.installSelectiveMouseReporting();
    this.installEmergencyCleanup();
    // Re-emit the progress indicator on entry. The OSC 9;4 state is
    // owned by the host terminal, not the alternate screen buffer, so
    // strictly we don't need to re-emit on a clean fullscreen swap —
    // but a picker round-trip cleared lastProgressState via stop(), so
    // forcing a fresh write when status is still "busy" gets the
    // taskbar pulsing again.
    this.lastProgressState = 0;
    this.syncProgressIndicator();
    this.repaint();
  }

  // Stops the screen's painting + input pipeline. When called from the
  // process-exit path (no opts), also leaves the alternate screen buffer
  // and re-enables auto-wrap so the host shell behaves normally. When
  // entering the session picker (`keepFullscreen: true`), we skip the
  // alt-screen toggle so the user doesn't see a frame of the host
  // shell's main-buffer content flash between the live session
  // tearing down and the picker painting from row 1 — the picker's
  // moveTo(1,1) + eraseDisplayBelow simply repaints over the same alt
  // screen buffer the live session was using.
  stop(opts: { keepFullscreen?: boolean; keepReport?: boolean } = {}): void {
    if (!this.started) {
      return;
    }
    // Stop attributing the session's activity to this pane — the picker is
    // going up, or the TUI is exiting. Same reasoning as the started-guard
    // in writeProgressIndicator just below.
    if (opts.keepReport !== true) {
      setReportSuspended(true);
    }
    if (this.bannerNotificationTimer) {
      clearTimeout(this.bannerNotificationTimer);
      this.bannerNotificationTimer = null;
    }
    this.cancelHintHoverHide();
    this.cancelSlide();
    // A throttled repaint queued just before stop would otherwise fire
    // AFTER we leave the alternate screen and write raw cursor-position
    // escapes into the host shell, scrambling it.
    this.scheduler.cancel();
    this.cancelPendingBlockClick();
    this.stopAutoscroll();
    this.uninstallSelectiveMouseReporting();
    this.uninstallBracketedPaste();
    this.uninstallEmergencyCleanup();
    this.term.off("key", this.keyHandler);
    if (this.mouseEnabled) {
      this.term.off("mouse", this.mouseHandler);
    }
    this.term.off("resize", this.resizeHandler);
    this.term.grabInput(false);
    writeDebugLine({ src: "grab", site: "screen.stop", on: false });
    this.term.hideCursor(false);
    // Reset OS pointer-shape so the host shell doesn't inherit our
    // hand-pointer override. Harmless on terminals that don't support
    // OSC 22.
    if (this.currentPointerShape !== "default") {
      writeControl(POINTER_SHAPE_DEFAULT);
      this.currentPointerShape = "default";
    }
    if (!opts.keepFullscreen) {
      // Restore auto-wrap so the host shell behaves normally after exit.
      // Only needed on the way out — the picker doesn't re-enable it,
      // so leaving auto-wrap disabled across the picker round-trip is
      // fine (start() will re-disable on resume anyway).
      writeControl(AUTOWRAP_ON);
    }
    // Clear any progress indicator so the host terminal's taskbar /
    // dock badge doesn't keep pulsing after we exit (or while a picker
    // is up). The host owns this state independently of the alternate
    // screen, so it survives fullscreen(false) without explicit clear.
    this.writeProgressIndicator(0);
    // Flip `started` only after the final guarded writes (progress
    // indicator clear) so they aren't gated out. Anything that runs
    // after this point — late timer ticks, stray repaint callbacks —
    // is correctly rejected by paintRow/placeCursor/repaint.
    this.started = false;
    if (!opts.keepFullscreen) {
      // Converge the graceful exit on the same full reset the crash /
      // signal path uses. terminal-kit's grabInput(false) above leaves
      // SGR mouse mode (\x1b[?1006) enabled — it never disables it — so
      // a clean quit with mouse capture on would leave the host shell
      // subtly wedged until a manual `reset`. Running the shared
      // sequence here closes that gap and keeps both exit paths
      // identical. Sequences are idempotent, so the redundant
      // ?1049l/?7h/?25h are harmless; fullscreen(false) still runs after
      // to keep terminal-kit's own internal state in sync.
      emergencyTerminalReset();
      this.term.fullscreen(false);
      this.term("\n");
    }
  }

  // Enables bracketed paste mode + modifyOtherKeys on the terminal and
  // rewires stdin so we see the \x1b[200~/\x1b[201~ paste markers and
  // CSI-u modified-key sequences (Shift+Enter etc.) BEFORE terminal-kit's
  // key parser. Non-special data is forwarded to terminal-kit unchanged.
  private installBracketedPaste(): void {
    // Enable bracketed paste — terminals that don't support it ignore
    // the sequence harmlessly.
    writeControl(BRACKETED_PASTE_ON);
    // Enable two key-reporting protocols so modified Enter arrives as
    // a CSI-u sequence (Shift+Enter = \x1b[13;2u). Different terminals
    // support different things:
    //   xterm modifyOtherKeys=2 + formatOtherKeys=1 — xterm-family
    //     (xterm, foot, gnome-terminal, etc.). Level 2 reports
    //     modifiers on every key (level 1 skips ones with ASCII
    //     representations like Enter). formatOtherKeys=1 picks the
    //     CSI-u format over the legacy CSI 27;… format.
    //   kitty keyboard protocol — kitty, ghostty, wezterm, alacritty,
    //     iterm2 3.5+. Single push (\x1b[>1u) enables disambiguating
    //     escape codes; Shift+Enter comes through as \x1b[13;2u.
    // Terminals that don't support either ignore the requests and
    // Shift+Enter just behaves like Enter — the right fallback. We
    // also intercept the legacy CSI 27;…~ format below in case
    // formatOtherKeys=1 is unsupported.
    writeControl(MODIFY_OTHER_KEYS_ON);
    writeControl(FORMAT_OTHER_KEYS_ON);
    writeControl(KITTY_KBD_PUSH);
    writeControl(FOCUS_TRACK_ON);
    const t = this.term as unknown as {
      stdin: NodeJS.ReadableStream;
      onStdin: (chunk: Buffer) => void;
    };
    if (!t.stdin || typeof t.onStdin !== "function") {
      return;
    }
    this.terminalKitStdinHandler = t.onStdin;
    t.stdin.removeListener("data", t.onStdin);
    t.stdin.on("data", this.rawStdinHandler);
  }

  private uninstallBracketedPaste(): void {
    writeControl(BRACKETED_PASTE_OFF);
    writeControl(MODIFY_OTHER_KEYS_OFF);
    writeControl(FORMAT_OTHER_KEYS_OFF);
    writeControl(KITTY_KBD_POP);
    writeControl(FOCUS_TRACK_OFF);
    // Force normal cursor key mode (DECCKM off) + numeric keypad mode
    // (DECPAM off). Alt-screen enable enables application cursor mode
    // on iTerm, which makes arrows send \x1bOA. The picker uses
    // terminal-kit's osx-256color config which only recognizes \x1b[A,
    // so without this reset arrows don't reach the picker's key handler.
    writeControl(DECCKM_OFF);
    writeControl(DECPAM_OFF);
    const t = this.term as unknown as {
      stdin: NodeJS.ReadableStream;
    };
    if (!t.stdin || this.terminalKitStdinHandler === null) {
      return;
    }
    t.stdin.removeListener("data", this.rawStdinHandler);
    t.stdin.on("data", this.terminalKitStdinHandler);
    this.terminalKitStdinHandler = null;
    this.pasteActive = false;
    this.pasteBuffer = "";
  }

  // Probe for MasterBandit's Selective Mouse Reporting protocol. Sent
  // unconditionally on terminals that don't recognise it (silently
  // ignored). A supporting terminal replies with `\x1b[?<b>;<e> w` —
  // matched in handleRawStdin, which then enables wheel-only reporting.
  // Skipped when mouseEnabled is true: full mouse capture is already on
  // via terminal-kit and selective would just be dormant per spec.
  private installSelectiveMouseReporting(): void {
    if (this.mouseEnabled || this.selectiveMouseProbing || this.selectiveMouseSupported) {
      return;
    }
    this.selectiveMouseProbing = true;
    writeControl(SELECTIVE_MOUSE_PROBE);
    // 250ms is comfortably longer than any local terminal's reply
    // latency. After the window we stop accepting probe replies; a
    // late-arriving reply would be passed through as junk, but in
    // practice replies are essentially synchronous.
    this.selectiveMouseProbeTimer = setTimeout(() => {
      this.selectiveMouseProbing = false;
      this.selectiveMouseProbeTimer = null;
    }, 250);
  }

  private uninstallSelectiveMouseReporting(): void {
    if (this.selectiveMouseProbeTimer) {
      clearTimeout(this.selectiveMouseProbeTimer);
      this.selectiveMouseProbeTimer = null;
    }
    this.selectiveMouseProbing = false;
    if (this.selectiveMouseSupported) {
      writeControl(SELECTIVE_MOUSE_OFF);
      this.selectiveMouseSupported = false;
    }
  }

  private installEmergencyCleanup(): void {
    if (this.emergencyCleanupInstalled) {
      return;
    }
    this.emergencyCleanupInstalled = true;
    this.onProcessExit = () => {
      emergencyTerminalReset();
      this.restoreReportedCwdOnCrash();
    };
    this.onProcessSignal = (sig) => {
      emergencyTerminalReset();
      this.restoreReportedCwdOnCrash();
      process.off(sig, this.onProcessSignal!);
      process.kill(process.pid, sig);
    };
    this.onProcessUncaught = (err) => {
      emergencyTerminalReset();
      process.stderr.write(`\nuncaught: ${err.stack ?? err.message}\n`);
      process.exit(1);
    };
    process.on("exit", this.onProcessExit);
    process.on("SIGTERM", this.onProcessSignal);
    process.on("SIGHUP", this.onProcessSignal);
    process.on("uncaughtException", this.onProcessUncaught);
  }

  // iTerm2 stops tracking the shell's own directory once it trusts a report
  // from us, so a crash that skipped app.ts's restoreReportedCwd would leave
  // new splits opening in the last session's directory.
  private restoreReportedCwdOnCrash(): void {
    if (this.lastReportedCwd === null) {
      return;
    }
    try {
      restoreReportedCwd();
    } catch {
      // stdout might already be closed.
    }
  }

  private uninstallEmergencyCleanup(): void {
    if (!this.emergencyCleanupInstalled) {
      return;
    }
    this.emergencyCleanupInstalled = false;
    if (this.onProcessExit) {
      process.off("exit", this.onProcessExit);
      this.onProcessExit = null;
    }
    if (this.onProcessSignal) {
      process.off("SIGTERM", this.onProcessSignal);
      process.off("SIGHUP", this.onProcessSignal);
      this.onProcessSignal = null;
    }
    if (this.onProcessUncaught) {
      process.off("uncaughtException", this.onProcessUncaught);
      this.onProcessUncaught = null;
    }
  }

  // Strip Selective Mouse Reporting sequences from a stdin chunk and
  // dispatch them. Returns the chunk with recognised sequences removed
  // so the remaining text can flow through the existing key/paste
  // pipeline. Matches:
  //   - `\x1b[?<b>;<e> w`            probe reply (any digits, mandatory ' w' suffix)
  //   - `\x1b[<64;<col>;<row>M`      wheel-up press
  //   - `\x1b[<65;<col>;<row>M`      wheel-down press
  private consumeSelectiveMouseSequences(text: string): string {
    // Fast path: nothing to do if neither pattern can be present.
    if (!text.includes("\x1b[")) {
      return text;
    }
    // Probe reply. Only meaningful while probing — outside that window
    // we let it fall through (no-op effect on terminal-kit either way).
    if (this.selectiveMouseProbing) {
      const probeRe = /\x1b\[\?(\d+);(\d+) w/;
      const m = probeRe.exec(text);
      if (m) {
        this.selectiveMouseProbing = false;
        if (this.selectiveMouseProbeTimer) {
          clearTimeout(this.selectiveMouseProbeTimer);
          this.selectiveMouseProbeTimer = null;
        }
        this.selectiveMouseSupported = true;
        // Enable wheel-only reporting: bmask 0x18 (wheel up | wheel down),
        // emask 0x1 (press). Matches the worked example in the spec.
        writeControl(SELECTIVE_MOUSE_WHEEL_ONLY);
        text = text.slice(0, m.index) + text.slice(m.index + m[0].length);
      }
    }
    if (!this.selectiveMouseSupported) {
      return text;
    }
    // Wheel reports. Loop so a single chunk carrying multiple notches
    // (rapid scroll) is fully consumed.
    const wheelRe = /\x1b\[<(64|65);\d+;\d+M/g;
    let out = "";
    let lastEnd = 0;
    let m: RegExpExecArray | null;
    while ((m = wheelRe.exec(text)) !== null) {
      out += text.slice(lastEnd, m.index);
      const code = m[1];
      if (code === "64") {
        this.userScrollBy(3);
      } else {
        this.scrollBy(-3);
      }
      lastEnd = m.index + m[0].length;
    }
    out += text.slice(lastEnd);
    return out;
  }

  private readonly oscKeyLeak = new OscKeyLeakFilter();
  private readonly inputRecorder = new InputRecorder();

  // Reply-shaped text that got through the filter, or a leak it just removed:
  // either is worth a record of the reads around it.
  private recordInputSuspect(reason: string, text: string): void {
    const reads = this.inputRecorder.snapshot();
    if (reads === null) {
      return;
    }
    writeDebugLine({
      src: "input-suspect",
      reason,
      focused: this.focus.focused,
      sinceFocusInMs:
        this.focus.msSinceFocusIn(),
      survivor: reason === "survived" ? printable(text) : undefined,
      reads,
    });
  }
  private oscCarryTimer: NodeJS.Timeout | null = null;
  private releasingOscCarry = false;

  // A partial palette reply is held for the rest of it; if the rest never comes,
  // it is an ordinary keystroke after all and goes through unchanged.
  private armOscCarryRelease(): void {
    if (this.oscCarryTimer !== null) {
      clearTimeout(this.oscCarryTimer);
    }
    this.oscCarryTimer = setTimeout(() => {
      this.oscCarryTimer = null;
      const held = this.oscKeyLeak.take();
      if (held.length === 0) {
        return;
      }
      this.releasingOscCarry = true;
      try {
        this.handleRawStdin(Buffer.from(held, "binary"));
      } finally {
        this.releasingOscCarry = false;
      }
    }, 50);
    this.oscCarryTimer.unref?.();
  }

  private handleRawStdin(chunk: Buffer): void {
    if (keyTraceEnabled()) {
      const bytes = Array.from(chunk)
        .map((b) => "0x" + b.toString(16).padStart(2, "0"))
        .join(" ");
      writeDebugLine({ tag: "raw", bytes, len: chunk.length });
    }
    // Use 'binary' encoding so each byte maps to a single code unit —
    // important because the paste markers are byte-precise and we need
    // to slice them out cleanly. UTF-8 multibyte chars within paste
    // content are reassembled by insertText when we hand off the
    // string. (binary preserves the byte sequence; node's binary↔Buffer
    // round-trip is lossless.)
    let text = chunk.toString("binary");
    text = this.oscKeyLeak.push(text, !this.releasingOscCarry);
    if (this.oscKeyLeak.takeRemoved() > 0) {
      this.recordInputSuspect("filtered", text);
    }
    if (this.oscKeyLeak.holding()) {
      this.armOscCarryRelease();
    }
    if (text.length === 0) {
      return;
    }
    if (SUSPECT_REPLY.test(text)) {
      this.recordInputSuspect("survived", text);
    }
    if (text.split(FOCUS_IN).join("").split(FOCUS_OUT).join("").length > 0) {
      for (const listener of this.inputListeners) {
        listener();
      }
    }
    // Peel off Selective Mouse Reporting probe replies and SGR wheel
    // reports before any other parsing — the rest of the pipeline would
    // otherwise treat them as junk key data.
    text = this.consumeSelectiveMouseSequences(text);
    // Strip every focus-in / focus-out marker before any other parsing.
    // The terminal can interleave them with normal input (e.g. a click
    // that focuses the window arrives as FOCUS_IN followed by the mouse
    // report) so we update state and pass the remaining bytes through.
    const focusResult = this.focus.consume(text);
    text = focusResult.text;
    if (focusResult.changed) {
      // Repaint so hovered blocks/banner-hits drop their bright
      // highlight while the terminal isn't focused (matches the
      // picker's focus-loss behavior).
      this.scheduleRepaint();
      for (const listener of this.terminalFocusListeners) {
        listener(this.focus.focused);
      }
    }
    if (text.length === 0) {
      return;
    }
    // While a paste is in progress, defer entirely to the segment
    // handler so the paste-end marker is still detected and LFs inside
    // pasted content aren't misinterpreted as Ctrl+Enter.
    if (this.pasteActive) {
      this.handleRawStdinSegment(text);
      return;
    }
    // ^Z (SUB, 0x1a) — raw mode swallowed VSUSP so the kernel never
    // sent SIGTSTP. Only treat a chunk that is *exactly* the SUB byte
    // as a suspend request, otherwise a 0x1a embedded in a paste/key
    // burst would trip it. No current binding consumes Ctrl+Z, so
    // dropping the byte when onSuspend is unset is harmless.
    if (text === "\x1a" && this.onSuspend) {
      this.onSuspend();
      return;
    }
    // Ctrl+Z under modifyOtherKeys=2 / kitty keyboard. WezTerm honors
    // both protocols (which we enable at screen.start), so ^Z arrives
    // as the escaped form instead of the bare 0x1a byte — tmux strips
    // these protocols which is why it works there. Match the same
    // "exact chunk" rule as the raw byte path so an embedded code in a
    // paste/key burst doesn't accidentally suspend.
    if (
      this.onSuspend &&
      (text === "\x1b[27;5;122~" || text === "\x1b[122;5u")
    ) {
      this.onSuspend();
      return;
    }
    // Ctrl-_ (== Ctrl-/) — byte 0x1f. Universal readline "undo" chord.
    // terminal-kit has no name for this byte, so we intercept the raw
    // chunk here and route it to ctrl-underscore. Alt+Ctrl-_ (the meta-
    // prefixed form, our redo binding) arrives as the two-byte ESC 0x1f
    // sequence — match exactly so an unrelated paste containing 0x1f
    // doesn't trip it.
    if (text === "\x1f") {
      this.onKey([{ type: "key", name: "ctrl-underscore" }]);
      return;
    }
    if (text === "\x1b\x1f" || text === "\x1b_") {
      this.onKey([{ type: "key", name: "alt-underscore" }]);
      return;
    }
    // Alt+Backspace — readline's word-kill-left chord. Most terminals
    // send ESC + DEL (0x7f); a few (older linux console, some emulators)
    // send ESC + BS (0x08). terminal-kit's keymap knows this too but its
    // recognizer only fires when both bytes arrive in the same stdin
    // read; latency in kitty / iTerm2 / muxed sessions can split them
    // across reads and the ESC/BS then get dispatched independently
    // (ESCAPE cancels a modal, BS deletes one char). Intercept BOTH the
    // exact two-byte chunk AND a chunk that STARTS with the pair (some
    // pastes concatenate it with follow-on bytes) so the binding fires
    // regardless of chunking.
    if (text === "\x1b\x7f" || text === "\x1b\x08") {
      this.onKey([{ type: "key", name: "alt-backspace" }]);
      return;
    }
    if (text.startsWith("\x1b\x7f") || text.startsWith("\x1b\x08")) {
      this.onKey([{ type: "key", name: "alt-backspace" }]);
      this.handleRawStdin(Buffer.from(text.slice(2), "binary"));
      return;
    }
    // Ctrl+Up / Ctrl+Down. terminal-kit only knows these for some TERM
    // values; under tmux-256color it drops them, so match the exact chunk.
    if (text === "\x1b[1;5A") {
      this.onKey([{ type: "key", name: "ctrl-up" }]);
      return;
    }
    if (text === "\x1b[1;5B") {
      this.onKey([{ type: "key", name: "ctrl-down" }]);
      return;
    }
    // Two families of "modified key" sequences leak through terminal-kit
    // because it doesn't parse them, and would otherwise insert literal
    // "[27;2;73~" / "[13;2u" etc. into the buffer:
    //   1. Legacy modifyOtherKeys CSI-27 form (\x1b[27;<mod>;<code>~).
    //      xterm with modifyOtherKeys=2 reports EVERY modified key this
    //      way — Shift+letter, Ctrl+letter, Shift+Enter, etc. Generalized
    //      handler in handleCsi27Stdin maps known combos to key events
    //      and injects unmapped printable+shift as text.
    //   2. Kitty keyboard protocol CSI-u form (\x1b[<code>;<mod>u).
    //      Parameterized; we match a regex and look up (codepoint,
    //      modifier).
    // Both get filtered here BEFORE terminal-kit sees them.
    if (/\x1b\[27;\d+;\d+~/.test(text)) {
      this.handleCsi27Stdin(text);
      return;
    }
    // If the chunk contains a bracketed-paste start marker, route to the
    // segment handler before the LF heuristic below — terminals like
    // wezterm deliver the whole paste (start marker + LF-separated
    // content + end marker) in a single read, and the LFs inside the
    // payload must not be interpreted as Ctrl+Enter.
    if (text.includes(PASTE_START)) {
      this.handleRawStdinSegment(text);
      return;
    }
    // Bare LF — universal fallback for terminals without modifyOtherKeys
    // / kitty protocol that still need a way to distinguish Ctrl+Enter
    // from plain Enter. But a chunk with multiple LF-separated non-empty
    // segments isn't a keypress — it's an unbracketed multi-line paste
    // (terminal didn't send \x1b[200~ markers). Treating each LF as a
    // Ctrl+Enter there would submit each line as its own prompt (and, if
    // a modal had been dismissed mid-chunk, leak the pasted text into the
    // buffer and fire a send). Route such chunks through the paste path
    // so the whole thing lands as one text insert with embedded newlines.
    if (text.includes("\x0a")) {
      const parts = text.split("\x0a");
      const nonEmpty = parts.filter((p) => p.length > 0).length;
      if (nonEmpty > 1) {
        this.onKey([{ type: "paste", text: text.replace(/\r/g, "") }]);
        return;
      }
      for (let i = 0; i < parts.length; i++) {
        if (parts[i]!.length > 0) {
          this.handleRawStdin(Buffer.from(parts[i]!, "binary"));
        }
        if (i < parts.length - 1) {
          this.onKey([{ type: "key", name: "ctrl-enter" }]);
        }
      }
      return;
    }
    if (text.includes("\x1b[") && /\x1b\[\d+(?:;\d+)?u/.test(text)) {
      this.handleCsiUStdin(text);
      return;
    }
    this.handleRawStdinSegment(text);
  }

  // Walk `text` extracting every legacy modifyOtherKeys CSI-27 sequence
  // (\x1b[27;<mod>;<code>~). Each match is dispatched through
  // mapCsiUToKeyName; unmapped printable codes with no modifier or
  // shift are injected as text (Shift+I -> "I"), so xterm's
  // modifyOtherKeys=2 echo doesn't leak escape sequences into the
  // prompt. Other unmapped combos (Ctrl+symbol etc.) are dropped.
  private handleCsi27Stdin(text: string): void {
    const csi27 = /\x1b\[27;(\d+);(\d+)~/g;
    let lastEnd = 0;
    let m: RegExpExecArray | null;
    while ((m = csi27.exec(text)) !== null) {
      if (m.index > lastEnd) {
        this.handleRawStdin(
          Buffer.from(text.slice(lastEnd, m.index), "binary"),
        );
      }
      const mod = parseInt(m[1]!, 10);
      const code = parseInt(m[2]!, 10);
      const name = mapCsiUToKeyName(code, mod);
      if (name !== null) {
        this.dispatchKeyName(name);
      } else if ((mod === 1 || mod === 2) && code >= 32 && code < 127) {
        // Printable ASCII with no modifier or shift — the user typed a
        // character. xterm reports the already-shifted codepoint in the
        // CSI-27 form, so Shift+i arrives as code=73 ('I') and we just
        // forward it as text.
        this.handleRawStdinSegment(String.fromCharCode(code));
      }
      lastEnd = m.index + m[0].length;
    }
    if (lastEnd < text.length) {
      this.handleRawStdin(Buffer.from(text.slice(lastEnd), "binary"));
    }
  }

  // Walk `text` extracting every kitty CSI-u sequence. Each non-CSI-u
  // span is recursed back into handleRawStdin so paste markers and
  // legacy-modifyOtherKeys sequences in the same chunk still get
  // handled; each matched CSI-u is mapped to a KeyEvent (or dropped if
  // unmapped). Caller has already verified at least one match exists.
  private handleCsiUStdin(text: string): void {
    const csiU = /\x1b\[(\d+)(?:;(\d+))?u/g;
    let lastEnd = 0;
    let m: RegExpExecArray | null;
    while ((m = csiU.exec(text)) !== null) {
      if (m.index > lastEnd) {
        this.handleRawStdin(
          Buffer.from(text.slice(lastEnd, m.index), "binary"),
        );
      }
      const code = parseInt(m[1]!, 10);
      const mod = m[2] !== undefined ? parseInt(m[2], 10) : 1;
      const name = mapCsiUToKeyName(code, mod);
      if (name !== null) {
        this.dispatchKeyName(name);
      }
      lastEnd = m.index + m[0].length;
    }
    if (lastEnd < text.length) {
      this.handleRawStdin(Buffer.from(text.slice(lastEnd), "binary"));
    }
  }

  // Inner stdin-segment handler — paste-marker detection and forwarding
  // to terminal-kit. Split out so shift-enter interception can call it
  // for the non-shift-enter portions of a mixed chunk.
  private handleRawStdinSegment(text: string): void {
    const startMarker = PASTE_START;
    const endMarker = PASTE_END;
    while (text.length > 0) {
      if (this.pasteActive) {
        const endIdx = text.indexOf(endMarker);
        if (endIdx === -1) {
          this.pasteBuffer += text;
          return;
        }
        this.pasteBuffer += text.slice(0, endIdx);
        text = text.slice(endIdx + endMarker.length);
        this.pasteActive = false;
        // Normalize line endings; some terminals deliver \r within
        // paste content even though the source had \n.
        const pasted = Buffer.from(this.pasteBuffer, "binary")
          .toString("utf-8")
          .replace(/\r\n?/g, "\n");
        this.pasteBuffer = "";
        // Drag-drop file paths arrive through the same bracketed-paste
        // channel as text — but the entire paste is just absolute
        // path(s) to image files. Strict match means "Here's
        // /tmp/foo.png" still pastes as text; only a pure-paths paste
        // becomes an attachment.
        const paths = parseImageDropPaste(pasted);
        if (paths !== null) {
          this.onKey([{ type: "attachment-paths", paths }]);
        } else {
          this.onKey([{ type: "paste", text: pasted }]);
        }
        continue;
      }
      const startIdx = text.indexOf(startMarker);
      if (startIdx === -1) {
        // No paste markers in this chunk — forward to terminal-kit as-is,
        // unless the chunk is a bare URL (some terminals deliver link
        // drag-drops outside of bracketed paste, where each char would
        // otherwise be processed as a keystroke and a trailing newline
        // would submit the prompt).
        const url = matchBareUrl(text);
        if (url !== null) {
          this.onKey([{ type: "paste", text: url }]);
        } else if (this.terminalKitStdinHandler) {
          this.terminalKitStdinHandler(Buffer.from(text, "binary"));
        }
        return;
      }
      if (startIdx > 0 && this.terminalKitStdinHandler) {
        this.terminalKitStdinHandler(
          Buffer.from(text.slice(0, startIdx), "binary"),
        );
      }
      text = text.slice(startIdx + startMarker.length);
      this.pasteActive = true;
    }
  }

  // Current terminal column count. Markdown rendering (parseAgentMarkdown,
  // tables in particular) consults this so a too-wide block lays out
  // narrowly enough that the screen-layer wrap is a no-op. Returns 0 if the
  // terminal hasn't reported a width yet, in which case callers should fall
  // back to natural-width formatting.
  // Returns the width available to *transcript content*, i.e. minus the
  // sidebar column when one is visible. Formatters (parseAgentMarkdown
  // tables, buildUnifiedDiff, the btw overlay buffer) bake this into the
  // FormattedLines they produce, which is why toggleSidebar() and the
  // resize handler have to trigger a re-render of those blocks and not
  // merely a re-wrap.
  width(): number {
    return this.contentWidth();
  }

  // Total terminal columns, ignoring the sidebar. Used by the chrome that
  // spans the full width regardless: both separators and the sessionbar.
  private termWidth(): number {
    return this.term.width || 0;
  }

  // Column count reserved by the sidebar: gutter + body + the one
  // rightmost column we never write. Zero when hidden. Auto-hides below
  // MIN_SIDEBAR_HOST_WIDTH: stealing 24 columns from a 70-column
  // transcript is a net loss, and silently yielding is friendlier than
  // refusing the keystroke.
  //
  // The trailing reserved column is not cosmetic. Writing into the last
  // terminal column latches the terminal's deferred-wrap flag, and the
  // next paint drops or shifts that glyph — which showed up as the
  // right-aligned gadget values losing their final character (the "s" of
  // an elapsed time, so "1m 32s" read as "1m 32"). Every other painter
  // here shaves a column for the same reason; see wrapOne's `room` and
  // picker.ts's rowMaxWidth.
  private sidebarReserved(): number {
    if (!this.sidebarVisible) {
      return 0;
    }
    const w = this.term.width || 0;
    if (w < MIN_SIDEBAR_HOST_WIDTH) {
      return 0;
    }
    const desired =
      this.sidebarConfiguredWidth ??
      Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.floor(w * 0.28)));
    // A configured width is honored as asked, bounded only so the column
    // can't consume the entire terminal. Auto-sizing stays well under half,
    // so the overlay mode below is only ever reached deliberately (a wide
    // pinned width) or on a cramped terminal.
    // The cap is on the RESERVED span, not the body: the gutter and the
    // untouched right column also come out of the transcript's share.
    const maxBody =
      w - MIN_VISIBLE_TRANSCRIPT - SIDEBAR_GUTTER - SIDEBAR_RIGHT_RESERVE;
    const capped = Math.min(desired, Math.max(SIDEBAR_MIN_WIDTH, maxBody));
    return capped + SIDEBAR_GUTTER + SIDEBAR_RIGHT_RESERVE;
  }

  // True when the column is wide enough that reflowing the transcript
  // around it stops being worthwhile, so it floats OVER the transcript
  // instead of narrowing it.
  //
  // The threshold is "the sidebar wants more than half the terminal".
  // Below it, reflowing gives the transcript a real column and losing the
  // width is worth it. Above it, the transcript would be squeezed into the
  // smaller half — rewrapping prose into ~35 columns costs far more
  // readability than temporarily covering its right-hand side, and the
  // transcript keeps its geometry so dismissing the sidebar restores the
  // previous view exactly instead of triggering another reflow.
  private sidebarOverlay(): boolean {
    const reserved = this.sidebarReserved();
    return reserved > 0 && reserved * 2 > (this.term.width || 0);
  }

  // First terminal column the sidebar paints into. Identical in both modes
  // — the column always hugs the right edge; the only difference is whether
  // the transcript's width was reduced to make room.
  private sidebarColumnStart(): number {
    const reserved = this.sidebarReserved();
    return reserved === 0 ? 0 : (this.term.width || 0) - reserved + 1;
  }

  private contentWidth(): number {
    const w = this.term.width || 0;
    // Overlay mode deliberately reports the FULL width: formatters bake
    // this into their line geometry, and the whole point is that nothing
    // re-wraps.
    return this.sidebarOverlay() ? w : Math.max(0, w - this.sidebarReserved());
  }

  // Rightmost column the transcript is actually VISIBLE in. In reflow mode
  // that's the content width; in overlay mode the transcript still occupies
  // the full row but its tail is hidden under the column, so hit-testing
  // and selection have to stop at the overlay's edge.
  private transcriptVisibleWidth(): number {
    const start = this.sidebarColumnStart();
    return start === 0 ? this.contentWidth() : start - 1;
  }

  // Body width inside the sidebar: reserved less the gutter and the
  // untouched rightmost column.
  private sidebarBodyWidth(): number {
    const reserved = this.sidebarReserved();
    return reserved === 0
      ? 0
      : reserved - SIDEBAR_GUTTER - SIDEBAR_RIGHT_RESERVE;
  }

  isSidebarVisible(): boolean {
    return this.sidebarVisible;
  }

  // True when the sidebar is on but suppressed by a too-narrow terminal.
  // app.ts surfaces this as a toast so ^S doesn't look like a no-op.
  isSidebarSuppressed(): boolean {
    return this.sidebarVisible && this.sidebarReserved() === 0;
  }

  // Whether the column is currently floating over the transcript rather
  // than narrowing it. Exposed for tests and for app.ts, which can skip the
  // width-sensitive re-render entirely in overlay mode — contentWidth
  // didn't change, so nothing needs re-formatting.
  isSidebarOverlay(): boolean {
    return this.sidebarOverlay();
  }

  setSidebarVisible(visible: boolean): void {
    if (this.sidebarVisible === visible) {
      return;
    }
    this.sidebarVisible = visible;
    this.lastSidebarClick = null;
    this.sidebarRowPaths.clear();
    this.sidebarRowDoubleActions.clear();
    this.sidebarRowActions.clear();
    this.sidebarRowLinks.clear();
    this.sidebarPages = {};
    this.sidebarScrollOffset = 0;
    this.sidebarOverflowRows = 0;
    // contentWidth changed, so every cached row signature and every
    // width-baked FormattedLine is stale. The caller (app.ts) re-renders
    // the width-sensitive blocks and then calls fullRedraw().
    this.sidebarRenderer.invalidate();
    this.painter.clearCache();
  }

  toggleSidebar(): boolean {
    this.setSidebarVisible(!this.sidebarVisible);
    return this.sidebarVisible;
  }

  setSidebarGadgets(ids: readonly string[]): void {
    this.sidebarRenderer.setGadgets(ids);
    this.scheduleRepaint();
  }

  // Registers config-driven process gadgets so setSidebarGadgets can
  // resolve their ids alongside the builtins. Called once at startup,
  // order relative to setSidebarGadgets doesn't matter — see
  // SidebarRenderer.setProcessGadgets.
  setSidebarProcessGadgets(configs: readonly ProcessGadgetEntry[]): void {
    this.sidebarRenderer.setProcessGadgets(configs.map(createProcessGadget));
    this.scheduleRepaint();
  }

  isSidebarGadgetConfigured(id: string): boolean {
    return this.sidebarRenderer.isConfigured(id);
  }

  // Whether a gadget is both configured AND currently unfolded — i.e.
  // whether its content is on screen. This is the gate app.ts polls
  // against: a folded gadget shows nothing, so paying to keep it current
  // (a git subprocess, a /proc walk) buys nothing.
  isSidebarGadgetActive(id: string): boolean {
    return (
      this.sidebarRenderer.isConfigured(id) && !this.sidebarCollapsed.has(id)
    );
  }

  // Fold or unfold a gadget. Returns the new state so the caller can act
  // on the transition — app.ts restarts that gadget's polling on unfold
  // rather than leaving it stale until the next slow tick.
  toggleSidebarGadgetCollapsed(id: string): boolean {
    const next = !this.sidebarCollapsed.has(id);
    if (next) {
      this.sidebarCollapsed.add(id);
    } else {
      this.sidebarCollapsed.delete(id);
    }
    // The block's row set changed, so its cached lines are stale and the
    // column's height budget has to be recomputed.
    this.sidebarRenderer.invalidate();
    this.onSidebarCollapseChange?.(id, next);
    return next;
  }

  setSidebarCollapsed(ids: Iterable<string>): void {
    this.sidebarCollapsed = new Set(ids);
    this.sidebarRenderer.invalidate();
  }

  sidebarCollapsedIds(): string[] {
    return [...this.sidebarCollapsed];
  }

  setSidebarBorder(border: SidebarBorder): void {
    if (this.sidebarBorder === border) {
      return;
    }
    this.sidebarBorder = border;
    // Border mode is part of the gadget cache key and changes the gutter
    // glyph on every row, so both caches have to go.
    this.sidebarRenderer.invalidate();
    this.painter.clearCache();
    this.scheduleRepaint();
  }

  setSidebarWidth(width: number | null): void {
    this.sidebarConfiguredWidth = width;
    this.painter.clearCache();
  }

  // Merge a partial snapshot. app.ts pushes deltas from the paths that
  // already track this state (usage-update, turn-complete, plan, tool
  // completion) rather than assembling a whole snapshot each time.
  // Whether the terminal has focus, per DECSET 1004. True when the terminal
  // never reports focus, since there is then nothing to go on.
  isTerminalFocused(): boolean {
    return this.focus.focused;
  }

  onTerminalFocusChange(listener: (focused: boolean) => void): () => void {
    this.terminalFocusListeners.add(listener);
    return () => this.terminalFocusListeners.delete(listener);
  }

  // Fires on every chunk of keyboard or mouse input; focus reports alone
  // are not input.
  onInput(listener: () => void): () => void {
    this.inputListeners.add(listener);
    return () => this.inputListeners.delete(listener);
  }

  setSidebarSnapshot(patch: Partial<SidebarSnapshot>): void {
    this.sidebarSnapshot = { ...this.sidebarSnapshot, ...patch };
    if (this.sidebarVisible) {
      this.scheduleRepaint();
    }
  }

  scriptOutputSnapshot(): ReadonlyMap<string, string> {
    return this.scriptOutputs;
  }

  sidebarCarry(): SidebarCarry {
    const { git, processOutputs, resources, scheduled } = this.sidebarSnapshot;
    return { git, processOutputs, resources, scheduled };
  }

  // One `script` slot entry's command finished (or failed/timed out).
  // null clears any previously cached output rather than leaving a stale
  // value on screen, matching "a field with nothing to say drops out".
  setScriptOutput(command: string, output: string | null): void {
    if (output === null) {
      if (!this.scriptOutputs.has(command)) {
        return;
      }
      this.scriptOutputs.delete(command);
    } else {
      if (this.scriptOutputs.get(command) === output) {
        return;
      }
      this.scriptOutputs.set(command, output);
    }
    this.scheduleRepaint();
  }

  // One process-gadget script command finished (or failed/timed out).
  // Same contract as setScriptOutput, but the output lives directly on the
  // sidebar snapshot (not a separate class field) since Gadget.render()
  // only ever sees SidebarSnapshot — mirrors how the git/resources gadgets
  // already get their data pushed in via setSidebarSnapshot.
  setProcessOutput(command: string, output: string | null): void {
    const current = this.sidebarSnapshot.processOutputs.get(command);
    if (output === null) {
      if (current === undefined) {
        return;
      }
      const next = new Map(this.sidebarSnapshot.processOutputs);
      next.delete(command);
      this.sidebarSnapshot = { ...this.sidebarSnapshot, processOutputs: next };
    } else {
      if (current === output) {
        return;
      }
      const next = new Map(this.sidebarSnapshot.processOutputs);
      next.set(command, output);
      this.sidebarSnapshot = { ...this.sidebarSnapshot, processOutputs: next };
    }
    if (this.sidebarVisible) {
      this.scheduleRepaint();
    }
  }

  appendLines(lines: FormattedLine[]): void {
    if (lines.length === 0) {
      return;
    }
    this.streamingActive = false;
    this.lines.push(...lines);
    this.trackLines(lines);
    this.adjustScrollForRowChange(this.wrappedRowsOfMany(lines));
    this.moveStickyToEnd();
    this.trimScrollback();
    this.scheduleRepaint();
  }

  appendLine(line: FormattedLine): void {
    this.streamingActive = false;
    this.lines.push(line);
    this.trackLine(line);
    this.adjustScrollForRowChange(this.wrappedRowsOf(line));
    this.moveStickyToEnd();
    this.trimScrollback();
    this.scheduleRepaint();
  }

  // When scrolled away from the bottom, shift scrollOffset to keep the
  // user's visible window anchored on the same content as the lines
  // array grows. `delta` is measured in WRAPPED ROWS — the same unit
  // scrollOffset uses — so a single logical line that wraps to N rows
  // contributes N, not 1. Counting logical lines here was the original
  // bug: any wrapped append would slide the view up by N−1 rows.
  private adjustScrollForRowChange(delta: number): void {
    if (delta === 0) {
      return;
    }
    if (this.scrollOffset > 0) {
      // Content landing mid-slide would shift the rows out from under an
      // animation whose target was computed against the old layout, so
      // settle the slide first and let the anchor adjustment apply to the
      // final offset like it would for any other stationary view.
      this.cancelSlide(true);
      this.scrollOffset = Math.max(0, this.scrollOffset + delta);
      return;
    }
    // scrollOffset reads 0 for the whole gap between starting a slide
    // (e.g. scrollToPrevTurn from the live tail) and its first animation
    // tick — the interval callback is what actually moves it, up to
    // SLIDE_FRAME_MS later. Content landing in that gap fell through the
    // branch above and left slideTarget pointing at a row count computed
    // against the pre-insertion layout, so the animation would land short
    // of the turn boundary it was headed for by exactly this delta.
    if (this.slideTimer !== null) {
      this.slideTarget = Math.max(0, this.slideTarget + delta);
    }
  }

  // Wrapped-row count for a single line at the current terminal width.
  // Reuses the wrap cache, and synchronises the cache's width with the
  // current width so a resize that hasn't yet been picked up by
  // drawScrollback can't return stale counts during an insert.
  private wrappedRowsOf(line: FormattedLine): number {
    const w = this.contentWidth();
    if (this.wrapCacheWidth !== w) {
      this.wrapCache.clear();
      this.wrapCacheWidth = w;
    }
    return this.wrapOne(line, w).length;
  }

  private wrappedRowsOfMany(lines: FormattedLine[]): number {
    let n = 0;
    for (const line of lines) {
      n += this.wrappedRowsOf(line);
    }
    return n;
  }

  private trackLine(line: FormattedLine): void {
    this.lineIds.set(line, this.nextLineId++);
  }

  private trackLines(lines: FormattedLine[]): void {
    for (const line of lines) {
      this.trackLine(line);
    }
  }

  private forgetLine(line: FormattedLine): void {
    const id = this.lineIds.get(line);
    if (id !== undefined) {
      this.wrapCache.delete(id);
    }
  }

  // Drop oldest lines once scrollback exceeds the configured cap. Removes
  // their wrap-cache entries and shifts keyedBlocks indices in sync;
  // blocks whose lines fully fell off the head are dropped (a later
  // upsert for that key will start a fresh block at the bottom).
  private trimScrollback(): void {
    if (this.prependStash !== null) {
      return;
    }
    const overflow = this.lines.length - this.maxScrollbackLines;
    if (overflow <= 0) {
      return;
    }
    const removed = this.lines.splice(0, overflow);
    for (const line of removed) {
      this.forgetLine(line);
    }
    this.invalidateSelectionIfTouches(removed);
    for (const [key, range] of [...this.keyedBlocks.entries()]) {
      range.start -= overflow;
      if (range.start < 0) {
        this.keyedBlocks.delete(key);
      }
    }
  }

  // Append-or-replace a single-line block keyed by `key`. Thin wrapper
  // around upsertLines for the common one-row case (tool calls).
  upsertLine(key: string, line: FormattedLine): void {
    this.upsertLines(key, [line]);
  }

  // Append-or-replace a contiguous block of lines keyed by `key`. First
  // call appends; later calls splice the new lines in over the previous
  // ones. If the block changes size, the start indices of any later keyed
  // blocks are shifted to stay in sync with the new `lines` array.
  upsertLines(key: string, newLines: FormattedLine[]): void {
    if (newLines.length === 0) {
      return;
    }
    // Stamp each line with its owning key so a click can resolve it back
    // to the block even after clearKey forgets the keyedBlocks entry (the
    // lines stay painted, carrying the stamp).
    for (const line of newLines) {
      line.blockKey = key;
    }
    const existing = this.keyedBlocks.get(key);
    // Only reset the streaming flag when this op actually disturbs the
    // last line of scrollback. Mid-array splices (e.g. the 5-second
    // tools-block elapsed tick happening while agent text streams
    // below) must NOT mark streaming as stopped, or the next chunk
    // would be treated as a fresh utterance and get a blank-line
    // separator inserted mid-message.
    let touchesEnd = false;
    let rowDelta = 0;
    if (existing) {
      const oldEnd = existing.start + existing.count;
      touchesEnd = oldEnd >= this.lines.length;
      const oldRows = this.wrappedRowsOfMany(
        this.lines.slice(existing.start, oldEnd),
      );
      const delta = newLines.length - existing.count;
      // Rewrite the block in place, reusing FormattedLine object
      // identities when a new line's content matches the old line at
      // the same index. Preserving identity keeps the line's id (and
      // any selection anchored on it) intact through streaming block
      // re-renders — otherwise every re-upsert would invalidate the
      // user's active selection via invalidateSelectionIfTouches.
      const oldSlice = this.lines.slice(existing.start, oldEnd);
      const merged: FormattedLine[] = new Array(newLines.length);
      const removed: FormattedLine[] = [];
      for (let i = 0; i < newLines.length; i++) {
        const oldLine = oldSlice[i];
        const newLine = newLines[i]!;
        if (oldLine !== undefined && sameRenderedLine(oldLine, newLine)) {
          merged[i] = oldLine;
        } else {
          if (oldLine !== undefined) {
            removed.push(oldLine);
          }
          merged[i] = newLine;
        }
      }
      for (let i = newLines.length; i < oldSlice.length; i++) {
        removed.push(oldSlice[i]!);
      }
      this.lines.splice(existing.start, existing.count, ...merged);
      for (const line of removed) {
        this.forgetLine(line);
      }
      for (const line of merged) {
        if (!this.lineIds.has(line)) {
          this.trackLine(line);
        }
      }
      this.invalidateSelectionIfTouches(removed);
      existing.count = newLines.length;
      if (delta !== 0) {
        for (const [k, range] of this.keyedBlocks) {
          if (k !== key && range.start > existing.start) {
            range.start += delta;
          }
        }
      }
      rowDelta = this.wrappedRowsOfMany(newLines) - oldRows;
    } else {
      // Appending a new block at the bottom always displaces whatever
      // was the last line.
      touchesEnd = true;
      this.keyedBlocks.set(key, {
        start: this.lines.length,
        count: newLines.length,
      });
      this.lines.push(...newLines);
      this.trackLines(newLines);
      rowDelta = this.wrappedRowsOfMany(newLines);
    }
    if (touchesEnd) {
      this.streamingActive = false;
    }
    this.adjustScrollForRowChange(rowDelta);
    // Upserting any non-sticky key may have pushed content past the
    // sticky block (new block tacked onto the end) — float the sticky
    // block back. Upserting the sticky key itself doesn't need this:
    // the splice happens at its existing position.
    if (key !== this.stickyBottomKey) {
      this.moveStickyToEnd();
    }
    this.trimScrollback();
    this.scheduleRepaint();
  }

  // Append fragments of a streaming message (e.g. agent_message_chunk). The
  // first fragment after a non-streaming event starts a new line; subsequent
  // fragments extend that line in place. Embedded newlines split into rows
  // (with a blank prefix on continuation rows so the gutter doesn't repeat).
  appendStreaming(
    text: string,
    prefix: string,
    bodyStyle: Style,
    prefixStyle?: Style,
  ): void {
    if (text.length === 0) {
      return;
    }
    const fragments = text.split("\n");
    const [first, ...rest] = fragments;
    let rowDelta = 0;
    if (this.streamingActive && this.lines.length > 0) {
      const last = this.lines[this.lines.length - 1];
      if (last) {
        // The in-place mutation can push the line over a wrap boundary,
        // so we measure rows before/after and account for the diff —
        // not just the new continuation lines below.
        const before = this.wrappedRowsOf(last);
        this.forgetLine(last);
        last.body += first ?? "";
        rowDelta += this.wrappedRowsOf(last) - before;
      }
    } else {
      // Fresh streaming utterance — insert a blank separator unless the
      // last line is already one, so successive agent messages (split by
      // tool calls, plan updates, thoughts, etc.) read as visually
      // distinct paragraphs instead of running together.
      if (this.lines.length > 0) {
        const last = this.lines[this.lines.length - 1];
        const isBlank =
          last && last.body === "" && (!last.prefix || last.prefix === "");
        if (!isBlank) {
          const sep: FormattedLine = { body: "" };
          this.lines.push(sep);
          this.trackLine(sep);
          rowDelta += this.wrappedRowsOf(sep);
        }
      }
      const initial: FormattedLine = {
        prefix,
        body: first ?? "",
        bodyStyle,
      };
      if (prefixStyle !== undefined) {
        initial.prefixStyle = prefixStyle;
      }
      this.lines.push(initial);
      this.trackLine(initial);
      rowDelta += this.wrappedRowsOf(initial);
    }
    const continuationPrefix = " ".repeat(prefix.length);
    for (const piece of rest) {
      const cont: FormattedLine = {
        prefix: continuationPrefix,
        body: piece,
        bodyStyle,
      };
      this.lines.push(cont);
      this.trackLine(cont);
      rowDelta += this.wrappedRowsOf(cont);
    }
    this.streamingActive = true;
    this.adjustScrollForRowChange(rowDelta);
    // The streaming chunk pushed lines onto the end of scrollback; if a
    // sticky block is set, slide it back to the bottom. This also resets
    // streamingActive — the next chunk starts a fresh line above the
    // sticky block rather than trying to extend a line that's no longer
    // the tail.
    this.moveStickyToEnd();
    this.trimScrollback();
    this.scheduleRepaint();
  }

  // Replace the slot contents for all three chrome rows. Called once at
  // startup from the resolved config; the built-in layout is the
  // fallback so a Screen built without config still renders.
  setBarConfig(barConfig: BarLayoutConfig): void {
    // "..." is resolved here, not per frame.
    this.barConfig = expandBarConfig(barConfig);
    this.scheduleRepaint();
  }

  setSessionbar(sessionbar: Partial<SessionInfo>): void {
    this.sessionbar = { ...this.sessionbar, ...sessionbar };
    this.syncWindowTitle();
    this.syncReportedCwd();
    // Same idea as syncWindowTitle, different consumer: tell the terminal
    // host which session this pane is showing. Inert with no host.
    reportSessionbar({
      sessionId: this.sessionbar.sessionId,
      agent: this.sessionbar.agent,
      title: this.sessionbar.title,
      model: this.sessionbar.model,
      costAmount: this.sessionbar.usage?.costAmount,
      // The session's cwd, not the pane process's — a host can only get
      // the latter, and it never changes on a session switch.
      cwd: this.sessionbar.cwd,
    });
    this.repaint();
  }

  // Push the current session title (or a generic fallback, for an untitled
  // session) to the host terminal via OSC 2. Supported by xterm/foot/
  // iTerm2/Alacritty/most modern emulators; ignored harmlessly elsewhere.
  private syncWindowTitle(): void {
    const title = this.sessionbar.title?.trim();
    const raw = title && title.length > 0 ? title : "New Hydra Session";
    const tagged = this.readonly ? `${raw} [VIEW ONLY]` : raw;
    // Strip control chars (including ESC) so a hostile title can't
    // close the escape sequence early and inject further sequences.
    const clean = tagged.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 200);
    if (clean === this.lastWindowTitle) {
      return;
    }
    this.lastWindowTitle = clean;
    writeControl(`\x1b]0;${clean}\x1b\\`);
  }

  clearWindowTitle(): void {
    this.lastWindowTitle = null;
    writeControl("\x1b]0;\x1b\\");
  }

  // Tell the host terminal which directory the *session* is in, via OSC 7.
  // See publishReportedCwd for why this is unconditional and why the host
  // can't work it out for itself.
  private syncReportedCwd(): void {
    const cwd = this.sessionbar.cwd?.trim();
    if (!cwd) {
      return;
    }
    if (cwd === this.lastReportedCwd) {
      return;
    }
    this.lastReportedCwd = cwd;
    publishReportedCwd(cwd, { remote: isRemoteSession(this.sessionbar) });
  }

  setBanner(banner: Partial<BannerState>): void {
    this.banner = { ...this.banner, ...banner };
    this.syncProgressIndicator();
    // Same idea as writeProgressIndicator, different consumer. This runs
    // at 1Hz while a turn is in flight (the elapsed clock), so the report
    // reporter dedupes on derived state rather than on being called.
    reportBanner({ status: this.banner.status, queued: this.banner.queued });
    this.syncedPartialRepaint(() => this.drawBanner());
  }

  // Wrap a partial repaint (banner-only, prompt-only, etc.) in a
  // synchronized-output bracket so the row swap is atomic on terminals
  // that support DEC 2026. Cursor movement (moveTo) is buffered inside
  // BSU/ESU, so the cursor appears at its final placeCursor position
  // without visibly visiting intermediate rows. We intentionally do NOT
  // hide the cursor here: ?25l/h (cursor visibility) is terminal *state*
  // applied immediately rather than buffered, so hiding inside a BSU/ESU
  // block causes a visible blink (cursor disappears → frame commits →
  // cursor reappears) on every banner tick — worse than any skitter.
  private syncedPartialRepaint(paint: () => void): void {
    // Mirrors paintRow's started-guard: a stale timer tick (banner
    // elapsed-time, notification timeout) firing after stop() must not
    // bleed BSU / ESU sequences to the host shell.
    if (!this.started) {
      return;
    }
    if (this.repaintPaused > 0) {
      this.repaintPending = true;
      return;
    }
    withSync(() => {
      this.term.hideCursor();
      paint();
      this.placeCursor();
    });
  }

  currentModeId(): string | undefined {
    return this.banner.currentMode;
  }

  // The live session title, as the sessionbar has it. Undefined when the
  // session has none yet (a fresh session before the first prompt seeds
  // one), which callers seeding a rename field treat as an empty field.
  sessionTitle(): string | undefined {
    return this.sessionbar.title;
  }

  // OSC 9;4 progress-bar control. State 3 = indeterminate (pulsing
  // taskbar / dock badge while a turn is running); state 4 = paused, drawn
  // as a solid amber bar, used while a permission prompt is waiting on the
  // user; state 0 = remove. ConEmu-flavor sequence, supported by Windows
  // Terminal, WezTerm, Ghostty, Konsole, Black Box, Rio, and others;
  // ignored harmlessly by terminals that don't implement it. Windows
  // Terminal 1.25 raised no toast for OSC 9, 777 or 99, so the amber bar is
  // the "needs you" signal that reaches the taskbar while the window is in
  // the background. Disabled entirely when tui.progressIndicator is false.
  private syncProgressIndicator(): void {
    if (this.permissionPrompt !== null) {
      this.writeProgressIndicator(4);
      return;
    }
    this.writeProgressIndicator(this.banner.status === "busy" ? 3 : 0);
  }

  private writeProgressIndicator(state: 0 | 3 | 4): void {
    if (!this.started) {
      return;
    }
    if (!this.progressIndicatorEnabled) {
      return;
    }
    if (state === this.lastProgressState) {
      return;
    }
    this.lastProgressState = state;
    // A paused bar with no value renders empty; 100 fills it.
    process.stdout.write(`\x1b]9;4;${state === 4 ? "4;100" : state}\x1b\\`);
  }

  // Transient right-side banner message. Cleared automatically after
  // durationMs (default 4s). Each call resets the timer, so rapid
  // successive notifications coalesce on the latest text. Active
  // scrollback / prompt-history search indicators take priority over
  // notifications, so a notification queued during search is held
  // behind it and visible once search exits — unless its timer fires
  // first, in which case it's dropped.
  notify(text: string, durationMs = 4000): void {
    if (this.bannerNotificationTimer) {
      clearTimeout(this.bannerNotificationTimer);
    }
    this.bannerNotification = text;
    this.bannerNotificationTimer = setTimeout(() => {
      this.bannerNotification = null;
      this.bannerNotificationTimer = null;
      this.syncedPartialRepaint(() => this.drawBanner());
    }, durationMs);
    this.syncedPartialRepaint(() => this.drawBanner());
  }

  // Persistent compaction status indicator shown in the right-side banner
  // slot (lower priority than search and transient notify). Pass null to
  // clear. Does not use a timer — the caller is responsible for clearing
  // when the phase ends (or when a transient notify supersedes it).
  setCompactionIndicator(text: string | null): void {
    if (this.compactionIndicator === text) {
      return;
    }
    this.compactionIndicator = text;
    this.syncedPartialRepaint(() => this.drawBanner());
  }

  // Persistent fork-synthesis status indicator shown in the right-side
  // banner slot (higher priority than compaction, lower than search and
  // transient notify). Pass null to clear. Does not use a timer — the
  // caller is responsible for clearing when synthesis completes or fails.
  setSynthesisIndicator(text: string | null): void {
    if (this.synthesisIndicator === text) {
      return;
    }
    this.synthesisIndicator = text;
    this.syncedPartialRepaint(() => this.drawBanner());
  }

  // Persistent workspace-transition indicator. Ranks above synthesis and
  // compaction: those run in the background and the session stays usable
  // through them, whereas a workspace move is replacing the agent under
  // the user and is the thing they just asked for. Caller clears it.
  //
  // Third indicator with an identical shape to the other two. If a
  // fourth arrives, replace all of them with a keyed map rather than
  // adding another field and another branch in bannerRightContent.
  setWorkspaceIndicator(text: string | null): void {
    if (this.workspaceIndicator === text) {
      return;
    }
    this.workspaceIndicator = text;
    this.syncedPartialRepaint(() => this.drawBanner());
  }

  // Runtime toggle for terminal mouse capture. With capture on, the
  // wheel drives scrollback but text selection requires shift+drag
  // (terminals route mouse events to the app). With capture off, plain
  // click-drag selects text but the wheel does nothing in the app —
  // use PgUp/PgDn for scrollback instead. Bound to ^X so users can
  // flip on demand without a config reload + restart. Idempotent.
  //
  // Re-issuing grabInput() reinstalls terminal-kit's own stdin "data"
  // listener, so we have to redo the same listener swap that
  // installBracketedPaste() did at startup — otherwise our raw handler
  // and terminal-kit's both fire for every keystroke (each character
  // appears twice in the prompt).
  setMouseEnabled(enabled: boolean): void {
    if (this.mouseEnabled === enabled) {
      return;
    }
    this.mouseEnabled = enabled;
    if (!this.started) {
      return;
    }
    if (enabled) {
      this.term.grabInput({ mouse: "drag" });
      this.term.on("mouse", this.mouseHandler);
    } else {
      this.term.off("mouse", this.mouseHandler);
      this.term.grabInput(true);
    }
    writeDebugLine({ src: "grab", site: "setMouseEnabled", on: true, mouse: enabled });
    this.reclaimStdinAfterGrabInput();
  }

  // After a grabInput() re-issue, terminal-kit has put its own "data"
  // listener back on stdin. Pull it back off and reinstall hydra's
  // rawStdinHandler — keeping the captured terminal-kit handler so our
  // bracketed-paste extractor can still delegate non-paste bytes to it.
  // No-op if installBracketedPaste() hasn't run yet (start() does it
  // before any toggle path can reach here).
  private reclaimStdinAfterGrabInput(): void {
    if (this.terminalKitStdinHandler === null) {
      return;
    }
    const t = this.term as unknown as {
      stdin: NodeJS.ReadableStream;
      onStdin: (chunk: Buffer) => void;
    };
    if (!t.stdin || typeof t.onStdin !== "function") {
      return;
    }
    // Refresh the captured reference — grabInput may have bound a new
    // closure even if it's functionally equivalent.
    this.terminalKitStdinHandler = t.onStdin;
    t.stdin.removeListener("data", t.onStdin);
    // Defensive: ensure rawStdinHandler isn't doubled either, in case
    // some future code path re-adds it.
    t.stdin.removeListener("data", this.rawStdinHandler);
    t.stdin.on("data", this.rawStdinHandler);
  }

  isMouseEnabled(): boolean {
    return this.mouseEnabled;
  }

  // Runtime toggle for the in-app selection feature. Independent of
  // mouse capture: downstream interaction code consults this flag
  // before treating press/drag/release as a selection gesture, so
  // turning it off restores native terminal selection (when mouse
  // capture is off) or shift+drag (when mouse capture is on)
  // without disturbing wheel-scrollback or any other mouse plumbing.
  setInAppSelectionEnabled(enabled: boolean): void {
    this.inAppSelectionEnabled = enabled;
  }

  isInAppSelectionEnabled(): boolean {
    return this.inAppSelectionEnabled;
  }

  // Set the active source-anchored selection. Endpoints are
  // {sourceLineId, offset} as produced by resolveCellToSource (T5).
  // The pair is normalized so the caller can pass them in either
  // order — useful for click+drag where anchor/focus order depends on
  // drag direction. A degenerate selection (anchor === focus) is
  // dropped: a zero-width highlight has nothing to paint and only
  // costs a repaint.
  setSelection(
    a: { sourceLineId: number; offset: number },
    b: { sourceLineId: number; offset: number },
  ): void {
    // Order by DISPLAY position (array index), not raw id — ids aren't
    // monotonic with on-screen order once a block has been re-rendered.
    const ia = this.lineIndexById(a.sourceLineId);
    const ib = this.lineIndexById(b.sourceLineId);
    const before = ia < ib || (ia === ib && a.offset <= b.offset);
    const start = before ? a : b;
    const end = before ? b : a;
    if (start.sourceLineId === end.sourceLineId && start.offset === end.offset) {
      this.clearSelection();
      return;
    }
    const next = {
      startLineId: start.sourceLineId,
      startOffset: start.offset,
      endLineId: end.sourceLineId,
      endOffset: end.offset,
    };
    const cur = this.selection;
    if (
      cur &&
      cur.startLineId === next.startLineId &&
      cur.startOffset === next.startOffset &&
      cur.endLineId === next.endLineId &&
      cur.endOffset === next.endOffset
    ) {
      return;
    }
    this.selection = next;
    this.repaint();
  }

  clearSelection(): void {
    if (this.selection === null) {
      return;
    }
    this.selection = null;
    this.repaint();
  }

  hasSelection(): boolean {
    return this.selection !== null;
  }

  getSelection(): {
    start: { sourceLineId: number; offset: number };
    end: { sourceLineId: number; offset: number };
  } | null {
    if (this.selection === null) {
      return null;
    }
    return {
      start: { sourceLineId: this.selection.startLineId, offset: this.selection.startOffset },
      end: { sourceLineId: this.selection.endLineId, offset: this.selection.endOffset },
    };
  }

  // Return the endpoint of the current selection farthest (in display
  // order) from `pos`, so shift+click can extend a selection toward
  // the click position by pinning the opposite end as the new anchor.
  // Returns null when there is no active selection or either endpoint
  // no longer resolves to a live source line.
  private farEndpointFrom(
    pos: { sourceLineId: number; offset: number },
  ): { sourceLineId: number; offset: number } | null {
    if (this.selection === null) {
      return null;
    }
    const sel = this.selection;
    const iPos = this.lineIndexById(pos.sourceLineId);
    const iStart = this.lineIndexById(sel.startLineId);
    const iEnd = this.lineIndexById(sel.endLineId);
    if (iPos < 0 || iStart < 0 || iEnd < 0) {
      return null;
    }
    // Compare (lineIndex, offset) tuples so same-line selections tie-
    // break by offset — otherwise same-line endpoints tie on line
    // distance and shift+click below the selection would collapse it.
    const cmp = (aIdx: number, aOff: number, bIdx: number, bOff: number): number => {
      if (aIdx !== bIdx) return aIdx - bIdx;
      return aOff - bOff;
    };
    const posVsStart = cmp(iPos, pos.offset, iStart, sel.startOffset);
    const posVsEnd = cmp(iPos, pos.offset, iEnd, sel.endOffset);
    // Click before both endpoints → anchor at end. Click after both →
    // anchor at start. Click inside [start, end] → pick the endpoint
    // that is FARTHER (shrink toward click) so the gesture always
    // grows the selection toward the click position when possible.
    if (posVsStart <= 0) {
      return { sourceLineId: sel.endLineId, offset: sel.endOffset };
    }
    if (posVsEnd >= 0) {
      return { sourceLineId: sel.startLineId, offset: sel.startOffset };
    }
    const distStart = Math.abs(iPos - iStart) * 1e6 +
      Math.abs(pos.offset - sel.startOffset);
    const distEnd = Math.abs(iPos - iEnd) * 1e6 +
      Math.abs(pos.offset - sel.endOffset);
    if (distEnd >= distStart) {
      return { sourceLineId: sel.endLineId, offset: sel.endOffset };
    }
    return { sourceLineId: sel.startLineId, offset: sel.startOffset };
  }

  // Extract the active selection as plain text suitable for the
  // clipboard: slice each covered source line at the selection's
  // start/end offsets (partial first/last, full middle lines), join
  // with '\n', strip ANSI styling escapes so a highlighted code-block
  // body doesn't leak SGR bytes into the clipboard. Returns "" when
  // there is no active selection or the selection's lines are no
  // longer in scrollback (e.g. pruned by trimScrollback between
  // setSelection and the extract). The returned string contains no
  // trailing newline.
  getSelectionText(): string {
    const ext = this.selectionLineBounds();
    if (ext === null) {
      return "";
    }
    const out: string[] = [];
    // Walk in DISPLAY order (array index), not id order: a re-rendered
    // block sits at a low index but carries high ids, so an id-range scan
    // would pull in unrelated lines and miss selected ones.
    for (let i = ext.loIdx; i <= ext.hiIdx; i++) {
      const line = this.displayLineAt(i);
      if (!line) {
        continue;
      }
      const id = this.lineIds.get(line);
      const bounds = id === undefined ? undefined : ext.byId.get(id);
      if (!bounds) {
        continue;
      }
      const rawBody = line.body ?? "";
      let piece = rawBody.slice(bounds.start, bounds.end);
      // Styled bodies carry inline SGR spans, so
      // `^X` / `^[...]` spans and OSC 8 hyperlink framing are visually
      // zero-width but sit in the source as code units. Offsets land on
      // escape boundaries (segment-aware, OSC-8-aware), so the slice
      // contains whole SGR / OSC 8 sequences only; strip them so the
      // clipboard carries the visible characters alone. Ansi-flagged
      // bodies (syntax-highlighted code fences) get the same treatment:
      // matchEscapeAt now recognizes CSI SGR spans as zero-width, so
      // segment-aware offsets land on visible-cell boundaries here too.
      if (bodyStyleCarriesEscapes(line.bodyStyle) || line.ansi) {
        piece = stripEscapes(piece);
      }
      out.push(piece);
    }
    return out.join("\n");
  }

  // Resolve the active selection into display order. Line ids are stable
  // identifiers but NOT ordered by display position (a streaming block
  // re-rendered via upsertLines is reassigned higher ids while keeping its
  // original, higher-up array slot), so the selection extent must be
  // computed from array indices. Returns the inclusive index range plus a
  // per-line-id map of the selected [start,end) offset window (full body
  // for interior lines) and whether the selection continues past it.
  //
  // Hidden lines (folded runs, and thoughts while hideThoughts is on) are
  // excluded: they occupy no row on screen, so a drag across them never
  // showed the user their text and the clipboard must not carry it either.
  private selectionLineBounds(): {
    loIdx: number;
    hiIdx: number;
    byId: Map<number, { start: number; end: number; toEnd: boolean }>;
  } | null {
    const sel = this.selection;
    if (sel === null) {
      return null;
    }
    const i1 = this.lineIndexById(sel.startLineId);
    const i2 = this.lineIndexById(sel.endLineId);
    if (i1 === -1 || i2 === -1) {
      return null;
    }
    let loIdx = i1;
    let hiIdx = i2;
    let loOff = sel.startOffset;
    let hiOff = sel.endOffset;
    if (i1 > i2) {
      loIdx = i2;
      hiIdx = i1;
      loOff = sel.endOffset;
      hiOff = sel.startOffset;
    }
    const byId = new Map<
      number,
      { start: number; end: number; toEnd: boolean }
    >();
    // Last visible index in the range: `toEnd` means "the selection carries
    // on past this line", which for the trailing highlight has to be judged
    // against the last row actually painted, not the last array slot.
    let lastVisible = -1;
    for (let i = hiIdx; i >= loIdx; i--) {
      const line = this.displayLineAt(i);
      if (line && !this.isHiddenLine(line)) {
        lastVisible = i;
        break;
      }
    }
    for (let i = loIdx; i <= hiIdx; i++) {
      const line = this.displayLineAt(i);
      if (!line || this.isHiddenLine(line)) {
        continue;
      }
      const id = this.lineIds.get(line);
      if (id === undefined) {
        continue;
      }
      const bodyLen = (line.body ?? "").length;
      const start = i === loIdx ? Math.max(0, Math.min(bodyLen, loOff)) : 0;
      const end = i === hiIdx ? Math.max(0, Math.min(bodyLen, hiOff)) : bodyLen;
      byId.set(id, { start, end, toEnd: i < lastVisible });
    }
    return { loIdx, hiIdx, byId };
  }

  // For a wrapped chunk, returns the [start, end) code-unit range
  // within chunk.body that the active selection covers, plus a flag
  // indicating the selection extends to (or past) the end of this
  // chunk's source-line tail. Returns null when the chunk is outside
  // the selection or when no selection is active. ANSI-bodied chunks
  // are skipped — escape bytes inflate code-unit math and would land
  // the highlight in the wrong cells.
  private selectionRangeForChunk(
    line: FormattedLine,
  ): { start: number; end: number; toEndOfLine: boolean } | null {
    if (this.selection === null) {
      return null;
    }
    // Membership + per-line offset window come from the display-ordered
    // map — never compare raw line ids for order. drawScrollback caches it
    // once per paint; fall back to computing it if we're called outside a
    // paint (e.g. directly in tests).
    const bounds =
      this.selectionRenderBounds ?? this.selectionLineBounds()?.byId ?? null;
    if (bounds === null) {
      return null;
    }
    const origin = this.wrapOrigin.get(line);
    if (!origin) {
      return null;
    }
    const lineSel = bounds.get(origin.sourceLineId);
    if (!lineSel) {
      return null;
    }
    // Intersect the line's selected window with this chunk's source
    // window [sourceColOffset, sourceColEnd). For ansi lines sourceColEnd
    // is recorded explicitly during wrap because wrap-ansi may inject
    // synthetic SGR prefixes into chunk.body that don't correspond to
    // any source position, so chunkStart + chunk.body.length overshoots.
    const chunkStart = origin.sourceColOffset;
    const shift = origin.bodyDisplayShift ?? 0;
    const chunkEnd =
      origin.sourceColEnd ?? chunkStart + line.body.length - shift;
    const interStart = Math.max(lineSel.start, chunkStart);
    const interEnd = Math.min(lineSel.end, chunkEnd);
    if (interEnd <= interStart) {
      return null;
    }
    let bStart: number;
    let bEnd: number;
    if (origin.sourceColEnd !== undefined) {
      // Ansi chunk: translate source-code-unit offsets into chunk.body
      // code-unit offsets by counting visible characters. chunk.body may
      // have an SGR prefix + syntax-highlight spans that don't appear at
      // the matching source positions, so direct subtraction is wrong.
      const src = this.sourceBodyForId(origin.sourceLineId);
      if (src === null) {
        return null;
      }
      const vLeft = countVisibleChars(src, chunkStart, interStart);
      const vSel = countVisibleChars(src, interStart, interEnd);
      // Body's leading `shift` chars are pure display padding, skip them
      // before walking visible chars in the body.
      bStart = skipVisibleChars(line.body, shift, vLeft);
      bEnd = skipVisibleChars(line.body, bStart, vSel);
    } else {
      bStart = interStart - chunkStart + shift;
      bEnd = interEnd - chunkStart + shift;
    }
    return {
      start: bStart,
      end: bEnd,
      // True iff the selection extends past this chunk's end into
      // continuation chunks or to a later source line. drives whether
      // the fillRow padding should also be highlighted so a multi-row
      // selection reads as a continuous band rather than a jagged
      // right edge.
      toEndOfLine: lineSel.toEnd || lineSel.end > chunkEnd,
    };
  }

  private sourceBodyForId(id: number): string | null {
    const idx = this.lineIndexById(id);
    if (idx === -1) {
      return null;
    }
    return this.displayLineAt(idx)?.body ?? null;
  }

  // Pushed by the app each onKey tick to reflect prompt-history
  // reverse-search state in the banner — the only place that mode's
  // query is visible. Pass null when not searching.
  setBannerSearchIndicator(text: string | null): void {
    if (this.bannerSearchIndicator === text) {
      return;
    }
    this.bannerSearchIndicator = text;
    this.syncedPartialRepaint(() => this.drawBanner());
  }

  // Computes what (if anything) the right-side banner slot should show
  // this paint. Priority: scrollback search term > prompt-history
  // indicator > notification. Scrollback gets a "N/M" counter suffix
  // since the user can't see which match they're on from the highlight
  // alone; prompt-history's match is visible in the buffer, so no
  // counter needed there.
  private bannerRightContent(): {
    text: string;
    kind: "search" | "notify" | "synthesis" | "compaction" | "workspace";
  } | null {
    if (this.scrollbackSearch !== null) {
      const sb = this.scrollbackSearch;
      const counter =
        sb.matches.length > 0
          ? ` ${sb.matchIndex + 1}/${sb.matches.length}`
          : sb.term.length === 0
            ? ""
            : " 0/0";
      return { text: `/ ${sb.term}${counter}`, kind: "search" };
    }
    if (this.bannerSearchIndicator !== null) {
      return { text: `/ ${this.bannerSearchIndicator}`, kind: "search" };
    }
    if (this.bannerNotification !== null) {
      return { text: this.bannerNotification, kind: "notify" };
    }
    if (this.workspaceIndicator !== null) {
      return { text: this.workspaceIndicator, kind: "workspace" };
    }
    if (this.synthesisIndicator !== null) {
      return { text: this.synthesisIndicator, kind: "synthesis" };
    }
    if (this.compactionIndicator !== null) {
      return { text: this.compactionIndicator, kind: "compaction" };
    }
    return null;
  }

  clearScrollback(): void {
    this.lines = [];
    this.keyedBlocks.clear();
    this.wrapCache.clear();
    this.wrapCacheWidth = 0;
    this.streamingActive = false;
    this.scrollOffset = 0;
    if (this.selection !== null) {
      this.selection = null;
    }
    this.repaint();
  }

  // After a mutation that removed FormattedLines from this.lines, drop
  // the active selection if either endpoint pointed at one of the
  // removed lines — keeps "selection becomes invalid when source lines
  // are pruned or edited in place" honest. Cheap: O(removed) WeakMap
  // lookups, no full-scrollback scan.
  private invalidateSelectionIfTouches(removed: FormattedLine[]): void {
    if (this.selection === null) {
      return;
    }
    for (const line of removed) {
      const id = this.lineIds.get(line);
      if (
        id !== undefined &&
        (id === this.selection.startLineId || id === this.selection.endLineId)
      ) {
        this.selection = null;
        return;
      }
    }
  }

  // Toggle visibility of agent-thought lines without removing them from
  // storage. Idempotent — repeated calls with the same value are no-ops.
  // Reveals are immediate (a repaint runs) so the user sees thoughts
  // appear / disappear the moment they press ^T.
  setHideThoughts(hide: boolean): void {
    if (this.hideThoughts === hide) {
      return;
    }
    this.hideThoughts = hide;
    this.repaint();
  }

  // Forget an upsert key without touching scrollback. The next upsertLines
  // for this key will append at the bottom instead of splicing in place —
  // used to scope a logical block (e.g. an agent's plan) to one turn so
  // the next turn starts a fresh block below.
  clearKey(key: string): void {
    this.keyedBlocks.delete(key);
  }

  // Whether a keyed block currently exists in scrollback.
  hasKey(key: string): boolean {
    return this.keyedBlocks.has(key);
  }

  // Splice a keyed block's lines out of scrollback entirely (unlike
  // clearKey, which only forgets the key but leaves the lines painted).
  // Later blocks' start indices shift up by the removed count so they
  // stay aligned with the lines array. No-op if the key is unknown.
  removeKey(key: string): void {
    const block = this.keyedBlocks.get(key);
    if (!block) {
      return;
    }
    const end = block.start + block.count;
    const touchesEnd = end >= this.lines.length;
    const removedRows = this.wrappedRowsOfMany(
      this.lines.slice(block.start, end),
    );
    const removed = this.lines.splice(block.start, block.count);
    for (const line of removed) {
      this.forgetLine(line);
    }
    this.invalidateSelectionIfTouches(removed);
    this.keyedBlocks.delete(key);
    for (const [k, range] of this.keyedBlocks) {
      if (k !== key && range.start > block.start) {
        range.start -= block.count;
      }
    }
    if (touchesEnd) {
      this.streamingActive = false;
    }
    this.adjustScrollForRowChange(-removedRows);
    this.moveStickyToEnd();
    this.scheduleRepaint();
  }

  // Mark `key` as the sticky-bottom block. While set, whenever new content
  // lands after the block's lines (appendLines / appendStreaming / a new
  // upserted block) the screen floats this block back to the end so it
  // remains the last thing in scrollback. Pass null to disable. The key
  // doesn't need to refer to an existing block — the float is a no-op
  // until a block with that key is upserted.
  setStickyBottomKey(key: string | null): void {
    this.stickyBottomKey = key;
    this.moveStickyToEnd();
    this.scheduleRepaint();
  }

  // If a sticky-bottom block is configured and isn't already at the tail,
  // splice it out and re-push it at the end. Indices of the other keyed
  // blocks that sat after the sticky block shift up by sticky.count to
  // stay aligned with the lines array. Resets streamingActive because the
  // last line is now part of the sticky block — extending the buried
  // streaming line in place would corrupt the sticky content.
  private moveStickyToEnd(): void {
    if (this.stickyBottomKey === null) {
      return;
    }
    const sticky = this.keyedBlocks.get(this.stickyBottomKey);
    if (!sticky) {
      return;
    }
    const stickyEnd = sticky.start + sticky.count;
    if (stickyEnd >= this.lines.length) {
      return;
    }
    const stickyLines = this.lines.splice(sticky.start, sticky.count);
    for (const [k, range] of this.keyedBlocks) {
      if (k === this.stickyBottomKey) {
        continue;
      }
      if (range.start >= stickyEnd) {
        range.start -= sticky.count;
      }
    }
    sticky.start = this.lines.length;
    this.lines.push(...stickyLines);
    this.streamingActive = false;
  }

  // Splice a keyed block's lines out of scrollback entirely and drop the
  // key. Used when a placeholder block (e.g. "thinking…" with no tool
  // calls ever fired) shouldn't be kept as a historical artifact after
  // its turn ends. Indices of later keyed blocks are shifted in step
  // with the splice so they continue to point at the right rows.
  removeBlock(key: string): void {
    const existing = this.keyedBlocks.get(key);
    if (!existing) {
      return;
    }
    const touchesEnd =
      existing.start + existing.count >= this.lines.length;
    // Count wrapped rows before splicing so cached entries still
    // resolve; forgetLine below would clear them.
    const removedRows = this.wrappedRowsOfMany(
      this.lines.slice(existing.start, existing.start + existing.count),
    );
    const removed = this.lines.splice(existing.start, existing.count);
    for (const line of removed) {
      this.forgetLine(line);
    }
    this.invalidateSelectionIfTouches(removed);
    this.keyedBlocks.delete(key);
    for (const [, range] of this.keyedBlocks) {
      if (range.start > existing.start) {
        range.start -= existing.count;
      }
    }
    if (touchesEnd) {
      this.streamingActive = false;
    }
    this.adjustScrollForRowChange(-removedRows);
    this.scheduleRepaint();
  }

  // Among `candidates`, return the maximal run of keyed blocks that is
  // visually contiguous with `key` — i.e. consecutive (sorted by scrollback
  // position) with no OTHER keyed block lying between neighbours. Unkeyed
  // lines between members (e.g. separators) don't break contiguity. Used to
  // group thought blocks that were split by tool calls (the tools block
  // updates in place elsewhere, so the thoughts stay adjacent in
  // scrollback). Returns [] if `key` isn't a live keyed block.
  contiguousRun(key: string, candidates: Set<string>): string[] {
    if (!this.keyedBlocks.has(key)) {
      return [];
    }
    // Candidate blocks that currently exist, sorted by scrollback position.
    const members = [...candidates]
      .map((k) => {
        const b = this.keyedBlocks.get(k);
        return b ? { key: k, start: b.start, count: b.count } : null;
      })
      .filter((m): m is { key: string; start: number; count: number } => m !== null)
      .sort((a, b) => a.start - b.start);
    const idx = members.findIndex((m) => m.key === key);
    if (idx < 0) {
      return [];
    }
    // Is there any keyed block (not in `candidates`) occupying a position
    // strictly between the end of `a` and the start of `b`?
    const foreignBetween = (aEnd: number, bStart: number): boolean => {
      for (const [k, range] of this.keyedBlocks) {
        if (candidates.has(k)) {
          continue;
        }
        if (range.start >= aEnd && range.start < bStart) {
          return true;
        }
      }
      return false;
    };
    let lo = idx;
    while (
      lo > 0 &&
      !foreignBetween(
        members[lo - 1]!.start + members[lo - 1]!.count,
        members[lo]!.start,
      )
    ) {
      lo--;
    }
    let hi = idx;
    while (
      hi < members.length - 1 &&
      !foreignBetween(
        members[hi]!.start + members[hi]!.count,
        members[hi + 1]!.start,
      )
    ) {
      hi++;
    }
    return members.slice(lo, hi + 1).map((m) => m.key);
  }

  // Fold or unfold a contiguous run of blocks. When collapsing, the first
  // block's content is replaced with `leadLines` (e.g. a single "Thoughts"
  // line) and every line after it through the end of the last block — the
  // secondary blocks plus the separators between them — is marked
  // `collapsed` so it's skipped at draw time (the keyed blocks and their
  // lines stay in place, so nothing has to be re-inserted). When expanding,
  // the first block is restored to `leadLines` (its full content) and the
  // trailing range is un-marked. `runKeys` must be ordered by scrollback
  // position (as returned by contiguousRun).
  setRunCollapsed(
    runKeys: string[],
    collapsed: boolean,
    leadLines: FormattedLine[],
  ): void {
    if (runKeys.length === 0) {
      return;
    }
    const firstKey = runKeys[0]!;
    if (!this.keyedBlocks.has(firstKey)) {
      return;
    }
    // Replace the lead block's content first (handles splice + index shift
    // + line tracking + blockKey stamping for the lead line).
    this.upsertLines(firstKey, leadLines);
    const first = this.keyedBlocks.get(firstKey)!;
    // End of the last block in the run, after the lead-block resize.
    let lastEnd = first.start + first.count;
    for (const k of runKeys) {
      const b = this.keyedBlocks.get(k);
      if (b) {
        lastEnd = Math.max(lastEnd, b.start + b.count);
      }
    }
    for (let i = first.start + first.count; i < lastEnd; i++) {
      const line = this.lines[i];
      if (line) {
        line.collapsed = collapsed;
      }
    }
    this.scheduleRepaint();
  }

  redraw(): void {
    this.repaint();
  }

  // Forced clean-slate repaint. Drops the per-row signature cache, the
  // window-title cache, the wrap cache, and clears the terminal before
  // painting. Wired to ^L so the user can recover when something has
  // corrupted the visible state and the per-row sig check otherwise
  // short-circuits the re-emit.
  fullRedraw(): void {
    this.painter.clearCache();
    this.lastWindowTitle = null;
    this.wrapCache.clear();
    this.wrapCacheWidth = 0;
    // Re-assert DECAWM-off in case something turned it back on.
    writeControl(AUTOWRAP_OFF);
    this.term.clear();
    this.repaint();
  }

  // While paused, append* methods buffer state but don't repaint. Calls are
  // counter-based so they nest safely. Resume triggers exactly one repaint
  // if any was requested while paused.
  pauseRepaint(): void {
    this.repaintPaused += 1;
  }

  resumeRepaint(): void {
    if (this.repaintPaused === 0) {
      return;
    }
    this.repaintPaused -= 1;
    if (this.repaintPaused === 0 && this.repaintPending) {
      this.repaintPending = false;
      this.repaint();
    }
  }

  setQueuedPrompts(texts: string[]): void {
    this.queuedTexts = [...texts];
    this.lastQueueEditingIndex = this.dispatcher.state().queueIndex;
    this.repaint();
  }

  // Force an immediate full repaint, bypassing the content throttle. For
  // user-driven actions (e.g. click-to-toggle a block) that must feel
  // instant rather than wait out the throttle window.
  repaintNow(): void {
    this.repaint();
  }

  // While a permission prompt is active, the prompt area is replaced with
  // an interactive options list. Pass null to dismiss.
  setPermissionPrompt(spec: PermissionPromptSpec | null): void {
    if (spec !== null && this.permissionPrompt === null) {
      this.clearSelection();
      // Start the arm timer on APPEARANCE only. The app re-pushes a spec on
      // every arrow key, and restarting it there would make the modal
      // unclickable for as long as you kept navigating.
      this.permissionArmedAt = Date.now();
    }
    this.permissionPrompt = spec ? { ...spec } : null;
    if (spec === null) {
      this.permissionRowHits.clear();
      this.permissionHintHits = [];
      this.permissionRegion = null;
      this.permissionPressHit = null;
    }
    // The one signal neither the session bar nor the banner carries;
    // A host renders it as `blocked`, which is what drives its attention
    // rollup.
    reportPermission(this.permissionPrompt !== null);
    this.syncProgressIndicator();
    this.repaint();
  }

  // Form modal (^O options, ^Q questions, the title field, the config
  // choosers). Takes over the prompt area like the permission modal. Pass
  // null to dismiss.
  setFormPrompt(spec: FormPromptSpec | null): void {
    if (spec !== null && this.formPrompt === null) {
      this.clearSelection();
    }
    this.formPrompt = spec
      ? { ...spec, rows: spec.rows.map((r) => ({ ...r })) }
      : null;
    if (spec === null) {
      this.clearFormHits();
      // Next form starts with a fresh window rather than inheriting this
      // one's scroll position.
      this.formWindowKey = null;
      this.formWindowTop = 0;
    }
    this.repaint();
  }

  private clearFormHits(): void {
    this.formRowHits.clear();
    this.formHintHits = [];
    this.formRegion = null;
    this.formPressHit = null;
  }

  isFormPromptActive(): boolean {
    return this.formPrompt !== null;
  }

  // Two-line confirmation modal that takes over the prompt area. Pass
  // null to dismiss. Currently unused — kept as a generic primitive for
  // any future modal that needs a question + hint footer.
  setConfirmPrompt(spec: ConfirmPromptSpec | null): void {
    if (spec !== null && this.confirmPrompt === null) {
      this.clearSelection();
    }
    this.confirmPrompt = spec ? { ...spec } : null;
    this.repaint();
  }

  isCompactionPromptActive(): boolean {
    return this.compactionPrompt !== null;
  }

  // Read-only view of the current spec for callers that need to cycle
  // the selection (TUI key handler) or check which option is active.
  compactionPromptSpec(): CompactionPromptSpec | null {
    return this.compactionPrompt ? { ...this.compactionPrompt } : null;
  }

  // Compaction prompt shown once per attach when the unsummarized tail
  // is large enough that the daemon's shouldCompact heuristic fires.
  // Pass null to dismiss.
  setCompactionPrompt(spec: CompactionPromptSpec | null): void {
    if (spec !== null && this.compactionPrompt === null) {
      this.clearSelection();
      // Arm on APPEARANCE only — the app re-pushes a spec on every arrow
      // key, and restarting the timer there would keep the modal
      // unclickable for as long as you kept navigating.
      this.compactionArmedAt = Date.now();
    }
    this.compactionPrompt = spec ? { ...spec } : null;
    if (spec === null) {
      this.compactionRowHits.clear();
      this.compactionHintHits = [];
      this.compactionRegion = null;
      this.compactionPressHit = null;
    }
    this.repaint();
  }

  // Multi-row help cheatsheet that takes over the prompt area. Used by
  // the ^G hotkey to surface every binding without dropping the user
  // out of the session. Pass null to dismiss.
  setHelpPrompt(spec: HelpPromptSpec | null): void {
    if (spec !== null && this.helpPrompt === null) {
      this.clearSelection();
    }
    this.helpPrompt = spec
      ? { ...spec, entries: [...spec.entries] }
      : null;
    if (spec === null) {
      this.helpRegion = null;
      this.helpPressed = false;
    }
    this.repaint();
  }

  isHelpPromptActive(): boolean {
    return this.helpPrompt !== null;
  }

  // Open a bottom-of-screen overlay pane. `opts.height` is the MAX rows
  // the overlay may grow to (default 12); actual height auto-sizes to
  // (1 header + content rows). When content is empty, the overlay
  // reserves zero rows and the prompt-above separator carries the btw
  // label instead, so a still-waiting /btw doesn't leave a yawning empty
  // pane on screen.
  openBtwOverlay(opts?: { height?: number }): void {
    const maxHeight = opts?.height ?? 12;
    this.btwOverlayOpen = true;
    this.btwOverlayMaxHeight = maxHeight;
    this.focusedPane = "btw";
    this.invalidateSelectionIfTouches(this.btwOverlayLines);
    this.btwOverlayLines = [];
    this.btwOverlayScroll = 0;
    this.btwOverlaySessionId = null;
    this.btwOverlayUsage = undefined;
    this.scheduleRepaint();
  }

  // Update the overlay's session-id / usage snapshot, both surfaced in
  // the overlay header. Fields are independently optional so the caller
  // can set just one (e.g. sessionId once at fork-attach time, usage
  // repeatedly as usage_update events arrive). Pass `null` for sessionId
  // to clear it. Idempotent for unchanged values.
  setBtwOverlayMeta(meta: { sessionId?: string | null; usage?: UsageState }): void {
    let changed = false;
    if (meta.sessionId !== undefined && this.btwOverlaySessionId !== meta.sessionId) {
      this.btwOverlaySessionId = meta.sessionId;
      changed = true;
    }
    if (meta.usage !== undefined) {
      const prev = this.btwOverlayUsage;
      const next = meta.usage;
      if (
        !prev ||
        prev.used !== next.used ||
        prev.size !== next.size ||
        prev.costAmount !== next.costAmount ||
        prev.costCurrency !== next.costCurrency
      ) {
        this.btwOverlayUsage = { ...next };
        changed = true;
      }
    }
    if (changed) {
      this.scheduleRepaint();
    }
  }

  // Replace the overlay's content lines. Only the LAST (rows-1) entries
  // are visible at any given time (auto-height caps content to fit).
  // FormattedLine retains bodyStyle/fillRow so the overlay paints user
  // turns / tool labels / agent text with the same styling as the main
  // transcript.
  setBtwOverlayContent(lines: FormattedLine[]): void {
    if (this.btwOverlayLines.length === lines.length) {
      let identical = true;
      for (let i = 0; i < lines.length; i++) {
        if (this.btwOverlayLines[i] !== lines[i]) {
          identical = false;
          break;
        }
      }
      if (identical) {
        return;
      }
    }
    const prevLen = this.btwOverlayLines.length;
    const prev = this.btwOverlayLines;
    this.btwOverlayLines = [...lines];
    // Overlay lines join the same id space as the transcript so their
    // wrapped chunks get wrapOrigin entries — which is what makes them
    // resolvable by the selection gesture. Ids are per-object and the
    // overlay buffer always splices in FRESH FormattedLines (it never
    // mutates one in place), so an id never outlives the body it was
    // assigned to. Lines that survive the splice keep their id, and with
    // it any selection anchored on them.
    for (const line of this.btwOverlayLines) {
      if (this.lineIds.get(line) === undefined) {
        this.trackLine(line);
        this.uncachedWrap.add(line);
      }
    }
    // A streaming re-parse replaces the lines the selection pointed at;
    // same rule as the transcript's in-place rewrites.
    const kept = new Set(this.btwOverlayLines);
    this.invalidateSelectionIfTouches(prev.filter((l) => !kept.has(l)));
    // Scrolled away from the tail: shift the window by the rows the append
    // added so the user keeps looking at the same content while the fork
    // streams, mirroring adjustScrollForRowChange on the transcript. Only
    // the newly-appended lines are measured — an in-place rewrite of the
    // last block (streaming re-parse, tool_call_update) can still nudge the
    // view by a row or two, which is cheaper than re-wrapping the buffer on
    // every chunk.
    if (this.btwOverlayScroll > 0 && lines.length > prevLen) {
      const w = this.term.width;
      let grew = 0;
      for (let i = prevLen; i < this.btwOverlayLines.length; i++) {
        const line = this.btwOverlayLines[i]!;
        if (!this.isHiddenLine(line)) {
          grew += w > 4 ? this.wrapOne(line, w).length : 1;
        }
      }
      this.btwOverlayScroll += grew;
    }
    this.scheduleRepaint();
  }

  // Update the overlay's status label and style. The label is rendered in
  // the header ("── btw [<label>] ──") and the `style` drives the colour:
  // running → yellow, done → green, cancelled → dim, errored → red.
  setBtwOverlayStatus(s: { label: string; style: "busy" | "done" | "cancelled" | "errored" }): void {
    const sameLabel = this.btwOverlayLabel === s.label;
    const sameStyle = this.btwOverlayStatus === s.style;
    if (sameLabel && sameStyle) {
      return;
    }
    this.btwOverlayLabel = s.label;
    this.btwOverlayStatus = s.style;
    this.scheduleRepaint();
  }

  // Close the overlay pane, returning layout to its default state.
  // Content (lines, meta, status) is intentionally PRESERVED so a
  // subsequent `/btw` with no args can re-summon the same pane without
  // losing its scrollback. A fresh `/btw <prompt>` clears it via
  // openBtwOverlay().
  closeBtwOverlay(): void {
    if (!this.btwOverlayOpen) {
      return;
    }
    this.btwOverlayOpen = false;
    // Content survives the close, but the rows don't: a selection anchored
    // in the pane would otherwise sit in a surface nobody can see (and
    // still copy on the next finalize).
    this.invalidateSelectionIfTouches(this.btwOverlayLines);
    // Stale until the next paint proves otherwise — a wheel notch landing
    // in the gap before that repaint must not still find the pane here.
    this.btwOverlayRegion = null;
    this.focusedPane = "main";
    this.scheduleRepaint();
  }

  // Re-show a previously-closed overlay pane along with its retained
  // content. Returns true if there was something to reopen, false if no
  // prior /btw has populated the buffer in this session.
  reopenBtwOverlay(): boolean {
    if (this.btwOverlayOpen) {
      return true;
    }
    if (this.btwOverlayLines.length === 0) {
      return false;
    }
    this.btwOverlayOpen = true;
    this.focusedPane = "btw";
    this.scheduleRepaint();
    return true;
  }

  getBtwOverlayState(): {
    open: boolean;
    usage: UsageState | undefined;
    label: string;
    style: "busy" | "done" | "cancelled" | "errored";
  } {
    return {
      open: this.btwOverlayOpen,
      usage: this.btwOverlayUsage ? { ...this.btwOverlayUsage } : undefined,
      label: this.btwOverlayLabel,
      style: this.btwOverlayStatus,
    };
  }

  hasBtwOverlayHistory(): boolean {
    return this.btwOverlayLines.length > 0;
  }

  // Toggle which pane is focused (main ↔ btw). Only has a visual effect
  // when the overlay is open — the focus indicator on the header flips.
  toggleFocusedPane(): void {
    this.focusedPane = this.focusedPane === "main" ? "btw" : "main";
    this.scheduleRepaint();
  }

  getFocusedPane(): "main" | "btw" {
    return this.focusedPane;
  }

  isOverlayOpen(): boolean {
    return this.btwOverlayOpen;
  }

  // Slash-command completion list shown directly above the separator. App
  // calls this after each keystroke; pass [] to dismiss. Suppressed when
  // the permission modal is active (the modal owns the prompt area).
  setCompletions(items: CompletionItem[]): void {
    const same =
      items.length === this.completions.length &&
      items.every((c, i) => {
        const prev = this.completions[i];
        return (
          prev !== undefined &&
          prev.name === c.name &&
          prev.description === c.description &&
          prev.selected === c.selected
        );
      });
    if (same) {
      return;
    }
    this.completions = [...items];
    this.repaint();
  }

  // Adds a blank spacer line to the scrollback, but only if scrollback is
  // non-empty and the last "real" line isn't already a spacer. Idempotent
  // so callers can request it freely at turn boundaries. When a sticky
  // block sits at the tail, the separator is inserted directly above it
  // and the "is there already a separator" check looks at the line above
  // the sticky block instead of the array tail. The sticky block's own
  // first line (if blank) doesn't count: that blank floats with the
  // plan to its eventual tail position, and the separator we're adding
  // here is for whatever content is *about* to be appended (which will
  // land at sticky.start and push the plan back via moveStickyToEnd).
  // `bodyStyle` tags the inserted blank so a draw-time filter can drop it
  // together with the block it precedes. Thoughts pass "thought" so the ^T
  // hide-thoughts filter removes the gap above a hidden thought instead of
  // leaving an orphaned blank line in scrollback.
  ensureSeparator(bodyStyle?: Style): void {
    if (this.lines.length === 0) {
      return;
    }
    const sticky =
      this.stickyBottomKey !== null
        ? this.keyedBlocks.get(this.stickyBottomKey)
        : undefined;
    const stickyAtEnd =
      sticky !== undefined &&
      sticky.start + sticky.count === this.lines.length;
    const probeIdx = stickyAtEnd
      ? (sticky as { start: number }).start - 1
      : this.lines.length - 1;
    if (probeIdx < 0) {
      return;
    }
    const probe = this.lines[probeIdx];
    if (probe && probe.body === "" && (probe.prefix === undefined || probe.prefix === "")) {
      return;
    }
    const sep: FormattedLine = { body: "" };
    if (bodyStyle !== undefined) {
      sep.bodyStyle = bodyStyle;
    }
    if (stickyAtEnd) {
      this.lines.splice((sticky as { start: number }).start, 0, sep);
      (sticky as { start: number }).start += 1;
    } else {
      this.lines.push(sep);
    }
    this.trackLine(sep);
    this.streamingActive = false;
    this.adjustScrollForRowChange(this.wrappedRowsOf(sep));
    this.trimScrollback();
    this.scheduleRepaint();
  }

  // The dispatcher is the source of truth for prompt state. If the prompt
  // row count changed (alt+enter added a line, backspace joined two), the
  // separator and scrollback bottom shift, so we need a full repaint;
  // otherwise an in-place prompt redraw is enough. (Queued-zone changes
  // already trigger a full repaint via setQueuedPrompts.) Queue-edit
  // navigation may also change which queued row is marked, so check
  // for that and redraw just that zone in-place. Wrap the per-keystroke
  // paint in withSync + hide the cursor so the user doesn't see it walk
  // across the prompt row each frame before snapping back to the typing
  // position; placeCursor + hideCursor(false) restore it at the end.
  refreshPrompt(): void {
    if (this.promptRows() !== this.lastPromptRows) {
      this.repaint();
      return;
    }
    this.syncedPartialRepaint(() => {
      const editingIndex = this.dispatcher.state().queueIndex;
      if (editingIndex !== this.lastQueueEditingIndex) {
        this.lastQueueEditingIndex = editingIndex;
        this.drawQueuedZone();
      }
      this.drawPrompt();
    });
  }

  private handleKey(name: string, data: { isCharacter?: boolean }): void {
    if (keyTraceEnabled()) {
      writeDebugLine({ tag: "key", name, isChar: !!data.isCharacter });
    }
    if (data.isCharacter && this.chordMatcher.completes(name)) {
      this.dispatchKeyName(name);
      return;
    }
    if (data.isCharacter) {
      // A stray chord prefix must never eat the character typed right
      // after it — clear the pending state and let the character through
      // unconditionally rather than routing it through the chord matcher.
      this.chordMatcher.clear();
      this.onKey([{ type: "char", ch: name }]);
      return;
    }
    // Keyboard scroll-back navigation. Mouse wheel is handled separately
    // via the "mouse" event channel — see handleMouse.
    if (this.formPrompt !== null && (name === "PAGE_UP" || name === "PAGE_DOWN")) {
      this.chordMatcher.clear();
      this.onKey([{ type: "key", name: name === "PAGE_UP" ? "page-up" : "page-down" }]);
      return;
    }
    if (name === "PAGE_UP") {
      this.chordMatcher.clear();
      this.userScrollBy(this.scrollPageSize());
      return;
    }
    if (name === "PAGE_DOWN") {
      this.chordMatcher.clear();
      this.scrollBy(-this.scrollPageSize());
      return;
    }
    // Alt+PgUp / Alt+PgDn move by turn instead of by page, landing the
    // turn's user prompt on the top row.
    if (name === "ALT_PAGE_UP") {
      this.chordMatcher.clear();
      this.scrollToPrevTurn();
      return;
    }
    if (name === "ALT_PAGE_DOWN") {
      this.chordMatcher.clear();
      this.scrollToNextTurn();
      return;
    }
    const mapped = mapKeyName(name);
    if (mapped) {
      this.dispatchKeyName(mapped);
      return;
    }
    // A Ctrl chord that maps to nothing is dropped here. That is exactly
    // the moment the cheatsheet earns its keep, so a miss teaches instead
    // of failing silently. KeyName is a closed union of bound keys, so
    // "unbound" is only observable at this point, not downstream.
    //
    // In practice this is Ctrl+Arrow, Ctrl+Space, Ctrl+Home/End and the
    // Ctrl+Fn row — all present in terminal-kit's xterm keymap and none of
    // them in mapKeyName. Note it cannot be exercised through
    // scripts/tui-capture.mjs: under tmux TERM is screen-*, terminal-kit
    // has no termconfig for that and falls back to none.js, whose keymap
    // has no CTRL_* entries at all.
    if (name.startsWith("CTRL_")) {
      this.chordMatcher.clear();
      this.revealHints();
    }
  }

  // Single funnel for every already-mapped KeyName, regardless of which of
  // the three producers (terminal-kit's "key" event via mapKeyName, or the
  // CSI-27 / CSI-u raw-stdin paths via mapCsiUToKeyName) resolved it. Runs
  // the chord matcher so a registered prefix (e.g. ctrl-x) arms instead of
  // firing immediately, and an unmatched completion aborts silently rather
  // than leaking a half-chord to the dispatcher.
  private dispatchKeyName(name: string): void {
    const result = this.chordMatcher.feed(name);
    switch (result.kind) {
      case "pass":
        // Only user chords resolve to a spec containing a space.
        this.onKey([
          result.token.includes(" ")
            ? { type: "hotkey", name: result.token }
            : { type: "key", name: result.token as KeyName },
        ]);
        return;
      case "armed":
        return;
      case "aborted":
        // Same feedback as an unbound Ctrl chord — the keypress did
        // nothing, so surface what does work.
        this.revealHints();
        return;
    }
  }

  private handleMouse(name: string, data?: unknown): void {
    // terminal-kit emits MOUSE_WHEEL_{UP,DOWN}, MOUSE_LEFT_BUTTON_*,
    // MOUSE_RIGHT_BUTTON_*, MOUSE_MIDDLE_BUTTON_*, and (with grabInput
    // mouse: "drag") MOUSE_DRAG on the "mouse" event channel, not "key".
    // Wheel events keep their existing scrollback behaviour and are NOT
    // forwarded to onMouse.
    if (name === "MOUSE_WHEEL_UP" || name === "MOUSE_WHEEL_DOWN") {
      const delta = name === "MOUSE_WHEEL_UP" ? 3 : -3;
      // Wheel over the sidebar scrolls the sidebar, not the transcript —
      // the pointer is the disambiguator, same as any tiled UI. Falls
      // through to the transcript when the column isn't scrollable, so a
      // wheel over a short sidebar still does the useful thing instead of
      // nothing.
      const wheelCell = this.mouseCell(data);
      // Wheel over the open modal walks its rows. Scrolling the transcript
      // underneath while a chooser is up would be answering the wrong
      // question, and a long model list is exactly what you'd want to
      // wheel through.
      if (wheelCell !== null && this.isFormCell(wheelCell.y)) {
        this.stepFormCursor(name === "MOUSE_WHEEL_UP" ? -3 : 3);
        return;
      }
      if (wheelCell !== null && this.isCompactionCell(wheelCell.y)) {
        this.stepCompactionCursor(name === "MOUSE_WHEEL_UP" ? -1 : 1);
        return;
      }
      if (
        wheelCell !== null &&
        this.isSidebarCell(wheelCell.x, wheelCell.y) &&
        this.scrollSidebarBy(delta)
      ) {
        return;
      }
      // Wheel over the btw pane scrolls the fork's output, not the
      // transcript behind it — same pointer-disambiguates rule as the
      // sidebar, and same fall-through when the pane has nothing hidden.
      if (
        wheelCell !== null &&
        this.isBtwOverlayCell(wheelCell.y) &&
        this.scrollBtwOverlayBy(delta)
      ) {
        return;
      }
      this.userScrollBy(delta);
      return;
    }
    // When the terminal window doesn't have keyboard focus, drop every
    // button-related mouse event. The click that's about to give us
    // focus shouldn't also fire a banner action / block click /
    // selection start. Motion and drag still flow through so the
    // pointer-shape diff stays accurate. The first FOCUS_IN that
    // follows the focusing click will flip focus back to
    // true for the next event.
    const unfocused = this.focus.shouldDropButtonEvent();
    if (
      unfocused &&
      (name.endsWith("_PRESSED") ||
        name.endsWith("_RELEASED") ||
        name === "MOUSE_MOTION" ||
        name === "MOUSE_DRAG")
    ) {
      return;
    }
    const cell = this.mouseCell(data);
    // Classify the event for the public onMouse surface. Coordinates are
    // 1-based (terminal-kit native) — see MouseEvent docstring.
    const button = mouseButtonFromEventName(name);
    let kind: MouseEvent["kind"] | null = null;
    if (name === "MOUSE_DRAG" || name === "MOUSE_MOTION") {
      kind = "move";
    } else if (name.endsWith("_PRESSED")) {
      kind = "press";
    } else if (name.endsWith("_RELEASED")) {
      kind = "release";
    }
    if (kind !== null && cell !== null && this.onMouse) {
      this.onMouse({ kind, button, x: cell.x, y: cell.y, name });
    }
    // Hover feedback for every bar field, not just the hint chunks: the
    // token swap says "this is a target" and the OS pointer shape
    // reinforces it when the field actually does something.
    const barRegion = cell !== null ? this.barHitAt(cell.x, cell.y) : null;
    if (kind === "move") {
      const newHover = barRegion?.id ?? null;
      // The columns the help hints occupy on the composer's bottom rule
      // reveal them when collapsed. Resolved as a span, not a hit region —
      // see composerBottomRow / hintZoneStart.
      const onHintZone =
        cell !== null &&
        cell.y === this.composerBottomRow &&
        this.hintZoneStart !== null &&
        cell.x >= this.hintZoneStart;
      const revealChanged = this.trackHintHover(onHintZone);
      if (newHover !== this.hoveredBarHit || revealChanged) {
        this.hoveredBarHit = newHover;
        this.syncedPartialRepaint(() => this.drawBars());
      }
      if (barRegion !== null) {
        this.setPointerShape(
          barRegion.action !== "none" || barRegion.doubleAction !== "none"
            ? "pointer"
            : "default",
        );
      }
      // Permission modal: hover selects the option under the pointer, so
      // the keyboard and the mouse agree on what Enter would submit.
      if (cell !== null && this.isPermissionCell(cell.y)) {
        const hit = this.permissionHitAt(cell.x, cell.y);
        this.setPointerShape(hit !== null ? "pointer" : "default");
        if (
          hit !== null &&
          hit.kind === "option" &&
          this.permissionPrompt !== null &&
          hit.index !== this.permissionPrompt.selectedIndex
        ) {
          this.onPermissionClick?.({
            kind: "option",
            index: hit.index,
            select: true,
          });
        }
      }
      // Compaction modal: same rule as the permission modal it borrows
      // its layout from.
      if (cell !== null && this.isCompactionCell(cell.y)) {
        const hit = this.compactionHitAt(cell.x, cell.y);
        this.setPointerShape(hit !== null ? "pointer" : "default");
        if (
          hit !== null &&
          hit.kind === "option" &&
          this.compactionPrompt !== null &&
          hit.index !== this.compactionPrompt.selectedIndex
        ) {
          this.onCompactionClick?.({
            kind: "option",
            index: hit.index,
            select: true,
          });
        }
      }
      // Same affordance inside the form modal: its rows and hint words are
      // targets, and the pointer shape is the only thing that says so.
      if (cell !== null && this.isFormCell(cell.y)) {
        const hit = this.formHitAt(cell.x, cell.y);
        this.setPointerShape(hit !== null ? "pointer" : "default");
        // Hover moves the highlight, the way a menu does, so the row under
        // the pointer is the row a keypress would act on. Guarded on an
        // actual change: motion events arrive per cell, and each one
        // otherwise rebuilds and repaints the whole form.
        if (
          hit !== null &&
          hit.kind === "row" &&
          this.formPrompt !== null &&
          hit.row !== this.formPrompt.selectedIndex
        ) {
          this.onFormClick?.({ kind: "row", row: hit.row, select: true });
        }
      }
    }
    // Update the OS pointer-shape based on what's under the pointer.
    // Any motion/press event with a valid cell drives the diff —
    // releases are skipped because they imply the user just confirmed
    // intent on whatever the press already armed. keyAtRow !== null
    // means the row belongs to a clickable scrollback block; that's
    // exactly the affordance we want to surface.
    // Hover is resolved per ROW, so without a column check the pointer
    // moving sideways into the sidebar leaves the transcript row it came
    // from lit up — and in overlay mode that row is literally underneath
    // the column. Treat any cell at or past the sidebar's first column
    // (the gutter included: it belongs to the column, not the transcript)
    // as "off the transcript", the same bound resolveCellToSource uses.
    // A bar row passes the column test below (the bars span the full
    // width) but is not transcript. Without this the transcript branch
    // would immediately reset the pointer shape the bar just set.
    const overTranscript =
      cell !== null &&
      barRegion === null &&
      this.barHits.get(cell.y) === undefined &&
      cell.x >= 1 &&
      cell.x <= this.transcriptVisibleWidth();
    if (cell !== null && overTranscript && kind !== "release") {
      const rawInfo = this.keyAndSubAtRow(cell.y);
      // agent_message blocks carry a blockKey only so streaming chunks
      // can re-render in place via upsertLines — they have no click or
      // hover affordance. Treat them as unkeyed for pointer-shape and
      // hover-highlight purposes so child thought/code spans don't
      // flash a hover background when the pointer drifts across them.
      let info =
        rawInfo !== null && rawInfo.key.startsWith("agent:") ? null : rawInfo;
      // Sticky-run resolution: if the pointer landed on an unkeyed row
      // but is sandwiched between two rows whose keys both belong to
      // the current hoveredRunKeys, treat it as still hovering the
      // run. This keeps the highlight continuous across the blank
      // separator between two contiguous thoughts (or any other run
      // grouping onHoverRun defines) rather than blinking off every
      // time the pointer crosses the gap.
      if (
        info === null &&
        kind === "move" &&
        this.hoveredRunKeys !== null &&
        this.hoveredBlockKey !== null
      ) {
        const above = this.nearestKeyAboveRow(cell.y);
        const below = this.nearestKeyBelowRow(cell.y);
        if (
          above !== null &&
          below !== null &&
          this.hoveredRunKeys.has(above) &&
          this.hoveredRunKeys.has(below)
        ) {
          info = { key: this.hoveredBlockKey, sub: null };
        }
      }
      this.setPointerShape(info !== null ? "pointer" : "default");
      if (kind === "move") {
        const newKey = info?.key ?? null;
        const newSub = info?.sub ?? null;
        if (newKey !== this.hoveredBlockKey || newSub !== this.hoveredSubKey) {
          this.hoveredBlockKey = newKey;
          this.hoveredSubKey = newSub;
          this.hoveredRunKeys =
            newKey !== null && this.onHoverRun
              ? (this.onHoverRun(newKey) ?? null)
              : null;
          this.syncedPartialRepaint(() => this.drawScrollback());
        }
      }
    } else if (kind === "move") {
      // Off the transcript entirely — no cell at all, or the pointer is
      // over the sidebar. Drop the highlight and the pointer shape with
      // it: a hand cursor over the column would advertise a click target
      // that the transcript's hit-testing has already stopped answering
      // for.
      if (cell !== null && !overTranscript) {
        this.setPointerShape("default");
      }
      if (
        this.hoveredBlockKey !== null ||
        this.hoveredSubKey !== null ||
        this.hoveredRunKeys !== null
      ) {
        this.hoveredBlockKey = null;
        this.hoveredSubKey = null;
        this.hoveredRunKeys = null;
        this.syncedPartialRepaint(() => this.drawScrollback());
      }
    }
    // Left-click on a keyed scrollback block toggles that single block's
    // expand/collapse via the app. We require a full click — press and
    // release on the SAME cell — so a press-drag-release (text selection,
    // even within a single block) never toggles. Only reachable under full
    // mouse capture (wheel-only/selective mode never reports button
    // events). Clicks on unkeyed rows fall through silently.
    if (name === "MOUSE_LEFT_BUTTON_PRESSED") {
      // If a previous click's toggle is still parked in the debounce
      // window AND this new press isn't a same-cell double-click of
      // it, the user has clearly moved on — fire the parked toggle
      // immediately instead of making them wait for the timer. The
      // double-click branch in handleSelectionPress will cancel the
      // pending toggle on its own when the cells match, so we only
      // flush in the "different cell / new gesture" case here.
      const last = this.lastLeftClick;
      const sameCell =
        last !== null &&
        cell !== null &&
        Math.abs(cell.x - last.x) <= DOUBLE_CLICK_MAX_DIST &&
        Math.abs(cell.y - last.y) <= DOUBLE_CLICK_MAX_DIST &&
        Date.now() - last.t <= DOUBLE_CLICK_MAX_MS;
      if (!sameCell) {
        this.flushPendingBlockClick();
      }
      // Chrome-bar clicks get first refusal, for the same reason the
      // sidebar does below: the bars own their rows outright and must
      // not anchor a transcript selection.
      if (cell !== null && this.handleBarPress(cell)) {
        this.pressCell = null;
        return;
      }
      // Likewise the modals: they own their rows while open. Permission
      // first, matching the key path, where it outranks the form.
      if (cell !== null && this.handlePermissionPress(cell)) {
        this.pressCell = null;
        return;
      }
      if (cell !== null && this.handleCompactionPress(cell)) {
        this.pressCell = null;
        return;
      }
      if (cell !== null && this.handleHelpPress(cell)) {
        this.pressCell = null;
        return;
      }
      if (cell !== null && this.handleFormPress(cell)) {
        this.pressCell = null;
        return;
      }
      // Sidebar clicks are handled entirely by the column: they must not
      // anchor a transcript selection or toggle a scrollback block.
      if (this.handleSidebarPress(cell)) {
        this.pressCell = null;
        this.clearSelection();
        return;
      }
      this.pressCell = cell;
      if (cell !== null && this.handlePromptSelectionPress(cell)) {
        // Matches handleSelectionPress's own off-scrollback behavior:
        // a click outside the transcript breaks any pending scrollback
        // double/triple-click chain rather than leaving it to survive
        // across an intervening composer click.
        this.lastLeftClick = null;
        return;
      }
      this.handleSelectionPress(cell, mouseModifier(data, "shift"));
      return;
    }
    // Any non-left press (right/middle) is unambiguously "user moved
    // on": flush so the deferred toggle isn't still in flight when
    // the user, say, opens a context menu or middle-click-pastes.
    if (name.endsWith("_PRESSED") && name !== "MOUSE_LEFT_BUTTON_PRESSED") {
      this.flushPendingBlockClick();
    }
    // Right-click extends an existing selection to the click point —
    // canonical xterm gesture, and one that terminals pass through
    // reliably (unlike shift+click, which most terminals intercept for
    // their own native text selection when app-level mouse tracking is
    // active). Falls through when no selection is active so the event
    // stays available for future right-click affordances.
    if (name === "MOUSE_RIGHT_BUTTON_PRESSED" && cell !== null) {
      if (this.extendSelectionByClick(cell)) {
        return;
      }
    }
    if (name === "MOUSE_DRAG" && cell !== null) {
      if (this.promptSelectionAnchor !== null) {
        this.handlePromptSelectionDrag(cell);
        return;
      }
      this.handleSelectionDrag(cell);
      return;
    }
    if (
      name === "MOUSE_LEFT_BUTTON_RELEASED" ||
      name === "MOUSE_RIGHT_BUTTON_RELEASED" ||
      name === "MOUSE_MIDDLE_BUTTON_RELEASED" ||
      name === "MOUSE_OTHER_BUTTON_RELEASED" ||
      name === "MOUSE_BUTTON_RELEASED"
    ) {
      if (this.handleBarRelease(cell)) {
        this.pressCell = null;
        return;
      }
      if (this.handlePermissionRelease(cell)) {
        this.pressCell = null;
        return;
      }
      if (this.handleCompactionRelease(cell)) {
        this.pressCell = null;
        return;
      }
      if (this.handleHelpRelease(cell)) {
        this.pressCell = null;
        return;
      }
      if (this.handleFormRelease(cell)) {
        this.pressCell = null;
        return;
      }
      const press = this.pressCell;
      this.pressCell = null;
      if (this.promptSelectionAnchor !== null) {
        this.handlePromptSelectionRelease(cell);
        return;
      }
      const selectionFinalize = this.inAppSelectionEnabled &&
        (this.selectionDragStarted || this.doubleClickPending);
      if (
        press !== null &&
        cell !== null &&
        cell.x === press.x &&
        cell.y === press.y &&
        !selectionFinalize
      ) {
        // The btw header's sid used to need a bespoke click region
        // here; it is a bar hit region now, claimed by handleBarRelease
        // before this point is reached.
        if (this.onBlockClick) {
          const hit = this.keyAndSubAtRow(cell.y);
          const key = hit?.key ?? null;
          if (key !== null) {
            // Scan upward to find the block's top row so we can report a
            // 0-based offset within the block. Relies on the invariant
            // that a given key occupies a contiguous run of rows.
            let firstRowY = cell.y;
            while (firstRowY > 1 && this.keyAtRow(firstRowY - 1) === key) {
              firstRowY -= 1;
            }
            this.schedulePendingBlockClick(
              key,
              cell.y - firstRowY,
              hit?.sub ?? null,
            );
          }
        }
      }
      // A release inside the sidebar is not part of the transcript's
      // click chain: letting it through would record lastLeftClick and
      // make the user's next transcript click read as a double.
      if (cell === null || !this.isSidebarCell(cell.x, cell.y)) {
        this.handleSelectionRelease(cell);
      }
    }
  }

  // Left-button-press half of the selection gesture. Resolves the press
  // cell to a source anchor when the in-app selection feature is on
  // and qualifies a double-click candidate by comparing against the
  // previous release timestamp/cell. A double-click on an ASCII word
  // character immediately snaps the selection to that word's
  // boundaries; double-click on whitespace/punctuation is a no-op and
  // falls through to plain-click semantics. Bypassed entirely when the
  // feature is disabled so the existing wheel/block-click behaviour
  // stays unchanged.
  private handleSelectionPress(
    cell: { x: number; y: number } | null,
    shift = false,
  ): void {
    this.selectionAnchor = null;
    this.selectionDragStarted = false;
    this.doubleClickPending = false;
    this.pendingClickCount = 1;
    this.selectionGranularity = "char";
    this.selectionAnchorWordBounds = null;
    this.selectionAnchorLineId = null;
    if (!this.inAppSelectionEnabled || cell === null) {
      return;
    }
    // Fall back to the nearest resolvable row when the click lands on
    // a blank / padding row inside the scrollback area. Same policy as
    // right-click extend: snap to end-of-line for content above the
    // click, start-of-line for content below, so a drag begun on a
    // blank still anchors somewhere useful. resolveCellToSource
    // returning null AND resolveNearestSource also returning null
    // means the press was outside the scrollback area entirely (banner
    // / prompt) — a drag from there can't produce a coherent selection.
    const anchor =
      this.resolveCellToSource(cell.x, cell.y) ??
      this.resolveNearestSource(cell.x, cell.y);
    if (anchor === null) {
      this.lastLeftClick = null;
      return;
    }
    // Shift+click extends an existing selection to the click point,
    // pinning the FAR endpoint as the new anchor. Note: most terminals
    // intercept shift+click when app-level mouse tracking is on and
    // route it to their own text-selection instead — the click never
    // reaches us there. Right-click hits the same extend-selection
    // path in handleMouse and passes through terminals reliably.
    if (shift && this.selection !== null) {
      if (this.extendSelectionByClickResolved(anchor)) {
        this.lastLeftClick = null;
        return;
      }
    }
    this.selectionAnchor = anchor;
    const now = Date.now();
    const last = this.lastLeftClick;
    const isChainCandidate =
      last !== null &&
      now - last.t <= DOUBLE_CLICK_MAX_MS &&
      Math.abs(cell.x - last.x) <= DOUBLE_CLICK_MAX_DIST &&
      Math.abs(cell.y - last.y) <= DOUBLE_CLICK_MAX_DIST &&
      // Cell-position agreement isn't enough on its own: if the user
      // scrolled between clicks, the same (x,y) now points at a
      // different source line and continuing the chain would silently
      // "triple-click" content the user never double-clicked. Require
      // an exact source line match so scrollback movement AND clicks on
      // a different wrapped row of the same source line both break the
      // chain unless the click really did land in the same spot.
      last.sourceLineId !== null &&
      last.sourceLineId === anchor.sourceLineId;
    // Third same-row click inside the timing window → whole-line
    // select. Horizontal jitter is tolerated like the double's, but the
    // row must match exactly: a click one row down on a wrapped line
    // means the user has moved on. Also caps the chain at three so a stray
    // fourth press falls through to the plain-click path (which clears
    // the selection).
    const isTripleClickCandidate =
      isChainCandidate &&
      last!.count === 2 &&
      Math.abs(cell.x - last!.x) <= DOUBLE_CLICK_MAX_DIST &&
      cell.y === last!.y;
    if (isTripleClickCandidate) {
      this.pendingClickCount = 3;
      this.cancelPendingBlockClick();
      this.selectWholeSourceLine(anchor.sourceLineId);
      this.selectionGranularity = "line";
      this.selectionAnchorLineId = anchor.sourceLineId;
      // Word-snap on the second click set doubleClickPending so the
      // release finalizes (extract + clipboard). We want the same
      // for a triple: the line-select is complete on press, and the
      // release should ship it to the clipboard without treating the
      // gesture as a fresh single-click that would clear the selection.
      this.doubleClickPending = true;
      return;
    }
    const isDoubleClickCandidate = isChainCandidate && last!.count === 1;
    if (isDoubleClickCandidate) {
      this.pendingClickCount = 2;
      // Any pending single-click toggle on the same cell is moot —
      // either we're about to open a file or word-snap, both of which
      // supersede the toggle. Cancel before either path runs so the
      // block doesn't flicker open/closed behind the gesture.
      this.cancelPendingBlockClick();
      // Unified link dispatch: any sidecar span on the clicked row wins,
      // whatever produced it (prose markdown, edit-diff header, tool row).
      // Scheme decides the action — see dispatchLinkUrl. This replaced a
      // first-refusal chain of bespoke handlers (an app-side block
      // resolver, then a hydra-link special case, then the path scan)
      // where the ordering, rather than the data, decided which target a
      // click resolved to.
      if (this.tryOpenLinkAt(anchor, cell?.y ?? null)) {
        // Mark the gesture as a double-click finalize so the upcoming
        // release skips scheduling a fresh block toggle. Without this the
        // block expands ~500ms after the file opens.
        this.doubleClickPending = true;
        this.lastLeftClick = null;
        return;
      }
      // Row text scan: unstructured output (stack traces, grep hits, bash
      // output) carries no sidecar, so the token scan remains the fallback
      // tier. Nothing structured reaches here.
      if (this.tryOpenFileAt(anchor)) {
        // As in the link-dispatch branch above — flag this as a
        // finalized double-click so the second release doesn't
        // schedule a delayed block toggle behind the opened file.
        this.doubleClickPending = true;
        this.lastLeftClick = null;
        return;
      }
      if (this.tryOpenSessionAt(anchor)) {
        this.doubleClickPending = true;
        this.lastLeftClick = null;
        return;
      }
      const word = this.wordBoundsAt(anchor);
      if (word !== null) {
        this.setSelection(
          { sourceLineId: anchor.sourceLineId, offset: word.start },
          { sourceLineId: anchor.sourceLineId, offset: word.end },
        );
        this.doubleClickPending = true;
        this.selectionGranularity = "word";
        this.selectionAnchorWordBounds = {
          sourceLineId: anchor.sourceLineId,
          start: word.start,
          end: word.end,
        };
      }
      // Fall through — handleSelectionRelease updates lastLeftClick
      // with count=2 so a third same-cell press upgrades to the
      // whole-line-select branch above.
    }
  }

  // Select the entire source line identified by `sourceLineId`. Used by
  // the triple-click gesture (and available programmatically). No-op
  // when the id is unknown; safe on ansi-flagged code rows since the
  // selection range is the full body — no per-char offset math needed.
  private selectWholeSourceLine(sourceLineId: number): void {
    const line = this.lineById(sourceLineId);
    if (line === null) {
      return;
    }
    const bodyLen = (line.body ?? "").length;
    this.setSelection(
      { sourceLineId, offset: 0 },
      { sourceLineId, offset: bodyLen },
    );
  }

  // Drag-motion half of the gesture: extends the selection from the
  // recorded anchor to the cell currently under the pointer, at whatever
  // granularity the initiating press set (see extendSelectionForGesture).
  // Honors the feature flag and ignores motion that doesn't resolve into
  // the scrollback area (e.g. drag into the prompt row).
  private handleSelectionDrag(cell: { x: number; y: number }): void {
    if (!this.inAppSelectionEnabled || this.selectionAnchor === null) {
      return;
    }
    this.extendSelectionForGesture(cell);
    // Autoscroll while the pointer sits on the top or bottom row of the
    // scrollback area. Row 1 pulls older content into view (delta > 0);
    // the last row reveals newer content. If the drag is between the
    // edges, cancel any in-flight ticker.
    const visibleRows = this.scrollbackVisibleRows();
    // Every overlay row sits past visibleRows, so without this a drag
    // anywhere in the pane reads as "pointer parked on the bottom edge"
    // and scrolls the transcript out from under the selection.
    if (this.isBtwOverlayCell(cell.y)) {
      this.stopAutoscroll();
      return;
    }
    if (cell.y <= 1 && this.scrollOffset < this.maxScrollOffset()) {
      this.startAutoscroll(cell, 1);
    } else if (
      cell.y >= visibleRows &&
      this.scrollOffset > 0
    ) {
      this.startAutoscroll(cell, -1);
    } else {
      this.stopAutoscroll();
    }
  }

  // Dispatches a drag-motion cell to the extend routine matching the
  // gesture that's in progress: plain char-by-char drag, a
  // double-click-then-hold drag (keeps the initial word fully selected,
  // grows word-by-word), or a triple-click-then-hold drag (keeps the
  // initial line fully selected, grows line-by-line). Shared by
  // handleSelectionDrag and the autoscroll ticker so a stationary drag at
  // the viewport edge keeps growing with the same granularity.
  private extendSelectionForGesture(cell: { x: number; y: number }): void {
    if (this.selectionGranularity === "word") {
      this.extendWordSelectionToCell(cell);
    } else if (this.selectionGranularity === "line") {
      this.extendLineSelectionToCell(cell);
    } else {
      this.extendSelectionToCell(cell);
    }
  }

  // Word-granularity drag extension for a double-click-then-hold gesture.
  // The double-clicked word (selectionAnchorWordBounds) always stays
  // fully selected; the end the pointer is dragging toward snaps to the
  // boundaries of whichever word is under the pointer (falling back to
  // the exact cell when the pointer sits over whitespace/punctuation),
  // so the selection grows a whole word at a time.
  private extendWordSelectionToCell(cell: { x: number; y: number }): void {
    if (this.selectionAnchorWordBounds === null) {
      return;
    }
    const focus =
      this.resolveCellToSource(cell.x, cell.y) ??
      this.resolveNearestSource(cell.x, cell.y);
    if (focus === null) {
      return;
    }
    const bounds = this.selectionAnchorWordBounds;
    const anchorLineIdx = this.lineIndexById(bounds.sourceLineId);
    const focusLineIdx = this.lineIndexById(focus.sourceLineId);
    if (anchorLineIdx < 0 || focusLineIdx < 0) {
      return;
    }
    const focusBeforeAnchor =
      focusLineIdx < anchorLineIdx ||
      (focusLineIdx === anchorLineIdx && focus.offset < bounds.start);
    const focusAfterAnchor =
      focusLineIdx > anchorLineIdx ||
      (focusLineIdx === anchorLineIdx && focus.offset > bounds.end);
    let start: { sourceLineId: number; offset: number } = {
      sourceLineId: bounds.sourceLineId,
      offset: bounds.start,
    };
    let end: { sourceLineId: number; offset: number } = {
      sourceLineId: bounds.sourceLineId,
      offset: bounds.end,
    };
    if (focusBeforeAnchor) {
      const focusWord = this.wordBoundsAt(focus);
      start = focusWord !== null
        ? { sourceLineId: focus.sourceLineId, offset: focusWord.start }
        : focus;
    } else if (focusAfterAnchor) {
      const focusWord = this.wordBoundsAt(focus);
      end = focusWord !== null
        ? { sourceLineId: focus.sourceLineId, offset: focusWord.end }
        : focus;
    }
    this.selectionDragStarted = true;
    this.setSelection(start, end);
  }

  // Line-granularity drag extension for a triple-click-then-hold gesture.
  // The triple-clicked line (selectionAnchorLineId) always stays fully
  // selected; the selection grows by whole lines toward the pointer, from
  // the start of whichever line is earlier to the end of whichever line
  // is later.
  private extendLineSelectionToCell(cell: { x: number; y: number }): void {
    if (this.selectionAnchorLineId === null) {
      return;
    }
    const focus =
      this.resolveCellToSource(cell.x, cell.y) ??
      this.resolveNearestSource(cell.x, cell.y);
    if (focus === null) {
      return;
    }
    const anchorIdx = this.lineIndexById(this.selectionAnchorLineId);
    const focusIdx = this.lineIndexById(focus.sourceLineId);
    if (anchorIdx < 0 || focusIdx < 0) {
      return;
    }
    const startLineId =
      focusIdx <= anchorIdx ? focus.sourceLineId : this.selectionAnchorLineId;
    const endLineId =
      focusIdx <= anchorIdx ? this.selectionAnchorLineId : focus.sourceLineId;
    const endLine = this.lineById(endLineId);
    if (endLine === null) {
      return;
    }
    this.selectionDragStarted = true;
    this.setSelection(
      { sourceLineId: startLineId, offset: 0 },
      { sourceLineId: endLineId, offset: (endLine.body ?? "").length },
    );
  }

  // Extend an existing selection to the given cell by pinning the far
  // endpoint as the anchor and setting the click as the focus. Backing
  // for right-click / shift+click extend gestures. Returns true when
  // the gesture was applied so callers can early-return; false when
  // there is no active selection or the click resolves outside the
  // scrollback area, so the caller can decide whether to fall through
  // to normal click semantics.
  private extendSelectionByClick(cell: { x: number; y: number }): boolean {
    if (!this.inAppSelectionEnabled || this.selection === null) {
      return false;
    }
    // A click on the top row (or in top padding above visible content)
    // extends all the way to the OLDEST line in scrollback; a click on
    // the bottom row extends to the NEWEST. Otherwise resolve the
    // exact cell, then fall back to the nearest resolvable row so a
    // click on a blank/padding row still extends to whichever side of
    // the gap the click landed toward. Without the edge shortcut,
    // reaching scrolled-off content would require scrolling first and
    // then clicking precisely — the corner click is the "select-to-end"
    // affordance.
    const edge = this.resolveEdgeSource(cell.y);
    const focus =
      edge ??
      this.resolveCellToSource(cell.x, cell.y) ??
      this.resolveNearestSource(cell.x, cell.y);
    if (focus === null) {
      return false;
    }
    return this.extendSelectionByClickResolved(focus);
  }

  // Returns a scrollback-boundary anchor when the click lands on an
  // edge with scrolled-off content in that direction (or on top
  // padding above visible content); otherwise null. Lets a single
  // right-click extend selection past the viewport into scrolled-off
  // content without requiring the user to scroll first. Precise-cell
  // resolution still wins when content is fully in view, so a click
  // on the bottom row where content is painted keeps its exact column.
  private resolveEdgeSource(
    y: number,
  ): { sourceLineId: number; offset: number } | null {
    const visibleRows = this.scrollbackVisibleRows();
    if (visibleRows <= 0 || this.lines.length === 0) {
      return null;
    }
    const w = this.contentWidth();
    const { rows: wrapped } = this.wrapTail(w, visibleRows + this.scrollOffset);
    const end = wrapped.length - this.scrollOffset;
    const start = Math.max(0, end - visibleRows);
    const slice = wrapped.slice(start, end);
    const padTop = Math.max(0, visibleRows - slice.length);
    const rowIdx = y - 1;
    // "Scrolled above" = there is scrollback content ABOVE the current
    // viewport. wrapTail here only wraps the tail we asked for, so
    // scrolledAbove is computed against the true maxScrollOffset.
    const scrolledAbove = this.scrollOffset < this.maxScrollOffset();
    const scrolledBelow = this.scrollOffset > 0;
    // Top edge: row 1 with content above the viewport, OR any row in
    // the top-padding gap (nothing painted). Extend to the very first
    // source line's start.
    const inTopPadding = rowIdx < padTop;
    if ((rowIdx === 0 && scrolledAbove) || inTopPadding) {
      const firstLine = this.lines[0];
      if (firstLine) {
        const id = this.lineIds.get(firstLine);
        if (id !== undefined) {
          return { sourceLineId: id, offset: 0 };
        }
      }
    }
    // Bottom edge: last row of the scrollback area WITH scrolled-off
    // content below. Extend to the newest source line's end. When not
    // scrolled, the click resolves normally to the visible content at
    // that row (preserves precise-cell selection at the bottom).
    if (rowIdx >= visibleRows - 1 && scrolledBelow) {
      const lastLine = this.lines[this.lines.length - 1];
      if (lastLine) {
        const id = this.lineIds.get(lastLine);
        if (id !== undefined) {
          return {
            sourceLineId: id,
            offset: (lastLine.body ?? "").length,
          };
        }
      }
    }
    return null;
  }

  // Walk outward from (x, y) row-by-row until resolveCellToSource
  // returns a hit, preferring the row closer to `y`. When the click
  // landed on a blank/padding row, the returned position snaps to the
  // NEAREST edge of the adjacent content — end-of-line for content
  // above the click, start-of-line for content below — so the
  // extended selection stops at the blank rather than reaching into
  // the content past it. Returns null when no row in the visible
  // scrollback resolves.
  private resolveNearestSource(
    x: number,
    y: number,
  ): { sourceLineId: number; offset: number } | null {
    const visibleRows = this.scrollbackVisibleRows();
    if (visibleRows <= 0) {
      return null;
    }
    const snapX = Math.max(1, Math.min(this.transcriptVisibleWidth(), x));
    for (let d = 1; d < visibleRows; d++) {
      const up = y - d;
      if (up >= 1) {
        const hit = this.resolveCellToSource(snapX, up);
        if (hit !== null) {
          // Content sits ABOVE a blank click — snap the fallback to
          // the END of that content line so the selection includes
          // that line and stops at the blank gap.
          const line = this.lineById(hit.sourceLineId);
          if (line) {
            return {
              sourceLineId: hit.sourceLineId,
              offset: (line.body ?? "").length,
            };
          }
          return hit;
        }
      }
      const down = y + d;
      if (down <= visibleRows) {
        const hit = this.resolveCellToSource(snapX, down);
        if (hit !== null) {
          // Content sits BELOW a blank click — snap to the START of
          // that line so the selection stops just before the content.
          return { sourceLineId: hit.sourceLineId, offset: 0 };
        }
      }
    }
    return null;
  }

  private extendSelectionByClickResolved(
    focus: { sourceLineId: number; offset: number },
  ): boolean {
    const far = this.farEndpointFrom(focus);
    if (far === null) {
      return false;
    }
    this.selectionAnchor = far;
    // Mark as an in-progress drag so release finalizes (copies) and a
    // follow-up drag motion continues extending from `far`.
    this.selectionDragStarted = true;
    this.setSelection(far, focus);
    return true;
  }

  // Resolve the drag cell to a source position and extend the selection
  // from the pinned anchor. Called both from the terminal drag event
  // and from the autoscroll ticker (which uses the last recorded drag
  // cell so a stationary pointer at the edge keeps growing the
  // selection as content scrolls past it).
  private extendSelectionToCell(cell: { x: number; y: number }): void {
    if (this.selectionAnchor === null) {
      return;
    }
    const focus = this.resolveCellToSource(cell.x, cell.y);
    if (focus === null) {
      return;
    }
    this.selectionDragStarted = true;
    this.setSelection(this.selectionAnchor, focus);
  }

  // Autoscroll ticker interval. Kept modest so scrolling feels smooth
  // without racing past content the user is trying to select.
  private static readonly AUTOSCROLL_TICK_MS = 60;

  private startAutoscroll(
    cell: { x: number; y: number },
    dir: 1 | -1,
  ): void {
    if (this.autoscrollTimer !== null && this.autoscrollDir === dir) {
      // Refresh the recorded cell so subsequent ticks resolve to the
      // latest drag column, but leave the running ticker untouched.
      this.autoscrollCell = { x: cell.x, y: cell.y };
      return;
    }
    this.stopAutoscroll();
    this.autoscrollCell = { x: cell.x, y: cell.y };
    this.autoscrollDir = dir;
    this.autoscrollTimer = setInterval(() => {
      if (this.selectionAnchor === null || this.autoscrollCell === null) {
        this.stopAutoscroll();
        return;
      }
      const before = this.scrollOffset;
      this.scrollBy(this.autoscrollDir);
      if (this.scrollOffset === before) {
        this.stopAutoscroll();
        return;
      }
      this.extendSelectionForGesture(this.autoscrollCell);
    }, Screen.AUTOSCROLL_TICK_MS);
  }

  private stopAutoscroll(): void {
    if (this.autoscrollTimer !== null) {
      clearInterval(this.autoscrollTimer);
      this.autoscrollTimer = null;
    }
    this.autoscrollCell = null;
  }

  // Release half of the gesture. Finalizes (extract + clipboard +
  // notify) when a real drag occurred or a word-grab double-click is
  // pending; otherwise treats the gesture as a plain click and
  // dismisses any prior selection. Always records the release for the
  // next press's double-click timing check.
  private handleSelectionRelease(cell: { x: number; y: number } | null): void {
    this.stopAutoscroll();
    const dragStarted = this.selectionDragStarted;
    const doubleClick = this.doubleClickPending;
    this.selectionAnchor = null;
    this.selectionDragStarted = false;
    this.doubleClickPending = false;
    if (cell !== null) {
      // Record the chain tip so the next same-cell press within
      // DOUBLE_CLICK_MAX_MS can upgrade single → double → triple.
      // The resolved source id (may be null if release cell was outside
      // scrollback) lets the chain check reject a follow-up click that
      // lands on the same screen cell but a different source line — the
      // scroll-between-clicks case that used to silently upgrade.
      const resolved = this.resolveCellToSource(cell.x, cell.y);
      this.lastLeftClick = {
        x: cell.x,
        y: cell.y,
        t: Date.now(),
        count: this.pendingClickCount,
        sourceLineId: resolved?.sourceLineId ?? null,
      };
    }
    this.pendingClickCount = 1;
    if (!this.inAppSelectionEnabled) {
      return;
    }
    if (dragStarted || doubleClick) {
      this.finalizeSelection();
      return;
    }
    // Plain click (no drag, no word-grab): per spec, dismiss any prior
    // selection. Block-click toggle already ran above.
    if (this.selection !== null) {
      this.clearSelection();
    }
  }

  // ASCII word-boundary scan around the given source-line offset. Walks
  // left and right while ASCII_WORD_RE matches, returning the half-open
  // range [start, end). Returns null when the line is not in scrollback,
  // when the body is ANSI-escaped (offsets would be unreliable), or
  // when the character at the offset isn't a word character — matching
  // the spec's "double-click on whitespace/punctuation does nothing
  // beyond a normal click."
  private wordBoundsAt(
    pos: { sourceLineId: number; offset: number },
  ): { start: number; end: number } | null {
    const line = this.lineById(pos.sourceLineId);
    if (line === null) {
      return null;
    }
    const body = line.body ?? "";
    if (body.length === 0) {
      return null;
    }
    // Styled bodies (agent / heading / thought) carry zero-width
    // inline SGR spans; ansi-flagged code rows
    // carry zero-width CSI SGR spans (both recognized by matchEscapeAt).
    // Scanning the raw body directly lets stray style bytes count as
    // word characters, dragging escape junk into the snapped range.
    // Mirror the escape-strip pattern from pathTokenAt — scan boundaries
    // on the visible-only view, then project them back onto raw offsets.
    const { clean, rawToClean } = stripEscapesWithMap(body);
    if (clean.length === 0) {
      return null;
    }
    const cleanOffset =
      rawToClean[Math.min(pos.offset, rawToClean.length - 1)] ?? clean.length;
    let idx = Math.max(0, Math.min(clean.length - 1, cleanOffset));
    if (cleanOffset >= clean.length) {
      idx = clean.length - 1;
    }
    if (!ASCII_WORD_RE.test(clean[idx]!) && !URL_CHAR_RE.test(clean[idx]!)) {
      return null;
    }
    // URL-snap: expand to the enclosing non-whitespace run first, then
    // check whether it contains a scheme delimiter (`://`). If so, use
    // the URL bounds instead of the plain ASCII-word bounds so double-
    // clicking anywhere inside `https://…/console` selects the whole URL
    // (what "click a link to copy it" has to mean when we don't route
    // URLs through the terminal's URL handler).
    let urlStart = idx;
    while (urlStart > 0 && URL_CHAR_RE.test(clean[urlStart - 1]!)) {
      urlStart--;
    }
    let urlEnd = idx + 1;
    while (urlEnd < clean.length && URL_CHAR_RE.test(clean[urlEnd]!)) {
      urlEnd++;
    }
    // Strip trailing punctuation that's usually adjacent-to-not-in the
    // URL (period at end of sentence, comma, closing bracket that opens
    // outside the URL, etc.). Same shape as pathTokenAt's tail trim.
    while (urlEnd > urlStart + 1 && URL_TRAILING_PUNCT_RE.test(clean[urlEnd - 1]!)) {
      urlEnd--;
    }
    const runContainsScheme = clean.slice(urlStart, urlEnd).includes("://");
    if (runContainsScheme) {
      const cleanStart = urlStart;
      const cleanEnd = urlEnd;
      return this.projectCleanRangeToRaw(rawToClean, body.length, cleanStart, cleanEnd);
    }
    if (!ASCII_WORD_RE.test(clean[idx]!)) {
      return null;
    }
    let cleanStart = idx;
    while (cleanStart > 0 && ASCII_WORD_RE.test(clean[cleanStart - 1]!)) {
      cleanStart--;
    }
    let cleanEnd = idx + 1;
    while (cleanEnd < clean.length && ASCII_WORD_RE.test(clean[cleanEnd]!)) {
      cleanEnd++;
    }
    while (cleanEnd > cleanStart + 1 && WORD_EDGE_TRIM_RE.test(clean[cleanEnd - 1]!)) {
      cleanEnd--;
    }
    while (cleanStart < cleanEnd - 1 && WORD_EDGE_TRIM_RE.test(clean[cleanStart]!)) {
      cleanStart++;
    }
    return this.projectCleanRangeToRaw(rawToClean, body.length, cleanStart, cleanEnd);
  }

  // Map a [cleanStart, cleanEnd) slice back to raw code-unit offsets.
  // The first raw index whose rawToClean value equals cleanStart is the
  // visible char's position in the raw body; for cleanEnd we want the
  // position past the last visible char (i.e. the first raw index mapping
  // to cleanEnd, which sits at the boundary after the run and before any
  // trailing escapes).
  private projectCleanRangeToRaw(
    rawToClean: number[],
    bodyLen: number,
    cleanStart: number,
    cleanEnd: number,
  ): { start: number; end: number } {
    let start = bodyLen;
    let end = bodyLen;
    for (let r = 0; r < rawToClean.length; r++) {
      if (rawToClean[r] === cleanStart && start === bodyLen) {
        start = r;
      }
      if (rawToClean[r] === cleanEnd && end === bodyLen) {
        end = r;
        break;
      }
    }
    return { start, end };
  }

  // Scan a path-like token around the given source-line offset. Walks
  // left/right while PATH_TOKEN_RE matches, then peeks at the trailing
  // ":<digits>" (and optional ":<digits>") suffix used by most compiler
  // / grep / stack-trace output. Returns the raw token text and an
  // optional line number, or null when the click landed off the
  // scrollback or on a non-path character.
  private pathTokenAt(
    pos: { sourceLineId: number; offset: number },
  ): { raw: string; line: number | null } | null {
    const line = this.lineById(pos.sourceLineId);
    if (line === null) {
      return null;
    }
    // Syntax-highlighted bodies (cli-highlight CSI SGR spans densely
    // interleaved with code) aren't worth scanning: offsets there are
    // untrustworthy and a path inside highlighted code is reachable via
    // the enclosing block key. Link decoration no longer sets `ansi`, so
    // this guard is back to meaning only what it says.
    if (line.ansi) {
      return null;
    }
    const rawBody = line.body ?? "";
    if (rawBody.length === 0) {
      return null;
    }
    // Styled bodies (agent/thought/etc.) carry zero-width terminal-kit
    // inline SGR spans around a `code` path. Scanning
    // the raw body directly lets the `C` in `^C` slip into the path
    // token (it matches [A-Z]), and the result resolves to a bogus
    // path. Strip escapes to a clean view and project the click offset
    // through, then scan there. For plain bodies this is a no-op
    // (stripEscapes returns the input unchanged when no `^` is
    // present).
    const { clean, rawToClean } = stripEscapesWithMap(rawBody);
    if (clean.length === 0) {
      return null;
    }
    const cleanOffset = rawToClean[Math.min(pos.offset, rawToClean.length - 1)] ?? clean.length;
    // Inline-markdown link sidecar: if the click landed inside a
    // [text](url) span, hand back the URL as the token. The render
    // dropped the markdown syntax so the text alone (often a relative
    // path) wouldn't resolve to the right file via cwd; the URL is
    // the authoritative pointer. file:// URLs collapse to their
    // absolute path here so the downstream stat/spawn path treats
    // them like any other absolute token.
    if (line.links) {
      for (const link of line.links) {
        if (cleanOffset >= link.start && cleanOffset < link.end) {
          const url = link.url;
          let raw = url.startsWith("file://") ? url.slice("file://".length) : url;
          // file:///C:/x leaves "/C:/x", which Windows resolves as a rooted
          // path on the current drive, not as drive C.
          if (process.platform === "win32" && /^\/[A-Za-z]:[\\/]/.test(raw)) {
            raw = raw.slice(1);
          }
          // GitHub-style "#L<start>[-L<end>]" fragment (from the file-links
          // skill) → open at <start>. Strip it off the path so the token
          // stats cleanly; the range end is ignored (editors jump to one
          // line). A plain "#…" anchor with no line digits is left intact.
          let lineNum: number | null = null;
          const frag = raw.match(/^(.*?)#L(\d+)(?:-L?\d+)?$/);
          if (frag) {
            raw = frag[1]!;
            lineNum = Number.parseInt(frag[2]!, 10);
          }
          return { raw, line: lineNum };
        }
      }
    }
    let idx = Math.max(0, Math.min(clean.length - 1, cleanOffset));
    if (cleanOffset >= clean.length) {
      idx = clean.length - 1;
    }
    const pathChar = process.platform === "win32" ? WIN_PATH_TOKEN_RE : PATH_TOKEN_RE;
    const inToken = (i: number): boolean =>
      pathChar.test(clean[i]!) || isDriveColonAt(clean, i);
    if (!inToken(idx)) {
      return null;
    }
    let start = idx;
    while (start > 0 && inToken(start - 1)) {
      start--;
    }
    let end = idx + 1;
    while (end < clean.length && inToken(end)) {
      end++;
    }
    let raw = clean.slice(start, end);
    // Strip trailing punctuation that's commonly adjacent to a path but
    // not part of it (period at end of sentence, etc.).
    raw = raw.replace(/[.]+$/, "");
    if (raw.length === 0) {
      return null;
    }
    // Reject the tail of a bare URL: PATH_TOKEN_RE includes '/' but
    // not ':', so scanning back from any character inside
    // `https://host/path/…` stops at the colon and yields a token that
    // begins with `//` (the URL's authority). Without this guard the
    // token passes as an absolute path, resolvePathToken's strong-signal
    // branch short-circuits the stat probe, and the editor is dispatched
    // to open a phantom `/host/path/…` file. Any click landing inside a
    // URL bails here so the gesture falls through to the word-snap
    // clipboard path — which is what "double-click a URL to copy it"
    // has to do since terminal URL-open is a separate (browser) affordance
    // we don't route through openFileCommand.
    if (raw.startsWith("//")) {
      return null;
    }
    let lineNum: number | null = null;
    // Optional ":<digits>" (and optional second ":<digits>") suffix.
    const suffix = clean.slice(end).match(/^:(\d+)(?::\d+)?/);
    if (suffix) {
      lineNum = Number.parseInt(suffix[1]!, 10);
    }
    return { raw, line: lineNum };
  }

  // Check whether the click position falls inside an inline-markdown link
  // span ([text](url)) and return its URL, or null when the click landed
  // outside any link region. This is used by the app's block double-click
  // handler to detect hydra://session-join links before falling back to
  // the generic file-open path.
  findLinkUrlAt(
    pos: { sourceLineId: number; offset: number },
  ): string | null {
    const line = this.lineById(pos.sourceLineId);
    if (line === null || !line.links) {
      return null;
    }
    if (line.ansi) {
      return null;
    }
    // Strip escapes to get the clean view, then project the
    // click offset through the same raw→clean map used by pathTokenAt.
    const rawBody = line.body ?? "";
    if (rawBody.length === 0) {
      return null;
    }
    const { clean, rawToClean } = stripEscapesWithMap(rawBody);
    if (clean.length === 0) {
      return null;
    }
    const cleanOffset =
      rawToClean[Math.min(pos.offset, rawToClean.length - 1)] ?? clean.length;
    for (const link of line.links) {
      if (cleanOffset >= link.start && cleanOffset < link.end) {
        return link.url;
      }
    }
    return null;
  }

  // Resolve a token to an existing absolute filesystem path, or null if
  // Resolve a path-shaped token to an absolute filesystem path. Two
  // tiers, depending on how unambiguous the token's "I am a path"
  // signal is:
  //
  //   Strong signal — absolute (/etc/hosts) or home-relative (~/foo):
  //     accept without stat-checking. The user clearly named a file,
  //     even if it doesn't exist yet. Letting non-existent paths through
  //     lets editors open a new buffer (the standard "create new file"
  //     flow), which matches how `code ~/notes/draft.md` works from a
  //     shell.
  //
  //   Weak signal — cwd-relative with a slash (src/foo):
  //     require statSync to succeed and report a regular file. Slashy
  //     non-paths are common in chat ("react/server-components",
  //     "agent/role"); without existence-gating we'd spawn an editor
  //     buffer for each one.
  //
  // Returns the absolute path on success, null when the token isn't
  // path-shaped enough or fails the weak-signal existence check.
  // Which sidecar URLs the terminal can be handed, and in what form.
  // This is the one place that decides; format.ts deliberately doesn't
  // know. Returns null when the link should stay click-only.
  private osc8UrlFor(url: string): string | null {
    if (HYDRA_SESSION_URL_RE.test(url)) {
      // "Switch session" — meaningless to an external URL handler.
      return null;
    }
    if (url.startsWith("file://")) {
      // The terminal resolves a file:// hyperlink itself on click — hydra
      // never sees the gesture, so tryOpenPathString's guard can't help.
      // The only lever is not emitting the hyperlink at all.
      return isRemoteSession(this.sessionbar) ? null : url;
    }
    if (/^[a-zA-Z][a-zA-Z0-9+.-]+:/.test(url)) {
      // http, https, ssh, mailto, … — hand over verbatim.
      return url;
    }
    if (isRemoteSession(this.sessionbar)) {
      // Scheme-less path resolves against sessionbar.cwd, which belongs
      // to the peer named by `remote` — same reasoning as the file://
      // branch above.
      return null;
    }
    // Scheme-less: a filesystem path. Split the #L42 fragment off before
    // resolving, then re-attach it. Relative paths resolve against the
    // session cwd — the same basis resolvePathToken uses for clicks, so
    // the link and the gesture agree.
    const hashAt = url.indexOf("#");
    const bare = hashAt === -1 ? url : url.slice(0, hashAt);
    const fragment = hashAt === -1 ? "" : url.slice(hashAt);
    if (bare.length === 0) {
      return null;
    }
    let abs = bare;
    if (
      bare === "~" ||
      bare.startsWith("~/") ||
      (process.platform === "win32" && bare.startsWith("~\\"))
    ) {
      abs = bare === "~" ? homedir() : `${homedir()}/${bare.slice(2)}`;
    } else if (!isAbsolute(bare)) {
      abs = resolvePath(this.sessionbar.cwd, bare);
    }
    return fileUrlForPath(abs + fragment);
  }

  // Project a line's clean-coord links into body coords, apply the scheme
  // policy, and clip into [windowStart, windowEnd) shifted by `shift`.
  // Returns null when nothing survives.
  private linkSpansForWindow(
    sourceBody: string,
    links: ReadonlyArray<{ start: number; end: number; url: string }>,
    windowStart: number,
    windowEnd: number,
    shift: number,
  ): Array<{ start: number; end: number; url: string }> | null {
    const cleanToRaw = cleanToRawOffsets(sourceBody);
    const out: Array<{ start: number; end: number; url: string }> = [];
    for (const link of links) {
      const url = this.osc8UrlFor(link.url);
      if (url === null) {
        continue;
      }
      const rawStart = cleanToRaw[link.start] ?? sourceBody.length;
      const rawEnd = cleanToRaw[link.end] ?? sourceBody.length;
      const from = Math.max(rawStart, windowStart);
      const to = Math.min(rawEnd, windowEnd);
      if (to > from) {
        out.push({ start: from - windowStart + shift, end: to - windowStart + shift, url });
      }
    }
    return out.length > 0 ? out : null;
  }

  private resolvePathToken(raw: string): string | null {
    let expanded = raw;
    if (
      expanded === "~" ||
      expanded.startsWith("~/") ||
      (process.platform === "win32" && expanded.startsWith("~\\"))
    ) {
      expanded = expanded === "~" ? homedir() : `${homedir()}/${expanded.slice(2)}`;
    }
    const strongSignal = isAbsolute(expanded) || raw.startsWith("~");
    const base = isAbsolute(expanded)
      ? expanded
      : resolvePath(this.sessionbar.cwd, expanded);
    if (strongSignal) {
      return base;
    }
    // Weak signal (no absolute prefix, no ~): includes both "src/foo.ts"
    // and bare "Makefile". Both fall through to the stat probe below so
    // we only open when a real file exists at the resolved path — this
    // is what lets a plain filename click through (the user's ask) while
    // keeping ordinary chat words ("hello", "react") from firing the
    // editor when there's no matching file in cwd.
    try {
      const st = statSync(base);
      if (st.isFile()) {
        return base;
      }
    } catch {
      return null;
    }
    return null;
  }

  // Returns true when the click resolved to a real file and the
  // configured editor command was dispatched (whether or not the spawn
  // ultimately succeeds — failure is reported asynchronously via
  // notify()). Returns false to let the caller fall through to the
  // word-snap selection path.
  private tryOpenFileAt(
    pos: { sourceLineId: number; offset: number },
  ): boolean {
    if (this.openFileCommand === null) {
      return false;
    }
    const token = this.pathTokenAt(pos);
    if (token === null) {
      return false;
    }
    const suffix = token.line === null ? "" : `:${token.line}`;
    return this.tryOpenPathString(token.raw + suffix);
  }

  // Bare-token session gesture: mirrors tryOpenFileAt but treats the
  // token under the cursor as a possible hydra session id. Shape-gates
  // with SESSION_ID_TOKEN_RE (min 8 alnum-ish chars) and then does a
  // sync statSync on the session's meta.json — same disambiguation
  // pattern the file gesture uses. Only claims the gesture when the
  // session actually exists on disk, so ordinary words fall through to
  // the word-snap copy path unchanged.
  private tryOpenSessionAt(
    pos: { sourceLineId: number; offset: number },
  ): boolean {
    if (!this.onHydraLinkClick) {
      return false;
    }
    const token = this.pathTokenAt(pos);
    if (token === null) {
      return false;
    }
    const raw = token.raw;
    if (!SESSION_ID_TOKEN_RE.test(raw)) {
      return false;
    }
    // On disk, session ids carry the hydra_session_ prefix; the TUI
    // renders the stripped form for legibility, so a bare token from
    // scrollback usually needs the prefix re-attached before statSync
    // will find meta.json. Probe the prefixed form first, then the raw
    // token verbatim (covers ids that already include the prefix).
    const candidates = raw.startsWith(HYDRA_SESSION_PREFIX)
      ? [raw]
      : [HYDRA_SESSION_PREFIX + raw, raw];
    let resolved: string | null = null;
    for (const id of candidates) {
      try {
        const st = statSync(paths.sessionFile(id));
        if (st.isFile()) {
          resolved = id;
          break;
        }
      } catch {
        // try the next candidate
      }
    }
    if (resolved === null) {
      return false;
    }
    return this.onHydraLinkClick(resolved);
  }

  // Single dispatch point for a sidecar link URL, whatever produced it
  // (prose markdown, an edit-diff header, a tool row, a sidebar file row).
  // Scheme decides the action; this is the one place that mapping lives.
  //
  // Returns true when the gesture was claimed, so callers know to skip the
  // word-snap/clipboard fallback.
  private dispatchLinkUrl(url: string): boolean {
    const hydra = url.match(HYDRA_SESSION_URL_RE);
    if (hydra) {
      const sessionId = hydra[1] ?? null;
      return sessionId !== null && this.onHydraLinkClick !== undefined
        ? this.onHydraLinkClick(sessionId)
        : false;
    }
    // http(s), ssh, mailto, … — the terminal's own OSC 8 activation
    // handles these. We deliberately don't shell out: spawning a browser
    // behind a double-click the user aimed at text would be a surprise.
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url) && !url.startsWith("file://")) {
      return false;
    }
    // file:// or a bare path. Reduce to "<path>[:line]" and hand to the
    // editor dispatcher, which owns cwd/~ resolution, the stat check and
    // %f/%n substitution.
    let bare = url;
    if (bare.startsWith("file://")) {
      // Drop the authority: an absolute path follows it. Percent-decode
      // because fileUrlForPath encodes each segment.
      const afterScheme = bare.slice("file://".length);
      const slash = afterScheme.indexOf("/");
      bare = slash === -1 ? "" : afterScheme.slice(slash);
      try {
        bare = decodeURIComponent(bare);
      } catch {
        // Leave it as-is; a malformed escape shouldn't drop the gesture.
      }
    }
    if (bare.length === 0) {
      return false;
    }
    // GitHub-style #L42 (optionally #L42-L50) becomes the :42 suffix
    // tryOpenPathString already understands. A non-numeric anchor is left
    // attached so it can't silently change which file is opened.
    const frag = bare.match(/^(.*?)#L(\d+)(?:-L?\d+)?$/);
    if (frag) {
      return this.tryOpenPathString(`${frag[1]!}:${frag[2]!}`);
    }
    return this.tryOpenPathString(bare);
  }

  // Resolve a click to a link span on that row and dispatch it. Falls back
  // to the row's FIRST span when the click missed every span but the row
  // has one: rows like a tool call or an edit-diff header are conceptually
  // one target, and requiring a hit on the path text alone would make them
  // much fussier to click than they are today. The narrow span still
  // governs what gets UNDERLINED — only the click target is forgiving.
  private tryOpenLinkAt(
    pos: { sourceLineId: number; offset: number },
    row: number | null,
  ): boolean {
    // 1. Exact hit on a span.
    const exact = this.findLinkUrlAt(pos);
    if (exact !== null) {
      return this.dispatchLinkUrl(exact);
    }
    // 2. Missed every span, but the row has one: rows like a tool call or
    //    an edit-diff header are conceptually one target.
    const line = this.lineById(pos.sourceLineId);
    const onRow = line?.links?.[0]?.url;
    if (onRow !== undefined) {
      return this.dispatchLinkUrl(onRow);
    }
    // 3. Still nothing, but the enclosing keyed block has a link (the
    //    edit-diff body-row case).
    if (row !== null) {
      const inBlock = this.blockLinkUrlAt(row);
      if (inBlock !== null) {
        return this.dispatchLinkUrl(inBlock);
      }
    }
    return false;
  }

  // Public entrypoint shared by the in-line word-click path and the
  // app's block double-click handler (which feeds an authoritative
  // token, e.g. a tool's detailFull path, instead of scraping it from
  // rendered text). Parses an optional `:<line>` / `:<line>:<col>`
  // suffix, resolves the bare path against cwd / ~, stat-checks it,
  // and spawns the configured command with %f / %n substitution.
  // Returns true iff a real file was resolved AND a spawn was attempted
  // (failures of the spawn itself surface via notify, not the return
  // value). Returns false when the feature is disabled, the token isn't
  // path-shaped, or no such file exists — so callers can fall through.
  /**
   * Decide what an already-resolved path should actually open, when it
   * points into an isolated workspace that is not the one we are in.
   *
   * File rows and scrollback links store paths resolved EAGERLY, at the
   * moment the tool event arrived. That is correct at the time and stays
   * correct for the source tree, but a row created inside a workspace
   * holds a path that outlives the workspace. After `/hydra workspace
   * end` the directory is deleted, so the link is dead. After `detach`
   * it survives and is still writable, so clicking it opens a file whose
   * edits can never reach the project — the worse case, because it looks
   * like it worked.
   *
   * The discrimination needs no per-session memory: the workspaces root
   * is deterministic, so "a workspace that is not mine" is a structural
   * test. Existence then separates the two cases by itself, since `stop`
   * removes the directory and `detach` does not. Being structural, this
   * also survives a daemon restart and correctly flags another session's
   * workspace.
   *
   * Returns the path to open, or null to refuse.
   */
  private reconcileWorkspacePath(file: string): string | null {
    const root = joinPath(paths.home(), "workspaces");
    const insideSomeWorkspace =
      isPathInside(file, root) && pathKey(file) !== pathKey(root);
    if (!insideSomeWorkspace) {
      return file;
    }
    const cwd = this.sessionbar.cwd;
    if (cwd.length > 0 && isPathInside(file, cwd)) {
      // Our own current workspace: an ordinary open.
      return file;
    }

    // Any kind of entry, not just a regular file: the sidebar's workspace
    // and source rows open DIRECTORIES, and isFile() would report an
    // existing workspace as missing and send it down the redirect path.
    let exists = false;
    try {
      statSync(file);
      exists = true;
    } catch {
      exists = false;
    }

    if (exists) {
      // The `detach` shape. Opening is legitimate — inspecting or
      // salvaging abandoned work is a real reason to click — so allow it
      // and say plainly that edits will not land.
      this.notify(
        "opening a file in a workspace this session left — edits there will not reach your project",
        5000,
      );
      return file;
    }

    // The `stop` shape: the workspace is gone and its work was merged, so
    // the same file under the current tree is what the row meant. The
    // workspace layout is <root>/<hash>/<label>/<rest>, so `rest` is
    // recoverable even though the hash is not reversible.
    const rest = file.slice(root.length).split(sep).slice(2).join(sep);
    if (rest.length > 0 && cwd.length > 0) {
      const candidate = joinPath(cwd, rest);
      try {
        if (statSync(candidate).isFile()) {
          this.notify("that workspace is gone — opened the file in your project instead", 4000);
          return candidate;
        }
      } catch {
        // Fall through to the refusal below.
      }
    }
    this.notify("that file was in a workspace that no longer exists", 4000);
    return null;
  }

  tryOpenPathString(raw: string): boolean {
    // Single funnel for every path-opening gesture (tryOpenFileAt,
    // dispatchLinkUrl, the cwd double-click). sessionbar.cwd belongs to
    // this.sessionbar.remote when set, and same-username machines make a
    // same-named path exist locally too — so a same-machine open here
    // would silently edit the WRONG file instead of just missing. Claim
    // the gesture (return true) so nothing downstream retries it as a
    // plain-text token.
    if (isRemoteSession(this.sessionbar)) {
      this.notify(`can't open — this session's files are on ${this.sessionbar.remote}`, 4000);
      return true;
    }
    if (this.openFileCommand === null) {
      return false;
    }
    let bare = raw;
    let lineNum: number | null = null;
    // Accept "path:line" and "path:line:col"; the column is ignored.
    const m = raw.match(/^(.*?):(\d+)(?::\d+)?$/);
    if (m) {
      bare = m[1]!;
      lineNum = Number.parseInt(m[2]!, 10);
    }
    const resolved = this.resolvePathToken(bare);
    if (resolved === null) {
      return false;
    }
    const file = this.reconcileWorkspacePath(resolved);
    if (file === null) {
      return false;
    }
    const plan = planOpenFile(this.openFileCommand, file, lineNum);
    if (plan === null) {
      return false;
    }
    const where = lineNum === null ? file : `${file}:${lineNum}`;
    if (this.openFileForeground) {
      this.openInForeground(plan, where);
      return true;
    }
    try {
      // `code` and friends are .cmd shims on Windows, which spawn() cannot
      // launch by bare name. The shim runs under cmd.exe, so hide the console
      // it would otherwise flash; a direct .exe is a GUI app whose window
      // must not be hidden.
      const target = resolveSpawnTarget(plan.program, plan.args);
      const child = spawn(target.command, target.args, {
        detached: true,
        stdio: "ignore",
        cwd: this.spawnCwd(),
        ...(target.shell ? { shell: true, windowsHide: true } : {}),
      });
      child.on("error", (err) => {
        this.notify(`open file failed: ${(err as Error).message}`);
      });
      child.unref();
      this.notify(`opening ${where}`);
    } catch (err) {
      this.notify(`open file failed: ${(err as Error).message}`);
    }
    return true;
  }

  // Working directory for a spawned editor. sessionbar.cwd is a display
  // value: "?" until the first setSessionbar, and afterwards a path that
  // can outlive the directory it names (a workspace that was cleaned up, a
  // repo that moved). spawn() reports a nonexistent cwd as ENOENT on the
  // program, so passing one blames the editor for being missing — inherit
  // ours instead and let the editor open the file by absolute path.
  private spawnCwd(): string | undefined {
    const cwd = this.sessionbar.cwd;
    if (!cwd || !isAbsolute(cwd)) {
      return undefined;
    }
    try {
      return statSync(cwd).isDirectory() ? cwd : undefined;
    } catch {
      return undefined;
    }
  }

  // Hand the terminal to a terminal editor: tear the screen down (alt
  // screen, mouse, input grab, cooked mode), let the child own the tty,
  // then re-enter and repaint when it exits. Everything the daemon sends
  // meanwhile still lands in the model and paints on resume — the same
  // contract the ^Z suspend path relies on.
  private openInForeground(plan: OpenFilePlan, where: string): void {
    if (this.foregroundChildActive) {
      return;
    }
    this.foregroundChildActive = true;
    void this.runForeground(
      {
        program: plan.program,
        args: plan.args,
        cwd: this.spawnCwd(),
        banner: `─ ${plan.program} ${where} — quit the editor to return to hydra ─\n`,
      },
      {
        suspend: () => this.stop(),
        resume: () => this.start(),
        notify: (message) => this.notify(message),
      },
    ).finally(() => {
      this.foregroundChildActive = false;
    });
  }

  // Defer a block toggle by DOUBLE_CLICK_MAX_MS so a follow-up click on
  // the same cell can intercept the gesture (open-file under the cursor
  // takes priority over expand/collapse). When the timer fires without
  // a second click intervening the toggle runs unchanged. Replaces any
  // earlier pending toggle — if a press lands on a new cell before the
  // previous one fired, the previous block was clearly abandoned.
  private schedulePendingBlockClick(
    key: string,
    rowOffset: number,
    subKey: string | null,
  ): void {
    if (!this.onBlockClick) {
      return;
    }
    // No openFileCommand configured → double-click can't open anything,
    // so deferring the toggle would just add lag with no upside. Fire
    // the toggle synchronously, matching the pre-debounce behaviour.
    if (this.openFileCommand === null) {
      this.onBlockClick(key, rowOffset, subKey);
      return;
    }
    this.cancelPendingBlockClick();
    const handler = this.onBlockClick;
    const timer = setTimeout(() => {
      this.pendingBlockClick = null;
      handler(key, rowOffset, subKey);
    }, DOUBLE_CLICK_MAX_MS);
    // Don't hold the event loop open just for a pending UI toggle;
    // node shouldn't wait on this when the rest of the app has settled.
    if (typeof timer.unref === "function") {
      timer.unref();
    }
    this.pendingBlockClick = { timer, key, rowOffset, subKey };
  }

  // Clear any pending block-click toggle without firing it. Called when
  // a double-click is detected on the same cell (the second click is
  // about to do something else) and at teardown so a stray timer can't
  // poke at a stopped Screen.
  private cancelPendingBlockClick(): void {
    if (this.pendingBlockClick === null) {
      return;
    }
    clearTimeout(this.pendingBlockClick.timer);
    this.pendingBlockClick = null;
  }

  // Fire any deferred toggle immediately and clear the pending slot.
  // Used as a "the user moved on" shortcut: when the next press lands
  // on a different cell (i.e. clearly not a double-click of the prior
  // one), we don't want to make them wait out the remainder of the
  // debounce window before the first block reacts. Terminals only
  // emit motion while a button is held (xterm ?1002), so the next
  // press is the earliest signal we get that the previous click
  // wasn't going to become a double.
  private flushPendingBlockClick(): void {
    const pending = this.pendingBlockClick;
    if (pending === null) {
      return;
    }
    clearTimeout(pending.timer);
    this.pendingBlockClick = null;
    if (this.onBlockClick) {
      this.onBlockClick(pending.key, pending.rowOffset, pending.subKey);
    }
  }

  // The virtual sequence the selection model orders itself against:
  // scrollback first, then the btw overlay's lines. That IS their
  // on-screen order (the overlay pane sits below the transcript band),
  // so a drag that crosses from one into the other stays monotonic and
  // needs no special case. The overlay contributes nothing while closed
  // — its buffer is retained across close/reopen, and lines nobody can
  // see must not be selectable or land in the clipboard.
  private displayLineCount(): number {
    return this.lines.length + this.displayOverlayCount();
  }

  private displayOverlayCount(): number {
    return this.btwOverlayOpen ? this.btwOverlayLines.length : 0;
  }

  private displayLineAt(i: number): FormattedLine | undefined {
    if (i < this.lines.length) {
      return this.lines[i];
    }
    if (!this.btwOverlayOpen) {
      return undefined;
    }
    return this.btwOverlayLines[i - this.lines.length];
  }

  // Reverse lookup: source line id → FormattedLine. O(n) over the
  // display sequence; only used by infrequent gesture paths (double-
  // click word snap, selection-text extraction), so a Set/Map mirror
  // would be overkill here.
  private lineById(sourceLineId: number): FormattedLine | null {
    const n = this.displayLineCount();
    for (let i = 0; i < n; i++) {
      const line = this.displayLineAt(i);
      if (line && this.lineIds.get(line) === sourceLineId) {
        return line;
      }
    }
    return null;
  }

  // Display-order index of the line carrying `sourceLineId`, or -1. Used
  // to order/bound the selection by on-screen position rather than by raw
  // id (ids are reassigned on re-render and aren't monotonic with order).
  private lineIndexById(sourceLineId: number): number {
    const n = this.displayLineCount();
    for (let i = 0; i < n; i++) {
      const line = this.displayLineAt(i);
      if (line && this.lineIds.get(line) === sourceLineId) {
        return i;
      }
    }
    return -1;
  }

  // Hand a finalized selection to the system clipboard and surface a
  // brief notification indicating how much was captured. Fire-and-
  // forget: the gesture stays responsive; failures are reported via
  // notify() so the user knows when nothing landed. The highlight is
  // left on screen after copy — the user can scroll and inspect the
  // captured range, then dismiss it with any keystroke.
  private finalizeSelection(): void {
    const text = this.getSelectionText();
    if (text.length === 0) {
      // Could happen when the selection's source lines were pruned
      // between drag and release — silently do nothing.
      return;
    }
    this.focus.noteOwnCopy();
    void writeClipboard(text, { target: this.selectionClipboard }).then(
      (result) => {
        if (result.ok) {
          const chars = text.length;
          this.notify(
            `copied ${chars} char${chars === 1 ? "" : "s"} to clipboard`,
          );
        } else {
          this.notify(`clipboard copy failed: ${result.reason}`);
        }
      },
      (err) => {
        this.notify(`clipboard copy failed: ${(err as Error).message}`);
      },
    );
  }

  // Extract the 1-based {x, y} cell from a terminal-kit mouse event's data
  // payload, or null if absent/malformed.
  private mouseCell(data: unknown): { x: number; y: number } | null {
    if (!data || typeof data !== "object") {
      return null;
    }
    const d = data as { x?: unknown; y?: unknown };
    const x = Number(d.x);
    const y = Number(d.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return null;
    }
    return { x, y };
  }

  // Diffed write of the OS pointer-shape (OSC 22). Best-effort: the
  // sequence is honored by xterm, kitty, wezterm, ghostty, foot — other
  // terminals silently no-op. We only emit on transitions to keep the
  // wire quiet on every hover-cell crossing.
  private setPointerShape(shape: "default" | "pointer"): void {
    if (shape === this.currentPointerShape) {
      return;
    }
    this.currentPointerShape = shape;
    writeControl(
      shape === "pointer" ? POINTER_SHAPE_POINTER : POINTER_SHAPE_DEFAULT,
    );
  }

  // Map a 1-based terminal row to the key of the block whose line is
  // painted there, or null. Mirrors drawScrollback's row→line mapping:
  // the same wrapTail slice and bottom-anchored padding, then reads the
  // blockKey stamped on the wrapped chunk. Reading the stamp (rather than
  // scanning keyedBlocks) means a click resolves even on a frozen block
  // whose key was already forgotten via clearKey — the line stays painted
  // and carries its stamp. Returns null for padding rows, rows outside
  // the scrollback area, or plainly-appended (unkeyed) lines.
  // Nearest link URL in the keyed block that owns row `y`, by wrapped-row
  // distance from the click.
  //
  // Restores the reach the retired app-side block handler had: an
  // edit-diff block's link lives on its header row, but a double-click on
  // any of its diff-body rows used to open the file too, and that should
  // keep working. Underlining stays narrow (only real spans paint); this
  // widens the CLICK target to the block, not the decoration.
  //
  // Picks the nearest linked row rather than the first one in document
  // order: a multi-link prose block (e.g. several markdown-linked paths
  // followed by an unlinked one) would otherwise always resolve to
  // whichever link happens to come first, regardless of which row was
  // actually clicked.
  private blockLinkUrlAt(y: number): string | null {
    const key = this.keyAtRow(y);
    if (key === null) {
      return null;
    }
    // agent: blocks are one continuous streamed utterance (see
    // appendAgentText in app.ts), not a single conceptual target — a reply
    // can carry several unrelated markdown links plus plain unlinked text.
    // "Nearest link in the block" still isn't scoped enough there (nothing
    // stops the nearest link from being paragraphs away), so this fallback
    // tier is limited to the structured single-target blocks it was built
    // for (edit-diff, tool-call). An unlinked row in agent prose falls
    // through to tryOpenFileAt's plain path-token scan instead, same as
    // hover already treats agent: blocks as having no block-wide affordance
    // (keyAndSubAtRow's caller in the pointer-shape handler).
    if (key.startsWith("agent:")) {
      return null;
    }
    const w = this.contentWidth();
    const top = 1;
    const visibleRows = this.scrollbackVisibleRows();
    if (visibleRows <= 0) {
      return null;
    }
    const { rows: wrapped } = this.wrapTail(w, visibleRows + this.scrollOffset);
    // Mirrors keyAtRow's row→wrapped-index mapping so distances are
    // measured in the same coordinate space as `wrapped`.
    const end = wrapped.length - this.scrollOffset;
    const start = Math.max(0, end - visibleRows);
    const slice = wrapped.slice(start, end);
    const padTop = Math.max(0, visibleRows - slice.length);
    const sliceIdx = y - top - padTop;
    const clickedIdx = start + sliceIdx;
    // Scans linkSpans rather than links: wrapped rows are derived objects
    // and only the projected spans are propagated onto them. Spans carry
    // the resolved URL, which is all this needs. Consequence: a block whose
    // only link is one the terminal can't open (hydra://, filtered out by
    // osc8UrlFor) isn't reachable by this widest fallback — those live in
    // prose, where the exact-hit and row-level tiers already cover them.
    let bestUrl: string | null = null;
    let bestDist = Infinity;
    for (let i = 0; i < wrapped.length; i++) {
      const row = wrapped[i]!;
      if (row.blockKey !== key || row.linkSpans === undefined || row.linkSpans.length === 0) {
        continue;
      }
      const dist = Math.abs(i - clickedIdx);
      if (dist < bestDist) {
        bestDist = dist;
        bestUrl = row.linkSpans[0]?.url ?? null;
      }
    }
    return bestUrl;
  }

  private keyAtRow(y: number): string | null {
    const w = this.contentWidth();
    const top = 1;
    const visibleRows = this.scrollbackVisibleRows();
    if (visibleRows <= 0) {
      return null;
    }
    const rowIdx = y - top;
    if (rowIdx < 0 || rowIdx >= visibleRows) {
      return null;
    }
    const { rows: wrapped } = this.wrapTail(w, visibleRows + this.scrollOffset);
    const end = wrapped.length - this.scrollOffset;
    const start = Math.max(0, end - visibleRows);
    const slice = wrapped.slice(start, end);
    const padTop = Math.max(0, visibleRows - slice.length);
    const sliceIdx = rowIdx - padTop;
    if (sliceIdx < 0 || sliceIdx >= slice.length) {
      return null;
    }
    const clicked = slice[sliceIdx];
    return clicked?.blockKey ?? null;
  }

  // Scan upward from `y` (exclusive) for the first row that carries a
  // blockKey and return it. Used by sticky-run hover resolution to
  // detect whether an unkeyed row sits inside a run's interior gap.
  private nearestKeyAboveRow(y: number): string | null {
    for (let probe = y - 1; probe >= 1; probe--) {
      const k = this.keyAtRow(probe);
      if (k !== null) {
        return k;
      }
    }
    return null;
  }

  // Mirror of nearestKeyAboveRow that scans downward, bounded by the
  // scrollback viewport.
  private nearestKeyBelowRow(y: number): string | null {
    const visibleRows = this.scrollbackVisibleRows();
    const maxY = visibleRows;
    for (let probe = y + 1; probe <= maxY; probe++) {
      const k = this.keyAtRow(probe);
      if (k !== null) {
        return k;
      }
    }
    return null;
  }

  // Like keyAtRow but also returns the finer-grained hoverSubKey stamped
  // on the row (when the block opted into per-entry hover scoping). Used
  // by the mouse motion handler to decide which contiguous run of rows
  // brightens together.
  private keyAndSubAtRow(y: number): { key: string; sub: string | null } | null {
    const w = this.contentWidth();
    const top = 1;
    const visibleRows = this.scrollbackVisibleRows();
    if (visibleRows <= 0) return null;
    const rowIdx = y - top;
    if (rowIdx < 0 || rowIdx >= visibleRows) return null;
    const { rows: wrapped } = this.wrapTail(w, visibleRows + this.scrollOffset);
    const end = wrapped.length - this.scrollOffset;
    const start = Math.max(0, end - visibleRows);
    const slice = wrapped.slice(start, end);
    const padTop = Math.max(0, visibleRows - slice.length);
    const sliceIdx = rowIdx - padTop;
    if (sliceIdx < 0 || sliceIdx >= slice.length) return null;
    const clicked = slice[sliceIdx];
    if (!clicked?.blockKey) return null;
    return { key: clicked.blockKey, sub: clicked.hoverSubKey ?? null };
  }

  // Resolve a 1-based terminal cell (x, y) to a stable position in the
  // logical scrollback: the source line's monotonic id and a code-unit
  // offset into that line's body. Returns null for any cell outside the
  // scrollback region (banner, session bar, separators, chip zone,
  // completions, prompt, queued rows, modals) or for padding rows above
  // shorter histories. The mapping is anchored to source content via
  // wrapOrigin (populated by wrapOne), so a position survives scrolling
  // and re-wrapping at a new terminal width — callers can re-resolve
  // the same {sourceLineId, offset} after a repaint and find the same
  // character. Column-to-offset uses the width-aware helper from T2 and
  // snaps inside wide / composed glyphs to their cluster start.
  resolveCellToSource(
    x: number,
    y: number,
  ): { sourceLineId: number; offset: number } | null {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return null;
    }
    // The overlay's rows are deducted from scrollbackVisibleRows(), so
    // they fall outside the band the transcript walk below considers.
    // Resolve them against the overlay's own wrapped window first —
    // otherwise every gesture over the pane dies on a null anchor.
    const overlayHit = this.resolveBtwOverlayCell(x, y);
    if (overlayHit !== null) {
      return overlayHit;
    }
    const w = this.contentWidth();
    const top = 1;
    const visibleRows = this.scrollbackVisibleRows();
    if (visibleRows <= 0) {
      return null;
    }
    const rowIdx = y - top;
    if (rowIdx < 0 || rowIdx >= visibleRows) {
      return null;
    }
    // Bound by what's VISIBLE, not by the wrap width. Overlay mode leaves
    // contentWidth at the full terminal width, so the transcript's tail is
    // still laid out under the column — resolving a click there would
    // select text the user cannot see.
    if (x < 1 || x > this.transcriptVisibleWidth()) {
      return null;
    }
    const { rows: wrapped } = this.wrapTail(w, visibleRows + this.scrollOffset);
    const end = wrapped.length - this.scrollOffset;
    const start = Math.max(0, end - visibleRows);
    const slice = wrapped.slice(start, end);
    const padTop = Math.max(0, visibleRows - slice.length);
    const sliceIdx = rowIdx - padTop;
    if (sliceIdx < 0 || sliceIdx >= slice.length) {
      return null;
    }
    const chunk = slice[sliceIdx];
    if (!chunk) {
      return null;
    }
    return this.resolveChunkColumn(chunk, x);
  }

  // Column half of cell→source resolution, shared by the transcript and
  // the btw overlay: given the wrapped chunk painted on the clicked row
  // and the 1-based column, walk back to a {sourceLineId, offset} in the
  // chunk's source line. Requires a wrapOrigin entry, which wrapOne only
  // records for lines carrying an id.
  private resolveChunkColumn(
    chunk: FormattedLine,
    x: number,
  ): { sourceLineId: number; offset: number } | null {
    const origin = this.wrapOrigin.get(chunk);
    if (!origin) {
      return null;
    }
    const prefixCols = cellWidth(chunk.prefix ?? "");
    const shift = origin.bodyDisplayShift ?? 0;
    const rawColInBody = x - 1 - prefixCols;
    if (rawColInBody < shift) {
      // Click landed in the gutter / continuation indent (either the
      // prefix gutter or the hanging-indent padding on a wrapped bullet):
      // anchor to the chunk's start in the source.
      return { sourceLineId: origin.sourceLineId, offset: origin.sourceColOffset };
    }
    const colInBody = rawColInBody;
    // Styled bodies (agent / thoughts / headings) carry zero-width
    // escape spans. The pure column→offset helper has no notion
    // of escapes, so feed it a pre-segmented stream where each sequence
    // spans are tagged as zero-width — the offset then lands at a
    // segment boundary and never inside a styling sequence. Plain
    // bodies stay on the grapheme-only fast path.
    // Both bodyStyleCarriesEscapes styles (agent / heading / thought / plan —
    // inline SGR + OSC 8) AND ansi-flagged bodies (syntax-highlighted
    // code fences carrying real CSI SGR spans) need the segment-aware
    // offset walk: matchEscapeAt treats both kinds of styling bytes as
    // zero-width segments, so the click column lands on a visible-cell
    // boundary instead of somewhere inside an escape sequence.
    const needsSegments =
      bodyStyleCarriesEscapes(chunk.bodyStyle) || chunk.ansi === true;
    const localOffset = needsSegments
      ? columnToOffsetFromSegments(segmentForWidth(chunk.body), colInBody)
      : columnToOffset(chunk.body, colInBody);
    // For ansi wrapped chunks, chunk.body may carry a synthetic SGR
    // prefix (injected by wrap-ansi) that doesn't exist at
    // origin.sourceColOffset in source, so sourceColOffset + localOffset
    // drifts. Translate via visible-char count: figure out how many
    // visible chars are covered by [0, localOffset) in chunk.body, then
    // skip that many visible chars from sourceColOffset in the source
    // body to land on the correct source code-unit position.
    if (origin.sourceColEnd !== undefined) {
      const src = this.sourceBodyForId(origin.sourceLineId);
      if (src !== null) {
        // Skip the hanging-indent padding (pure display, no source
        // counterpart) before counting visible chars into the source.
        const visible = countVisibleChars(chunk.body, shift, localOffset);
        const srcOffset = skipVisibleChars(
          src,
          origin.sourceColOffset,
          visible,
        );
        return {
          sourceLineId: origin.sourceLineId,
          offset: srcOffset,
        };
      }
    }
    return {
      sourceLineId: origin.sourceLineId,
      offset: origin.sourceColOffset + localOffset - shift,
    };
  }

  scrollBy(delta: number): void {
    if (delta === 0) {
      return;
    }
    // A wheel tick or PgUp mid-slide means the user is steering by hand
    // now; stop where the animation got to and apply the delta from there.
    this.cancelSlide();
    // Manual scroll (wheel / PgUp / PgDn) while a scrollback search is
    // engaged is taken as "I'm done searching, let me look around" —
    // accept the current match position and leave search mode so the
    // scroll itself takes effect on a clean state.
    if (this.scrollbackSearch !== null) {
      this.acceptScrollbackSearch();
    }
    const max = this.maxScrollOffset();
    const next = Math.min(max, Math.max(0, this.scrollOffset + delta));
    if (next === this.scrollOffset) {
      return;
    }
    this.scrollOffset = next;
    this.repaint();
  }

  // Scroll from user input. Pushing up while already at the top asks the
  // app for older history instead; drag autoscroll deliberately doesn't.
  private userScrollBy(delta: number): void {
    if (
      delta > 0 &&
      this.onScrollPastTop !== null &&
      this.settledScrollOffset() >= this.maxScrollOffset()
    ) {
      this.firePastTop(delta);
      return;
    }
    this.scrollBy(delta);
  }

  setOnScrollPastTop(fn: (() => void) | null): void {
    this.onScrollPastTop = fn;
  }

  private firePastTop(rows: number): void {
    if (this.onScrollPastTop === null) {
      return;
    }
    this.pastTopRows = rows;
    this.onScrollPastTop();
  }

  lineCount(): number {
    return this.lines.length;
  }

  // Applies to later appends only; lowering it does not trim on the spot.
  setMaxScrollbackLines(n: number): void {
    this.maxScrollbackLines = n;
  }

  scrollToBottom(): void {
    this.cancelSlide();
    if (this.scrollbackSearch !== null) {
      this.acceptScrollbackSearch();
    }
    if (this.scrollOffset === 0) {
      return;
    }
    this.scrollOffset = 0;
    this.repaint();
  }

  // Where the viewport sits, in a form that can be reapplied to a rebuilt
  // transcript. `max` lets the restore account for rows added meanwhile.
  getScrollAnchor(): { offset: number; max: number } {
    return { offset: this.settledScrollOffset(), max: this.maxScrollOffset() };
  }

  restoreScrollAnchor(anchor: { offset: number; max: number }): void {
    this.cancelSlide();
    const max = this.maxScrollOffset();
    const next = Math.min(max, Math.max(0, anchor.offset + (max - anchor.max)));
    if (next === this.scrollOffset) {
      return;
    }
    this.scrollOffset = next;
    this.repaint();
  }

  scrollToTop(): void {
    this.cancelSlide();
    if (this.scrollbackSearch !== null) {
      this.acceptScrollbackSearch();
    }
    const max = this.maxScrollOffset();
    if (this.scrollOffset === max) {
      this.firePastTop(this.scrollPageSize());
      return;
    }
    this.scrollOffset = max;
    this.repaint();
  }

  // Jump to the previous (older) prompt, parking it flush with the top
  // row. Past the oldest prompt this runs to the top of the buffer rather
  // than doing nothing, so the key always moves.
  scrollToPrevTurn(): void {
    if (this.pageWhenNoTurns(1)) {
      return;
    }
    const stops = this.turnStops();
    const from = this.settledScrollOffset();
    // Stops ascend with age, so the first one above where we are now is the
    // nearest older prompt.
    const target = stops.find((o) => o > from);
    if (target === undefined && from >= this.maxScrollOffset() && this.onScrollPastTop !== null) {
      this.firePastTop(this.scrollPageSize());
      return;
    }
    this.stepToTurnStop(target ?? this.maxScrollOffset());
  }

  // Jump to the next (newer) prompt. Past the newest, fall through to the
  // live tail.
  scrollToNextTurn(): void {
    if (this.pageWhenNoTurns(-1)) {
      return;
    }
    const stops = this.turnStops();
    const from = this.settledScrollOffset();
    let target = 0;
    for (const o of stops) {
      if (o >= from) {
        break;
      }
      target = o;
    }
    this.stepToTurnStop(target);
  }

  // A transcript with no user prompts at all (an agent-only replay) has
  // nothing to step between, and teleporting to the end of a 10k-line
  // buffer would be a worse answer than doing the ordinary thing. Fall
  // back to a plain page in that case. Returns true when it handled the
  // press.
  private pageWhenNoTurns(dir: 1 | -1): boolean {
    if (this.turnScrollOffsets().length > 0) {
      return false;
    }
    this.userScrollBy(dir * this.scrollPageSize());
    return true;
  }

  // Where the viewport is headed: the live offset normally, the slide's
  // destination while one is in flight. Stepping from the destination is
  // what lets a held key advance one stop per press — measuring from the
  // animated position instead would keep re-picking the stop it was
  // already gliding toward, and the repeat would crawl.
  private settledScrollOffset(): number {
    return this.slideTimer !== null ? this.slideTarget : this.scrollOffset;
  }

  // Shared landing for both turn keys: leave any live search, glide to the
  // stop, and report where we ended up. The counter is read off the target
  // rather than the live offset because the slide hasn't arrived yet.
  private stepToTurnStop(target: number): void {
    if (this.scrollbackSearch !== null) {
      this.acceptScrollbackSearch();
    }
    this.slideScrollTo(target);
    this.notifyTurnPosition(target);
  }

  // Every offset the turn keys stop at, ascending (newest → oldest): one
  // per prompt, and nothing in between. A press is a prompt, however far
  // away that is.
  //
  // Reading *within* a long turn is what plain PgUp / PgDn is for. Mixing
  // page-sized waypoints in here was tried and dropped — it made the keys
  // move by a distance that depended on how tall the turn happened to be,
  // which is exactly the unpredictability the feature is meant to remove.
  // The slide is what keeps a long jump legible instead.
  private turnStops(): number[] {
    const max = this.maxScrollOffset();
    // The buffer ends are stops too: the live tail is where scrollToNextTurn
    // has to be able to land, and there can be content above the oldest
    // prompt (replay banners, a resurrection notice) that would otherwise be
    // unreachable.
    const bounds = [0, ...this.turnScrollOffsets(), max]
      .filter((o) => o >= 0 && o <= max)
      .sort((a, b) => a - b);
    return bounds.filter((o, i) => i === 0 || o !== bounds[i - 1]);
  }

  // Transient "where am I" cue on the banner. A turn jump can replace the
  // whole screen at once, and when nothing you were reading is left on it
  // the movement itself is invisible — the counter is what tells you that
  // you moved, and which way.
  private notifyTurnPosition(offset: number): void {
    const pos = this.turnPosition(offset);
    if (pos === null) {
      return;
    }
    this.notify(`turn ${pos.n}/${pos.m}`, 1500);
  }

  // Which turn (1 = oldest in scrollback) is under the viewport's top row
  // at `offset`, out of how many turns scrollback holds.
  private turnPosition(offset: number): { n: number; m: number } | null {
    const tops = this.turnScrollOffsets();
    if (tops.length === 0) {
      return null;
    }
    // Turn k spans offsets (tops[k-1], tops[k]], so the turn under the
    // viewport's top row is the first whose prompt sits at or above it.
    const fromNewest = tops.findIndex((o) => o >= offset);
    const n = fromNewest === -1 ? 1 : tops.length - fromNewest;
    return { n, m: tops.length };
  }

  private turnScrollOffsets(): number[] {
    return this.turnAnchors().map((a) => a.offset);
  }

  // One entry per turn: the scrollOffset that puts the first row of that
  // turn's user prompt on the viewport's top row, plus the index of that
  // prompt's first line in this.lines. Ordered newest turn (smallest
  // offset) to oldest (largest).
  //
  // A turn starts at any visible line styled "user" whose predecessor
  // isn't — formatEvent's user-text case is the only producer of that
  // style, so the transcript needs no separate turn bookkeeping to survive
  // upsertLines splices and trimScrollback drops.
  //
  // Turns still near the tail clamp to offset 0: there are no rows below
  // them to scroll away, so their prompt can't reach row 1. That's also
  // what makes "already at the newest turn" fall out of the > / <
  // comparisons in the steppers without a special case.
  private turnAnchors(): Array<{
    offset: number;
    lineIndex: number;
    recordedAt?: number;
  }> {
    const w = this.contentWidth();
    const visibleRows = this.scrollbackVisibleRows();
    if (visibleRows <= 0) {
      return [];
    }
    const anchors: Array<{
      offset: number;
      lineIndex: number;
      recordedAt?: number;
    }> = [];
    // Walking backwards, `rowsAtOrBelow` counts the wrapped rows from the
    // current line through the tail, which is exactly the scrollOffset
    // that puts this line's first row on the top of the viewport (less the
    // viewport's own height).
    let rowsAtOrBelow = 0;
    // A multi-line prompt is one turn, and walking backwards we can't tell
    // we've reached the run's first line until we step past it. So hold the
    // oldest user line seen so far and commit it when the run ends (or when
    // we run out of scrollback).
    let pending: { offset: number; lineIndex: number; recordedAt?: number } | null =
      null;
    for (let i = this.lines.length - 1; i >= 0; i--) {
      const line = this.lines[i];
      if (!line || this.isHiddenLine(line)) {
        continue;
      }
      rowsAtOrBelow += this.wrapOne(line, w).length;
      if (line.bodyStyle === "user") {
        pending = {
          offset: Math.max(0, rowsAtOrBelow - visibleRows),
          lineIndex: i,
          recordedAt: line.recordedAt,
        };
        continue;
      }
      if (pending !== null) {
        anchors.push(pending);
        pending = null;
      }
    }
    if (pending !== null) {
      anchors.push(pending);
    }
    return anchors;
  }

  // Land on the turn that was open at `target` (a recordedAt epoch-ms from
  // a find-picker hit), instead of the live tail a plain attach lands on.
  // Only the turn-opening line carries a recordedAt tag (see FormattedLine),
  // so this is turn-grained, not line-grained: it finds the newest turn
  // whose prompt fired at or before `target` and parks it at the top of the
  // viewport, same as scrollToPrevTurn/NextTurn. Ctrl-R scrollback search
  // from there narrows to the exact matched text.
  //
  // No slide — this runs during the attach-time repaint pause, before the
  // first frame ever paints, so an animated glide has nothing to glide
  // from. Falls back to the oldest visible turn when `target` predates
  // everything currently in scrollback (older history trimmed or
  // archived); does nothing when the transcript has no turns at all.
  scrollToTurnAt(target: number): void {
    const anchors = this.turnAnchors();
    if (anchors.length === 0) {
      return;
    }
    const landing =
      anchors.find((a) => a.recordedAt !== undefined && a.recordedAt <= target) ??
      anchors[anchors.length - 1]!;
    this.setScrollOffset(landing.offset);
    this.notifyTurnPosition(landing.offset);
  }

  // The oldest line carrying a turn's prompt_received seq, which is where
  // paging in older history resumes from.
  firstSeqLine(): { line: FormattedLine; seq: number } | undefined {
    for (const line of this.lines) {
      if (line.seq !== undefined) {
        return { line, seq: line.seq };
      }
    }
    return undefined;
  }

  // Redirect appends into an empty staging buffer so the app's append-only
  // renderer can produce older history; endPrepend splices it in on top.
  beginPrepend(): void {
    if (this.prependStash !== null) {
      return;
    }
    if (this.scrollbackSearch !== null) {
      this.acceptScrollbackSearch();
    }
    this.pauseRepaint();
    this.prependStash = {
      lines: this.lines,
      keyedBlocks: this.keyedBlocks,
      stickyBottomKey: this.stickyBottomKey,
      streamingActive: this.streamingActive,
      // Appends while scrolled up push this up to hold the view still,
      // which staged lines must not do.
      scrollOffset: this.scrollOffset,
    };
    this.lines = [];
    this.keyedBlocks = new Map();
    this.stickyBottomKey = null;
    this.streamingActive = false;
  }

  // Put the staged lines above scrollback. Existing lines above `keepFrom`
  // are dropped: they are the tail of a turn the staged history renders in
  // full. The viewport keeps its distance from the bottom, then moves up by
  // whatever the scroll that asked for this history wanted. Staged keyed blocks stay keyed (a
  // click can still expand them); a live key wins on collision.
  endPrepend(keepFrom?: FormattedLine): void {
    const stash = this.prependStash;
    if (stash === null) {
      return;
    }
    this.prependStash = null;
    const staged = this.lines;
    const stagedKeys = this.keyedBlocks;
    const drop = keepFrom === undefined ? 0 : Math.max(0, stash.lines.indexOf(keepFrom));
    const removed = stash.lines.slice(0, drop);
    for (const line of removed) {
      this.forgetLine(line);
    }
    this.invalidateSelectionIfTouches(removed);
    this.lines = staged.concat(stash.lines.slice(drop));
    const shift = staged.length - drop;
    this.keyedBlocks = stagedKeys;
    for (const [key, range] of stash.keyedBlocks) {
      if (range.start < drop) {
        continue;
      }
      this.keyedBlocks.set(key, { start: range.start + shift, count: range.count });
    }
    this.stickyBottomKey = stash.stickyBottomKey;
    this.streamingActive = stash.streamingActive;
    this.cancelSlide();
    this.scrollOffset = Math.min(
      this.maxScrollOffset(),
      stash.scrollOffset + this.pastTopRows,
    );
    this.pastTopRows = 0;
    this.repaint();
    this.resumeRepaint();
  }

  // Ease the viewport to `target` instead of teleporting. A jump that
  // repaints the whole screen in one frame gives the eye nothing to
  // follow, so the landing spot has to be hunted for; a short slide keeps
  // the content spatially continuous and the direction is simply the way
  // the text moved. Stops are capped at one page (see turnStops), so the
  // distance covered here is always at most one screen.
  //
  // Frames get smaller as they approach the target: the burst of speed
  // reads as intent, and the deceleration lands the eye on the prompt
  // rather than leaving it mid-flight.
  private slideScrollTo(target: number): void {
    this.cancelSlide();
    const clamped = Math.min(this.maxScrollOffset(), Math.max(0, target));
    const distance = Math.abs(clamped - this.scrollOffset);
    // Nothing to animate, or a hop short enough that a slide would just
    // add latency.
    if (distance === 0) {
      return;
    }
    if (distance <= SLIDE_MIN_ROWS || !this.slideEnabled) {
      this.setScrollOffset(clamped);
      return;
    }
    this.slideTarget = clamped;
    this.slideTimer = setInterval(() => {
      const remaining = this.slideTarget - this.scrollOffset;
      // Ease-out: cover a fixed fraction of what's left, with a floor so
      // the tail doesn't crawl.
      const step =
        Math.sign(remaining) *
        Math.max(1, Math.round(Math.abs(remaining) * SLIDE_EASE));
      const next =
        Math.abs(remaining) <= Math.abs(step)
          ? this.slideTarget
          : this.scrollOffset + step;
      this.scrollOffset = next;
      this.syncedPartialRepaint(() => this.drawScrollback());
      if (next === this.slideTarget) {
        this.cancelSlide();
      }
    }, SLIDE_FRAME_MS);
  }

  // Land immediately wherever the running slide was headed. Called before
  // starting another one (held key repeat) and by anything that moves the
  // viewport by other means, so a stale animation can't drag the view out
  // from under it.
  private cancelSlide(settle = false): void {
    if (this.slideTimer === null) {
      return;
    }
    clearInterval(this.slideTimer);
    this.slideTimer = null;
    if (settle && this.scrollOffset !== this.slideTarget) {
      this.scrollOffset = Math.min(
        this.maxScrollOffset(),
        Math.max(0, this.slideTarget),
      );
      this.syncedPartialRepaint(() => this.drawScrollback());
    }
  }

  // Shared tail of every absolute-position scroll: mirrors scrollBy's
  // contract (accept a live search, clamp, skip the repaint when the
  // offset didn't actually move).
  private setScrollOffset(next: number): void {
    this.cancelSlide();
    if (this.scrollbackSearch !== null) {
      this.acceptScrollbackSearch();
    }
    const clamped = Math.min(this.maxScrollOffset(), Math.max(0, next));
    if (clamped === this.scrollOffset) {
      return;
    }
    this.scrollOffset = clamped;
    this.repaint();
  }

  // True iff the user is scrolled above the live tail — gates the
  // app-level decision of whether ^r engages scrollback search vs.
  // prompt-history search.
  isScrolledBack(): boolean {
    return this.scrollOffset > 0;
  }

  // True iff a scrollback search is currently active. Used by the app
  // to decide whether to keep routing keys into search vs. the prompt
  // dispatcher.
  isScrollbackSearchActive(): boolean {
    return this.scrollbackSearch !== null;
  }

  // Engage scrollback reverse-search. Captures the current scroll
  // position so cancel can restore it, and seeds an empty search term
  // (the prompt row renders the search input immediately so the user
  // sees the entry). Idempotent: no-op when already active.
  enterScrollbackSearch(): void {
    if (this.scrollbackSearch !== null) {
      return;
    }
    this.scrollbackSearch = {
      term: "",
      matchIndex: 0,
      matches: [],
      baselineScroll: this.scrollOffset,
    };
    this.scrollbackHighlight = null;
    this.repaint();
  }

  // Update the search term and recompute matches. Walks `lines` from
  // the tail (newest) toward the head (oldest), pushing every case-
  // insensitive substring hit. Snaps the viewport to the newest match
  // when found. Called per keystroke; sub-millisecond on typical
  // scrollback sizes.
  updateScrollbackSearchTerm(term: string): void {
    if (this.scrollbackSearch === null) {
      return;
    }
    const lowered = term.toLowerCase();
    const matches: Array<{ lineIdx: number; col: number }> = [];
    if (lowered.length > 0) {
      for (let i = this.lines.length - 1; i >= 0; i--) {
        const line = this.lines[i];
        if (!line || line.body.length === 0) {
          continue;
        }
        // ANSI lines stay excluded. findMatchSpans would now give correct
        // offsets for them, so the original reason (escape bytes inflating
        // col) is gone — but ansi lines wrap through a different path that
        // injects synthetic SGR prefixes, and the highlight painter skips
        // them separately. Including them is a follow-up, not a freebie.
        // Agent lines (inline SGR) are included: most chat content is
        // agent-styled, and split-around-match renders sensibly because the
        // highlight overrides the surrounding span styling for its few chars.
        if (line.ansi) {
          continue;
        }
        // Collect occurrences left-to-right, then push to the global match
        // list in reverse so within a single line we walk right-to-left.
        // Rightmost is "newest" by reading order, so as ^r steps backward
        // through scrollback we visit it first before going further back on
        // the same line.
        const lineSpans = findMatchSpans(line.body, lowered);
        for (let j = lineSpans.length - 1; j >= 0; j--) {
          matches.push({ lineIdx: i, col: lineSpans[j]!.start });
        }
      }
    }
    this.scrollbackSearch.term = term;
    this.scrollbackSearch.matches = matches;
    this.scrollbackSearch.matchIndex = 0;
    this.scrollbackHighlight = lowered.length > 0 ? lowered : null;
    if (matches.length > 0) {
      this.scrollToMatch(matches[0]!);
    }
    this.repaint();
  }

  // Advance to the next-older match (called for repeated ^r). Stops at
  // the oldest match (does not wrap). No-op when there are no matches
  // or search is inactive.
  advanceScrollbackSearch(): void {
    if (this.scrollbackSearch === null || this.scrollbackSearch.matches.length === 0) {
      return;
    }
    const nextIdx = Math.min(
      this.scrollbackSearch.matches.length - 1,
      this.scrollbackSearch.matchIndex + 1,
    );
    if (nextIdx === this.scrollbackSearch.matchIndex) {
      return;
    }
    this.scrollbackSearch.matchIndex = nextIdx;
    this.scrollToMatch(this.scrollbackSearch.matches[nextIdx]!);
    this.repaint();
  }

  // Retreat to the previous (newer) match — ^s forward-search. Stops
  // at the newest match (no wrap).
  retreatScrollbackSearch(): void {
    if (this.scrollbackSearch === null || this.scrollbackSearch.matches.length === 0) {
      return;
    }
    if (this.scrollbackSearch.matchIndex === 0) {
      return;
    }
    this.scrollbackSearch.matchIndex -= 1;
    this.scrollToMatch(this.scrollbackSearch.matches[this.scrollbackSearch.matchIndex]!);
    this.repaint();
  }

  // Exit search keeping the viewport at the current match. Highlight is
  // cleared so subsequent scrollback content reads normally.
  acceptScrollbackSearch(): void {
    if (this.scrollbackSearch === null) {
      return;
    }
    this.scrollbackSearch = null;
    this.scrollbackHighlight = null;
    this.repaint();
  }

  // Exit search and restore the viewport to where the user was when
  // they engaged search.
  cancelScrollbackSearch(): void {
    if (this.scrollbackSearch === null) {
      return;
    }
    const baseline = this.scrollbackSearch.baselineScroll;
    this.scrollbackSearch = null;
    this.scrollbackHighlight = null;
    this.scrollOffset = baseline;
    this.repaint();
  }

  scrollbackSearchTerm(): string {
    return this.scrollbackSearch?.term ?? "";
  }

  // Source-line identity + col + term length for whichever match is
  // currently selected (advanced via ^r / retreated via ^s). Used by
  // drawScrollback to give the current match a distinct highlight
  // style without disturbing the bulk-highlight on the other matches.
  private currentMatchInfo(): { lineId: number; col: number; length: number } | null {
    if (this.scrollbackSearch === null || this.scrollbackSearch.matches.length === 0) {
      return null;
    }
    const match = this.scrollbackSearch.matches[this.scrollbackSearch.matchIndex];
    if (!match) {
      return null;
    }
    const sourceLine = this.lines[match.lineIdx];
    if (!sourceLine) {
      return null;
    }
    const lineId = this.lineIds.get(sourceLine);
    if (lineId === undefined) {
      return null;
    }
    return {
      lineId,
      col: match.col,
      length: this.scrollbackSearch.term.length,
    };
  }

  // If `line` is the wrapped chunk that contains the active match,
  // returns the col within the chunk's body where the match starts;
  // otherwise null. The chunk's source identity comes from
  // this.wrapOrigin which wrapOne populates for every wrapped chunk.
  private activeMatchCol(
    line: FormattedLine | undefined,
    info: { lineId: number; col: number; length: number } | null,
  ): number | null {
    if (!line || info === null) {
      return null;
    }
    const origin = this.wrapOrigin.get(line);
    if (!origin || origin.sourceLineId !== info.lineId) {
      return null;
    }
    const shift = origin.bodyDisplayShift ?? 0;
    const colInChunk = info.col - origin.sourceColOffset + shift;
    if (colInChunk < shift || colInChunk >= line.body.length) {
      return null;
    }
    return colInChunk;
  }

  // Position scrollOffset so the wrapped row containing the given
  // (lineIdx, col) lands on a visible row of the scrollback viewport.
  // Walks wrapTail to count wrapped rows between the target line and
  // the tail.
  private scrollToMatch(match: { lineIdx: number; col: number }): void {
    const w = this.contentWidth();
    const visibleRows = this.scrollbackVisibleRows();
    if (visibleRows <= 0) {
      return;
    }
    // Sum wrapped rows from the tail down to (and including) the match
    // line. Then add the wrapped-row offset *within* the match line
    // that contains the match column.
    let rowsBelowMatchLine = 0;
    for (let i = this.lines.length - 1; i > match.lineIdx; i--) {
      const line = this.lines[i];
      if (!line) {
        continue;
      }
      rowsBelowMatchLine += this.wrapOne(line, w).length;
    }
    const matchLine = this.lines[match.lineIdx];
    let rowsWithinMatchLine = 0;
    if (matchLine) {
      const wrapped = this.wrapOne(matchLine, w);
      let consumed = 0;
      for (let r = 0; r < wrapped.length; r++) {
        const piece = wrapped[r];
        if (!piece) {
          continue;
        }
        const bodyLen = piece.body.length;
        if (match.col < consumed + bodyLen) {
          rowsWithinMatchLine = wrapped.length - 1 - r;
          break;
        }
        consumed += bodyLen;
      }
    }
    // Target scrollOffset: place the match row in the middle of the
    // visible scrollback area so the user has context on both sides.
    const target = rowsBelowMatchLine + rowsWithinMatchLine;
    const desired = Math.max(0, target - Math.floor(visibleRows / 2));
    const max = this.maxScrollOffset();
    this.scrollOffset = Math.min(max, desired);
  }

  private scrollPageSize(): number {
    return Math.max(1, this.scrollbackVisibleRows() - 2);
  }

  private scrollbackVisibleRows(): number {
    const top = 1;
    const bottom =
      this.term.height -
      this.promptRows() -
      SESSIONBAR_ROWS -
      BANNER_SEPARATOR_ROWS - // separator between banner and sessionbar
      BANNER_ROWS -
      SEPARATOR_ROWS - // separator above prompt
      this.chipRows() -
      this.queuedRows() -
      this.completionRows() -
      this.btwOverlayRows();
    return Math.max(0, bottom - top + 1);
  }

  private maxScrollOffset(): number {
    const { rows } = this.wrapTail(
      this.contentWidth(),
      Number.POSITIVE_INFINITY,
    );
    return Math.max(0, rows.length - this.scrollbackVisibleRows());
  }

  // Used by content mutators to coalesce rapid updates. Repaints fire
  // at most once per contentRepaintThrottleMs; if a paint happened
  // recently, schedule one for the remainder of the window. Setting the
  // throttle to 0 disables coalescing entirely.
  private scheduleRepaint(): void {
    this.scheduler.schedule();
  }

  // Funnel for every row that any drawX method renders. Skips emitting
  // moveTo + paint when the row's signature matches the previous frame's.
  // The signature must capture everything that affects visible output for
  // that row (width, FormattedLine fields, banner state, etc.) so
  // identical sigs guarantee identical bytes.
  //
  // Order matters: we move, draw the new content over the old, reset SGR,
  // then erase from the cursor to end of line. Erasing BEFORE paint
  // blanks the whole row first — visible as a per-row flash on banner
  // ticks and single-char prompt edits, since some terminals still
  // render incrementally inside DEC 2026 brackets. Overwriting first
  // and erasing only the trailing leftovers means the row is never
  // blank mid-frame. The styleReset stops the trailing erase from
  // inheriting the paint's last SGR (a bgBlue selection slice, etc.)
  // and painting the rest of the line in that colour.
  private paintRow(
    row: number,
    signature: string,
    paint: () => void,
    // Region/column/erase overrides, used by the two passes that share
    // rows (scrollback + sidebar). See RowPainter.paintRow.
    opts?: { region?: string; column?: number; erase?: boolean },
  ): boolean {
    if (!this.started) {
      return false;
    }
    return this.painter.paintRow(row, signature, paint, opts);
  }

  private repaint(): void {
    if (!this.started) {
      return;
    }
    if (this.repaintPaused > 0) {
      this.repaintPending = true;
      return;
    }
    this.scheduler.noteRepaintStart();
    const w = this.term.width;
    const h = this.term.height;
    if (w < 20 || h < 8) {
      return;
    }
    this.painter.ensureSize(w, h);
    // Rows move as the prompt grows and the btw overlay opens/closes, so
    // regions are rebuilt from scratch every full frame. Partial
    // repaints (drawBars on hover) re-set only their own rows, leaving
    // the overlay's entry intact.
    this.barHits.clear();
    // Wrap the whole frame in DEC 2026 synchronized output so terminals
    // that support it commit every row change atomically. Big repaints
    // (resize, /clear, scrollback scroll, modal open/close) used to land
    // as a row-by-row waterfall; with this bracket they appear as one
    // frame. Unsupported terminals discard the sequence harmlessly —
    // for those we also bracket the paint in hideCursor()/restore so
    // the cursor doesn't visibly bounce between drawX rows during the
    // walk. placeCursor at the end re-asserts visibility for normal /
    // scrollback-search / readonly; modal modes only moveTo, so we
    // re-show explicitly when one of them is active.
    withSync(() => {
      this.term.hideCursor();
      // Don't call term.clear() here. Each draw* method moves to its row
      // and emits eraseLineAfter before writing, so every row is
      // overwritten anyway. The full-screen clear caused a visible
      // black-flash flicker on each repaint because there's a non-trivial
      // gap between clearing and the first row write. (Fullscreen
      // alternate-screen mode means the buffer starts clean; resize
      // triggers a repaint that covers all rows in the new size.)
      this.drawScrollback();
      // Second pass over the same rows the scrollback just painted, in
      // its own cache region and its own columns. drawScrollback opted
      // out of eraseLineAfter and padded to contentWidth, so the two
      // regions never overwrite each other and draw order is free.
      this.drawSidebar(1, this.scrollbackVisibleRows());
      this.drawBtwOverlay();
      this.drawCompletionZone();
      this.drawQueuedZone();
      this.drawAttachmentChipZone();
      const promptRows = this.promptRows();
      // Stacking from the bottom:
      //   row h            sessionbar
      //   row h-1          separator (between banner and sessionbar)
      //   row h-2          banner
      //   rows above       prompt (promptRows tall)
      //   row above prompt separator
      // Total bottom reservation = promptRows + SEPARATOR_ROWS +
      // BANNER_ROWS + BANNER_SEPARATOR_ROWS + SESSIONBAR_ROWS.
      const separatorAbovePromptRow =
        h - promptRows - BANNER_ROWS - BANNER_SEPARATOR_ROWS - SESSIONBAR_ROWS;
      this.drawBar("composerTop", separatorAbovePromptRow);
      this.drawPrompt();
      this.drawBar("composerBottom", h - SESSIONBAR_ROWS);
      this.drawBar("sessionbar", this.term.height);
      this.placeCursor();
      if (
        this.permissionPrompt ||
        this.confirmPrompt ||
        this.compactionPrompt ||
        this.helpPrompt
      ) {
        this.term.hideCursor(false);
      }
      // The form decides for itself: a text row shows a caret, a list row
      // shows none. placeCursor has already set it either way.
      this.lastPromptRows = promptRows;
    });
  }

  // ── Chrome bars ─────────────────────────────────────────────────
  //
  // Three rows, one renderer. Content comes from tui.composer.top,
  // tui.composer.bottom and tui.sessionbar; the per-row constants
  // (prefix/suffix/fill/pad) live in SLOT_STYLES. See src/tui/bar/.
  //
  // Historically these were three hand-rolled methods with three
  // separate width algorithms, two of which did not truncate at all and
  // simply wrapped on a narrow terminal.

  private barContext(): FieldContext {
    return {
      scope: "session",
      session: this.sessionbar,
      banner: this.banner,
      scrollOffset: this.scrollOffset,
      ...(this.scrollOffset > 0 ? { scrollTurn: this.turnPosition(this.scrollOffset) } : {}),
      transient: this.bannerRightContent(),
      hovered: this.focus.focused ? this.hoveredBarHit : null,
      hintsRevealed: this.hintsRevealed(),
      scriptOutputs: this.scriptOutputs,
    };
  }

  /**
   * Fold one motion event into the hover reveal. Returns whether the
   * revealed state changed *now* — arming the hide timer does not, since
   * the row keeps its hints until the timer fires.
   */
  private trackHintHover(onComposerRule: boolean): boolean {
    if (onComposerRule) {
      this.cancelHintHoverHide();
      if (this.hintHoverReveal) {
        return false;
      }
      this.hintHoverReveal = true;
      return true;
    }
    if (!this.hintHoverReveal || this.hintHoverHideTimer !== null) {
      return false;
    }
    this.hintHoverHideTimer = setTimeout(() => {
      this.hintHoverHideTimer = null;
      this.hintHoverReveal = false;
      this.syncedPartialRepaint(() => this.drawBars());
    }, HINT_HOVER_HIDE_MS);
    return false;
  }

  private cancelHintHoverHide(): void {
    if (this.hintHoverHideTimer === null) {
      return;
    }
    clearTimeout(this.hintHoverHideTimer);
    this.hintHoverHideTimer = null;
  }

  // Either reveal source brings collapsed hints back. Gated on focus for
  // the same reason `hovered` is: an unfocused terminal's last known
  // pointer position says nothing about where it is now.
  private hintsRevealed(): boolean {
    if (!this.focus.focused) {
      return false;
    }
    return this.hintHoverReveal || this.hintKeyReveal;
  }

  /**
   * Bring collapsed help hints back until the next submitted prompt.
   * Called for a Ctrl chord that maps to nothing: the keypress did
   * nothing, so the useful response is to say what does work.
   */
  revealHints(): void {
    if (this.hintKeyReveal) {
      return;
    }
    this.hintKeyReveal = true;
    this.syncedPartialRepaint(() => this.drawBars());
  }

  /**
   * Retire both reveals. Called on a submitted prompt: a turn is the one
   * event that means "this user knows what they're doing", so it retires a
   * parked pointer's reveal too rather than leaving the row up for as long
   * as the mouse happens to sit there. Self-healing — the next motion event
   * on the rule sets the hover flag again.
   */
  clearHintReveal(): void {
    this.cancelHintHoverHide();
    if (!this.hintKeyReveal && !this.hintHoverReveal) {
      return;
    }
    this.hintKeyReveal = false;
    this.hintHoverReveal = false;
    this.syncedPartialRepaint(() => this.drawBars());
  }

  // The btw frame renders the composer.top slot config against the
  // overlay's own data. Substituting the context rather than adding
  // btw-specific fields is what lets the two surfaces share a config
  // key: `status` reads the label override, `sessionId` reads the
  // fork's id, `usage` reads the fork's usage, and the turn-scoped
  // fields (elapsed, queued, scroll) resolve to nothing on their own.
  private btwContext(): FieldContext {
    const status =
      this.btwOverlayStatus === "busy"
        ? "busy"
        : this.btwOverlayStatus === "done"
          ? "ready"
          : "disconnected";
    return {
      scope: "btw",
      statusLabel: "By the way",
      session: {
        ...this.sessionbar,
        sessionId: this.btwOverlaySessionId ?? "",
        ...(this.btwOverlayUsage !== undefined
          ? { usage: this.btwOverlayUsage }
          : { usage: undefined }),
      },
      banner: { status, currentMode: undefined, hint: [], queued: 0 },
      scrollOffset: 0,
      transient: null,
      hovered: this.focus.focused ? this.hoveredBarHit : null,
      // The overlay frame reuses the composer.top slot config, which has
      // no helpHint field; an empty hint list already resolves to nothing.
      hintsRevealed: false,
      scriptOutputs: this.scriptOutputs,
    };
  }

  private drawBar(slot: SlotName, row: number): void {
    const style = SLOT_STYLES[slot];
    // The sessionbar leaves the rightmost column unwritten so painting
    // the last row can't trigger an autowrap-induced scroll on
    // terminals that scroll when the final cell is filled. Same -1
    // convention the picker uses.
    const w =
      slot === "sessionbar"
        ? Math.max(1, this.term.width - 1)
        : this.term.width;
    const side =
      slot === "sessionbar"
        ? this.barConfig.sessionbar
        : slot === "composerBottom"
          ? this.barConfig.composer.bottom
          : // composerTop and btw share one slot config.
            this.barConfig.composer.top;
    if (slot === "composerBottom") {
      this.composerBottomRow = row;
    }
    const ctx = slot === "btw" ? this.btwContext() : this.barContext();

    // A live notification / search counter / progress message takes over
    // the bottom rule's right side for its duration, displacing whatever
    // is configured there. See transientGroup: this is the app's only
    // ephemeral-message channel, so it can't be a field the user has to
    // remember to keep.
    const forced = slot === "composerBottom" ? transientGroup(ctx) : null;
    const right =
      forced !== null ? [forced] : resolveSide(slot, side.right, ctx);
    const result = layoutRow(
      w,
      resolveSide(slot, side.left, ctx),
      right,
      style,
    );
    if (slot === "composerBottom") {
      this.hintZoneStart = this.hintZoneStartFor(w, side, ctx, forced, result);
    }
    const hovered = this.focus.focused ? this.hoveredBarHit : null;
    // Derived from the placed chunks rather than hand-listed state, so
    // adding a field can't silently leave a row stale. Hover is part of
    // it: without that the row would not repaint as the pointer moves.
    const sig = `${slot}|${w}|${hovered ?? ""}|${result.signature}`;
    this.paintRow(row, sig, () => {
      for (const chunk of result.chunks) {
        // Hover styling is applied here rather than in the field
        // resolvers so every field gets it for free.
        const token =
          chunk.id !== undefined && chunk.id === hovered
            ? "hint-hover"
            : chunk.token;
        paint(this.term, token, chunk.text);
      }
    });
    // Recorded outside paintRow: an unchanged row is skipped by the
    // signature cache, but its hit regions are still the live ones and
    // must not be dropped.
    this.barHits.set(row, result.hits);
  }

  /**
   * Which column the help hints occupy on the composer's bottom rule, as
   * the left edge of a span running to the right end of the row. Null when
   * a reveal would change nothing.
   */
  private hintZoneStartFor(
    w: number,
    side: { left: BarSideConfig; right: BarSideConfig },
    ctx: FieldContext,
    forced: FieldGroup | null,
    result: LayoutResult,
  ): number | null {
    // A transient message owns the right side outright for its duration,
    // so while one is up there is nothing for a reveal to bring back.
    if (forced !== null) {
      return null;
    }
    if (ctx.hintsRevealed) {
      return result.rightStart;
    }
    // Collapsed, the hints occupy no columns at all, so the zone has to
    // come from what the row *would* look like revealed. Every other input
    // is the same, so this is the column the group actually lands on when
    // the reveal fires: the zone does not move out from under the pointer,
    // which is what would make it oscillate.
    const revealed: FieldContext = { ...ctx, hintsRevealed: true };
    return layoutRow(
      w,
      resolveSide("composerBottom", side.left, revealed),
      resolveSide("composerBottom", side.right, revealed),
      SLOT_STYLES.composerBottom,
    ).rightStart;
  }

  // Which bar chunk (if any) is under the given 1-based terminal cell?
  barHitAt(x: number, y: number): HitRegion | null {
    const regions = this.barHits.get(y);
    if (regions === undefined) {
      return null;
    }
    return regions.find((r) => x >= r.start && x <= r.end) ?? null;
  }

  // Narrow view of barHitAt: the id of the help-hint chunk under the
  // cell, or null for anything that isn't one. Membership is checked
  // against the hint table rather than a hand-listed union, so adding a
  // hint doesn't need an edit here.
  bannerHitAt(x: number, y: number): string | null {
    const hit = this.barHitAt(x, y);
    if (hit === null) {
      return null;
    }
    const name = hit.id.slice(hit.id.indexOf(":") + 1);
    return DEFAULT_HINT_ITEMS.some((item) => item.id === name) ? name : null;
  }

  // Press/release/double-click gesture handling for the three chrome
  // rows. Kept here rather than in app.ts because the double-click
  // chain, the clipboard and tui.openFileCommand all already live on
  // Screen; only the four application effects have to leave.
  //
  // A click counts only when press and release land on the same region,
  // matching the discipline the hint chunks have always used, so a
  // press-drag-release never fires an action by accident.
  // Move the form's cursor by `delta`, clamped (a wheel that wraps around
  // the ends of a list is disorienting, unlike ↑/↓ which the user aimed).
  private stepFormCursor(delta: number): void {
    const spec = this.formPrompt;
    if (spec === null || spec.rows.length === 0) {
      return;
    }
    const next = Math.max(
      0,
      Math.min(spec.rows.length - 1, spec.selectedIndex + delta),
    );
    if (next === spec.selectedIndex) {
      return;
    }
    this.onFormClick?.({ kind: "row", row: next, select: true });
  }

  // Whether a cell is inside the open form modal. Used to claim clicks and
  // wheel events for it before the transcript sees them.
  isFormCell(y: number): boolean {
    const region = this.formRegion;
    return (
      this.formPrompt !== null &&
      region !== null &&
      y >= region.top &&
      y <= region.bottom
    );
  }

  formHitAt(x: number, y: number): FormClickTarget | null {
    if (!this.isFormCell(y)) {
      return null;
    }
    for (const hint of this.formHintHits) {
      if (hint.row === y && x >= hint.start && x <= hint.end) {
        return { kind: "hint", action: hint.action };
      }
    }
    const rowHit = this.formRowHits.get(y);
    if (rowHit === undefined) {
      return null;
    }
    // A click inside a text row's field lands the caret there, the way it
    // would in any editor; anywhere else on the row just selects it.
    if (rowHit.field !== undefined && x >= rowHit.field.startCol) {
      const { slice, sliceStart, startCol } = rowHit.field;
      let offset = sliceStart;
      let col = startCol;
      for (const g of segmentGraphemes(slice)) {
        const next = col + g.width;
        if (x < next) {
          break;
        }
        col = next;
        offset += g.segment.length;
      }
      return { kind: "row", row: rowHit.row, caretOffset: offset };
    }
    return { kind: "row", row: rowHit.row };
  }

  // Press/release for the form modal, same discipline as the bars: the
  // action fires on release, and only when it lands on the target the press
  // armed, so a drag across rows never commits the wrong one.
  private handleFormPress(cell: { x: number; y: number }): boolean {
    if (!this.isFormCell(cell.y)) {
      this.formPressHit = null;
      return false;
    }
    this.formPressHit = this.formHitAt(cell.x, cell.y);
    // Claim the whole modal region either way: the rows behind it are not
    // the user's target, and a selection anchored there would be nonsense.
    return true;
  }

  private handleFormRelease(cell: { x: number; y: number } | null): boolean {
    const pressed = this.formPressHit;
    this.formPressHit = null;
    if (pressed === null || cell === null || !this.isFormCell(cell.y)) {
      return pressed !== null;
    }
    const hit = this.formHitAt(cell.x, cell.y);
    if (hit === null || hit.kind !== pressed.kind) {
      return true;
    }
    if (hit.kind === "row" && pressed.kind === "row" && hit.row !== pressed.row) {
      return true;
    }
    if (
      hit.kind === "hint" &&
      pressed.kind === "hint" &&
      hit.action !== pressed.action
    ) {
      return true;
    }
    this.onFormClick?.(hit);
    return true;
  }

  private handleBarPress(cell: { x: number; y: number }): boolean {
    const hit = this.barHitAt(cell.x, cell.y);
    if (hit === null) {
      this.barPressHit = null;
      return false;
    }
    const now = Date.now();
    const last = this.lastBarClick;
    const isDouble =
      last !== null &&
      last.id === hit.id &&
      now - last.t <= DOUBLE_CLICK_MAX_MS;
    if (isDouble && hit.doubleAction !== "none") {
      this.lastBarClick = null;
      this.barPressHit = null;
      this.dispatchBarAction(hit.doubleAction, hit.value);
      return true;
    }
    this.lastBarClick = { id: hit.id, t: now };
    this.barPressHit = hit;
    return true;
  }

  private handleBarRelease(cell: { x: number; y: number } | null): boolean {
    const pressed = this.barPressHit;
    this.barPressHit = null;
    if (pressed === null || cell === null) {
      return false;
    }
    const hit = this.barHitAt(cell.x, cell.y);
    if (hit === null || hit.id !== pressed.id) {
      return false;
    }
    if (hit.action === "none") {
      // Still claim the gesture: the cell belongs to a bar, and letting
      // it fall through would start a transcript selection on a row the
      // transcript does not own.
      return true;
    }
    this.dispatchBarAction(hit.action, hit.value);
    return true;
  }

  private dispatchBarAction(action: BarAction, value: string): void {
    if (action === "none") {
      return;
    }
    if (action === "copy") {
      this.focus.noteOwnCopy();
      void writeClipboard(value, { target: this.selectionClipboard }).then(
        (result) => {
          this.notify(
            result.ok
              ? `copied ${value}`
              : `clipboard copy failed: ${result.reason}`,
          );
        },
        (err) => {
          this.notify(`clipboard copy failed: ${(err as Error).message}`);
        },
      );
      return;
    }
    if (action === "open-session") {
      this.onHydraLinkClick?.(value);
      return;
    }
    if (action === "open") {
      if (!this.tryOpenPathString(value)) {
        this.notify(
          this.hasOpenFileCommand()
            ? `can't open ${value}`
            : "no tui.openFileCommand configured",
        );
      }
      return;
    }
    this.onBarAction?.(action, value);
  }

  private drawScrollback(): void {
    const w = this.contentWidth();
    // Whether this pass has to clear its own tail. In reflow mode the row is
    // shared, so it pads to contentWidth and skips eraseLineAfter. In
    // overlay mode the transcript owns the whole line and keeps the erase —
    // the column simply paints over it afterwards.
    const sharesRow = this.sidebarReserved() > 0 && !this.sidebarOverlay();
    // The column occupies cells on these rows in EITHER mode, so its cache
    // has to be dropped for any row this pass emits.
    const sidebarPresent = this.sidebarBodyWidth() > 0;
    const top = 1;
    const visibleRows = this.scrollbackVisibleRows();
    if (visibleRows <= 0) {
      return;
    }
    const { rows: wrapped, exhausted } = this.wrapTail(
      w,
      visibleRows + this.scrollOffset,
    );
    // Clamp scrollOffset when content shrank/resized — only knowable when
    // wrapTail walked the entire array. If exhausted is false we have at
    // least `needed` rows, so scrollOffset is necessarily valid.
    if (exhausted) {
      const max = Math.max(0, wrapped.length - visibleRows);
      if (this.scrollOffset > max) {
        this.scrollOffset = max;
      }
    }
    const end = wrapped.length - this.scrollOffset;
    const start = Math.max(0, end - visibleRows);
    const slice = wrapped.slice(start, end);
    // Anchor content to the bottom of the scrollback area so a fresh
    // session shows its first lines just above the prompt and new
    // content grows upward — the user can always look at the row above
    // the prompt for the latest text.
    const padTop = Math.max(0, visibleRows - slice.length);
    const matchInfo = this.currentMatchInfo();
    const activeLength = matchInfo?.length ?? 0;
    // Rebuild the display-ordered selection bounds once per paint so each
    // selectionRangeForChunk lookup below is O(1) and order-correct.
    this.selectionRenderBounds = this.selectionLineBounds()?.byId ?? null;
    // Precompute the slice-index span covered by the hovered run so
    // unkeyed rows sitting inside the run (typically the blank
    // separator between two contiguous thoughts) can still paint as
    // hovered. Without this the highlight leaves a bright/dark/bright
    // stripe pattern across a run that reads as broken.
    let runFirstIdx = -1;
    let runLastIdx = -1;
    if (this.hoveredBlockKey !== null || this.hoveredRunKeys !== null) {
      for (let j = 0; j < slice.length; j++) {
        const k = slice[j]?.blockKey;
        if (k === undefined) {
          continue;
        }
        const inRun =
          k === this.hoveredBlockKey ||
          (this.hoveredRunKeys !== null && this.hoveredRunKeys.has(k));
        if (!inRun) {
          continue;
        }
        if (runFirstIdx === -1) {
          runFirstIdx = j;
        }
        runLastIdx = j;
      }
    }
    for (let i = 0; i < visibleRows; i++) {
      const row = top + i;
      const sliceIdx = i - padTop;
      const line = sliceIdx >= 0 ? slice[sliceIdx] : undefined;
      const activeCol = this.activeMatchCol(line, matchInfo);
      const selRange = line ? this.selectionRangeForChunk(line) : null;
      const keyedInScope =
        line !== undefined &&
        line.blockKey !== undefined &&
        (line.blockKey === this.hoveredBlockKey ||
          (this.hoveredRunKeys !== null &&
            this.hoveredRunKeys.has(line.blockKey)));
      const inRunGap =
        line !== undefined &&
        line.blockKey === undefined &&
        runFirstIdx !== -1 &&
        sliceIdx >= runFirstIdx &&
        sliceIdx <= runLastIdx;
      const inHoverScope = keyedInScope || inRunGap;
      const hovered =
        this.focus.focused &&
        inHoverScope &&
        // When the hovered row carries a subKey, only rows with the same
        // subKey light up. Lines that opt out of subKey scoping (header
        // rows, blocks where the whole thing is one click target) always
        // brighten together with the block.
        (this.hoveredSubKey === null ||
          (line!.hoverSubKey ?? null) === this.hoveredSubKey);
      const sig =
        formattedLineSig(
          "sb",
          w,
          line,
          this.scrollbackHighlight,
          activeCol,
          selRange,
        ) + (hovered ? "|H" : "");
      // With a sidebar present this row is shared with the sidebar
      // region, so we must not eraseLineAfter (it would wipe the sidebar
      // cells) and must pad our own content out to contentWidth so a
      // shrinking line doesn't leave stale glyphs in the gutter.
      const emitted = this.paintRow(
        row,
        sig,
        () => {
          if (line) {
            this.writeFormattedLine(
              line,
              w,
              activeCol,
              activeLength,
              selRange,
              hovered,
              sharesRow,
              line.linkSpans ?? null,
            );
          } else if (sharesRow) {
            this.term(" ".repeat(w));
          }
        },
        sharesRow ? { erase: false } : undefined,
      );
      // A transcript row that overruns contentWidth paints over the
      // sidebar's cells. That happens for ANSI bodies (deliberately not
      // truncated — see writeFormattedLine) and for blocks whose wrap was
      // baked at a wider terminal. The sidebar's own signature is unchanged
      // in that case, so without dropping it here the intruding glyphs
      // would sit in the column until something else forced a repaint.
      if (emitted && sidebarPresent) {
        this.painter.invalidate("sidebar", row);
      }
    }
    // Fire one-shot visibility callbacks for any registered keyed block
    // whose rows are in the painted slice. Done after the paint loop so the
    // callback (which typically upserts new content) doesn't mutate state
    // mid-draw; the upsert schedules its own repaint.
    if (this.onBlockVisible && this.pendingVisibleKeys.size > 0) {
      const visible = new Set<string>();
      for (const r of slice) {
        if (r.blockKey !== undefined) {
          visible.add(r.blockKey);
        }
      }
      const fire: string[] = [];
      for (const key of this.pendingVisibleKeys) {
        if (visible.has(key)) {
          fire.push(key);
        }
      }
      for (const key of fire) {
        this.pendingVisibleKeys.delete(key);
        this.onBlockVisible(key);
      }
    }
  }

  // Paint the sidebar column over rows [top, top+rows). Runs as its own
  // pass with its own signature-cache region, so an unchanged gadget
  // emits zero bytes even while the transcript streams beside it.
  //
  // The column owns the gutter as well as its body: nothing else writes
  // those columns (the transcript pass pads only to contentWidth and
  // deliberately skips eraseLineAfter), so leaving them to no one would
  // strand whatever glyphs were there before the sidebar opened. The
  // gutter doubles as the scroll-indicator channel — the arrows cost no
  // body width.
  //
  // Content is top-anchored. The transcript grows upward from the prompt
  // because its newest line is the interesting one; the sidebar has no
  // such gradient — it is a fixed set of readouts in configured priority
  // order, so the first gadget belongs at the top of the column where the
  // eye lands, and it stays put as gadgets appear and disappear below it.
  private drawSidebar(top: number, rows: number): void {
    const bodyWidth = this.sidebarBodyWidth();
    if (bodyWidth <= 0 || rows <= 0) {
      this.sidebarOverflowRows = 0;
      return;
    }
    const col = this.sidebarColumnStart();
    const ctx = {
      metrics: { cellWidth, truncate },
      width: bodyWidth,
      border: this.sidebarBorder,
      pages: this.sidebarPages,
      collapsed: this.sidebarCollapsed,
      // Height available to the column. The renderer only elides items when
      // this forces it to, and grows pages to fill whatever room exists — so
      // a tall terminal shows complete lists with no pagers, and shrinking
      // the terminal reintroduces them.
      maxRows: rows,
    };
    // now is stamped once per frame so every elapsed-style gadget in the
    // column agrees on the clock.
    const snapshot = { ...this.sidebarSnapshot, now: Date.now() };
    const lines = this.sidebarRenderer.render(snapshot, ctx);
    // Clamp here rather than at wheel time: gadgets appear and disappear
    // on their own (a turn ends, the work tree goes clean), so an offset
    // that was valid a second ago can be past the end now.
    this.sidebarOverflowRows = Math.max(0, lines.length - rows);
    if (this.sidebarScrollOffset > this.sidebarOverflowRows) {
      this.sidebarScrollOffset = this.sidebarOverflowRows;
    }
    const start = this.sidebarScrollOffset;
    // All three are rebuilt from this paint. Missing one leaves stale
    // targets keyed by terminal row, and rows move constantly as gadgets
    // appear, paginate and scroll: a row that once held the info gadget's
    // `agent` would keep firing the agent chooser after a file row took
    // its place.
    this.sidebarRowPaths.clear();
    this.sidebarRowDoubleActions.clear();
    this.sidebarRowActions.clear();
    this.sidebarRowLinks.clear();
    // Body origin: the gutter (blank columns + the rule/indicator channel)
    // sits between the column start and the body.
    const bodyCol = col + SIDEBAR_GUTTER;
    for (let i = 0; i < rows; i++) {
      const row = top + i;
      const idx = i + start;
      const line = lines[idx];
      if (line?.openPath !== undefined) {
        this.sidebarRowPaths.set(row, line.openPath);
      }
      if (line?.doubleAction !== undefined) {
        this.sidebarRowDoubleActions.set(row, line.doubleAction);
      }
      if (line?.links !== undefined && line.links.length > 0) {
        // line.links offsets are 0-based, half-open [start,end) indices
        // into the CLEAN body — shift by bodyCol to get absolute terminal
        // columns, the same convention sidebarRowActions converts to
        // below (its start/end are a different, 1-based convention, hence
        // the different arithmetic there).
        this.sidebarRowLinks.set(
          row,
          line.links.map((l) => ({
            start: bodyCol + l.start,
            end: bodyCol + l.end,
            url: l.url,
          })),
        );
      }
      if (line?.actions !== undefined && line.actions.length > 0) {
        this.sidebarRowActions.set(
          row,
          line.actions.map((a) => ({
            start: bodyCol + a.start - 1,
            end: bodyCol + a.end - 1,
            ...("page" in a
              ? { gadget: a.page.gadget, index: a.page.index }
              : { gadget: a.collapse.gadget, collapse: true as const }),
          })),
        );
      }
      // The gutter channel carries the border rule, overridden by a
      // scroll arrow on the column's first/last row when there is content
      // out of view in that direction — knowing content is hidden beats an
      // unbroken rule.
      const marker =
        i === 0 && start > 0
          ? "▲"
          : i === rows - 1 && start < this.sidebarOverflowRows
            ? "▼"
            : (line?.gutter ?? " ");
      // Absolute path rows become OSC 8 file:// links so the terminal
      // paints them as clickable and ctrl-click works, in addition to the
      // double-click gesture that routes through openFileCommand. Relative
      // paths can't form a valid file:// target and are skipped; sidebar
      // gadgets absolutize against the session cwd, so in practice this is
      // just a guard.
      // Prefer the gadget-supplied name span so only the filename
      // underlines; fall back to the row's trimmed extent for rows that
      // carry a path but no span (leading indent and trailing pad are
      // excluded either way).
      //
      // A row can ALSO carry markdown-style links (a process gadget's
      // [text](url) output) — additive to the openPath span above, reusing
      // the exact same linkSpansForWindow/osc8UrlFor machinery transcript
      // rows use, so http(s) schemes get the terminal-native OSC 8 click
      // exactly like prose links do. Sidebar rows are single, already
      // width-truncated lines (no wrap window), so the window is just
      // [0, body.length).
      const rowLinkSpans = ((): Array<{ start: number; end: number; url: string }> | null => {
        const spans: Array<{ start: number; end: number; url: string }> = [];
        if (
          line?.openPath !== undefined &&
          line.openPath.startsWith("/") &&
          line.openSpan !== undefined
        ) {
          // An explicit span is required: rows compose glyphs, deltas,
          // commands and gap padding, so guessing the extent is how the
          // whole row ends up underlined. Rows without a span simply don't
          // paint a link — they remain double-clickable via openPath.
          spans.push({ ...line.openSpan, url: fileUrlForPath(line.openPath) });
        }
        if (line?.links !== undefined) {
          const linkSpans = this.linkSpansForWindow(
            line.body,
            line.links,
            0,
            line.body.length,
            0,
          );
          if (linkSpans !== null) {
            spans.push(...linkSpans);
          }
        }
        return spans.length > 0 ? spans : null;
      })();
      const sig =
        formattedLineSig("sbar", bodyWidth, line, null, null, null) +
        `|${marker}|${rowLinkSpans === null ? "" : rowLinkSpans.map((sp) => `${sp.start}:${sp.end}:${sp.url}`).join(",")}`;
      this.paintRow(
        row,
        sig,
        () => {
          // Gutter: blank columns, then the rule/indicator channel
          // immediately left of the body.
          this.term(" ".repeat(Math.max(0, SIDEBAR_GUTTER - 1)));
          if (marker === " ") {
            this.term(" ");
          } else {
            writeStyled(this.term, marker, "sidebar-rule", false);
          }
          if (line) {
            this.writeFormattedLine(
              line,
              bodyWidth,
              null,
              0,
              null,
              false,
              true,
              rowLinkSpans,
            );
          } else {
            this.term(" ".repeat(bodyWidth));
          }
        },
        { region: "sidebar", column: col },
      );
    }
  }

  // Scroll the sidebar column by `delta` rows (positive scrolls toward
  // older/earlier content, matching scrollBy's transcript convention).
  // Returns false when the column has nothing hidden, which tells the
  // caller to let the transcript have the wheel event instead.
  private scrollSidebarBy(delta: number): boolean {
    if (this.sidebarOverflowRows <= 0) {
      return false;
    }
    const next = Math.max(
      0,
      Math.min(this.sidebarOverflowRows, this.sidebarScrollOffset - delta),
    );
    if (next === this.sidebarScrollOffset) {
      // Already pinned at the end in that direction. Still consume the
      // event: falling through would scroll the transcript under a
      // pointer that's over the sidebar, which reads as a glitch.
      return true;
    }
    this.sidebarScrollOffset = next;
    this.repaintNow();
    return true;
  }

  // Test/introspection helpers for the sidebar scroll window.
  // Test/introspection accessor for the per-gadget page indices.
  sidebarPageState(): Readonly<Record<string, number>> {
    return this.sidebarPages;
  }

  sidebarScrollState(): { offset: number; overflow: number } {
    return {
      offset: this.sidebarScrollOffset,
      overflow: this.sidebarOverflowRows,
    };
  }

  // True when the cell falls inside the sidebar column, gutter included.
  // The gutter belongs to the sidebar region (the sidebar pass paints it,
  // and the wheel should scroll the column when the pointer is over the
  // indicator arrows), so events there are the column's to consume — a
  // click on it simply finds no file target.
  private isSidebarCell(x: number, y: number): boolean {
    const first = this.sidebarColumnStart();
    if (first === 0) {
      return false;
    }
    return (
      x >= first &&
      x <= (this.term.width || 0) &&
      y >= 1 &&
      y <= this.scrollbackVisibleRows()
    );
  }

  // Sidebar half of the left-click gesture. Double-click on a row that
  // carries a path opens it through the same tryOpenPathString() the
  // transcript's double-click uses, so tui.openFileCommand, the :line
  // suffix handling and the stat check all behave identically. Returns
  // true when the press was inside the column, which tells the caller to
  // consume it: transcript selection must not anchor in the sidebar, and
  // a stray click on a non-file row shouldn't start a drag either.
  private handleSidebarPress(cell: { x: number; y: number } | null): boolean {
    if (cell === null || !this.isSidebarCell(cell.x, cell.y)) {
      return false;
    }
    // Pager arrows are buttons: they fire on a SINGLE click, unlike the
    // double-click-to-open on file rows. Paging is cheap and reversible, so
    // requiring a double-click would just make it feel unresponsive — and
    // the arrows are their own targets, so there's no ambiguity with the
    // row-level open gesture (title rows carry no path).
    for (const action of this.sidebarRowActions.get(cell.y) ?? []) {
      if (cell.x < action.start || cell.x > action.end) {
        continue;
      }
      if (action.collapse === true) {
        this.toggleSidebarGadgetCollapsed(action.gadget);
      } else {
        this.sidebarPages = {
          ...this.sidebarPages,
          [action.gadget]: action.index ?? 0,
        };
      }
      // Either way the row set changed under the pointer, so the click
      // chain is irrelevant afterwards.
      this.lastSidebarClick = null;
      this.repaintNow();
      return true;
    }
    const now = Date.now();
    const last = this.lastSidebarClick;
    const isDouble =
      last !== null &&
      now - last.t <= DOUBLE_CLICK_MAX_MS &&
      // Row equality is what matters — the whole row is one target, so
      // horizontal jitter within it is irrelevant.
      cell.y === last.y;
    if (isDouble) {
      // Consume the chain so a third click starts fresh rather than
      // re-opening the file.
      this.lastSidebarClick = null;
      // A typed action wins over a path: it says what the row means
      // instead of encoding it in a string for the URL dispatcher to
      // parse back out.
      const target = this.sidebarRowDoubleActions.get(cell.y);
      if (target !== undefined) {
        this.dispatchBarAction(target.action, target.value);
        return true;
      }
      const linkSpans = this.sidebarRowLinks.get(cell.y);
      const linkHit = linkSpans?.find(
        (s) => cell.x >= s.start && cell.x < s.end,
      );
      if (linkHit !== undefined) {
        // dispatchLinkUrl returning false here means an http(s)/ssh/mailto
        // scheme it deliberately declines to shell out for — the
        // terminal's own OSC 8 click is the intended path for those, not
        // a broken link. Unlike the sidebarRowPaths branch below (where a
        // declined path IS an error, e.g. a deleted file), this is
        // "handled" either way — no "can't open" notification.
        this.dispatchLinkUrl(linkHit.url);
        return true;
      }
      const path = this.sidebarRowPaths.get(cell.y);
      // Same dispatcher the transcript uses, so a sidebar row honours the
      // #L fragment and scheme rules identically.
      if (path !== undefined && !this.dispatchLinkUrl(path)) {
        // Path-shaped but unopenable: most often the file was deleted
        // (a "dirty" git row for a removed file) or no openFileCommand is
        // configured. Say which rather than failing silently.
        this.notify(
          this.hasOpenFileCommand()
            ? `can't open ${path}`
            : "no tui.openFileCommand configured",
        );
      }
      return true;
    }
    this.lastSidebarClick = { x: cell.x, y: cell.y, t: now };
    return true;
  }

  // Whether an editor command is configured at all, so callers can tell
  // "nothing to open with" apart from "that file isn't there".
  hasOpenFileCommand(): boolean {
    return this.openFileCommand !== null;
  }

  // Register a keyed block to receive a single onBlockVisible callback the
  // next time any of its rows are painted in the visible window. If it's
  // already on screen the pending repaint fires it promptly; otherwise it
  // waits until the block scrolls into view. No-op without an onBlockVisible
  // handler.
  notifyWhenVisible(key: string): void {
    if (!this.onBlockVisible) {
      return;
    }
    this.pendingVisibleKeys.add(key);
    this.scheduleRepaint();
  }

  private queuedRows(): number {
    return Math.min(MAX_QUEUED_ROWS, this.queuedTexts.length);
  }

  private chipRows(): number {
    return Math.min(MAX_CHIP_ROWS, this.attachments.length);
  }

  setAttachments(attachments: Attachment[]): void {
    // No-op when the list is identical to what we last rendered —
    // refreshPrompt fires on every dispatcher mutation so we'd
    // otherwise repaint and reflow the prompt area for unchanged
    // state. Reference equality of underlying entries is enough
    // because the dispatcher snapshots into a fresh array but the
    // entries are stable across reads.
    if (
      this.attachments.length === attachments.length &&
      this.attachments.every((a, i) => a === attachments[i])
    ) {
      return;
    }
    this.attachments = [...attachments];
    this.repaint();
  }

  private completionRows(): number {
    if (
      this.permissionPrompt ||
      this.formPrompt ||
      this.confirmPrompt ||
      this.helpPrompt
    ) {
      // Completions are pointless when the prompt area is taken over by
      // a modal: the user isn't typing into the composer. (A form's text
      // row does take typing, but it's a title field, not a slash
      // command.)
      return 0;
    }
    return Math.min(MAX_COMPLETION_ROWS, this.completions.length);
  }

  private drawCompletionZone(): void {
    const rows = this.completionRows();
    if (rows === 0) {
      return;
    }
    const w = this.term.width;
    const promptRows = this.promptRows();
    const separatorRow =
      this.term.height -
      promptRows -
      SESSIONBAR_ROWS -
      BANNER_SEPARATOR_ROWS -
      BANNER_ROWS;
    const queuedRows = this.queuedRows();
    const chipRows = this.chipRows();
    // Stacking, bottom-to-top above the separator:
    //   separator – 1            chips (closest to prompt)
    //   – chipRows               queued
    //   – queuedRows             completion (top)
    const completionBottom = separatorRow - 1 - queuedRows - chipRows;
    const completionTop = completionBottom - rows + 1;
    // Width of the longest command name so descriptions line up.
    const win = completionWindow(
      this.completions.length,
      this.completions.findIndex((c) => c.selected),
      MAX_COMPLETION_ROWS,
    );
    let nameWidth = 0;
    for (const item of this.completions.slice(win.offset, win.offset + win.shown)) {
      const itemWidth = cellWidth(item.name);
      if (itemWidth > nameWidth) {
        nameWidth = itemWidth;
      }
    }
    for (let i = 0; i < rows; i++) {
      const row = completionTop + i;
      const isLast = i === rows - 1 && win.hidden > 0;
      const item = this.completions[isLast ? i : win.offset + i];
      const overflow = win.hidden;
      const sig = item
        ? isLast
          ? `comp|${w}|overflow|${overflow}`
          : `comp|${w}|${nameWidth}|${item.name}|${item.description ?? ""}|${item.selected ? "1" : "0"}`
        : `comp|${w}|empty`;
      this.paintRow(row, sig, () => {
        if (!item) {
          return;
        }
        if (isLast) {
          paint(this.term, "modal-hint", `  + ${overflow} more match(es)`);
          return;
        }
        const namePadded = padToWidth(item.name, nameWidth);
        const desc = item.description ?? "";
        const remaining = w - cellWidth(namePadded) - 4;
        const truncated = remaining > 0 ? truncate(desc, remaining) : "";
        if (item.selected) {
          paint(this.term, "modal-option-selected", " \u203a");
        } else {
          this.term.noFormat("  ");
        }
        paint(
          this.term,
          item.selected ? "modal-option-selected" : "completion-name",
          namePadded,
        );
        if (truncated.length > 0) {
          this.term.noFormat("  ");
          paint(this.term, "completion-desc", truncated);
        }
      });
    }
  }

  // Chip zone: one row per attached image, sitting between the queued
  // zone and the separator (closest to the user's draft). Each row
  // shows "[img] <name> · <size>". Overflow collapses into a single
  // "+ N more attached" row.
  //
  // Text only, deliberately. This used to append a 1-cell iTerm2 OSC
  // 1337 thumbnail, but the escape is not a cell write, so inside the
  // frame's DEC 2026 bracket iTerm2 placed it against the real cursor
  // at commit time: wherever placeCursor() had just put it, i.e. in the
  // middle of the composer. Being invisible to the painter, nothing
  // erased it short of a full clear.
  private drawAttachmentChipZone(): void {
    const rows = this.chipRows();
    if (rows === 0) {
      return;
    }
    const w = this.term.width;
    const promptRows = this.promptRows();
    const separatorRow =
      this.term.height -
      promptRows -
      SESSIONBAR_ROWS -
      BANNER_SEPARATOR_ROWS -
      BANNER_ROWS;
    const chipBottom = separatorRow - 1;
    const chipTop = chipBottom - rows + 1;
    for (let i = 0; i < rows; i++) {
      const row = chipTop + i;
      const isLast = i === rows - 1 && this.attachments.length > MAX_CHIP_ROWS;
      const overflow = this.attachments.length - MAX_CHIP_ROWS;
      const att = this.attachments[i];
      const label = att
        ? att.name
          ? `${att.name} · ${formatSize(att.sizeBytes)}`
          : formatSize(att.sizeBytes)
        : "";
      const sig = isLast
        ? `chip|${w}|overflow|${overflow}`
        : att
          ? `chip|${w}|${label}`
          : `chip|${w}|empty`;
      this.paintRow(row, sig, () => {
        if (isLast) {
          paint(this.term, "modal-hint", `  + ${overflow + 1} more attached`);
          return;
        }
        if (!att) {
          return;
        }
        this.term.noFormat("  ");
        paint(this.term, "attachment", `[img] ${label}`);
      });
    }
  }

  private drawQueuedZone(): void {
    const rows = this.queuedRows();
    if (rows === 0) {
      return;
    }
    const w = this.term.width;
    const promptRows = this.promptRows();
    // Queued zone sits above the chip zone (chips are visually closest
    // to the user's draft and occupy the rows immediately above the
    // separator).
    const separatorRow =
      this.term.height -
      promptRows -
      SESSIONBAR_ROWS -
      BANNER_SEPARATOR_ROWS -
      BANNER_ROWS;
    const chipRows = this.chipRows();
    const queuedBottom = separatorRow - 1 - chipRows;
    const queuedTop = queuedBottom - rows + 1;
    const editingIndex = this.dispatcher.state().queueIndex;
    for (let i = 0; i < rows; i++) {
      const row = queuedTop + i;
      const text = this.queuedTexts[i];
      const isLast =
        i === rows - 1 && this.queuedTexts.length > MAX_QUEUED_ROWS;
      const overflow = this.queuedTexts.length - MAX_QUEUED_ROWS;
      const summary =
        text === undefined
          ? ""
          : isLast
            ? `+ ${overflow + 1} more queued`
            : truncate(firstLine(text), w - 4);
      // Mark the slot the user is currently editing — the marker takes
      // the column the leading space normally holds, so total width
      // (and the truncate budget above) stay the same.
      const editing = !isLast && i === editingIndex;
      const sig =
        text === undefined
          ? `queued|${w}|empty`
          : `queued|${w}|${editing ? "edit" : isLast ? "ovf" : "row"}|${summary}`;
      this.paintRow(row, sig, () => {
        if (text === undefined) {
          return;
        }
        const rest = `» ${summary}`;
        const padded = rest + " ".repeat(Math.max(0, w - 1 - cellWidth(rest)));
        if (editing) {
          paint(this.term, "queue-cursor", "▸");
        } else {
          paint(this.term, "queue-blank", " ");
        }
        // noFormat: the queued summary contains user-typed prompt text, so
        // literal text, never interpreted as a style command.
        paint(this.term, "queue-row", padded);
      });
    }
  }

  // Recompute the composer's current visual-row layout and the terminal
  // row its first visual row paints on. Mirrors the `top` calculation
  // duplicated across drawPrompt/positionCursor/promptRows; kept as its
  // own helper here so the selection gestures don't have to touch those
  // paint-path methods. Returns null whenever the composer isn't what's
  // occupying the prompt area (a modal is open, scrollback search is
  // capturing keys, or the session is readonly) — none of those have
  // composer text to select.
  private promptVisualLayout(): {
    top: number;
    layout: PromptLayout;
    visualRows: PromptVisualRow[];
  } | null {
    if (
      this.permissionPrompt ||
      this.formPrompt ||
      this.confirmPrompt ||
      this.compactionPrompt ||
      this.helpPrompt ||
      this.scrollbackSearch ||
      this.readonly
    ) {
      return null;
    }
    const w = this.term.width;
    const room = Math.max(1, w - 2);
    const state = this.dispatcher.state();
    const visualRows = computePromptVisualRows(state.buffer, room);
    const layout = computePromptLayout(visualRows, state, MAX_PROMPT_ROWS);
    const top =
      this.term.height -
      layout.rendered -
      BANNER_ROWS -
      BANNER_SEPARATOR_ROWS -
      SESSIONBAR_ROWS +
      1;
    return { top, layout, visualRows };
  }

  // Map a 1-based terminal cell to a position in the composer's buffer
  // (bufferIdx + code-unit offset), or null when the cell isn't over a
  // painted composer row. Unlike resolveCellToSource, composer columns
  // are plain code-unit indices — computePromptVisualRows itself treats
  // the buffer as one-column-per-char, so there's no wide-char/ANSI
  // offset math to redo here.
  private resolveCellToPromptOffset(
    x: number,
    y: number,
  ): { row: number; col: number } | null {
    const info = this.promptVisualLayout();
    if (info === null) {
      return null;
    }
    const { top, layout, visualRows } = info;
    const rowIdx = y - top;
    if (rowIdx < 0 || rowIdx >= layout.rendered || x < 1 || x > this.term.width) {
      return null;
    }
    const vr = visualRows[layout.windowStart + rowIdx];
    if (!vr) {
      return null;
    }
    const gutterWidth = 2; // "> " / "· " / two blank columns
    const rowText = (this.dispatcher.state().buffer[vr.bufferIdx] ?? "").slice(
      vr.startCol,
      vr.endCol,
    );
    const colInSlice = columnToOffset(rowText, Math.max(0, x - 1 - gutterWidth));
    return { row: vr.bufferIdx, col: vr.startCol + colInSlice };
  }

  private setPromptSelection(
    a: { row: number; col: number },
    b: { row: number; col: number },
  ): void {
    const before = a.row < b.row || (a.row === b.row && a.col <= b.col);
    const start = before ? a : b;
    const end = before ? b : a;
    if (start.row === end.row && start.col === end.col) {
      this.clearPromptSelection();
      return;
    }
    const next = {
      startRow: start.row,
      startCol: start.col,
      endRow: end.row,
      endCol: end.col,
    };
    const cur = this.promptSelection;
    if (
      cur &&
      cur.startRow === next.startRow &&
      cur.startCol === next.startCol &&
      cur.endRow === next.endRow &&
      cur.endCol === next.endCol
    ) {
      return;
    }
    this.promptSelection = next;
    this.syncedPartialRepaint(() => this.drawPrompt());
  }

  clearPromptSelection(): void {
    if (this.promptSelection === null) {
      return;
    }
    this.promptSelection = null;
    this.syncedPartialRepaint(() => this.drawPrompt());
  }

  private getPromptSelectionText(): string {
    if (this.promptSelection === null) {
      return "";
    }
    const { startRow, startCol, endRow, endCol } = this.promptSelection;
    const buffer = this.dispatcher.state().buffer;
    if (startRow === endRow) {
      return (buffer[startRow] ?? "").slice(startCol, endCol);
    }
    const parts: string[] = [(buffer[startRow] ?? "").slice(startCol)];
    for (let r = startRow + 1; r < endRow; r++) {
      parts.push(buffer[r] ?? "");
    }
    parts.push((buffer[endRow] ?? "").slice(0, endCol));
    return parts.join("\n");
  }

  // ASCII word-boundary scan around the given buffer position. Walks
  // left and right while ASCII_WORD_RE matches, returning the half-open
  // range [start, end). Returns null when the row is empty or the
  // character at the position isn't a word character — matching the
  // scrollback's "double-click on whitespace/punctuation does nothing
  // beyond a normal click" spec. Simpler than the scrollback's
  // wordBoundsAt: composer text is always plain (no ANSI escapes, no
  // URL-snap), so there's no clean/raw offset projection to do.
  private promptWordBoundsAt(
    pos: { row: number; col: number },
  ): { start: number; end: number } | null {
    const line = this.dispatcher.state().buffer[pos.row] ?? "";
    if (line.length === 0) {
      return null;
    }
    const idx = Math.max(0, Math.min(line.length - 1, pos.col));
    if (!ASCII_WORD_RE.test(line[idx]!)) {
      return null;
    }
    let start = idx;
    while (start > 0 && ASCII_WORD_RE.test(line[start - 1]!)) {
      start--;
    }
    let end = idx + 1;
    while (end < line.length && ASCII_WORD_RE.test(line[end]!)) {
      end++;
    }
    return { start, end };
  }

  private selectPromptWholeLine(row: number): void {
    const line = this.dispatcher.state().buffer[row] ?? "";
    this.setPromptSelection({ row, col: 0 }, { row, col: line.length });
  }

  // Word-granularity drag extension for a double-click-then-hold
  // gesture. Mirrors extendWordSelectionToCell against buffer rows/cols.
  private extendPromptWordSelectionTo(focus: { row: number; col: number }): void {
    const bounds = this.promptSelectionAnchorWordBounds;
    if (bounds === null) {
      return;
    }
    const focusBeforeAnchor =
      focus.row < bounds.row || (focus.row === bounds.row && focus.col < bounds.start);
    const focusAfterAnchor =
      focus.row > bounds.row || (focus.row === bounds.row && focus.col > bounds.end);
    let start: { row: number; col: number } = { row: bounds.row, col: bounds.start };
    let end: { row: number; col: number } = { row: bounds.row, col: bounds.end };
    if (focusBeforeAnchor) {
      const focusWord = this.promptWordBoundsAt(focus);
      start = focusWord !== null ? { row: focus.row, col: focusWord.start } : focus;
    } else if (focusAfterAnchor) {
      const focusWord = this.promptWordBoundsAt(focus);
      end = focusWord !== null ? { row: focus.row, col: focusWord.end } : focus;
    }
    this.setPromptSelection(start, end);
  }

  // Line-granularity drag extension for a triple-click-then-hold
  // gesture. Mirrors extendLineSelectionToCell against buffer rows.
  private extendPromptLineSelectionTo(focus: { row: number; col: number }): void {
    const anchorRow = this.promptSelectionAnchorLineRow;
    if (anchorRow === null) {
      return;
    }
    const startRow = Math.min(anchorRow, focus.row);
    const endRow = Math.max(anchorRow, focus.row);
    const endLine = this.dispatcher.state().buffer[endRow] ?? "";
    this.setPromptSelection(
      { row: startRow, col: 0 },
      { row: endRow, col: endLine.length },
    );
  }

  // Press half of the composer's selection gesture. Returns false when
  // the press didn't land on a composer row, so the caller falls through
  // to the scrollback gesture instead. A second same-cell click within
  // the double-click window snaps to the word under the pointer; a third
  // selects the whole buffer row — same chain logic as
  // handleSelectionPress, keyed by buffer row instead of source line id.
  private handlePromptSelectionPress(cell: { x: number; y: number }): boolean {
    if (!this.inAppSelectionEnabled) {
      return false;
    }
    const anchor = this.resolveCellToPromptOffset(cell.x, cell.y);
    if (anchor === null) {
      return false;
    }
    this.promptSelectionAnchor = anchor;
    this.promptSelectionDragStarted = false;
    this.promptDoubleClickPending = false;
    this.promptPendingClickCount = 1;
    this.promptSelectionGranularity = "char";
    this.promptSelectionAnchorWordBounds = null;
    this.promptSelectionAnchorLineRow = null;
    this.clearPromptSelection();
    const now = Date.now();
    const last = this.promptLastLeftClick;
    const isChainCandidate =
      last !== null &&
      now - last.t <= DOUBLE_CLICK_MAX_MS &&
      Math.abs(cell.x - last.x) <= DOUBLE_CLICK_MAX_DIST &&
      Math.abs(cell.y - last.y) <= DOUBLE_CLICK_MAX_DIST &&
      last.row !== null &&
      last.row === anchor.row;
    const isTripleClickCandidate =
      isChainCandidate &&
      last!.count === 2 &&
      Math.abs(cell.x - last!.x) <= DOUBLE_CLICK_MAX_DIST &&
      cell.y === last!.y;
    if (isTripleClickCandidate) {
      this.promptPendingClickCount = 3;
      this.selectPromptWholeLine(anchor.row);
      this.promptSelectionGranularity = "line";
      this.promptSelectionAnchorLineRow = anchor.row;
      this.promptDoubleClickPending = true;
      return true;
    }
    const isDoubleClickCandidate = isChainCandidate && last!.count === 1;
    if (isDoubleClickCandidate) {
      this.promptPendingClickCount = 2;
      const word = this.promptWordBoundsAt(anchor);
      if (word !== null) {
        this.setPromptSelection(
          { row: anchor.row, col: word.start },
          { row: anchor.row, col: word.end },
        );
        this.promptDoubleClickPending = true;
        this.promptSelectionGranularity = "word";
        this.promptSelectionAnchorWordBounds = {
          row: anchor.row,
          start: word.start,
          end: word.end,
        };
      }
      // Fall through when the click landed on whitespace/punctuation —
      // handlePromptSelectionRelease still records count=2 below so a
      // third same-cell press upgrades to whole-line-select above.
    }
    return true;
  }

  // Drag half of the gesture. Clamps the cell into the composer's own
  // bounds so a drag that strays into the transcript or off the edge of
  // the terminal still extends the selection to whichever composer row
  // is nearest, rather than freezing or resolving to null.
  private handlePromptSelectionDrag(cell: { x: number; y: number }): void {
    if (this.promptSelectionAnchor === null) {
      return;
    }
    const info = this.promptVisualLayout();
    if (info === null) {
      return;
    }
    const clampedX = Math.max(1, Math.min(this.term.width, cell.x));
    const clampedY = Math.max(
      info.top,
      Math.min(info.top + info.layout.rendered - 1, cell.y),
    );
    const focus = this.resolveCellToPromptOffset(clampedX, clampedY);
    if (focus === null) {
      return;
    }
    this.promptSelectionDragStarted = true;
    if (this.promptSelectionGranularity === "word") {
      this.extendPromptWordSelectionTo(focus);
    } else if (this.promptSelectionGranularity === "line") {
      this.extendPromptLineSelectionTo(focus);
    } else {
      this.setPromptSelection(this.promptSelectionAnchor, focus);
    }
  }

  private handlePromptSelectionRelease(cell: { x: number; y: number } | null): void {
    const dragStarted = this.promptSelectionDragStarted;
    const doubleClick = this.promptDoubleClickPending;
    this.promptSelectionAnchor = null;
    this.promptSelectionDragStarted = false;
    this.promptDoubleClickPending = false;
    if (cell !== null) {
      const resolved = this.resolveCellToPromptOffset(cell.x, cell.y);
      this.promptLastLeftClick = {
        x: cell.x,
        y: cell.y,
        t: Date.now(),
        count: this.promptPendingClickCount,
        row: resolved?.row ?? null,
      };
    }
    this.promptPendingClickCount = 1;
    if (dragStarted || doubleClick) {
      this.finalizePromptSelection();
      return;
    }
    this.clearPromptSelection();
  }

  // Copy path for the composer selection — same clipboard target and
  // notify() feedback as finalizeSelection uses for the transcript.
  private finalizePromptSelection(): void {
    const text = this.getPromptSelectionText();
    if (text.length === 0) {
      return;
    }
    this.focus.noteOwnCopy();
    void writeClipboard(text, { target: this.selectionClipboard }).then(
      (result) => {
        if (result.ok) {
          const chars = text.length;
          this.notify(
            `copied ${chars} char${chars === 1 ? "" : "s"} to clipboard`,
          );
        } else {
          this.notify(`clipboard copy failed: ${result.reason}`);
        }
      },
      (err) => {
        this.notify(`clipboard copy failed: ${(err as Error).message}`);
      },
    );
  }

  private drawPrompt(): void {
    // A modal's click region is only live while it is the modal actually
    // on screen; a higher-precedence one stales it.
    if (this.permissionPrompt || this.formPrompt || this.confirmPrompt) {
      this.compactionRegion = null;
    }
    if (
      this.permissionPrompt ||
      this.formPrompt ||
      this.confirmPrompt ||
      this.compactionPrompt
    ) {
      this.helpRegion = null;
    }
    if (this.permissionPrompt) {
      this.drawPermissionPrompt();
      return;
    }
    if (this.formPrompt) {
      this.drawFormPrompt();
      return;
    }
    if (this.confirmPrompt) {
      this.drawConfirmPrompt();
      return;
    }
    if (this.compactionPrompt) {
      this.drawCompactionPrompt();
      return;
    }
    if (this.helpPrompt) {
      this.drawHelpPrompt();
      return;
    }
    if (this.readonly) {
      // View-only mode reserves zero prompt rows (promptRows() returns 0),
      // so there's nothing to paint — the scrollback already absorbed
      // those rows. Bail before computing layout so we don't trip over
      // a zero-height window.
      return;
    }
    const w = this.term.width;
    const room = Math.max(1, w - 2);
    const state = this.dispatcher.state();
    const visualRows = computePromptVisualRows(state.buffer, room);
    const layout = computePromptLayout(visualRows, state, MAX_PROMPT_ROWS);
    const top =
      this.term.height -
      layout.rendered -
      BANNER_ROWS -
      BANNER_SEPARATOR_ROWS -
      SESSIONBAR_ROWS +
      1;
    // The prompt area is always painted bright — typing always routes to
    // the main input regardless of pane focus, so dimming the prompt would
    // misleadingly suggest typing is disabled. The focus indicator lives
    // on the overlay header (► prefix) instead.
    const overlayFocused = false;
    for (let i = 0; i < layout.rendered; i++) {
      const vr = visualRows[layout.windowStart + i];
      const row = top + i;
      let gutter: "first" | "newline" | "wrap" = "wrap";
      let slice = "";
      if (vr) {
        if (vr.bufferIdx === 0 && vr.startCol === 0) {
          gutter = "first";
        } else if (vr.startCol === 0) {
          gutter = "newline";
        }
        slice = (state.buffer[vr.bufferIdx] ?? "").slice(vr.startCol, vr.endCol);
      }
      // Overlap of the active composer selection with this visual row,
      // as a [selStart, selEnd) range local to `slice`. -1 means no
      // overlap. Folded into `sig` so toggling/moving the selection
      // repaints the row even when its text hasn't changed.
      let selStart = -1;
      let selEnd = -1;
      if (vr && this.promptSelection !== null) {
        const sel = this.promptSelection;
        if (vr.bufferIdx >= sel.startRow && vr.bufferIdx <= sel.endRow) {
          const rowSelStart = vr.bufferIdx === sel.startRow ? sel.startCol : vr.startCol;
          const rowSelEnd = vr.bufferIdx === sel.endRow ? sel.endCol : vr.endCol;
          const s = Math.max(rowSelStart, vr.startCol);
          const e = Math.min(rowSelEnd, vr.endCol);
          if (e > s) {
            selStart = s - vr.startCol;
            selEnd = e - vr.startCol;
          }
        }
      }
      const sig = vr
        ? `prompt|${this.term.width}|${gutter}|${slice}|${selStart}:${selEnd}`
        : `prompt|${this.term.width}|empty`;
      this.paintRow(row, sig, () => {
        if (!vr) {
          return;
        }
        // Gutter: "> " on the very first visual row, "· " on the start of a
        // logical newline, blank on a soft-wrap continuation.
        if (gutter === "first") {
          if (overlayFocused) {
            paint(this.term, "composer-inactive", "> ");
          } else {
            paint(this.term, "composer-gutter", "> ");
          }
        } else if (gutter === "newline") {
          paint(this.term, "composer-continuation", "· ");
        } else {
          this.term("  ");
        }
        // paint() always writes via .noFormat, so a literal `^X` typed by the
        // user renders verbatim instead of being read as a style command.
        // The focused branch used to go through the markup-interpreting
        // writer, which meant a caret in the composer corrupted the row
        // whenever an overlay held focus.
        if (overlayFocused) {
          paint(this.term, "composer-inactive", slice);
        } else if (selStart >= 0 && selEnd > selStart) {
          if (selStart > 0) {
            paint(this.term, "content", slice.slice(0, selStart));
          }
          paint(this.term, "selection-highlight", slice.slice(selStart, selEnd));
          if (selEnd < slice.length) {
            paint(this.term, "content", slice.slice(selEnd));
          }
        } else {
          paint(this.term, "content", slice);
        }
      });
    }
  }

  private drawConfirmPrompt(): void {
    const spec = this.confirmPrompt;
    if (!spec) {
      return;
    }
    const w = this.term.width;
    const top =
      this.term.height -
      CONFIRM_PROMPT_ROWS -
      BANNER_ROWS -
      BANNER_SEPARATOR_ROWS -
      SESSIONBAR_ROWS +
      1;
    this.paintRow(top, `confirm|q|${w}|${spec.question}`, () => {
      paint(this.term, "prompt-text", ` ? ${truncate(spec.question, w - 4)}`);
    });
    this.paintRow(top + 1, `confirm|h|${w}|${spec.hint}`, () => {
      paint(this.term, "modal-hint", ` ${truncate(spec.hint, w - 2)}`);
    });
  }

  private drawCompactionPrompt(): void {
    const spec = this.compactionPrompt;
    if (!spec) {
      return;
    }
    const w = this.term.width;
    const rows = this.compactionRows();
    const top =
      this.term.height -
      rows -
      BANNER_ROWS -
      BANNER_SEPARATOR_ROWS -
      SESSIONBAR_ROWS +
      1;
    let row = top;
    // Rebuilt every frame, like the permission modal's: the option rows
    // move as the modal is redrawn.
    this.compactionRowHits.clear();
    this.compactionHintHits = [];
    this.compactionRegion = { top, bottom: top + rows - 1 };
    const writeRow = (sig: string, paint: () => void): void => {
      if (row >= top + rows) {
        return;
      }
      this.paintRow(row, sig, paint);
      row += 1;
    };
    // Shares `prompt-text` with the permission prompt's title — both
    // interrupt the user for a decision.
    writeRow(`cpct|msg|${w}|${spec.message}`, () => {
      paint(this.term, "prompt-text", ` ${truncate(spec.message, w - 2)}`);
    });
    writeRow(`cpct|q|${w}`, () => {
      paint(
        this.term,
        "content",
        " Compact now to reduce future per-turn token cost?",
      );
    });
    for (let i = 0; i < spec.options.length; i++) {
      if (row >= top + rows - 1) {
        break;
      }
      const opt = spec.options[i];
      if (!opt) {
        continue;
      }
      const isSel = i === spec.selectedIndex;
      const marker = isSel ? "\u276f" : " ";
      const body = ` ${marker} ${i + 1}. ${truncate(opt.label, w - 8)}`;
      this.compactionRowHits.set(row, i);
      writeRow(`cpct|o|${w}|${i}|${isSel ? "1" : "0"}|${opt.label}`, () => {
        if (isSel) {
          paint(this.term, "modal-option-selected", body);
        } else {
          paint(this.term, "modal-option", body);
        }
      });
    }
    const hints = layoutFormHints(COMPACTION_HINTS, w);
    const hintRow = row;
    for (const span of hints.spans) {
      if (span.action === "commit" || span.action === "cancel") {
        this.compactionHintHits.push({
          row: hintRow,
          start: span.start,
          end: span.end,
          action: span.action,
        });
      }
    }
    writeRow(`cpct|hint|${w}|${hints.text}`, () => {
      paint(this.term, "modal-hint", ` ${hints.text}`);
    });
  }

  isCompactionCell(y: number): boolean {
    const region = this.compactionRegion;
    return (
      this.compactionPrompt !== null &&
      region !== null &&
      y >= region.top &&
      y <= region.bottom
    );
  }

  compactionHitAt(x: number, y: number): CompactionClickTarget | null {
    if (!this.isCompactionCell(y)) {
      return null;
    }
    for (const hint of this.compactionHintHits) {
      if (hint.row === y && x >= hint.start && x <= hint.end) {
        return { kind: "hint", action: hint.action };
      }
    }
    const index = this.compactionRowHits.get(y);
    return index === undefined ? null : { kind: "option", index };
  }

  // Wheel over the modal walks its options, the way it does over the form.
  private stepCompactionCursor(delta: number): void {
    const spec = this.compactionPrompt;
    if (spec === null || spec.options.length === 0) {
      return;
    }
    const next = Math.max(
      0,
      Math.min(spec.options.length - 1, spec.selectedIndex + delta),
    );
    if (next === spec.selectedIndex) {
      return;
    }
    this.onCompactionClick?.({ kind: "option", index: next, select: true });
  }

  private handleCompactionPress(cell: { x: number; y: number }): boolean {
    if (!this.isCompactionCell(cell.y)) {
      this.compactionPressHit = null;
      return false;
    }
    this.compactionPressHit = this.compactionHitAt(cell.x, cell.y);
    // Claim the whole modal: nothing behind it is the user's target.
    return true;
  }

  private handleCompactionRelease(cell: { x: number; y: number } | null): boolean {
    const pressed = this.compactionPressHit;
    this.compactionPressHit = null;
    if (pressed === null || cell === null || !this.isCompactionCell(cell.y)) {
      return pressed !== null;
    }
    const hit = this.compactionHitAt(cell.x, cell.y);
    if (hit === null || hit.kind !== pressed.kind) {
      return true;
    }
    if (
      hit.kind === "option" &&
      pressed.kind === "option" &&
      hit.index !== pressed.index
    ) {
      return true;
    }
    if (
      hit.kind === "hint" &&
      pressed.kind === "hint" &&
      hit.action !== pressed.action
    ) {
      return true;
    }
    if (Date.now() - this.compactionArmedAt < PERMISSION_CLICK_ARM_MS) {
      this.notify("compaction prompt just appeared, click again to confirm");
      return true;
    }
    this.onCompactionClick?.(hit);
    return true;
  }

  private compactionRows(): number {
    if (!this.compactionPrompt) {
      return 0;
    }
    // title + question + N options + hint = 3 + N
    return 3 + this.compactionPrompt.options.length;
  }

  private drawHelpPrompt(): void {
    const spec = this.helpPrompt;
    if (!spec) {
      return;
    }
    const w = this.term.width;
    const rows = this.helpRows();
    const top =
      this.term.height -
      rows -
      BANNER_ROWS -
      BANNER_SEPARATOR_ROWS -
      SESSIONBAR_ROWS +
      1;
    let row = top;
    this.helpRegion = { top, bottom: top + rows - 1 };
    const writeRow = (sig: string, paint: () => void): void => {
      if (row >= top + rows) {
        return;
      }
      this.paintRow(row, sig, paint);
      row += 1;
    };
    writeRow(`help|t|${w}|${spec.title}`, () => {
      paint(this.term, "prompt-text", ` ? ${truncate(spec.title, w - 4)}`);
    });
    const keysWidth = Math.min(
      24,
      Math.max(
        ...spec.entries.map((e) => (e === null ? 0 : e[0].length)),
        4,
      ),
    );
    for (const entry of spec.entries) {
      if (row >= top + rows - 1) {
        break;
      }
      if (entry === null) {
        writeRow(`help|sep|${w}|${row}`, () => undefined);
        continue;
      }
      const [keys, desc] = entry;
      const paddedKeys = keys.padEnd(keysWidth);
      writeRow(`help|e|${w}|${keys}|${desc}`, () => {
        this.term(" ");
        paint(this.term, "modal-key", paddedKeys);
        paint(this.term, "content", ` ${truncate(desc, w - 2 - keysWidth - 1)}`);
      });
    }
    writeRow(`help|hint|${w}|${spec.hint}`, () => {
      paint(this.term, "modal-hint", ` ${truncate(spec.hint, w - 2)}`);
    });
  }

  private helpRows(): number {
    if (!this.helpPrompt) {
      return 0;
    }
    // title + N entries (including separators) + hint
    return Math.min(MAX_HELP_ROWS, 2 + this.helpPrompt.entries.length);
  }

  // The cheatsheet says "any key dismisses"; a click on it should do the
  // same. Only clicks on the sheet itself count — the transcript above is
  // still selectable text while it's up.
  isHelpCell(y: number): boolean {
    const region = this.helpRegion;
    return (
      this.helpPrompt !== null &&
      region !== null &&
      y >= region.top &&
      y <= region.bottom
    );
  }

  private handleHelpPress(cell: { x: number; y: number }): boolean {
    if (!this.isHelpCell(cell.y)) {
      this.helpPressed = false;
      return false;
    }
    this.helpPressed = true;
    return true;
  }

  private handleHelpRelease(cell: { x: number; y: number } | null): boolean {
    const pressed = this.helpPressed;
    this.helpPressed = false;
    if (!pressed) {
      return false;
    }
    if (cell !== null && this.isHelpCell(cell.y)) {
      this.onHelpClick?.();
    }
    return true;
  }

  private drawPermissionPrompt(): void {
    const spec = this.permissionPrompt;
    if (!spec) {
      return;
    }
    const w = this.term.width;
    const rows = this.permissionRows();
    const top =
      this.term.height -
      rows -
      BANNER_ROWS -
      BANNER_SEPARATOR_ROWS -
      SESSIONBAR_ROWS +
      1;
    let row = top;
    // Rebuilt every frame: the option list and the row it lands on both
    // move as the modal is redrawn.
    this.permissionRowHits.clear();
    this.permissionHintHits = [];
    this.permissionRegion = { top, bottom: top + rows - 1 };
    const writeRow = (sig: string, paint: () => void): void => {
      if (row >= top + rows) {
        return;
      }
      this.paintRow(row, sig, paint);
      row += 1;
    };
    writeRow(`perm|t|${w}|${spec.title}`, () => {
      paint(this.term, "prompt-text", ` ▲ ${truncate(spec.title, w - 4)}`);
    });
    const sub = spec.detail && spec.detail.length > 0
      ? spec.detail
      : "This action requires approval";
    writeRow(`perm|sub|${w}|${sub}`, () => {
      paint(this.term, "modal-hint", ` ${truncate(sub, w - 2)}`);
    });
    writeRow(`perm|q|${w}`, () => {
      paint(this.term, "content", " Do you want to proceed?");
    });
    for (let i = 0; i < spec.options.length; i++) {
      if (row >= top + rows - 1) {
        break;
      }
      const opt = spec.options[i];
      if (!opt) {
        continue;
      }
      const isSel = i === spec.selectedIndex;
      const marker = isSel ? "›" : " ";
      const body = ` ${marker} ${i + 1}. ${truncate(opt.label, w - 8)}`;
      this.permissionRowHits.set(row, i);
      writeRow(`perm|o|${w}|${i}|${isSel ? "1" : "0"}|${opt.label}`, () => {
        if (isSel) {
          paint(this.term, "modal-option-selected", body);
        } else {
          paint(this.term, "modal-option", body);
        }
      });
    }
    const hints = layoutFormHints(PERMISSION_HINTS, w);
    const hintRow = row;
    for (const span of hints.spans) {
      // Only the two the permission modal understands; layoutFormHints is
      // shared with the form, whose vocabulary is wider.
      if (span.action === "commit" || span.action === "cancel") {
        this.permissionHintHits.push({
          row: hintRow,
          start: span.start,
          end: span.end,
          action: span.action,
        });
      }
    }
    writeRow(`perm|hint|${w}|${hints.text}`, () => {
      paint(this.term, "modal-hint", ` ${hints.text}`);
    });
  }

  isPermissionCell(y: number): boolean {
    const region = this.permissionRegion;
    return (
      this.permissionPrompt !== null &&
      region !== null &&
      y >= region.top &&
      y <= region.bottom
    );
  }

  permissionHitAt(x: number, y: number): PermissionClickTarget | null {
    if (!this.isPermissionCell(y)) {
      return null;
    }
    for (const hint of this.permissionHintHits) {
      if (hint.row === y && x >= hint.start && x <= hint.end) {
        return { kind: "hint", action: hint.action };
      }
    }
    const index = this.permissionRowHits.get(y);
    return index === undefined ? null : { kind: "option", index };
  }

  private handlePermissionPress(cell: { x: number; y: number }): boolean {
    if (!this.isPermissionCell(cell.y)) {
      this.permissionPressHit = null;
      return false;
    }
    this.permissionPressHit = this.permissionHitAt(cell.x, cell.y);
    // Claim the whole modal: nothing behind it is the user's target.
    return true;
  }

  private handlePermissionRelease(cell: { x: number; y: number } | null): boolean {
    const pressed = this.permissionPressHit;
    this.permissionPressHit = null;
    if (pressed === null || cell === null || !this.isPermissionCell(cell.y)) {
      return pressed !== null;
    }
    const hit = this.permissionHitAt(cell.x, cell.y);
    if (hit === null || hit.kind !== pressed.kind) {
      return true;
    }
    if (
      hit.kind === "option" &&
      pressed.kind === "option" &&
      hit.index !== pressed.index
    ) {
      return true;
    }
    if (
      hit.kind === "hint" &&
      pressed.kind === "hint" &&
      hit.action !== pressed.action
    ) {
      return true;
    }
    if (Date.now() - this.permissionArmedAt < PERMISSION_CLICK_ARM_MS) {
      // Too soon after the modal appeared to be a click the user aimed at
      // it. Say so rather than silently eating the gesture.
      this.notify("permission prompt just appeared, click again to confirm");
      return true;
    }
    this.onPermissionClick?.(hit);
    return true;
  }

  // Plain-text reproduction of everything drawBanner paints before the
  // hint chunks. Used to derive the start column of the hint so we can
  // map left-clicks back to the chunk under the pointer. Must stay in
  // sync with drawBanner's left-side paints — adding a new prefix
  // element there means appending it here too. Status / elapsed have
  // moved into the prompt-above separator, so they're no longer part of
  // the prefix.
  private computeBannerPrefixText(): string {
    const parts: string[] = [];
    if (this.banner.queued > 0) {
      parts.push(`${this.banner.queued} queued`);
    }
    if (this.scrollOffset > 0) {
      parts.push(`↑ ${this.scrollOffset}`);
    }
    return parts.length > 0 ? parts.join(" · ") + " · " : "";
  }

  private drawBanner(): void {
    // Banner state spans the two composer rules: status/sid/usage on
    // the prompt-above rule, hint chunks / transient right-slot on the
    // one below. Partial repaints fan out to both — paintRow's
    // signature short-circuits no-op rewrites so the cost is negligible.
    const h = this.term.height;
    const promptRows = this.promptRows();
    const separatorAbovePromptRow =
      h - promptRows - BANNER_ROWS - BANNER_SEPARATOR_ROWS - SESSIONBAR_ROWS;
    this.drawBar("composerTop", separatorAbovePromptRow);
    this.drawBar("composerBottom", h - SESSIONBAR_ROWS);
  }

  // All three chrome rows. Hover crosses between them freely, so the
  // hover diff repaints the set rather than guessing which row owns the
  // old and new region.
  private drawBars(): void {
    this.drawBanner();
    this.drawBar("sessionbar", this.term.height);
  }


  private placeCursor(): void {
    if (!this.started) {
      return;
    }
    if (this.permissionPrompt) {
      // Park cursor on the selected option line — visual feedback while the
      // user navigates with arrows.
      const rows = this.permissionRows();
      const top =
        this.term.height -
        rows -
        BANNER_ROWS -
        BANNER_SEPARATOR_ROWS -
        SESSIONBAR_ROWS +
        1;
      const optionRow = top + 3 + this.permissionPrompt.selectedIndex;
      const lastUsableRow =
        this.term.height - BANNER_ROWS - BANNER_SEPARATOR_ROWS - SESSIONBAR_ROWS;
      this.term.moveTo(2, Math.min(optionRow, lastUsableRow));
      return;
    }
    if (this.formPrompt) {
      const spec = this.formPrompt;
      const visible = this.formWindowSize();
      // The window the renderer actually painted, not a fresh centring of
      // it: those disagree the moment hover or the wheel moves the
      // selection, which parks the cursor on some unrelated row.
      const start = this.formWindowTop;
      // The title precedes the rows, and the window offsets the selection.
      const selectedRow =
        this.formTop() + 1 + (spec.selectedIndex - start);
      const lastUsableRow =
        this.term.height - BANNER_ROWS - BANNER_SEPARATOR_ROWS - SESSIONBAR_ROWS;
      const row = Math.min(selectedRow, lastUsableRow);
      // Only a text row wants a caret, and it goes where typing will land.
      // On a list row the › marker and the row highlight already say what
      // is selected, so a block parked in the margin is just an artifact.
      const layouts = layoutFormRows(spec, this.term.width, start, visible);
      const active = layouts.find((l) => l.selected);
      if (active?.kind !== "text") {
        this.term.hideCursor(true);
        return;
      }
      this.term.hideCursor(false);
      this.term.moveTo(Math.min(active.caretCol, this.term.width), row);
      return;
    }
    if (this.confirmPrompt) {
      // Park cursor at the end of the question — there's no field to type
      // into, but a visible cursor reads as "waiting for your keypress".
      const top =
        this.term.height -
        CONFIRM_PROMPT_ROWS -
        BANNER_ROWS -
        BANNER_SEPARATOR_ROWS -
        SESSIONBAR_ROWS +
        1;
      this.term.moveTo(2, top);
      return;
    }
    if (this.compactionPrompt) {
      // Park cursor on the selected option row — same as the permission
      // prompt — so it reads as visual feedback for the selection
      // rather than a stray cell overlapping the message text.
      // Layout: top row = message, +1 = question, +2 = first option.
      const rows = this.compactionRows();
      const top =
        this.term.height -
        rows -
        BANNER_ROWS -
        BANNER_SEPARATOR_ROWS -
        SESSIONBAR_ROWS +
        1;
      const optionRow = top + 2 + this.compactionPrompt.selectedIndex;
      const lastUsableRow =
        this.term.height - BANNER_ROWS - BANNER_SEPARATOR_ROWS - SESSIONBAR_ROWS;
      this.term.moveTo(2, Math.min(optionRow, lastUsableRow));
      return;
    }
    if (this.helpPrompt) {
      // Park on the title row; there is no input here, but the cursor
      // visually anchors the modal.
      const rows = this.helpRows();
      const top =
        this.term.height -
        rows -
        BANNER_ROWS -
        BANNER_SEPARATOR_ROWS -
        SESSIONBAR_ROWS +
        1;
      this.term.moveTo(2, top);
      return;
    }
    if (this.scrollbackSearch) {
      // Hide the cursor entirely — the prompt area shows the user's
      // existing buffer unchanged, and their typing actually lands in
      // the banner search overlay. A visible cursor in either spot
      // would mislead, plus most terminals draw the cursor as a
      // colored block which tinted the search marker it sat on top of.
      this.term.hideCursor(true);
      return;
    }
    if (this.readonly) {
      // View-only: no composer to park on. Without this branch the
      // fall-through below puts the cursor on the row where the prompt
      // *would* be — which in readonly is the separator slid down by
      // promptRows()=0, so the user sees a stray block on the dim line.
      this.term.hideCursor(true);
      return;
    }
    // Outside of scrollback search, ensure the cursor is visible —
    // re-asserting on every paint is cheap and recovers from a stale
    // hide if the previous frame was in search mode.
    this.term.hideCursor(false);
    const w = this.term.width;
    const room = Math.max(1, w - 2);
    const state = this.dispatcher.state();
    const visualRows = computePromptVisualRows(state.buffer, room);
    const layout = computePromptLayout(visualRows, state, MAX_PROMPT_ROWS);
    const top =
      this.term.height -
      layout.rendered -
      BANNER_ROWS -
      BANNER_SEPARATOR_ROWS -
      SESSIONBAR_ROWS +
      1;
    const row = top + Math.max(0, layout.cursorVisualRow - layout.windowStart);
    const col = layout.cursorVisualCol + 3; // gutter (2) + 1-based column
    const lastPromptRow =
      this.term.height - BANNER_ROWS - BANNER_SEPARATOR_ROWS - SESSIONBAR_ROWS;
    this.term.moveTo(
      Math.min(col, this.term.width),
      Math.min(row, lastPromptRow),
    );
  }

  private promptRows(): number {
    if (this.permissionPrompt) {
      return this.permissionRows();
    }
    if (this.formPrompt) {
      return this.formRows();
    }
    if (this.confirmPrompt) {
      return CONFIRM_PROMPT_ROWS;
    }
    if (this.compactionPrompt) {
      return this.compactionRows();
    }
    if (this.helpPrompt) {
      return this.helpRows();
    }
    if (this.readonly) {
      // View-only mode: no composer, no prompt area — the rows become
      // additional scrollback so the user can see more transcript.
      return 0;
    }
    const w = this.term.width;
    const room = Math.max(1, w - 2);
    const state = this.dispatcher.state();
    const visualRows = computePromptVisualRows(state.buffer, room);
    return Math.min(MAX_PROMPT_ROWS, Math.max(1, visualRows.length));
  }

  private permissionRows(): number {
    if (!this.permissionPrompt) {
      return 0;
    }
    // title + blank + question + N options + hint = 4 + N
    return Math.min(
      MAX_PERMISSION_ROWS,
      4 + this.permissionPrompt.options.length,
    );
  }

  private formRows(): number {
    if (!this.formPrompt) {
      return 0;
    }
    // title + N rows + hint = 2 + N, capped by the spec's row budget.
    return Math.min(
      Math.max(MIN_FORM_WINDOW, this.formPrompt.maxRows ?? DEFAULT_FORM_ROWS),
      2 + this.formPrompt.rows.length,
    );
  }

  // Rows the list itself gets, i.e. formRows() less the title and hint.
  private formWindowSize(): number {
    return Math.max(1, this.formRows() - 2);
  }

  private formTop(): number {
    return (
      this.term.height -
      this.formRows() -
      BANNER_ROWS -
      BANNER_SEPARATOR_ROWS -
      SESSIONBAR_ROWS +
      1
    );
  }

  private drawFormPrompt(): void {
    const spec = this.formPrompt;
    if (!spec) {
      return;
    }
    const w = this.term.width;
    const rows = this.formRows();
    const top = this.formTop();
    const visible = this.formWindowSize();
    const windowKey = `${spec.title}|${spec.rows.length}|${visible}`;
    if (windowKey !== this.formWindowKey) {
      // First paint of this form: centre on whatever it opened selecting,
      // which for a chooser is the live value, often deep in a long list.
      this.formWindowKey = windowKey;
      this.formWindowTop = formWindowStart(
        spec.rows.length,
        spec.selectedIndex,
        visible,
      );
    } else {
      this.formWindowTop = clampFormWindow(
        this.formWindowTop,
        spec.rows.length,
        spec.selectedIndex,
        visible,
      );
    }
    const start = this.formWindowTop;
    // Hit regions are rebuilt every frame: the window slides, so last
    // frame's row-to-index mapping is stale the moment the cursor moves.
    this.clearFormHits();
    this.formRegion = { top, bottom: top + rows - 1 };
    let row = top;
    const writeRow = (sig: string, paint: () => void): void => {
      if (row >= top + rows) {
        return;
      }
      this.paintRow(row, sig, paint);
      row += 1;
    };
    // The counter is the only cue that the list runs past the window, so it
    // rides the title rather than the hint (which callers overwrite).
    const counter =
      spec.rows.length > visible
        ? ` (${spec.selectedIndex + 1}/${spec.rows.length})`
        : "";
    writeRow(`form|t|${w}|${spec.title}|${counter}`, () => {
      paint(
        this.term,
        "prompt-text",
        ` ▪ ${truncate(`${spec.title}${counter}`, w - 5)}`,
      );
    });
    const layouts = layoutFormRows(spec, w, start, visible);
    for (const l of layouts) {
      if (row >= top + rows - 1) {
        break;
      }
      this.formRowHits.set(row, {
        row: l.index,
        ...(l.kind === "text"
          ? {
              field: {
                startCol: 1 + cellWidth(l.prefix),
                slice: l.field,
                sliceStart: l.fieldStart,
              },
            }
          : {}),
      });
      writeRow(l.sig, () => {
        if (l.kind === "text") {
          paint(this.term, l.selected ? "modal-option-selected" : "modal-option", l.prefix);
          // The field holds user-typed text; paint() writes via .noFormat
          // so a literal `^X` in it stays literal.
          paint(this.term, "content", l.field);
          return;
        }
        paint(
          this.term,
          l.selected ? "modal-option-selected" : "modal-option",
          l.body,
        );
      });
    }
    const hints = spec.hints ?? DEFAULT_FORM_HINTS;
    const hintRow = row;
    const laidOut = layoutFormHints(hints, w);
    for (const span of laidOut.spans) {
      this.formHintHits.push({ row: hintRow, ...span });
    }
    writeRow(`form|hint|${w}|${laidOut.text}`, () => {
      paint(this.term, "modal-hint", ` ${laidOut.text}`);
    });
  }

  private btwOverlayRows(): number {
    if (!this.btwOverlayOpen) return 0;
    // Defensive: if any caller ever opens the overlay without seeding
    // content, reserve zero rows rather than render an isolated header
    // floating above the prompt separator. The /btw handler seeds the
    // user prompt synchronously with open, so in practice this branch is
    // only hit on the very first repaint between open and seed.
    if (this.btwOverlayLines.length === 0) return 0;
    // Header + content, capped by max. Count WRAPPED rows so that long
    // lines reserve the rows they actually paint into — without this the
    // overlay clips at the right margin (DECAWM is off) and silently
    // drops the wrap continuations.
    const maxContent = Math.max(0, this.btwOverlayMaxHeight - 1);
    const w = this.term.width;
    // Sized off the tail (offset 0) deliberately: scrolling back through
    // the overlay must not resize the pane under the pointer.
    const wrappedCount = this.wrapBtwWindow(w, maxContent, 0).rows.length;
    return Math.min(this.btwOverlayMaxHeight, 1 + wrappedCount);
  }

  // Walk btwOverlayLines from the tail, wrapping each via wrapOne, until we
  // have enough rows to fill a `needed`-row window sitting `offset` wrapped
  // rows above the tail (or run out of source lines). Returns the window's
  // rows in original (top-down) order, the offset actually used — clamped
  // down when the buffer runs out, which is what pins the scroll at the top
  // of the overlay's content — and whether anything is hidden above it.
  // Mirrors wrapTail's tail-walk pattern but over the overlay buffer. wrapOne skips its cache for lines that
  // aren't in lineIds (overlay lines aren't), so this re-wraps every
  // repaint — fine, since the overlay is bounded by btwOverlayMaxHeight.
  private wrapBtwWindow(
    width: number,
    needed: number,
    offset: number,
  ): { rows: FormattedLine[]; offset: number; more: boolean } {
    const lines = this.btwOverlayLines.filter((l) => !this.isHiddenLine(l));
    const len = lines.length;
    if (needed <= 0 || len === 0) {
      return { rows: [], offset: 0, more: false };
    }
    if (width <= 4) {
      const clamped = Math.min(Math.max(0, offset), Math.max(0, len - needed));
      const end = len - clamped;
      const start = Math.max(0, end - needed);
      return {
        rows: lines.slice(start, end),
        offset: clamped,
        more: start > 0,
      };
    }
    const want = Math.max(0, offset);
    const batches: FormattedLine[][] = [];
    let total = 0;
    for (let i = len - 1; i >= 0; i--) {
      const line = lines[i]!;
      const wrapped = this.wrapOne(line, width);
      batches.push(wrapped);
      total += wrapped.length;
      // Strictly greater, not >=: overshooting by a row is what tells the
      // caller there's still content above the window rather than leaving
      // "exactly full" ambiguous.
      if (total > needed + want) {
        break;
      }
    }
    const rows: FormattedLine[] = [];
    for (let i = batches.length - 1; i >= 0; i--) {
      rows.push(...batches[i]!);
    }
    // When the walk stopped early rows.length exceeds needed + want, so this
    // is a no-op; it only bites once the buffer is exhausted.
    const clamped = Math.min(want, Math.max(0, rows.length - needed));
    const end = rows.length - clamped;
    const start = Math.max(0, end - needed);
    return {
      rows: rows.slice(start, end),
      offset: clamped,
      more: start > 0,
    };
  }

  // Scroll the overlay's content window by `delta` rows (positive scrolls
  // toward older content, matching scrollBy's transcript convention).
  // Returns false when the pane has nothing hidden, which tells the caller
  // to let the transcript have the wheel event instead.
  private scrollBtwOverlayBy(delta: number): boolean {
    const region = this.btwOverlayRegion;
    if (!this.btwOverlayOpen || region === null || region.contentRows <= 0) {
      return false;
    }
    const want = Math.max(0, this.btwOverlayScroll + delta);
    const win = this.wrapBtwWindow(
      this.term.width,
      region.contentRows,
      want,
    );
    if (!win.more && win.offset === 0) {
      // Whole fork fits in the pane — nothing to scroll, so don't swallow
      // the event.
      return false;
    }
    if (win.offset === this.btwOverlayScroll) {
      // Pinned at one end. Still consume it: scrolling the transcript under
      // a pointer that's over the overlay reads as a glitch.
      return true;
    }
    this.btwOverlayScroll = win.offset;
    this.repaintNow();
    return true;
  }

  // Resolve a cell inside the overlay's CONTENT rows (the header is not
  // selectable — it's a bar hit region) to a position in the overlay's
  // line buffer. Mirrors drawBtwOverlay's row arithmetic exactly, window
  // and bottom-anchored index alike, so the chunk resolved here is the
  // chunk the user clicked on. Returns null for any other cell, which is
  // what lets resolveCellToSource fall through to the transcript.
  private resolveBtwOverlayCell(
    x: number,
    y: number,
  ): { sourceLineId: number; offset: number } | null {
    const region = this.btwOverlayRegion;
    if (!this.btwOverlayOpen || region === null || region.contentRows <= 0) {
      return null;
    }
    const rowIdx = y - (region.top + 1);
    if (rowIdx < 0 || rowIdx >= region.contentRows) {
      return null;
    }
    const w = this.term.width;
    if (x < 1 || x > w) {
      return null;
    }
    const win = this.wrapBtwWindow(w, region.contentRows, this.btwOverlayScroll);
    const lineIdx = win.rows.length - region.contentRows + rowIdx;
    const chunk = lineIdx >= 0 ? win.rows[lineIdx] : undefined;
    if (!chunk) {
      return null;
    }
    return this.resolveChunkColumn(chunk, x);
  }

  // True when the cell falls inside the overlay pane, header row included —
  // the header is the pane's top separator, and a wheel notch that lands on
  // it should scroll the pane rather than the transcript above.
  private isBtwOverlayCell(y: number): boolean {
    const region = this.btwOverlayRegion;
    return region !== null && y >= region.top && y <= region.bottom;
  }

  // Test/introspection accessor for the overlay scroll window.
  btwOverlayScrollState(): { offset: number; more: boolean } {
    const region = this.btwOverlayRegion;
    const contentRows = region?.contentRows ?? 0;
    return {
      offset: this.btwOverlayScroll,
      more: this.wrapBtwWindow(this.term.width, contentRows, this.btwOverlayScroll)
        .more,
    };
  }

  private drawBtwOverlay(): void {
    if (!this.btwOverlayOpen) {
      this.btwOverlayRegion = null;
      return;
    }
    const rows = this.btwOverlayRows();
    if (rows === 0) {
      // Empty + open → the prompt-above separator carries the label
      // instead; nothing to draw here. drawPromptSeparator handles it.
      this.btwOverlayRegion = null;
      return;
    }
    const w = this.term.width;
    const h = this.term.height;
    const separatorAbovePromptRow =
      h - this.promptRows() - BANNER_ROWS - BANNER_SEPARATOR_ROWS - SESSIONBAR_ROWS;
    const zoneRows = this.chipRows() + this.queuedRows() + this.completionRows();
    const overlayBottom = separatorAbovePromptRow - 1 - zoneRows;
    const overlayTop = overlayBottom - rows + 1;
    // Row layout (top → bottom):
    //   overlayTop                  header (acts as top separator)
    //   overlayTop+1 ... overlayBottom   content rows (rows-1 of them)
    // No bottom separator — the existing separator above prompt does it.
    const contentRows = rows - 1;
    const headerRow = overlayTop;
    this.btwOverlayRegion = { top: headerRow, bottom: overlayBottom, contentRows };
    this.drawBar("btw", headerRow);
    // Paint the content rows below the header. Show the LAST `contentRows`
    // WRAPPED rows top-down, so long lines flow onto continuation rows
    // instead of getting clipped at the right margin. Each line carries
    // its own FormattedLine fields (prefix/body/bodyStyle/fillRow) so
    // user-text bands, tool labels, etc. render with the same styling as
    // the main transcript.
    const win = this.wrapBtwWindow(w, contentRows, this.btwOverlayScroll);
    // Re-seat the scroll on whatever the buffer could actually supply, so a
    // window that shrank (resize, /btw reopened on a shorter fork) settles
    // instead of staying parked past the top.
    this.btwOverlayScroll = win.offset;
    const wrappedTail = win.rows;
    for (let i = 0; i < contentRows; i++) {
      const row = headerRow + 1 + i;
      const lineIdx = wrappedTail.length - contentRows + i;
      const line = lineIdx >= 0 ? wrappedTail[lineIdx] : undefined;
      // Selection highlight, same channel the transcript uses. It has to
      // be in the signature too or a row whose only change is the
      // highlight would be skipped as unchanged. drawScrollback runs
      // first each paint and leaves selectionRenderBounds primed for us.
      const selRange = line ? this.selectionRangeForChunk(line) : null;
      const sig = formattedLineSig(`btw|c${i}`, w, line, null, null, selRange);
      this.paintRow(row, sig, () => {
        if (line) {
          this.writeFormattedLine(line, w, null, 0, selRange);
        } else {
          this.term.noFormat(" ".repeat(w));
        }
      });
    }
  }

  // True for scrollback lines that exist in this.lines but are skipped at
  // both measure and draw time. bodyStyle === "thought" is the source of
  // truth for thought-rendered lines (set by appendStreaming in the
  // agent-thought path); when hideThoughts is on they're skipped but stay
  // in this.lines so toggling back on restores them. Lines explicitly
  // marked `collapsed` (a folded thought run's secondary lines +
  // separators) are skipped always, regardless of hideThoughts.
  //
  // Every piece of row arithmetic must route through this, or offsets
  // computed for a scroll target will disagree with what the painter
  // actually lays down.
  private isHiddenLine(line: FormattedLine): boolean {
    return (
      line.collapsed === true ||
      (this.hideThoughts && line.bodyStyle === "thought")
    );
  }

  // Walk this.lines from the tail, accumulating wrapped rows via the
  // wrap cache, until we have at least `needed` rows or run out. Returns
  // the collected rows in original (top-down) order plus an `exhausted`
  // flag that's true iff we reached the head of this.lines. The hot path
  // (drawScrollback) only ever asks for `visibleRows + scrollOffset`
  // rows, so a 10k-line scrollback costs ~50 cache hits per repaint
  // instead of 10k. With `needed = Infinity` this walks everything and
  // doubles as a total-row counter for maxScrollOffset.
  private wrapTail(
    width: number,
    needed: number,
  ): { rows: FormattedLine[]; exhausted: boolean } {
    if (width <= 4) {
      const visible: FormattedLine[] = [];
      for (const line of this.lines) {
        if (this.isHiddenLine(line)) {
          continue;
        }
        visible.push(line);
      }
      const take = Math.min(needed, visible.length);
      return {
        rows: visible.slice(visible.length - take),
        exhausted: needed >= visible.length,
      };
    }
    if (this.wrapCacheWidth !== width) {
      this.wrapCache.clear();
      this.wrapCacheWidth = width;
    }
    if (needed <= 0 || this.lines.length === 0) {
      return { rows: [], exhausted: true };
    }
    const batches: FormattedLine[][] = [];
    let total = 0;
    let stoppedAt = 0;
    let sawOldest = false;
    for (let i = this.lines.length - 1; i >= 0; i--) {
      const line = this.lines[i]!;
      if (this.isHiddenLine(line)) {
        if (i === 0) {
          sawOldest = true;
        }
        continue;
      }
      const wrapped = this.wrapOne(line, width);
      batches.push(wrapped);
      total += wrapped.length;
      stoppedAt = i;
      if (total >= needed) {
        break;
      }
    }
    const rows: FormattedLine[] = [];
    for (let i = batches.length - 1; i >= 0; i--) {
      rows.push(...batches[i]!);
    }
    return { rows, exhausted: stoppedAt === 0 || sawOldest };
  }

  private wrapOne(line: FormattedLine, width: number): FormattedLine[] {
    const id = this.lineIds.get(line);
    const cacheable = id !== undefined && !this.uncachedWrap.has(line);
    if (cacheable) {
      const cached = this.wrapCache.get(id!);
      if (cached) {
        return cached;
      }
    }
    const prefix = line.prefix ?? "";
    // Measure the gutter by visible columns (honoring ambiguous-width mode),
    // not code-unit length, so an ambiguous-width marker like "· " reserves
    // the columns it actually paints and the continuation indent matches.
    const prefixCols = cellWidth(prefix);
    // Reserve the rightmost terminal column. Writing into column `w`
    // (with autowrap on) latches the terminal's deferred-wrap flag; the
    // next paint step then drops or shifts the trailing glyph, which
    // shows up as words losing their last character ("gives up" → "gives
    // u"). Shaving one column from the wrap budget keeps every wrapped
    // chunk strictly inside w-1 so the terminal never armed the
    // deferred-wrap state. Same -1 convention picker.ts uses
    // (rowMaxWidth = termWidth - ROW_PREFIX_WIDTH - 1).
    const room = Math.max(1, width - prefixCols - 1);
    // Hanging indent: when set, continuation chunks get `hang` leading
    // spaces so wrapped bullet/ordered items line up under the item text
    // rather than under the "• " glyph. Wrap at the narrower `room - hang`
    // so first + continuation chunks all fit inside the terminal, and
    // prepend the spaces to every chunk after the first below.
    const hang = Math.max(0, Math.min(line.hangingIndent ?? 0, room - 1));
    const wrapWidth = Math.max(1, room - hang);
    // The "agent", "thought", and "heading-*" bodyStyles are routed through
    // bodies carrying inline SGR spans (see writeStyled); every other
    // style emits text via .noFormat, so escapes are the only zero-width
    // and the wrap budget must include them. Keeping escapeAware off by
    // default preserves existing cwd/title/spec behavior.
    const escapeAware = bodyStyleCarriesEscapes(line.bodyStyle);
    const chunks = line.ansi
      ? wrapAnsiBody(line.body, hang > 0 ? wrapWidth : room)
      : wrap(line.body, hang > 0 ? wrapWidth : room, { escapeAware });
    // Row cap: drop the overflow chunks and mark the last kept one with
    // an ellipsis. Skipped for ansi bodies since the clip below isn't
    // escape-aware. The dropped text is still in the source line, so
    // selection/copy and the expanded view keep the whole thing.
    const maxRows = line.ansi ? 0 : (line.maxWrapRows ?? 0);
    const clamped = maxRows > 0 && chunks.length > maxRows;
    if (clamped) {
      chunks.length = maxRows;
    }
    const wrapped: FormattedLine[] = [];
    // Walk the source body to recover each chunk's starting col. wrap()
    // doesn't return offsets, but chunks are sequential portions and
    // indexOf from the previous chunk's end finds each one (even when
    // wrap dropped whitespace at a break — indexOf skips past it).
    //
    // For ansi-flagged lines the indexOf trick breaks: wrap-ansi injects
    // a fresh SGR prefix at the start of each continuation chunk to keep
    // colors alive across the wrap, and that prefix does NOT exist at
    // that byte position in the source. Instead, compute the per-chunk
    // source window by counting visible characters in each chunk and
    // consuming the same number of visible chars from source (skipping
    // zero-width SGR / OSC 8 spans on both sides via matchEscapeAt).
    // Both endpoints go into wrapOrigin so selectionRangeForChunk can
    // intersect against the true source window, not the drifted one.
    let ansiSrcCursor = 0;
    let scanPos = 0;
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i] ?? "";
      // Prepend hanging-indent spaces to continuation chunks. The
      // wrapOrigin math below keys off `chunk` (source-derived), not
      // the visible body, so selection/click mapping is unaffected by
      // the added leading spaces.
      let displayBody =
        i === 0 || hang === 0 ? chunk : " ".repeat(hang) + chunk;
      if (clamped && i === chunks.length - 1) {
        displayBody = truncate(`${displayBody}…`, room, { escapeAware });
      }
      const wrappedLine: FormattedLine = {
        prefix: i === 0 ? line.prefix : " ".repeat(prefixCols),
        body: displayBody,
      };
      if (line.prefixStyle !== undefined) {
        wrappedLine.prefixStyle = line.prefixStyle;
      }
      if (line.bodyStyle !== undefined) {
        wrappedLine.bodyStyle = line.bodyStyle;
      }
      if (line.blockKey !== undefined) {
        wrappedLine.blockKey = line.blockKey;
      }
      if (line.hoverSubKey !== undefined) {
        wrappedLine.hoverSubKey = line.hoverSubKey;
      }
      if (line.fillRow) {
        wrappedLine.fillRow = true;
      }
      if (line.ansi) {
        wrappedLine.ansi = true;
      }
      if (id !== undefined && chunk.length > 0) {
        if (line.ansi) {
          const srcStart = ansiSrcCursor;
          let visible = 0;
          for (let ci = 0; ci < chunk.length; ) {
            const m = matchEscapeAt(chunk, ci);
            if (m) {
              ci += m.text.length;
              if (m.width > 0) {
                visible += 1;
              }
              continue;
            }
            visible += 1;
            ci += 1;
          }
          let toConsume = visible;
          while (toConsume > 0 && ansiSrcCursor < line.body.length) {
            const m = matchEscapeAt(line.body, ansiSrcCursor);
            if (m) {
              ansiSrcCursor += m.text.length;
              if (m.width > 0) {
                toConsume -= 1;
              }
              continue;
            }
            ansiSrcCursor += 1;
            toConsume -= 1;
          }
          let srcEnd = ansiSrcCursor;
          if (i === chunks.length - 1) {
            // Absorb any trailing zero-width escape on the last chunk so
            // selection-end at bodyLen lands on the same boundary
            // getSelectionText's slice ends on.
            while (srcEnd < line.body.length) {
              const m = matchEscapeAt(line.body, srcEnd);
              if (!m) {
                break;
              }
              srcEnd += m.text.length;
            }
            ansiSrcCursor = srcEnd;
          }
          const entry: {
            sourceLineId: number;
            sourceColOffset: number;
            sourceColEnd?: number;
            bodyDisplayShift?: number;
          } = {
            sourceLineId: id,
            sourceColOffset: srcStart,
            sourceColEnd: srcEnd,
          };
          if (i > 0 && hang > 0) {
            entry.bodyDisplayShift = hang;
          }
          this.wrapOrigin.set(wrappedLine, entry);
          if (line.links !== undefined) {
            const spans = this.linkSpansForWindow(
              line.body,
              line.links,
              srcStart,
              srcEnd,
              i === 0 || hang === 0 ? 0 : hang,
            );
            if (spans !== null) {
              wrappedLine.linkSpans = spans;
            }
          }
        } else {
          const found = line.body.indexOf(chunk, scanPos);
          const colOffset = found === -1 ? scanPos : found;
          const entry: {
            sourceLineId: number;
            sourceColOffset: number;
            sourceColEnd?: number;
            bodyDisplayShift?: number;
          } = {
            sourceLineId: id,
            sourceColOffset: colOffset,
          };
          if (i > 0 && hang > 0) {
            entry.bodyDisplayShift = hang;
          }
          this.wrapOrigin.set(wrappedLine, entry);
          if (line.links !== undefined) {
            const spans = this.linkSpansForWindow(
              line.body,
              line.links,
              colOffset,
              colOffset + chunk.length,
              i === 0 || hang === 0 ? 0 : hang,
            );
            if (spans !== null) {
              wrappedLine.linkSpans = spans;
            }
          }
          scanPos = colOffset + chunk.length;
        }
      }
      wrapped.push(wrappedLine);
    }
    if (cacheable) {
      this.wrapCache.set(id!, wrapped);
    }
    return wrapped;
  }

  private writeFormattedLine(
    line: FormattedLine,
    width: number,
    activeMatchCol: number | null = null,
    activeMatchLength: number = 0,
    selectionRange: { start: number; end: number; toEndOfLine: boolean } | null = null,
    hovered: boolean = false,
    // Pad the row out to `width` unconditionally. Set by callers that
    // share their row with another paint region (scrollback and sidebar
    // when the sidebar is visible) and therefore can't rely on
    // eraseLineAfter to clear the previous frame's longer content.
    padToWidth: boolean = false,
    // Hyperlink spans in bodyText coordinates. Each span's text is
    // bracketed in OSC 8 so the terminal paints exactly that run as a
    // link — not the prefix, not the trailing pad, not the whole row.
    //
    // These are applied INSIDE the piece renderer below rather than around
    // it. OSC 8 open/close are zero-width raw writes independent of SGR,
    // so they can be emitted between writeStyled calls; that's what lets
    // link spans overlap the selection band and search matches without
    // another layer of nested branching. Callers pass spans already
    // projected into bodyText coords (see cleanToRawOffset).
    linkSpans: ReadonlyArray<{ start: number; end: number; url: string }> | null = null,
  ): void {
    if (line.prefix) {
      writeStyled(this.term, line.prefix, line.prefixStyle ?? line.bodyStyle, hovered);
    }
    const remaining = Math.max(0, width - cellWidth(line.prefix ?? ""));
    // ANSI lines are already wrapped to the visible-width budget by
    // wrap-ansi, so we don't truncate further — that would re-introduce
    // the char-counting bug the ansi path exists to avoid. Width for
    // fillRow padding is measured with string-width so escape bytes
    // don't shrink the apparent line. For bodyStyles that emit inline
    // inline SGR ("agent", "heading-*"), opt into escape-aware truncate so a
    // `^Cfoo^:` span isn't counted as 5 cols and isn't cut between '^'
    // and the style char.
    const escapeAware = bodyStyleCarriesEscapes(line.bodyStyle);
    const bodyText = line.ansi
      ? line.body
      : truncate(line.body, remaining, { escapeAware });
    // Scrollback search active: split the visible body around case-
    // insensitive matches of the search term so each match renders
    // with the search-highlight style while the rest keeps the base
    // bodyStyle. ANSI bodies skip the split (escape bytes would
    // confuse substring math). Agent / span-bearing bodies do
    // participate — the highlight overrides surrounding spans for
    // the matched chars, which produces sensible output for the
    // common case (matches landing in plain prose, not inside a span
    // spans). When activeMatchCol is set, the occurrence at that
    // exact col renders with the louder "search-highlight-active"
    // style so the user knows which match ^r/^s is pointing at.
    // Selection highlight layers on top of the base style and on top
    // of search-match highlighting. Split bodyText into [before, sel,
    // after]; each piece falls through to the search-highlight writer
    // when search is active, otherwise to plain writeStyled. The sel
    // piece always renders as "selection-highlight" so the inverse
    // band is unmistakable regardless of base style or whether a
    // search match also lands inside the range.
    // Normalize + clamp once: drop empties, sort by start, and clip to the
    // (possibly truncated) bodyText so a span pointing past the visible
    // text can't emit an unterminated opener.
    const spans =
      linkSpans === null || linkSpans.length === 0
        ? null
        : linkSpans
            .map((sp) => ({
              start: Math.max(0, Math.min(bodyText.length, sp.start)),
              end: Math.max(0, Math.min(bodyText.length, sp.end)),
              url: sp.url,
            }))
            .filter((sp) => sp.end > sp.start)
            .sort((a, b) => a.start - b.start);
    // Write `text` (which occupies [baseOffset, baseOffset+len) of
    // bodyText) with `write`, subdividing at link-span boundaries and
    // bracketing the covered runs in OSC 8.
    const withLinks = (
      text: string,
      baseOffset: number,
      write: (chunk: string, chunkBase: number) => void,
    ): void => {
      if (spans === null) {
        write(text, baseOffset);
        return;
      }
      const end = baseOffset + text.length;
      let cursor = baseOffset;
      for (const sp of spans) {
        if (sp.end <= cursor || sp.start >= end) {
          continue;
        }
        const from = Math.max(sp.start, cursor);
        const to = Math.min(sp.end, end);
        if (from > cursor) {
          write(text.slice(cursor - baseOffset, from - baseOffset), cursor);
        }
        process.stdout.write(`\x1b]8;;${sp.url}\x1b\\`);
        write(text.slice(from - baseOffset, to - baseOffset), from);
        process.stdout.write("\x1b]8;;\x1b\\");
        cursor = to;
      }
      if (cursor < end) {
        write(text.slice(cursor - baseOffset), cursor);
      }
    };
    const renderPiece = (text: string, baseOffset: number) => {
      if (text.length === 0) {
        return;
      }
      withLinks(text, baseOffset, (chunk, chunkBase) => {
        if (this.scrollbackHighlight !== null && !line.ansi) {
          const adjustedActive =
            activeMatchCol !== null && activeMatchCol >= chunkBase
              ? activeMatchCol - chunkBase
              : null;
          writeBodyWithHighlight(
            this.term,
            chunk,
            line.bodyStyle,
            this.scrollbackHighlight,
            adjustedActive,
            activeMatchLength,
            hovered,
          );
        } else {
          writeStyled(this.term, chunk, line.bodyStyle, hovered);
        }
      });
    };
    if (selectionRange !== null) {
      const selStart = Math.max(0, Math.min(bodyText.length, selectionRange.start));
      const selEnd = Math.max(selStart, Math.min(bodyText.length, selectionRange.end));
      // Both span-bearing bodies and ansi-flagged bodies
      // (syntax-highlighted code with CSI SGR spans) need strip-and-prime
      // treatment: the selection band must be a uniform inverse-video
      // color (no striping across syntax tokens), and the trailing piece
      // needs its style stack replayed after the band's SGR reset.
      const carriesEscapes =
        bodyStyleCarriesEscapes(line.bodyStyle) || line.ansi === true;
      renderPiece(bodyText.slice(0, selStart), 0);
      if (selEnd > selStart) {
        let selText = bodyText.slice(selStart, selEnd);
        if (carriesEscapes) {
          // Body carries inline SGR spans
          // or CSI SGR spans from cli-highlight. Strip them so the
          // inverse band reads as one uniform color regardless of which
          // span the selection happens to cross — leaving the escapes in
          // would either print the escapes literally or invert
          // each span's own fg color, making the selection look striped.
          selText = stripEscapes(selText);
        }
        // The band renders as one uniform inverse run; subdivide only to
        // emit the link brackets so a selected path stays clickable.
        // Offsets are the pre-strip ones when carriesEscapes, so skip
        // subdivision there rather than mis-slice.
        if (carriesEscapes) {
          writeStyled(this.term, selText, "selection-highlight", hovered);
        } else {
          withLinks(selText, selStart, (chunk) => {
            writeStyled(this.term, chunk, "selection-highlight", hovered);
          });
        }
      }
      let after = bodyText.slice(selEnd);
      let afterBase = selEnd;
      if (carriesEscapes && selEnd > selStart) {
        // The inverse writer ends with a full SGR reset, dropping any
        // SGR span that opened before the
        // selection and closes after it — the trailing piece would
        // render without its original color. Prepend the cumulative
        // SGR tokens from text[0..selEnd] so the same writer
        // call replays the style stack right before printing the
        // visible tail. Tokens are zero-width so this adds no chars.
        const prime = sgrTokensOnly(bodyText.slice(0, selEnd));
        if (prime.length > 0) {
          after = prime + after;
          // The prime is not part of bodyText, so link spans and search
          // columns must be offset back by its length.
          afterBase = selEnd - prime.length;
        }
      }
      renderPiece(after, afterBase);
    } else {
      renderPiece(bodyText, 0);
    }
    if (line.fillRow || hovered || padToWidth) {
      // Measure what the terminal will actually SHOW. Escape sequences
      // (`^+bold^:`, `^Ccode^:`) is zero-width once terminal-kit renders
      // them, so a span-bearing body must be measured stripped — counting
      // the escapes as visible columns understates the pad and leaves the
      // tail of the row un-cleared, which surfaced as leftover glyphs at
      // the end of agent/thought/heading lines. (Harmless before this row
      // had to clear its own tail: eraseLineAfter mopped it up.)
      const visible = line.ansi
        ? stringWidth(bodyText)
        : cellWidth(escapeAware ? stripEscapes(bodyText) : bodyText);
      const pad = remaining - visible;
      if (pad > 0) {
        // When the selection extends past this chunk's body (multi-
        // row selection), paint the padding with the same highlight
        // so the band reads as a continuous rectangle across wraps
        // and lines instead of stopping at the end of each text run.
        // Hovered rows (even without fillRow) also pad here so the
        // hover band extends across the trailing empty columns and
        // blank-body rows — otherwise moving the pointer into a blank
        // line inside a thought (or past end-of-text) reads as "hover
        // was lost" even though the block is still hovered.
        // Pure region padding (padToWidth with no fillRow/hover/selection
        // band) writes unstyled spaces: it exists only to clear the
        // previous frame's glyphs, and inheriting bodyStyle would drag a
        // background color out to the gutter.
        const fillStyle: Style | undefined =
          selectionRange !== null && selectionRange.toEndOfLine
            ? "selection-highlight"
            : line.fillRow || hovered
              ? line.bodyStyle
              : undefined;
        writeStyled(this.term, " ".repeat(pad), fillStyle, hovered);
      }
    }
    // Defensive reset: if the body contained an escape sequence
    // (an SGR span opener) and our char-counting wrap/truncate split it
    // mid-span, the dangling open would otherwise leak bold/color into
    // every subsequent row's eraseLineAfter + writes. Emitting an SGR
    // reset here costs ~4 bytes per row and bounds the damage to the
    // affected row. ANSI-bearing lines always get a reset since
    // highlighter output may end mid-token after wrap-ansi splits it.
    if (line.ansi || line.body.includes("\x1b")) {
      this.term.styleReset();
    }
  }
}

// Compact, deterministic key for a row's rendered FormattedLine. Captures
// every field that affects writeFormattedLine output bytes; identical sigs
// guarantee identical output, so paintRow can skip the re-emit. `zone`
// distinguishes which draw block painted the row so a scrollback row's
// sig can't accidentally match a completion row's.
// True when two FormattedLines are fully equal on every field that
// affects rendering. upsertLines uses this to decide whether it can
// keep the OLD line object (preserving its identity, and therefore any
// selection anchored on it) instead of swapping in the fresh one. We
// deliberately do NOT mutate the retained object: wrapCache and other
// per-id caches embed style / decoration data captured at wrap time,
// so any diff — even a style-only diff — has to force a fresh object
// so downstream caches get keyed off a fresh line id.
function sameRenderedLine(a: FormattedLine, b: FormattedLine): boolean {
  if (
    a.body !== b.body ||
    (a.prefix ?? "") !== (b.prefix ?? "") ||
    (a.bodyStyle ?? "") !== (b.bodyStyle ?? "") ||
    (a.prefixStyle ?? "") !== (b.prefixStyle ?? "") ||
    Boolean(a.ansi) !== Boolean(b.ansi) ||
    Boolean(a.fillRow) !== Boolean(b.fillRow) ||
    Boolean(a.collapsed) !== Boolean(b.collapsed) ||
    (a.blockKey ?? "") !== (b.blockKey ?? "") ||
    (a.hoverSubKey ?? "") !== (b.hoverSubKey ?? "") ||
    // Identity reuse would otherwise keep the OLD line object — and its
    // cached, already-clipped wrap — when only the row cap changed. That
    // is exactly the expand gesture on a clipped tool row: same body,
    // cap lifted, and the row would stay visually truncated.
    (a.maxWrapRows ?? 0) !== (b.maxWrapRows ?? 0) ||
    (a.hangingIndent ?? 0) !== (b.hangingIndent ?? 0)
  ) {
    return false;
  }
  const al = a.links;
  const bl = b.links;
  if ((al === undefined) !== (bl === undefined)) {
    return false;
  }
  if (al && bl) {
    if (al.length !== bl.length) {
      return false;
    }
    for (let i = 0; i < al.length; i++) {
      const x = al[i]!;
      const y = bl[i]!;
      if (x.start !== y.start || x.end !== y.end || x.url !== y.url) {
        return false;
      }
    }
  }
  return true;
}

function formattedLineSig(
  zone: string,
  width: number,
  line: FormattedLine | undefined,
  highlight: string | null = null,
  activeCol: number | null = null,
  selectionRange: { start: number; end: number; toEndOfLine: boolean } | null = null,
): string {
  const active = activeCol === null ? "" : `a${activeCol}`;
  const sel = selectionRange === null
    ? ""
    : `s${selectionRange.start}:${selectionRange.end}${selectionRange.toEndOfLine ? "f" : ""}`;
  if (!line) {
    return `${zone}|${width}|empty|${highlight ?? ""}|${active}|${sel}`;
  }
  return (
    `${zone}|${width}|` +
    `${line.prefix ?? ""}|${line.prefixStyle ?? ""}|` +
    `${line.body}|${line.bodyStyle ?? ""}|` +
    `${line.ansi ? "1" : "0"}|${line.fillRow ? "1" : "0"}|` +
    `${highlight ?? ""}|${active}|${sel}`
  );
}

export interface PromptVisualRow {
  bufferIdx: number;
  startCol: number;
  endCol: number;
}

// Split each logical buffer line into visual rows of at most `room` chars
// each, so very long pasted/typed input soft-wraps in the prompt area
// instead of running off-screen. Breaks prefer the last whitespace in
// the window so wraps land on word boundaries; an unbroken run wider
// than `room` falls back to a hard wrap. The trailing whitespace stays
// on the upstream row, keeping [startCol, endCol) a contiguous partition
// of the line — the cursor-positioning logic in computePromptLayout
// depends on that invariant.
export function computePromptVisualRows(buffer: string[], room: number): PromptVisualRow[] {
  const rows: PromptVisualRow[] = [];
  for (let i = 0; i < buffer.length; i++) {
    const line = buffer[i] ?? "";
    if (line.length === 0) {
      rows.push({ bufferIdx: i, startCol: 0, endCol: 0 });
      continue;
    }
    const graphemes = segmentGraphemes(line);
    let gi = 0;
    while (gi < graphemes.length) {
      const startGi = gi;
      let width = 0;
      let lastSpaceGi = -1;
      while (gi < graphemes.length) {
        const g = graphemes[gi]!;
        if (width + g.width > room && gi > startGi) {
          break;
        }
        width += g.width;
        gi++;
        if (g.segment === " " || g.segment === "\t") {
          lastSpaceGi = gi;
        }
      }
      let endGi = gi;
      if (gi < graphemes.length && lastSpaceGi > startGi) {
        endGi = lastSpaceGi;
      }
      const startCol = graphemes[startGi]!.offset;
      const endCol = endGi < graphemes.length ? graphemes[endGi]!.offset : line.length;
      rows.push({ bufferIdx: i, startCol, endCol });
      gi = endGi;
    }
  }
  if (rows.length === 0) {
    rows.push({ bufferIdx: 0, startCol: 0, endCol: 0 });
  }
  return rows;
}

export interface PromptLayout {
  // Visual row index (into the unwindowed visualRows array) the cursor
  // sits on, and its column within that row.
  cursorVisualRow: number;
  cursorVisualCol: number;
  // First visual row to actually draw; allows scrolling the prompt
  // window when the buffer exceeds MAX_PROMPT_ROWS so the cursor stays
  // visible.
  windowStart: number;
  // Number of visual rows we'll render this frame.
  rendered: number;
}

export function computePromptLayout(
  visualRows: PromptVisualRow[],
  state: { buffer: string[]; row: number; col: number },
  maxRows: number,
): PromptLayout {
  let cursorVisualRow = 0;
  let cursorVisualCol = 0;
  // Find the visual row containing (state.row, state.col). If the cursor
  // sits exactly at the boundary between two soft-wrapped rows (col equals
  // an interior row's endCol) prefer the next row — that matches what the
  // user expects after typing the wrapping character.
  let lastMatchIdx = -1;
  for (let i = 0; i < visualRows.length; i++) {
    const vr = visualRows[i];
    if (!vr || vr.bufferIdx !== state.row) {
      continue;
    }
    lastMatchIdx = i;
    if (state.col >= vr.startCol && state.col < vr.endCol) {
      cursorVisualRow = i;
      cursorVisualCol = displayWidth(
        (state.buffer[state.row] ?? "").slice(vr.startCol, state.col),
      );
      lastMatchIdx = -1;
      break;
    }
  }
  if (lastMatchIdx !== -1) {
    const vr = visualRows[lastMatchIdx];
    if (vr) {
      cursorVisualRow = lastMatchIdx;
      cursorVisualCol = displayWidth(
        (state.buffer[state.row] ?? "").slice(vr.startCol, state.col),
      );
    }
  }
  const rendered = Math.min(maxRows, Math.max(1, visualRows.length));
  let windowStart = 0;
  if (visualRows.length > rendered) {
    // Keep the cursor row inside the visible window. Anchor the window to
    // the cursor's row when possible, then clamp so we don't scroll past
    // either end of the buffer.
    windowStart = Math.max(
      0,
      Math.min(visualRows.length - rendered, cursorVisualRow - (rendered - 1)),
    );
    if (cursorVisualRow < windowStart) {
      windowStart = cursorVisualRow;
    }
    if (cursorVisualRow >= windowStart + rendered) {
      windowStart = cursorVisualRow - rendered + 1;
    }
  }
  return { cursorVisualRow, cursorVisualCol, windowStart, rendered };
}

// Locate case-insensitive occurrences of `lowered` in `text`, skipping escape
// sequences, and return them as spans of RAW offsets into `text`.
//
// Searching the raw body directly finds matches inside the escapes themselves:
// once inline spans became real SGR, a search for "m" hit the "m" that
// terminates every sequence, and "1" / ";" / "[" were poisoned the same way.
// So the scan runs over the clean view and each hit is projected back.
//
// Both ends are projected, rather than the end being computed as
// start + length, because a span boundary can fall inside a match ("fo" +
// reset + "o" rendering as "foo") which makes the raw match longer than the
// term. The projection targets the visible characters themselves, so a span
// opener immediately before a match and a closer immediately after it stay
// outside the highlighted slice — unlike cleanToRawOffsets, which maps to the
// leading edge on purpose so a link's range swallows its opener.
function findMatchSpans(
  text: string,
  lowered: string,
): Array<{ start: number; end: number }> {
  if (lowered.length === 0) {
    return [];
  }
  if (!text.includes("\x1b")) {
    const spans: Array<{ start: number; end: number }> = [];
    const hay = text.toLowerCase();
    let pos = 0;
    while (pos < hay.length) {
      const found = hay.indexOf(lowered, pos);
      if (found === -1) {
        break;
      }
      spans.push({ start: found, end: found + lowered.length });
      pos = found + lowered.length;
    }
    return spans;
  }
  // rawAt[k] is where clean character k starts in the raw text; rawAfter[k] is
  // where it ends.
  let clean = "";
  const rawAt: number[] = [];
  const rawAfter: number[] = [];
  let i = 0;
  while (i < text.length) {
    const m = matchEscapeAt(text, i);
    if (m !== null && m.width === 0) {
      i += m.text.length;
      continue;
    }
    clean += text[i];
    rawAt.push(i);
    rawAfter.push(i + 1);
    i += 1;
  }
  const spans: Array<{ start: number; end: number }> = [];
  const hay = clean.toLowerCase();
  let pos = 0;
  while (pos < hay.length) {
    const found = hay.indexOf(lowered, pos);
    if (found === -1) {
      break;
    }
    const last = found + lowered.length - 1;
    spans.push({ start: rawAt[found]!, end: rawAfter[last]! });
    pos = found + lowered.length;
  }
  return spans;
}

// Splits `text` around case-insensitive occurrences of `term` and emits
// each piece via writeStyled — base `style` for surrounding text,
// "search-highlight" for matches. When activeCol is non-null, the
// occurrence that starts at that exact col renders with the louder
// "search-highlight-active" style instead, so the user can spot which
// match the ^r/^s cursor is currently pointing at. When `term` is empty
// or absent the function degrades to a single writeStyled call. Matches
// do not overlap (we advance past each match's full length).
export function writeBodyWithHighlight(
  termObj: Terminal,
  text: string,
  style: Style | undefined,
  term: string,
  activeCol: number | null = null,
  _activeLength: number = 0,
  hovered: boolean = false,
): void {
  if (text.length === 0) {
    return;
  }
  if (term.length === 0) {
    writeStyled(termObj, text, style, hovered);
    return;
  }
  let i = 0;
  for (const span of findMatchSpans(text, term)) {
    if (span.start < i) {
      continue;
    }
    if (span.start > i) {
      writeStyled(termObj, text.slice(i, span.start), style, hovered);
    }
    const isActive = activeCol !== null && span.start === activeCol;
    // Strip escapes inside the match so the highlight band is one uniform
    // colour. A span boundary can fall mid-match, and an interior reset would
    // punch a hole in the band — the same reason the selection band strips.
    writeStyled(
      termObj,
      stripEscapes(text.slice(span.start, span.end)),
      isActive ? "search-highlight-active" : "search-highlight",
      hovered,
    );
    i = span.end;
  }
  if (i < text.length) {
    writeStyled(termObj, text.slice(i), style, hovered);
  }
}

// Body styles whose text carries inline SGR spans. Wrap/truncate must treat
// the escape sequences as zero-width, or `ESC[96mfoo ESC[0m` (14 JS chars,
// 3 columns) inflates the budget and a long span near the right edge wraps
// too early.
//
// Delegates to the theme table so this and writeStyled's trailing-reset
// decision can never disagree.
function bodyStyleCarriesEscapes(style: Style | undefined): boolean {
  return styleCarriesInlineSgr(style);
}

// Exported, with writeBodyWithHighlight, for the characterization tests in
// theme/ that pin the exact bytes emitted for every Style. Not part of this
// module's real surface.
export function writeStyled(
  term: Terminal,
  text: string,
  style: Style | undefined,
  hovered: boolean = false,
): void {
  if (text.length === 0) {
    return;
  }
  // Asks terminal-kit what it can do, and the environment whether colour is
  // wanted at all — NO_COLOR resolves every token to nothing.
  const depth = depthForTerminal(term);
  const render =
    (hovered ? resolveHovered(style, depth) : undefined) ??
    resolveStyle(style, depth);
  let body = render.transform ? render.transform(text) : text;
  if (depth === "none") {
    // NO_COLOR. Tokens already resolve to nothing, but a body can carry SGR of
    // its own: cli-highlight's syntax colours on a fenced code line, and the
    // inline spans format.ts bakes in at parse time. format.ts cannot make this
    // call — it runs before a terminal is in scope and feeds three different
    // sinks — so the write path strips it.
    //
    // SGR only. OSC 8 hyperlinks survive: they are not colour, and a link is
    // still useful without one.
    body = body.replace(SGR_GLOBAL, "");
  }

  // Everything goes through .noFormat: inline spans arrive as real SGR from
  // format.ts, so nothing needs terminal-kit's markup interpreter, and a
  // caret the user typed or a tool emitted stays a literal caret instead of
  // being eaten as a style command.
  const raw = (s: string): void => {
    if (s.length > 0) {
      (term as unknown as { noFormat: (t: string) => void }).noFormat(s);
    }
  };
  raw(render.open);
  term.noFormat(body);
  // terminal-kit used to append a reset to any string it found a style
  // command in, and that reset was load-bearing: a plan entry's span closer
  // re-asserts dim, and something has to switch it back off at end of row.
  // It fired per write, so a truncated body and each piece of a split
  // selection got their own — hence replicating it here rather than baking
  // it into the line in format.ts.
  if (render.inlineSgr && SGR_PATTERN.test(body)) {
    raw(SGR_RESET);
  }
  raw(render.close);
}

// ANSI-aware wrap. Delegates to wrap-ansi which counts visible width
// (ignoring SGR escape sequences) when splitting, so syntax-highlighted
// code blocks don't get truncated early or split mid-escape. `hard: true`
// hard-breaks lines that exceed `width` even when no break-friendly
// character is available (long unspaced tokens — typical for code).
function wrapAnsiBody(text: string, width: number): string[] {
  if (width <= 0) {
    return [text];
  }
  if (text.length === 0) {
    return [""];
  }
  return wrapAnsi(text, width, { hard: true, trim: false }).split("\n");
}

// Wide-character detection. ASCII printable + space; anything else may have
// visible width != string length (CJK 2-col, emoji ZWJ sequences, fullwidth
// punctuation, combining marks). When false, char-count math is exact and
// the fast path is safe; when true we fall back to grapheme + string-width.
const NON_ASCII = /[^\x20-\x7e]/;
const SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// East-Asian "Ambiguous" width handling. string-width's default counts
// ambiguous glyphs (em-dash —, smart quotes “ ”, ellipsis …, middle-dot ·)
// as 1 col, which matches most modern terminals. Terminals configured for
// CJK locales (or `setw -g utf8 on`-style setups) render them as 2 cols; on
// those, the default under-counts and wrapped lines bleed past the right
// margin. setAmbiguousWide(true) makes the whole wrap/truncate budget treat
// ambiguous glyphs as 2 cols so the layout matches what the terminal draws.
let ambiguousWide = false;
export function setAmbiguousWide(wide: boolean): void {
  ambiguousWide = wide;
}

// Resolve the user's ambiguousWidth config to a concrete boolean.
//
// "auto" prefers `probed` — what probeAmbiguousWidth() measured out of the
// terminal with a cursor position report, which is the only source that knows
// how this terminal is actually configured. Explicit "narrow"/"wide" still
// outrank it: the user gets the last word over the measurement.
//
// The env sniff is the fallback for terminals that do not answer CPR, and is
// deliberately locale-only. It used to also treat TERM_PROGRAM=Apple_Terminal
// as wide, which was wrong for the default Terminal.app profile ("East Asian
// ambiguous characters are wide" ships off) and truncated every box-drawing
// rule at half width. Emulator identity cannot see profile configuration, so
// guessing from it was never sound; the probe replaces it.
//
// Pure function — takes env as input so it's trivially testable.
export function resolveAmbiguousWide(
  mode: "auto" | "narrow" | "wide",
  env: NodeJS.ProcessEnv,
  probed?: boolean,
): boolean {
  if (mode === "wide")
    return true;
  if (mode === "narrow")
    return false;
  if (probed !== undefined)
    return probed;
  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG || "";
  if (/^(ja|ko|zh)(_|\.|@|$)/i.test(locale))
    return true;
  return false;
}
// Single source of truth for visible-column measurement across the wrap and
// truncate paths. Honors the ambiguous-width mode above.
function cellWidth(text: string): number {
  return stringWidth(text, { ambiguousIsNarrow: !ambiguousWide });
}

// Escape-sequence recognizer. Bodies carry two kinds of zero-width escape:
// SGR spans emitted by applyInlineMarkup() in format.ts (and by
// cli-highlight for fenced code), and OSC 8 hyperlink framing added at
// paint time. Both occupy 0 visible columns, so every width, wrap, offset
// and strip routine has to agree on where they start and end.
interface EscapeMatch {
  text: string;
  width: number;
}

// Match an OSC 8 hyperlink sequence starting at `i`: ESC ] 8 ; params ;
// URI (ST | BEL), where ST is ESC '\'. Returns the matched substring, or
// null when `i` isn't the start of a (terminated) OSC 8 sequence. These
// are zero visible columns — the link text lives between the opening and
// closing halves — so matchEscapeAt reports them alongside SGR spans and
// the width / wrap / offset / strip machinery treats them uniformly.
function matchOsc8At(text: string, i: number): string | null {
  if (!text.startsWith("\x1b]8;", i)) {
    return null;
  }
  for (let j = i + 4; j < text.length; j++) {
    if (text[j] === "\x07") {
      return text.slice(i, j + 1);
    }
    if (text[j] === "\x1b" && text[j + 1] === "\\") {
      return text.slice(i, j + 2);
    }
  }
  return null;
}

// Match a CSI escape (ESC [ params intermediates final) starting at `i`.
// Covers SGR (…m) plus any other CSI form; all are zero visible columns
// once emitted. Returning them as zero-width segments lets the offset /
// wrap / strip machinery slice syntax-highlighted code lines the same way
// it slices any other escape-bearing line — click-drag selection lands on
// visible-character boundaries instead of getting rounded up to the whole
// row.
function matchCsiAt(text: string, i: number): string | null {
  if (!text.startsWith("\x1b[", i)) {
    return null;
  }
  let j = i + 2;
  while (j < text.length) {
    const c = text.charCodeAt(j);
    if (c < 0x30 || c > 0x3f) break;
    j += 1;
  }
  while (j < text.length) {
    const c = text.charCodeAt(j);
    if (c < 0x20 || c > 0x2f) break;
    j += 1;
  }
  if (j >= text.length) return null;
  const final = text.charCodeAt(j);
  if (final < 0x40 || final > 0x7e) return null;
  return text.slice(i, j + 1);
}

export function matchEscapeAt(text: string, i: number): EscapeMatch | null {
  if (text.charCodeAt(i) === 0x1b /* ESC */) {
    const osc8 = matchOsc8At(text, i);
    if (osc8 !== null) return { text: osc8, width: 0 };
    const csi = matchCsiAt(text, i);
    if (csi !== null) return { text: csi, width: 0 };
    return null;
  }
  // A caret is ordinary text. It used to introduce a terminal-kit style
  // command, which meant "^C" measured zero-width and "^^" collapsed to one
  // column; inline spans are real SGR now, so treating carets as markup
  // would mis-measure any prose that mentions one (an agent writing
  // "press ^C to quit" is common) and strip it out of copied text.
  return null;
}

// Like stripEscapes but also returns a raw→clean offset map so callers
// that started with an index into the raw (escape-bearing) text can
// project it onto the cleaned view. rawToClean[i] is the index in the
// clean string of the visible char at raw position i (or, for raw
// positions inside a zero-width escape span, the clean index where the
// next visible char will appear). Length is text.length + 1 so the
// past-the-end raw index also maps cleanly.
export function stripEscapesWithMap(text: string): {
  clean: string;
  rawToClean: number[];
} {
  const rawToClean = new Array<number>(text.length + 1).fill(0);
  let clean = "";
  let i = 0;
  while (i < text.length) {
    rawToClean[i] = clean.length;
    const m = matchEscapeAt(text, i);
    if (m) {
      if (m.width > 0) {
        clean += "^";
      }
      // Every raw byte inside the escape span maps to the same clean
      // index — its trailing edge (where the next visible char lands).
      for (let k = 1; k < m.text.length; k++) {
        rawToClean[i + k] = clean.length;
      }
      i += m.text.length;
      continue;
    }
    clean += text[i];
    i += 1;
  }
  rawToClean[text.length] = clean.length;
  return { clean, rawToClean };
}

// Inverse of stripEscapesWithMap's rawToClean: cleanToRaw[cleanOffset] is
// the raw index where that clean offset begins. FormattedLine.links carries
// clean-body offsets (so it survives the zero-width escapes a styled
// body wears), but the paint layer slices the RAW body, so link spans have
// to be projected before they can be used.
//
// Maps the leading edge: for a run of raw bytes collapsing to one clean
// index (an escape span), the earliest raw index wins, so an opener sitting
// immediately before a link's first visible char lands inside the span
// rather than outside it. That's the behavior we want — the style token
// belongs to the text it styles.
export function cleanToRawOffsets(rawBody: string): number[] {
  const { clean, rawToClean } = stripEscapesWithMap(rawBody);
  const cleanToRaw = new Array<number>(clean.length + 1).fill(rawBody.length);
  for (let raw = rawBody.length; raw >= 0; raw--) {
    const c = rawToClean[raw];
    if (c !== undefined) {
      cleanToRaw[c] = raw;
    }
  }
  return cleanToRaw;
}

// Count visible characters in text[from..to), treating CSI SGR / OSC 8 /
// escape spans as zero-width (per matchEscapeAt). Used to
// translate between source-body code-unit offsets and wrap-chunk-body
// code-unit offsets for ansi-flagged (syntax-highlighted) lines whose
// continuation chunks carry injected SGR prefixes that don't line up
// with source positions.
export function countVisibleChars(
  text: string,
  from: number,
  to: number,
): number {
  let n = 0;
  let i = from;
  while (i < to) {
    const m = matchEscapeAt(text, i);
    if (m) {
      i += m.text.length;
      if (m.width > 0) {
        n += 1;
      }
      continue;
    }
    n += 1;
    i += 1;
  }
  return n;
}

// Advance from `from` in `text` past `n` visible characters, skipping
// zero-width escape spans; return the resulting code-unit offset. Used
// with countVisibleChars to translate visible-char counts into chunk-
// body code-unit offsets.
export function skipVisibleChars(
  text: string,
  from: number,
  n: number,
): number {
  let i = from;
  while (n > 0 && i < text.length) {
    const m = matchEscapeAt(text, i);
    if (m) {
      i += m.text.length;
      if (m.width > 0) {
        n -= 1;
      }
      continue;
    }
    i += 1;
    n -= 1;
  }
  return i;
}

export function stripEscapes(text: string): string {
  if (!text.includes("\x1b")) return text;
  let out = "";
  let i = 0;
  while (i < text.length) {
    const m = matchEscapeAt(text, i);
    if (m) {
      if (m.width > 0)
        out += "^";
      i += m.text.length;
      continue;
    }
    out += text[i];
    i += 1;
  }
  return out;
}

// Extract only the zero-width SGR tokens from `text`, preserving
// order. Used to "prime" terminal-kit's style state after a selection band
// stripped the visible text: re-emitting the tokens alone re-applies the
// toggle/color spans that were active at
// the splice point so the trailing piece keeps its original styling.
// OSC 8 is excluded: hyperlink framing is not styling and must not be
// reopened here.
//
// OSC 8 hyperlink spans (also zero-width per matchEscapeAt) are
// deliberately NOT replayed: they're a link WRAPPER, not a persistent SGR
// style. Re-emitting a bare OSC 8 opener would start an unwanted hyperlink
// on the trailing text and leak its escape bytes into the row.
function sgrTokensOnly(text: string): string {
  if (!text.includes("\x1b")) {
    return "";
  }
  let out = "";
  let i = 0;
  while (i < text.length) {
    const m = matchEscapeAt(text, i);
    if (m) {
      if (m.width === 0) {
        const head = m.text.charCodeAt(0);
        if (head === 0x5e /* ^ */) {
          out += m.text;
        } else if (head === 0x1b && m.text.charCodeAt(1) === 0x5b /* [ */) {
          // CSI SGR span — a persistent style that must be replayed so
          // the trailing piece keeps its color after the selection band's
          // reset. OSC 8 (ESC ]) is deliberately excluded (link wrapper,
          // not a style).
          out += m.text;
        }
      }
      i += m.text.length;
      continue;
    }
    i += 1;
  }
  return out;
}

function hasEscapes(text: string): boolean {
  if (!text.includes("\x1b")) {
    return false;
  }
  for (let i = 0; i < text.length; i++) {
    if (matchEscapeAt(text, i)) {
      return true;
    }
  }
  return false;
}

interface WidthSegment {
  text: string;
  width: number;
}

// Index of the next byte that could START an escape span (an
// ESC that may open an OSC 8 sequence), at or after `from`. -1 when none
// remain. Lets the grapheme walk in segmentForWidth stop at either kind of
// boundary without a separate scan per marker.
function nextEscapeBoundary(text: string, from: number): number {
  return text.indexOf("\x1b", from);
}

// Walk `text` yielding either an escape span (emitted as one indivisible
// segment of width 0 or 1) or a single grapheme cluster (width measured
// via string-width). Used by the escape-aware wrap/truncate paths so a
// `^Cfoo^:` span is never split across rows and is excluded from the
// visible-column budget.
export function* segmentForWidth(text: string): IterableIterator<WidthSegment> {
  let i = 0;
  while (i < text.length) {
    const m = matchEscapeAt(text, i);
    if (m) {
      yield { text: m.text, width: m.width };
      i += m.text.length;
      continue;
    }
    // Walk graphemes only up to the next escape boundary so the
    // segmenter doesn't fuse a stray '^' (or an OSC 8 escape) with
    // adjacent text. Probe for the nearest of '^' or ESC.
    let runEnd = text.length;
    let probe = nextEscapeBoundary(text, i);
    while (probe !== -1 && probe < text.length) {
      if (matchEscapeAt(text, probe)) {
        runEnd = probe;
        break;
      }
      probe = nextEscapeBoundary(text, probe + 1);
    }
    if (runEnd === i) {
      // Not the start of a complete escape; render as 1 visible col.
      yield { text: "^", width: 1 };
      i += 1;
      continue;
    }
    for (const { segment } of SEGMENTER.segment(text.slice(i, runEnd))) {
      yield { text: segment, width: cellWidth(segment) };
    }
    i = runEnd;
  }
}

export interface WrapOptions {
  // When true, treat escape sequences (inline SGR spans, OSC 8 framing) as
  // zero-width when budgeting width, and never split one across a boundary.
  // Needed by the bodyStyles that carry inline spans — see
  // bodyStyleCarriesEscapes. Default false keeps the plain char-count
  // behaviour for the cwd/title/spec call sites, whose text never contains
  // an escape.
  escapeAware?: boolean;
}

export function wrap(
  text: string,
  width: number,
  opts: WrapOptions = {},
): string[] {
  if (width <= 0) {
    return [text];
  }
  if (text.length === 0) {
    return [""];
  }
  const escapeAware = opts.escapeAware === true && hasEscapes(text);
  if (!escapeAware && !NON_ASCII.test(text)) {
    return wrapAscii(text, width);
  }
  return wrapVisible(text, width, escapeAware);
}

function wrapAscii(text: string, width: number): string[] {
  const out: string[] = [];
  let remaining = text;
  while (remaining.length > width) {
    // Prefer breaking at the last whitespace within the window so words
    // stay intact. Falls back to a hard break when no whitespace fits —
    // e.g. a long URL or path with no spaces.
    const window = remaining.slice(0, width + 1);
    let breakAt = -1;
    for (let i = Math.min(width, window.length - 1); i >= 0; i--) {
      if (window[i] === " ") {
        breakAt = i;
        break;
      }
    }
    if (breakAt <= 0) {
      out.push(remaining.slice(0, width));
      remaining = remaining.slice(width);
    } else {
      out.push(remaining.slice(0, breakAt));
      // Drop the breaking space so continuation lines start with text,
      // not a leading space.
      remaining = remaining.slice(breakAt + 1);
    }
  }
  out.push(remaining);
  return out;
}

// Visible-width-aware wrap. Walks graphemes (and optionally escape
// spans) budgeting by string-width so a CJK char counts as 2 cols, a
// regional-indicator flag as 2, and a `^Cfoo^:` span as just the visible
// "foo" (3 cols). Without this, a body of 80 CJK chars (160 visible
// cols) would render past the right margin and paintRow's sig-based
// skip would never erase that bleed; with escapes, the same effect
// happens around inline code/bold spans in agent bullets.
function wrapVisible(
  text: string,
  width: number,
  escapeAware: boolean,
): string[] {
  const out: string[] = [];
  const segments: WidthSegment[] = escapeAware
    ? [...segmentForWidth(text)]
    : graphemeSegments(text);
  let i = 0;
  while (i < segments.length) {
    let chunk = "";
    let chunkW = 0;
    let lastSpaceI = -1;
    let chunkAtLastSpace = "";
    while (i < segments.length) {
      const s = segments[i]!;
      if (chunkW + s.width > width) {
        // Mirror wrapAscii's window+1 behavior: a space that *would*
        // push us one col over is still a valid break point. Without
        // this, a chunk that ends exactly on the budget would carry
        // its trailing space into the next chunk as a leading space.
        if (s.text === " " && s.width === 1) {
          lastSpaceI = i;
          chunkAtLastSpace = chunk;
        }
        break;
      }
      if (s.text === " " && s.width === 1) {
        lastSpaceI = i;
        chunkAtLastSpace = chunk;
      }
      chunk += s.text;
      chunkW += s.width;
      i += 1;
    }
    if (i >= segments.length) {
      out.push(chunk);
      break;
    }
    if (lastSpaceI >= 0) {
      out.push(chunkAtLastSpace);
      i = lastSpaceI + 1;
    } else if (chunk.length === 0) {
      // Single grapheme wider than width — emit it anyway so we make
      // forward progress. The terminal will clip it (with DECAWM off)
      // or wrap it (without), but either way the next iteration moves on.
      out.push(segments[i]!.text);
      i += 1;
    } else {
      out.push(chunk);
    }
  }
  return out;
}

function graphemeSegments(text: string): WidthSegment[] {
  const out: WidthSegment[] = [];
  for (const { segment } of SEGMENTER.segment(text)) {
    out.push({ text: segment, width: cellWidth(segment) });
  }
  return out;
}

export interface TruncateOptions {
  // See WrapOptions.escapeAware -- same semantics for truncate.
  escapeAware?: boolean;
}

export function truncate(
  text: string,
  max: number,
  opts: TruncateOptions = {},
): string {
  if (max <= 0) {
    return "";
  }
  const escapeAware = opts.escapeAware === true && hasEscapes(text);
  if (!escapeAware && text.length <= max && !NON_ASCII.test(text)) {
    return text;
  }
  if (!escapeAware) {
    const visible = cellWidth(text);
    if (visible <= max) {
      return text;
    }
    if (max <= 1) {
      return takeByWidth(text, max);
    }
    return takeByWidth(text, max - 1) + "…";
  }
  // Markup-aware path: segmentForWidth yields ^X spans with width 0 (or
  // 1 for ^^) so they don't consume budget, and stays indivisible so a
  // truncate can't cut between '^' and the style char.
  const segments = [...segmentForWidth(text)];
  let visible = 0;
  for (const s of segments) {
    visible += s.width;
  }
  if (visible <= max) {
    return text;
  }
  if (max <= 1) {
    return takeFromSegments(segments, max);
  }
  return takeFromSegments(segments, max - 1) + "…";
}

function takeByWidth(text: string, budget: number): string {
  if (budget <= 0) {
    return "";
  }
  let out = "";
  let used = 0;
  for (const { segment } of SEGMENTER.segment(text)) {
    const w = cellWidth(segment);
    if (used + w > budget) {
      break;
    }
    out += segment;
    used += w;
  }
  return out;
}

function takeFromSegments(segments: WidthSegment[], budget: number): string {
  if (budget <= 0) {
    return "";
  }
  let out = "";
  let used = 0;
  for (const s of segments) {
    if (used + s.width > budget) {
      break;
    }
    out += s.text;
    used += s.width;
  }
  return out;
}

// First row of the visible window, centring the cursor once the list is
// longer than the window. Edge-scrolling (only moving the window when the
// cursor hits a boundary) reads worse on a long chooser: you lose the sense
// of where you are in the list.
export function formWindowStart(
  rowCount: number,
  selectedIndex: number,
  visible: number,
): number {
  if (rowCount <= visible || visible <= 0) {
    return 0;
  }
  const half = Math.floor((visible - 1) / 2);
  return Math.max(
    0,
    Math.min(selectedIndex - half, rowCount - visible),
  );
}

// Keep an already-established window where it is, moving it only far enough
// that the selected row stays visible.
//
// The window is sticky rather than re-centred per paint because the pointer
// selects the row it hovers: re-centring would slide the list out from under
// the pointer, which then hovers a different row. Scrolling belongs to the
// gestures that ask for it (↑/↓ off the edge, the wheel), and a hovered row
// is by definition already visible, so this is a no-op for hover.
export function clampFormWindow(
  top: number,
  rowCount: number,
  selectedIndex: number,
  visible: number,
): number {
  if (rowCount <= visible || visible <= 0) {
    return 0;
  }
  const maxTop = rowCount - visible;
  let next = Math.max(0, Math.min(top, maxTop));
  if (selectedIndex < next) {
    next = selectedIndex;
  } else if (selectedIndex > next + visible - 1) {
    next = selectedIndex - visible + 1;
  }
  return Math.max(0, Math.min(next, maxTop));
}

export interface FormRowLayout {
  kind: FormRowSpec["kind"];
  index: number;
  selected: boolean;
  // select / choice: the whole painted body. Empty for text rows.
  body: string;
  // text: painted in the row style, then `field` in the content style.
  prefix: string;
  field: string;
  // Index into the row's full text where `field` begins. Text rows only;
  // non-zero once a long value has scrolled the field.
  fieldStart: number;
  // 1-based terminal column the caret sits on. Text rows only.
  caretCol: number;
  sig: string;
}

// Fallback hint for callers that don't supply one: the ^O wording this
// widget was originally built for.
const DEFAULT_FORM_HINTS: readonly FormHintSpec[] = [
  { label: "↑/↓ choose" },
  { label: "Enter this session", action: "commit" },
  { label: "s save default", action: "save" },
  { label: "Esc close", action: "close" },
];

// Join the hint segments for painting and report where the clickable ones
// landed. Columns are 1-based and account for the row's leading space, so
// they can be compared against a mouse cell directly. Segments that would
// spill past the row are dropped rather than half-painted: a click target
// the user can only see part of is worse than one that isn't offered.
export function layoutFormHints(
  hints: readonly FormHintSpec[],
  width: number,
): {
  text: string;
  spans: Array<{ start: number; end: number; action: FormHintAction }>;
} {
  const usable = Math.max(0, width - 1);
  const spans: Array<{ start: number; end: number; action: FormHintAction }> = [];
  const SEP = " · ";
  let text = "";
  for (const hint of hints) {
    const piece = text.length === 0 ? hint.label : `${SEP}${hint.label}`;
    // 1 for the leading space the row is painted with.
    if (1 + cellWidth(text) + cellWidth(piece) > usable) {
      break;
    }
    const start = 1 + cellWidth(text) + cellWidth(piece) - cellWidth(hint.label) + 1;
    text += piece;
    if (hint.action !== undefined) {
      spans.push({
        start,
        end: start + cellWidth(hint.label) - 1,
        action: hint.action,
      });
    }
  }
  return { text, spans };
}

// Lay out the visible slice of a form's rows. Widths are measured in cells
// throughout, so a CJK label doesn't drag the value column out of true. The
// last column is left unwritten: painting it wraps the row on terminals
// with DECAWM on.
export function layoutFormRows(
  spec: FormPromptSpec,
  width: number,
  start: number,
  visible: number,
): FormRowLayout[] {
  const usable = Math.max(0, width - 1);
  // Numbering only earns its keep when there's more than one row to jump
  // between; a lone text field reads better as just "title: …".
  const numbered = spec.rows.length > 1;
  const numWidth = numbered
    ? Math.max(...spec.rows.map((_, i) => `${i + 1}. `.length))
    : 0;
  // Align every value column against the widest label in the WHOLE list,
  // not just the visible window, so the columns hold still while scrolling.
  const labelWidth = Math.max(
    0,
    ...spec.rows.map((r) => cellWidth(r.kind === "text" ? `${r.label} ` : r.label)),
  );
  const out: FormRowLayout[] = [];
  for (let i = start; i < Math.min(spec.rows.length, start + visible); i++) {
    const r = spec.rows[i];
    if (!r) {
      continue;
    }
    const selected = i === spec.selectedIndex;
    const cursorMark = selected ? "›" : " ";
    const num = numbered ? `${i + 1}. `.padStart(numWidth) : "";
    if (r.kind === "text") {
      const prefix = truncate(` ${cursorMark} ${num}${r.label} `, usable);
      const { field, caretOffset, fieldStart } = windowTextField(
        r.text,
        r.cursor,
        usable - cellWidth(prefix),
      );
      out.push({
        kind: "text",
        index: i,
        selected,
        body: "",
        prefix,
        field,
        fieldStart,
        caretCol: 1 + cellWidth(prefix) + caretOffset,
        sig: `form|r|${width}|${i}|${selected ? 1 : 0}|text|${prefix}|${field}`,
      });
      continue;
    }
    const prefix = ` ${cursorMark} ${num}`;
    // The dot marks the row holding the live value, which is independent of
    // where the cursor happens to be resting. Non-current rows still pay for
    // the column so the labels line up.
    const dot = r.kind === "choice" ? (r.current === true ? "• " : "  ") : "";
    const trailing = r.kind === "select" ? r.value : (r.note ?? "");
    // Pad the label only when something follows it; otherwise the row would
    // carry a tail of spaces that shows up in every paint signature.
    const content =
      trailing.length > 0
        ? `${dot}${padToWidth(r.label, labelWidth)}  ${trailing}`
        : `${dot}${r.label}`;
    const body = `${prefix}${truncate(content, usable - cellWidth(prefix))}`;
    out.push({
      kind: r.kind,
      index: i,
      selected,
      body,
      prefix: "",
      field: "",
      fieldStart: 0,
      caretCol: 1,
      sig: `form|r|${width}|${i}|${selected ? 1 : 0}|${r.kind}|${body}`,
    });
  }
  return out;
}

function padToWidth(s: string, width: number): string {
  const pad = width - cellWidth(s);
  return pad > 0 ? s + " ".repeat(pad) : s;
}

// Slide a one-line field so the caret is always visible in `room` columns.
// The caret's own cell is reserved, so a caret past the last character has
// somewhere to sit; once the text outgrows the field the caret rides the
// right edge and the view scrolls under it.
export function windowTextField(
  text: string,
  cursor: number,
  room: number,
): { field: string; caretOffset: number; fieldStart: number } {
  if (room <= 0) {
    return { field: "", caretOffset: 0, fieldStart: 0 };
  }
  const cur = Math.max(0, Math.min(cursor, text.length));
  if (cellWidth(text) + 1 <= room) {
    return {
      field: text,
      caretOffset: cellWidth(text.slice(0, cur)),
      fieldStart: 0,
    };
  }
  let start = cur;
  let used = 1;
  while (start > 0) {
    const prev = prevGraphemeOffset(text, start);
    const chWidth = cellWidth(text.slice(prev, start));
    if (used + chWidth > room) {
      break;
    }
    used += chWidth;
    start = prev;
  }
  return {
    field: takeByWidth(text.slice(start), room),
    caretOffset: cellWidth(text.slice(start, cur)),
    fieldStart: start,
  };
}

function firstLine(text: string): string {
  const idx = text.indexOf("\n");
  return idx === -1 ? text : `${text.slice(0, idx)} ¶`;
}

export function mapKeyName(name: string): KeyName | null {
  switch (name) {
    case "ENTER":
    case "KP_ENTER":
      return "enter";
    case "ALT_ENTER":
    case "META_ENTER":
      return "alt-enter";
    case "SHIFT_ENTER":
      return "shift-enter";
    case "CTRL_ENTER":
      return "ctrl-enter";
    case "CTRL_J":
      // gnome-terminal etc. send the LF byte (0x0a) for Ctrl+Enter.
      // Our raw-stdin handler usually catches that before terminal-kit
      // sees it, but if anything slips through (e.g. a non-paste chunk
      // we didn't pre-process), terminal-kit identifies the byte as
      // CTRL_J. Route to ctrl-enter so the behavior is consistent.
      return "ctrl-enter";
    case "ALT_B":
    case "META_B":
      return "alt-b";
    case "ALT_F":
    case "META_F":
      return "alt-f";
    case "ALT_N":
    case "META_N":
      return "alt-n";
    case "ALT_P":
    case "META_P":
      return "alt-p";
    case "ALT_K":
    case "META_K":
      return "alt-k";
    case "ALT_I":
    case "META_I":
      return "alt-i";
    case "ALT_TAB":
    case "META_TAB":
      return "alt-tab";
    case "CTRL_UP":
      return "ctrl-up";
    case "CTRL_DOWN":
      return "ctrl-down";
    case "CTRL_T":
      return "ctrl-t";
    case "SHIFT_TAB":
      return "shift-tab";
    case "TAB":
      return "tab";
    case "UP":
      return "up";
    case "DOWN":
      return "down";
    case "LEFT":
      return "left";
    case "RIGHT":
      return "right";
    case "HOME":
      return "home";
    case "END":
      return "end";
    case "BACKSPACE":
      return "backspace";
    case "ALT_BACKSPACE":
    case "META_BACKSPACE":
      // Readline convention: Alt+Backspace kills the word to the left
      // of the cursor. terminal-kit doesn't always synthesize a name
      // for this combo — the raw ESC 0x7f fallback in handleRawStdin
      // covers terminals that just emit the bytes directly.
      return "alt-backspace";
    case "DELETE":
      return "delete";
    case "CTRL_A":
      return "ctrl-a";
    case "CTRL_B":
      return "ctrl-b";
    case "CTRL_C":
      return "ctrl-c";
    case "CTRL_D":
      return "ctrl-d";
    case "CTRL_E":
      return "ctrl-e";
    case "CTRL_F":
      return "ctrl-f";
    case "CTRL_G":
      return "ctrl-g";
    case "CTRL_K":
      return "ctrl-k";
    case "CTRL_L":
      return "ctrl-l";
    case "CTRL_N":
      return "ctrl-n";
    case "CTRL_O":
      return "ctrl-o";
    case "CTRL_P":
      return "ctrl-p";
    case "CTRL_Q":
      return "ctrl-q";
    case "CTRL_R":
      return "ctrl-r";
    case "CTRL_S":
      return "ctrl-s";
    case "CTRL_U":
      return "ctrl-u";
    case "CTRL_V":
      return "ctrl-v";
    case "CTRL_W":
      return "ctrl-w";
    case "CTRL_X":
      return "ctrl-x";
    // Synthetic name, never sent by a terminal: emitted by the raw-name
    // ChordMatcher (chord.ts's RAW_KEY_CHORD_TABLE) when it resolves a
    // Ctrl+X Ctrl+E chord for a caller that works in raw-name space
    // (runModalPrompt, the session picker) rather than through Screen's
    // own KeyName-space chord matcher.
    case "CTRL_X_CTRL_E":
      return "ctrl-x-ctrl-e";
    case "CTRL_Y":
      return "ctrl-y";
    case "ESCAPE":
      return "escape";
    default:
      return null;
  }
}

// Synchronous best-effort restore of every terminal mode the screen
// enables. Called from process exit handlers — graceful stop() also
// undoes these, but SIGTERM / SIGHUP / uncaughtException bypass it and
// would otherwise leave iTerm wedged with mouse capture or kitty stack
// stuck pushed. Sequences are idempotent: writing them when the mode
// isn't set is harmless.
export function emergencyTerminalReset(): void {
  const seq = [
    SGR_RESET, // clear inverse / bold / colors before anything else
    MOUSE_X10_OFF, // mouse button reporting off
    MOUSE_BUTTON_OFF, // mouse drag reporting off
    MOUSE_ANY_MOTION_OFF, // mouse any-motion reporting off
    MOUSE_SGR_OFF, // SGR mouse mode off
    MOUSE_URXVT_OFF, // urxvt mouse mode off
    SELECTIVE_MOUSE_OFF, // MasterBandit selective mouse reporting off
    BRACKETED_PASTE_OFF, // bracketed paste off
    MODIFY_OTHER_KEYS_OFF, // xterm modifyOtherKeys off
    FORMAT_OTHER_KEYS_OFF, // xterm formatOtherKeys off
    KITTY_KBD_POP, // pop kitty keyboard stack
    DECCKM_OFF, // DECCKM off: arrows send CSI A/B/C/D not SS3 O A/B/C/D
    DECPAM_OFF, // DECPAM off: numeric keypad mode
    AUTOWRAP_ON, // auto-wrap on
    SHOW_CURSOR, // show cursor
    POINTER_SHAPE_DEFAULT, // reset OS pointer-shape (OSC 22)
    SCHEME_REPORTS_OFF, // stop light/dark change notifications (mode 2031)
    "\x1b]9;4;0\x07", // clear OSC 9;4 progress indicator
    ALT_SCREEN_LEAVE, // leave alternate screen
  ].join("");
  try {
    writeControl(seq);
  } catch {
    // stdout might already be closed — nothing else we can do.
  }
}

// terminal-kit stores width/height as plain properties: `undefined` until
// the first size probe, and `Infinity` whenever stdout isn't a TTY (see
// Terminal.js onResize — "the size is virtually infinite"). The render
// path does arithmetic on these (e.g. padEnd(width)), and `Infinity` or
// `NaN` there throws `RangeError: Invalid string length`, killing the
// TUI on startup. Redefine width/height as accessors that keep the raw
// terminal-kit value (so live resizes still flow through the setter) but
// always hand callers a finite, positive number. Idempotent.
export function guardTerminalDimensions(term: Terminal): void {
  const dims: ReadonlyArray<readonly ["width" | "height", number]> = [
    ["width", 80],
    ["height", 24],
  ];
  for (const [prop, fallback] of dims) {
    const existing = Object.getOwnPropertyDescriptor(term, prop);
    // Already guarded (accessor installed) — nothing to do.
    if (existing && existing.get) {
      continue;
    }
    const backing = Symbol(`raw-${prop}`);
    const store = term as unknown as Record<symbol, unknown>;
    store[backing] = existing ? existing.value : undefined;
    Object.defineProperty(term, prop, {
      configurable: true,
      enumerable: true,
      get(): number {
        const v = (this as Record<symbol, unknown>)[backing];
        return typeof v === "number" && Number.isFinite(v) && v > 0
          ? v
          : fallback;
      },
      set(v: unknown): void {
        (this as Record<symbol, unknown>)[backing] = v;
      },
    });
  }
}

// Kitty keyboard protocol modifier codes are 1 + bitfield of
// shift(1) | alt(2) | ctrl(4) | super(8) | hyper(16) | meta(32).
// We only care about plain (1), shift (2), alt (3), ctrl (5).
export function mapCsiUToKeyName(code: number, mod: number): KeyName | null {
  // Full Ctrl+a–z table. h/i/j/m alias to backspace/tab/ctrl-enter/enter
  // because those are the bytes those combos produce in terminals
  // without modifyOtherKeys, and users press them expecting that
  // behavior regardless of whether xterm chose to escape the keystroke.
  const CTRL_LETTERS: Record<number, KeyName> = {
    97: "ctrl-a",
    98: "ctrl-b",
    99: "ctrl-c",
    100: "ctrl-d",
    101: "ctrl-e",
    102: "ctrl-f",
    103: "ctrl-g",
    104: "backspace",
    105: "tab",
    106: "ctrl-enter",
    107: "ctrl-k",
    108: "ctrl-l",
    109: "enter",
    110: "ctrl-n",
    111: "ctrl-o",
    112: "ctrl-p",
    113: "ctrl-q",
    114: "ctrl-r",
    115: "ctrl-s",
    116: "ctrl-t",
    117: "ctrl-u",
    118: "ctrl-v",
    119: "ctrl-w",
    120: "ctrl-x",
    121: "ctrl-y",
  };
  if (mod === 5) {
    return CTRL_LETTERS[code] ?? null;
  }
  if (code === 27) {
    return "escape";
  }
  if (code === 9) {
    if (mod === 2) {
      return "shift-tab";
    }
    if (mod === 3) {
      return "alt-tab";
    }
    if (mod === 1) {
      return "tab";
    }
    return null;
  }
  if (code === 13) {
    if (mod === 2) {
      return "shift-enter";
    }
    if (mod === 3) {
      return "alt-enter";
    }
    if (mod === 5) {
      return "ctrl-enter";
    }
    if (mod === 1) {
      return "enter";
    }
    return null;
  }
  if (code === 127 && mod === 1) {
    return "backspace";
  }
  if (code === 127 && mod === 3) {
    return "alt-backspace";
  }
  if (code === 8 && mod === 3) {
    // Some terminals report Alt+Backspace with the BS control byte (0x08)
    // rather than DEL (0x7f); accept both so the readline word-kill
    // chord works regardless of which convention the terminal picked.
    return "alt-backspace";
  }
  // Ctrl-_ (readline undo) and Alt-_ (our redo). codepoint 95 = '_'.
  // Some terminals advertise these as code 47 ('/') with ctrl, since
  // Ctrl-/ and Ctrl-_ collapse to the same byte 0x1f outside the
  // protocol; we accept both spellings.
  if ((code === 95 || code === 47) && mod === 5) {
    return "ctrl-underscore";
  }
  if ((code === 95 || code === 47) && mod === 7) {
    return "alt-underscore";
  }
  if (mod === 3) {
    if (code === 98 || code === 66) {
      return "alt-b";
    }
    if (code === 102 || code === 70) {
      return "alt-f";
    }
    if (code === 110 || code === 78) {
      return "alt-n";
    }
    if (code === 112 || code === 80) {
      return "alt-p";
    }
    if (code === 107 || code === 75) {
      return "alt-k";
    }
    if (code === 105 || code === 73) {
      return "alt-i";
    }
    if (code === 95) {
      return "alt-underscore";
    }
    return null;
  }
  return null;
}
