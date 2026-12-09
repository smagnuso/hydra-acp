# Investigate: horizontal line through the composer text in iTerm2 after a split

You are an agent running on a Mac with iTerm2. Your goal is to reproduce a
rendering artifact and decide whether hydra or iTerm2 causes it. Do not change
hydra code until you have evidence that hydra is at fault.

## The report

A user ran `hydra-acp tui` in iTerm2 on macOS and split the window (a zsh pane
appeared below). Afterwards the composer text (`> please fix conflict`) looked
struck through: a thin horizontal line ran at mid-height across the whole prompt
row, level with the `──` rules on the rows above and below. Resizing the window
made it go away. The line was not part of the text they typed.

## What is already established (on Linux, in tmux)

- Hydra has no strikethrough. The theme only defines bold, dim, inverse, italic
  (rendered as underline) and underline (`src/tui/theme/index.ts`, lines ~374-383).
  Nothing in `src/tui` emits SGR 9.
- The composer row is painted by `drawPrompt()` in `src/tui/screen.ts` through
  `RowPainter.paintRow` (`src/tui/screen/painter.ts`): move, paint, reset SGR,
  erase to end of line. It paints over old content rather than blanking first.
- A resize runs `resizeHandler` (`screen.ts` ~1375), which calls
  `painter.clearCache()` and `repaint()`, so every row is re-emitted after a split.
- Repro in tmux (110 cols, shrink 40 to 24 rows and back) was clean: no artifact,
  and the raw capture had no SGR 9.

## Working hypothesis

The line is a stale box-drawing rule left by iTerm2 itself. iTerm2 draws `─`
glyphs with its own line-drawing code, so a rule from the old layout can linger
under glyphs while the pane is mid-resize, until a later resize forces a redraw.
Not confirmed. The alternative is that hydra skipped or mistimed a repaint during
the split, for example because the split happened while the agent was streaming.

## Setup

1. Needs: iTerm2 running with a visible, unlocked window; the terminal app you run
   commands from has Screen Recording permission (for `screencapture`); iTerm2
   Automation permission granted to it (AppleScript prompts once). Python API
   (Settings > General > Magic > Enable Python API) is optional.
2. Hydra CLI installed (`hydra-acp --version`) and a daemon reachable.
3. Use a cheap agent and pass `--dangerously-skip-permissions` so a permission
   prompt does not stall the run.

## Experiment

For each configuration below, do steps A to E and keep the screenshots.

Configurations (iTerm2 Settings > Profiles > Text, and Advanced):
1. GPU rendering ON (default), built-in Powerline glyphs ON.
2. GPU rendering OFF.
3. Built-in Powerline glyphs OFF.
4. Repeat 1 with a turn streaming while you split (send a long prompt first).

Steps:
- A. Open a fresh iTerm2 window. Run `hydra-acp tui --new --dangerously-skip-permissions`.
  Type `please fix conflict` in the composer. Do not press Enter.
- B. Screenshot the window: `screencapture -l <windowid> /tmp/before.png`
  (get the id with AppleScript: `tell application "iTerm" to id of window 1`).
- C. Split the window with AppleScript:
  `tell application "iTerm" to tell current session of current window to split horizontally with default profile`.
  Then immediately screenshot: `/tmp/after-split.png`.
  Also grab text: `contents of session` of the hydra pane via AppleScript.
- D. Look at the screenshots (read the PNGs). Check whether a line crosses the
  composer text. Zoom or crop with `sips` if needed.
- E. Resize the window (or drag the divider) and screenshot again:
  `/tmp/after-resize.png`. Note whether the line disappears.

Run each configuration several times; the artifact may be timing dependent.
Try the split both while idle and while a turn is streaming.

## Interpreting results

- Line appears after the split, text capture shows normal cells, GPU OFF fixes it:
  iTerm2 renderer artifact. Report it as such; hydra can optionally force a second
  full repaint a short delay after a resize as a mitigation (debounced
  `clearCache()` plus `repaint()` in `resizeHandler`), but that is a workaround.
- Line appears in text capture too (a `─` or similar in the composer row cells):
  hydra painted it. Capture raw bytes (`script`, or `HYDRA_ACP_TUI_DEBUG` if
  available in `src/tui/debug-log.ts`) and find which row write emitted it. Check
  that `ensureSize` / `clearCache` ran after the split and that the composer top
  rule row index matches `promptRows()` after the height change.
- Only reproduces while streaming: look at repaint throttling in `RepaintScheduler`
  (`src/tui/screen/painter.ts`) and whether a repaint can land between the pane
  resize and the new size being reported to the process.
- Cannot reproduce: report that, with the iTerm2 version, macOS version, profile
  settings and the exact steps you tried.

## Report back

Include: iTerm2 and macOS versions, which configurations reproduced, the
screenshots (paths), whether the text capture contained the line, and your
conclusion (iTerm2 artifact vs hydra repaint bug) with the evidence. Do not edit
hydra source unless the evidence points at hydra, and do not run prettier or bulk
formatters.
