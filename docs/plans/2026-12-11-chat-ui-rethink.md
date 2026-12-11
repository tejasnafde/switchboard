# Desktop Chat UI Rethink

Prior art: the context panel, bottom terminal drawer, timeline work-log, and composer banner stack patterns below draw on ideas from T3 Code (`pingdotgg/t3code`, `apps/web`).

## Goal and strengths to keep

Our desktop chat surface grew feature by feature. Today it mixes four styling systems, stacks up to eleven banners around one thread, leaks raw reasoning into assistant bubbles, gives terminals permanent right-pane ownership, and prints dead-end cards like "Changed 1 file" with no diff and no revert. This plan defines a coherent, buildable target for the desktop chat UI.

Keep these Switchboard strengths intact:
- **Lexical pill chips** (`RichChatTextarea.tsx`, `PillChipVisual.tsx`, `PillChipViewer.tsx`, `pill-chip-open.ts`): inline file, terminal, review, and `Cmd+L` quote pills with hover preview, viewer dialog, and Go to source.
- **Hub children and delegation** (`HubChip`, `ChildBanner`, `HubBatchRows`, `HubSettleRows`, `HubUpdateRow`): multi-chat orchestration and batch approvals.
- **Typed human-in-the-loop cards** (`HostWriteApprovalCard`, `SecretRequestCard`, `ApprovalCard`, `QuestionCard`): editable PR drafts, masked secret intake, and quiet approval options.
- **Multi-machine routing and worktrees** (`MachineLayer`, remote accounts/usage/models, worktree creation, branch drift follow).

---

## Current desktop inventory and problems

| Surface | Files | Problems today |
|---|---|---|
| Right pane & layout | `App.tsx`, `layout-store.ts`, `TerminalStrip.tsx`, `IdePane.tsx`, `HtmlPreviewPane.tsx` | Terminals claim a 400 px right column by default (`terminalVisible: true`, `rightPaneMode: 'terminal'`). Terminal, IDE (`files`), HTML preview (`preview`), and `paneVisual` swap via hidden `display: none` slabs with no tab bar and no diff viewer. `dataScienceMode` swaps pane flex order instead of letting panes resize cleanly. |
| Header & Details | `ChatPanel.tsx`, `ChatDetailsPopover.tsx` | Header repeats branch (also in footer and Details) and shows static `ready`/`sending...`/`creating...` text that duplicates `ComposerWorkingIndicator`. `ChatDetailsPopover` is a transient 300 px dropdown hiding machine, branch, PR, diff stat, Open in editor, and usage bars. |
| Message bubbles | `MessageList.tsx`, `MessageBubble.tsx`, `global.css` | Assistant replies sit in `--bg-secondary` boxes (`maxWidth: 100%`) instead of clean prose. Role label and timestamp repeat on every turn. Four styling systems collide: inline `style={{...}}`, hardcoded hex/rgba (`#10b981`, `#2ea043`, `#f85149`, `rgba(88,166,255,0.08)`), `global.css` classes, and Tailwind/Radix. |
| Thinking & reasoning | `provider-event-reducer.ts`, `provider-registry.ts`, `jsonl-parser.ts`, `ComposerWorkingIndicator.tsx` | `claude-adapter.ts` and `codex-adapter.ts` emit `content` events with `streamKind: 'reasoning'`, but `provider-event-reducer.ts` ignores `streamKind` and renders live reasoning as ordinary assistant bubbles. `provider-registry.ts:2581` skips persisting non-assistant streams and `jsonl-parser.ts:119` skips thinking-only entries, so reasoning vanishes on reload. `status === 'thinking'` and `'running'` collapse into one `"Working"` label. |
| Tool calls, subagents & HTML cards | `turn-presentation.ts`, `ToolCallBlock.tsx`, `HistoryToolCall.tsx`, `SubagentRow.tsx`, `TodoList.tsx`, `HtmlFileCard.tsx` | Consecutive tool messages collapse into `<details class="turn-activity">` reading `"Used N tools · Xs"`. While running, the active tool stays hidden inside the closed `<details>`. Collapsed headers show no semantic verb and no failure badge. `ToolCallBlock` prints `Running` whenever `output` is empty (even after completion), omits per-tool duration, and duplicates `TodoWrite` rendering alongside `TodoList`. `Worked for Xs` shifts between the activity summary and bubble footer inconsistently. Written `.html` files also inject standalone `HtmlFileCard` blocks after messages and activity groups. |
| File diff cards | `FileDiffCard.tsx`, `MessageList.tsx`, `turn-presentation.ts` | With "Keep file diffs" off (default), git-checkpoint edits outside edit tools still insert a full-width `"Changed 1 file"` button card (`.turn-files`). Expanding it shows `OmittedFileDiffCard`, which says there is no diff and no revert: pure noise. With diffs on, inline hunk cards bloat the transcript. |
| Banners & status | `ChatPanel.tsx`, `ChatInput.tsx`, `ChatStatusBand.tsx`, `ComposerStatusBand.tsx`, `ForkLineageBanner.tsx`, `PeerLinkBanner.tsx`, `CompactionOfferBanner.tsx`, `RemoteAuthBanner.tsx`, `SwitchHint.tsx`, `ChildBanner.tsx` | Up to 4 strips stack under the header and 7 more stack above/inside the composer (`RemoteAuthBanner`, `SwitchHint`, `QueuedSwitchHint`, `ChildBanner`, `ComposerStatusBand`, `bannerError`, `pasteNotice`, `pickUnavailable`, `spendBlock`, `QueuedFollowUps`). Paddings (`px-6`, `px-[16px]`, `px-[12px]`), radii, and dismiss controls do not match. |
| Queued follow-ups | `QueuedFollowUps.tsx`, `QueuedTurnBar.tsx`, `MessageBubble.tsx` | A queued message renders twice at once: as a dashed user bubble with `QueuedTurnBar` inside `MessageList` AND as a chip inside `QueuedFollowUps` above the editor. |
| Composer, pickers & footer | `ChatInput.tsx`, `ComposerFooter.tsx`, `UnifiedProviderPicker.tsx`, `EffortPicker.tsx`, `BranchPicker.tsx`, `DraftWorkspaceChips.tsx`, `AtMentionMenu.tsx`, `SlashCommandMenu.tsx`, `ContextWindowMeter.tsx` | `ComposerFooter` packs lead, provider/model, effort, `driftSuggestion` chip (with contrast-violating white text on `--accent`), branch picker, runtime mode, overflow, working indicator, cost, and a 7 px micro-text `ContextWindowMeter` into one row. Context usage also appears in `ChatDetailsPopover`. Pending switches also add `SwitchHint` / `QueuedSwitchHint` rows above the composer while folded `switch-row` pills render centered in the transcript (`shared/switch-rows.ts`). |
| Approvals, plans & questions | `ApprovalCard.tsx`, `PlanCard.tsx`, `QuestionCard.tsx`, `HostWriteApprovalCard.tsx`, `SecretRequestCard.tsx` | Turn-blocking approvals and questions live inside the scroll list and disappear off-screen when scrolled. `ApprovalCard`, `PlanCard`, and `QuestionCard` use inline styles and raw `<button>` tags (`PlanCard` uses white text on `--accent`, failing 4.5:1 contrast, and never transitions to a resolved state after clicking Implement/Iterate). |
| Tool-result & system cards | `ApprovalResultRow.tsx`, `HubUpdateRow.tsx`, `SyntheticUserRow.tsx`, `MergeBackRow.tsx`, `PeerUndeliveredRow.tsx`, `hub-start.ts`, `provider-registry.ts`, `agent-approval-cards.ts` | `ApprovalResultRow.text` stores `"What happened, as the agent is told it"` (`agent-approval-cards.ts:259`) and renders it verbatim in a bordered `System` card. After a hub tool call, `hub-start.ts:1785` (`writeStartedRow`) appends a `"Start child chats · Done"` bordered card right after `"Used 1 tool"` that repeats the raw tool output, leaking opaque IDs (`agent_1796975262884_00f96f5f`) and agent-only instructions (`"Ask the user before you merge into a branch checked out there."`). Approved cards also leave BOTH the resolved card AND a second `ApprovalResultRow` card. `HubUpdateRow` and `SyntheticUserRow` break turns with `System`/inline `<details>` noise. |

---

## Area-by-area redesign

### 1. Layout, context panel, and terminals

**Reference (`apps/web/src/components/ChatView.tsx`, `components/chat/ChatHeader.tsx`, `RightPanelTabs.tsx`, `rightPanelStore.ts`, `RightPanelSurfaceContent.tsx`, `ThreadDetailsCard.tsx`, `ThreadDetailsPanel.tsx`, `threadDetailsItems.ts`, `ChatTerminalDrawers.tsx`, `ThreadTerminalDrawer.tsx`)**:
- The right pane is a per-thread tabbed context panel (`RightPanelTabs`, `rightPanelStore.ts`), closed by default until opened, and rendered as a slide-over sheet on narrow windows (`ChatRightPanel.tsx`). Tabs can hold `diff`, `files`, individual `file:<path>` tabs (preview vs kept), `preview`, `pull-request`, `subagents`, `thread` (side chat), or an optional `terminal` tab.
- A thread context card (`ThreadDetailsCard.tsx`, `ThreadDetailsPanel.tsx`) floats inline at the top-right of wide chat canvases and degrades to a header popover when narrow, adapting density (`full` -> `compact` -> `essential`). It hosts environment/worktree, editor launcher, branch/PR, git changes (+N/-M clicking into Diff), running servers, lineage, tasks, usage, and context window.
- Terminals live in a per-thread collapsible bottom drawer (`ChatTerminalDrawers.tsx`, `ThreadTerminalDrawer.tsx`, `min 180px`, capped at `75vh` minus header and composer) that stays mounted for recently visited threads, while still allowing a terminal tab in the right panel on demand.

**Proposed for Switchboard**:
- **Keep**: `terminal-registry.ts` (xterm survival across toggles), `IdePane` (code-server), `HtmlPreviewPane`, `ChatVisual` pane mode, and `LaunchConfigPicker`.
- **Change**: Move `TerminalStrip` to a collapsible, vertically resizable **bottom drawer** under `ChatWorkspace` (closed by default, `Cmd+J` toggles, min 180 px, max 60% of chat column height). Allow popping a terminal session into a right-panel tab for side-by-side workflows.
- **Change**: Replace `rightPaneMode: 'terminal' | 'files' | 'preview'` + `paneVisual` in `layout-store.ts` with a **per-chat tabbed Context Panel** (`tabsBySessionId`, closed by default, opens automatically when clicking a file chip, diff stat, HTML card, or visual). Tab kinds: `diff` (working-tree + turn diff), `files` (embedded IDE), `preview` (HTML preview), `visual` (expanded diagram/chart), `hub` (live hub children/subagents view), and `terminal` (optional docked terminal).
- **Merge**: Upgrade `ChatDetailsPopover` into a **Context Summary card** that shows machine, worktree/branch, linked PR, working-tree `+N -M` (click opens `diff` tab), active `TodoList` tasks, hub lineage, context window, and account usage bars. Dock it inline at the right edge when the chat column is wide (>= 960 px) with the Context Panel closed; collapse it to the header `Details` popover otherwise.
- **Delete**: `dataScienceMode` flex-order hack once the Context Panel has a maximize button and resizable width (keep `Cmd+Shift+J` mapped to maximize/restore the Context Panel).

*Before -> After*: Opening a chat today splits the screen with an empty 400 px `TERMINAL` pane on the right and hides diffs/PR/tasks inside a transient popover. After: the chat owns the full main canvas (with optional inline Context card on wide screens); terminals slide up from the bottom on `Cmd+J`; clicking any file, diff count, or preview opens a persistent tab in the right Context Panel.

---

### 2. Thinking state and reasoning trace

**Reference (`apps/web/src/components/chat/MessagesTimeline.tsx`, `TimelineWorkGroupRows.tsx`, `TimelineWorkGroupRows.logic.ts`, `TimelineWorkEntryRow.tsx`, `MessagesTimeline.logic.ts`, `WorkLog.tsx`, `ThreadErrorBanner.tsx`)**:
- Distinct timeline rows for `working` (`Working for 14s` with a `tabular-nums` timer via `formatWorkingTimerNow`), `thinking` (brain icon + shimmer label `"Thinking"` or `"Compacting..."`, clickable to expand), `work-live` (latest thought preview clamped to 4 lines above the live step), and collapsed `work-toggle` (`"Thought for 12s"`).
- Reasoning entries live in the work log, never as assistant reply bubbles. Expanding a reasoning-only group renders `ReasoningTraceContent` inside `WorkLogDetails` (muted scrollable container with `followLive` scroll pinning).
- Thread-level provider/runtime errors render in a dedicated dismissible glass alert (`ThreadErrorBanner.tsx`, expandable JSON/stack trace, distinct `warning` vs `error` variants for usage limits) rather than generic system bubbles.

**Proposed for Switchboard**:
- **Change (`provider-event-reducer.ts`, `shared/types.ts`)**: Respect `event.streamKind`. Store `streamKind: 'reasoning'` on `ChatMessage` (or a dedicated `reasoning?: { text: string; startedAt: number; durationMs?: number; streaming?: boolean }` field on assistant turn entries) instead of appending into `content`.
- **Change (`provider-registry.ts`, `jsonl-parser.ts`)**: Persist reasoning summaries (or extract Claude `thinking` blocks in `jsonl-parser.ts` tagged `streamKind: 'reasoning'`) so reloaded chats match live chats instead of silently dropping reasoning blocks.
- **Change (`ChatPanel.tsx`, `MessageList.tsx`, `ComposerWorkingIndicator.tsx`)**: Split `status` handling into explicit phases: `thinking`, `running` (tool/writing), `compacting`, `retrying`, and `sending`. Render a quiet **timeline live row** directly below the latest turn showing:
  - While thinking: subtle brain glyph + shimmer `"Thinking"` + elapsed timer, plus an optional 2-line muted preview of the streaming reasoning summary (click to expand full `ReasoningTrace` block).
  - Once thinking finishes: collapse into a single muted row `"Thought for Xs"` (or fold into the adjacent tool work group when tools follow).
  - Keep a minimal `Stop` action in the composer (replacing the primary Send button while running, or paired beside it) so working state is read in the timeline, not duplicated in both header and footer.

*Before -> After*: Today Claude/Codex reasoning streams into a full `--bg-secondary` assistant bubble with Copy/Bookmark buttons and disappears after reload, while the footer only says `"Working 0:14"`. After: live thinking renders as a muted shimmer row with expandable reasoning trace in the timeline, collapses to `"Thought for 14s"` when done, and survives reload.

---

### 3. Tool calls, activity groups, and subagents

**Reference (`apps/web/src/components/chat/WorkLog.tsx`, `TimelineWorkGroupRows.tsx`, `TimelineWorkEntryRow.tsx`, `MessagesTimeline.logic.ts`)**:
- Tool calls and reasoning share one flat, borderless `WorkLogRow` primitive (24 px icon slot + single truncated line + subtle right timestamp/status).
- While a turn runs, a `work-live` row surfaces the active tool call live (with shine animation and failure tint on error) without requiring the user to open a group.
- Completed tool runs fold into a `work-toggle` row with semantic summaries (e.g. `"Explored 4 files"`, `"Ran 2 commands"`, `"Edited 3 files"`, plus failure marker if any call failed). Clicking opens a bounded scrollable `LegendList` of rows with lazy detail fetch on row click.

**Proposed for Switchboard**:
- **Keep**: `HistoryToolCall.tsx` lazy full-call loading (`loadToolCall`), `SubagentRow.tsx` nested tree and step folding (`@shared/subagent-steps`), and `@shared/tool-summary`.
- **Change (`turn-presentation.ts`, `MessageList.tsx`)**: Replace `<details class="turn-activity">` with a two-state `WorkGroupRow`:
  - **Active turn**: always show the current running tool row live (or latest reasoning + running tool) with a collapsed count pill above it (`"3 earlier steps"`) if > 1 step ran.
  - **Completed turn**: collapse into one scannable line with semantic verb counts (`"Read 4 files, ran 2 commands · 12s"` instead of `"Used 6 tools · 12s"`), a red indicator if any tool failed, and a clean Radix `Collapsible` body.
- **Change (`ToolCallBlock.tsx`, `shared/types.ts`)**:
  - Track `status: 'running' | 'completed' | 'error'` and `durationMs` on `ToolCall` so finished tools with empty output never say `Running`.
  - Apply `emphasis="failed"` (red icon + exit code) to top-level failed tools, not just subagent steps.
  - Replace hardcoded `#10b981` and `rgba(63,185,80,0.08)` with theme CSS tokens (`--success`, `--error`, `--border`).
- **Delete**: Remove `kind === 'todo'` custom checklist rendering inside `ToolCallBlock.tsx` (`TodoWrite` calls stay as normal collapsible tool rows; the live task checklist lives once in `TodoList` / the Context Summary card).
- **Merge**: Put `"Worked for Xs"` in one consistent place: inside the turn's collapsed `WorkGroupRow` summary when work occurred, or on the assistant reply's subtle meta footer when there were no tools.

*Before -> After*: Today a running agent hides its live tool calls behind a closed `"Used 5 tools"` disclosure, shows `"Running"` on completed empty-output calls, and never flags failures until expanded. After: active steps stream live in a 24 px `WorkLogRow`, fold into semantic summaries with duration and error flags on completion, and expand cleanly on click.

---

### 4. File diff cards and noisy elements

**Reference (`apps/web/src/components/DiffPanel.tsx`, `components/diffs/DiffFileTree.tsx`, `components/diffs/StyledDiffCodeView.tsx`, `components/chat/DiffStatLabel.tsx`)**:
- Diffs do not dump giant cards into the chat transcript. The thread context card shows `+N -M` file changes; clicking opens the dedicated `diff` tab in the right Context Panel with a file tree, syntax-highlighted hunks, and inline review comments.

**Proposed for Switchboard**:
- **Delete**: Remove `OmittedFileDiffCard` (`FileDiffCard.tsx:54-94`) and stop emitting/rendering `.turn-files` (`"Changed N file"`) rows in `MessageList` when `diffOmitted` is set or `noRevert` is set with diffs off. If there is no diff to inspect and no revert action, render nothing in the transcript.
- **Change (`MessageList.tsx`, `FileDiffCard.tsx`)**:
  - Move per-turn and working-tree diffs into the **Context Panel `Diff` tab** (reusing `file-diff-resolve.ts` hunk revert logic and adding a file list sidebar).
  - In the transcript, replace `.turn-files` stacks with a single compact, single-line footer chip on turns that actually edited files: `Edited 3 files (+42 -11)  View diff ->`. Clicking opens the Context Panel's `Diff` tab focused on that turn's files.
  - Retire the global `showFileDiffCards` inline-expansion toggle once the `Diff` tab ships (or keep it only as "Auto-open Diff tab after edits").

*Before -> After*: Today an edit outside edit tools with diffs off drops a bordered `"Changed 1 file"` card that opens to explain there is no diff and no revert. After: zero dead-end diff cards appear in the transcript; real edits show one inline `+42 -11` link that opens the Context Panel `Diff` tab.

---

### 5. Message timeline and visual system

**Reference (`apps/web/src/components/chat/TimelineAssistantRows.tsx`, `TimelineUserMessageRow.tsx`, `TimelineSystemDivider.tsx`)**:
- Assistant replies render as bubble-less prose (`px-1 py-0.5`, full reading width, no background box or border) with a lightweight meta footer (copy, fork, timestamp). User messages stay in rounded right-aligned bubbles (`rounded-2xl bg-message`).
- System events (switches, handoffs, compaction, approvals resolved) render as quiet horizontal dividers (`TimelineSystemDivider.tsx`), never boxed warning cards.

**Proposed for Switchboard**:
- **Change (`MessageBubble.tsx`, `MessageList.tsx`)**:
  - Remove the `--bg-secondary` box, padding box, and border from assistant text replies so markdown, code blocks, tables, and `ChatVisual` diagrams breathe directly on `--bg-primary`.
  - Keep right-aligned rounded bubbles (`bg-[var(--bg-tertiary)]`) for user messages and their inline Lexical pills.
  - Drop redundant per-turn `You` / `Claude` role headers on consecutive exchanges (keep a compact author/model marker only when the agent changes or on the first assistant turn, and move timestamp into the hover/meta footer beside Copy and Bookmark).
  - Constrain timeline column width to a readable measure (`max-w-[780px] mx-auto w-full`) so wide monitors do not stretch prose across 1200 px when the Context Panel is closed.
- **Change (design system cleanup)**: Migrate `MessageBubble`, `ApprovalCard`, `PlanCard`, `QuestionCard`, `FileDiffCard`, `TodoList`, `CompactionOfferBanner`, and `ContextWindowMeter` off inline `style={{...}}` and raw `<button>` tags onto Tailwind utilities, semantic CSS variables (`--bg-*`, `--border*`, `--text-*`, `--color-primary-fill`, `--color-destructive-fill`), and `components/ui/button`.
- **Change (contrast fixes)**: Replace `background: var(--accent); color: #fff` in `PlanCard.tsx:97` and `ChatInput.tsx:2182` (drift Follow button) with `Button` default variant (`--color-primary-fill`, >= 4.5:1 contrast in dark and light).
- **Merge (system rows)**: Unify `rotation`, `markerNotice`, `ApprovalResultRow`, `SecretResultLine`, `MergeBackRow`, `HubUpdateRow`, `SyntheticUserRow`, and `denial` onto two shared primitives:
  1. `TimelineDividerRow`: centered or left-aligned muted 11 px line with optional icon and inline action (switches, compaction, approvals resolved, secret saved).
  2. `TimelineAlertRow`: compact left-accented alert for real errors (`Error:`, `denial`, `PeerUndeliveredRow`, TCC relaunch).

*Before -> After*: Today every assistant paragraph sits inside a grey card with a `"Claude"` label above and timestamp below, while cards mix 4 styling dialects and fail contrast on primary buttons. After: assistant replies read as clean centered prose, user prompts stay in bubbles, and every card shares one token/button system.

---

### 6. Composer, banners, and queued follow-ups

**Reference (`apps/web/src/components/chat/ChatComposer.tsx`, `ComposerBannerStack.tsx`, `ComposerControlsBar.tsx`, `ComposerSurface.tsx`, `QueuedRunsControl.tsx`, `ThreadErrorBanner.tsx`)**:
- Notices attach to the top edge of the composer in one ordered `ComposerBannerStack` (`environment` group first, then `attention` group), joining edge to edge with consistent typography, truncation, hover-info overflow popovers, and dismiss controls.
- The composer footer stays uncluttered: model+effort share one trigger (effort lives inside or directly next to the model picker), mode control sits beside it, and lower-priority controls collapse into a compact overflow menu. Primary Send/Stop button sits cleanly on the right; queued messages live in one dock bar (`QueuedRunsControl`) instead of duplicating inside the message list.

**Proposed for Switchboard**:
- **Keep**: `RichChatTextarea` (Lexical pills + `@`-mentions + `/` slash commands + `/send-to` & `/link` pickers), `UnifiedProviderPicker`, `BranchPicker`, `DraftWorkspaceChips`, and `Toolbar` container-tier overflow.
- **Merge (banner stack)**: Replace the 11 scattered banner components (`ForkLineageBanner`, `PeerLinkBanner`, `CompactionOfferBanner`, `LoadingStatus`, `RemoteAuthBanner`, `SwitchHint`, `QueuedSwitchHint`, `ChildBanner`, `ComposerStatusBand`, `bannerError`, `pasteNotice`, `pickUnavailable`, `spendBlock`) with two clean slots:
  1. **Context strip (at most 1 compact bar under header, only for persistent thread lineage)**: `ForkLineageBanner`, `ChildBanner`, or `PeerLinkBanner` (collapsed into one 28 px relationship strip with popover when multiple apply).
  2. **Attached `ComposerBannerStack` (glued to top of composer)**: ordered `environment` (offline, remote auth, spend block) -> `attention` (usage limit, send/recovery error, retired model, pending switch hint, compaction offer, paste/long-message notice, snoozed). Cap visible stack to top 2 banners with a `"+N more"` toggle so the composer never eats half the screen.
- **Delete (duplicate queued UI)**: Remove dashed queued user bubbles + `QueuedTurnBar` from `MessageList` (keep `QueuedFollowUps` docked directly on top of the composer with `Send now`, `Edit`, `Resume`, and `Remove` actions; keep `heldSends` inside the same dock while opening).
- **Change (`ComposerFooter.tsx`, `ChatPanel.tsx`, `ChatInput.tsx`)**:
  - Remove static `"ready"` / `"sending..."` status text from the chat header (only show a badge on `error` or `exited`).
  - Move `driftSuggestion` chip out of `ComposerFooter` into `ComposerBannerStack` (as an `attention` notice) so the footer never squishes.
  - Replace the 7 px micro-text ring in `ContextWindowMeter` with a legible compact pill (`42%` or hover popover with exact tokens + OpenCode cost + quick `/compact` action when > 70%).
  - Swap the bottom-right `Send` button to a square `Stop` button when running with an empty draft (keep `Send` / `Queue` when the user types while running, plus `Cmd+Backspace` to stop).

*Before -> After*: Today a remote forked chat with a queued message, switch hint, and compaction offer shows 5 stacked mismatched bars, renders the queued message twice, and jams a drift chip into the footer. After: lineage sits in one 28 px header strip, all composer notices share one attached stack, queued messages live once above the input, and the footer holds only model/effort/checkout/mode/context.

---

### 7. Approvals, plans, and questions

**Reference (`apps/web/src/components/chat/ComposerPendingApprovalActions.tsx`, `ComposerPendingUserInputPanel.tsx`, `TimelinePendingApprovalRow.tsx`, `ProposedPlanCard.tsx`)**:
- Turn-blocking approvals and user-input questions dock directly into the composer tray so the user can always answer or redirect without hunting in the scrollback. The timeline keeps a compact row referencing the pending or resolved decision.
- Answering by typing into the composer declines and redirects in one motion, with clear placeholder copy.

**Proposed for Switchboard**:
- **Change (`ApprovalCard.tsx`, `QuestionCard.tsx`, `ChatInput.tsx`)**:
  - Dock the active turn-blocking **Approval** or **Question** card into a dedicated **Composer Action Tray** directly above the input (keyboard shortcuts `1-9` for questions and `Cmd+Enter` for approval notes stay active there). Keep a compact timeline row showing the pending/resolved state.
  - Leave non-blocking Switchboard MCP cards (`HostWriteApprovalCard`, `SecretRequestCard`, `HubBatchRows`, `HubSettleRows`) inline in the timeline (or jumpable from a single `"1 pending approval"` pill in `ComposerBannerStack` when scrolled out of view).
- **Change (`PlanCard.tsx`)**: Persist and render a resolved state (`Implemented` / `Iterating`) once clicked, matching `ApprovalCard` and `QuestionCard`, and fix its primary button to use `ui/button` (`--color-primary-fill`).
- **Change (visual parity)**: Rebuild `ApprovalCard`, `QuestionCard`, and `PlanCard` on the same card chrome as `HostWriteApprovalCard` (`rounded-md border bg-[var(--bg-secondary)]`, `ui/button`, no raw inline rgba tints).

*Before -> After*: Today scrolling up during a long turn hides a pending tool approval or question card, and `PlanCard` keeps live buttons in old history forever. After: blocking approvals and questions dock above the composer until answered, non-blocking PR/secret/hub cards get a scroll-to pill when off-screen, and all cards share one visual system.

---

### 8. Tool-result cards, hub rows, and agent-vs-user copy

**Reference (`apps/web/src/components/chat/TimelineWorkEntryRow.tsx`, `V2LifecycleRow.tsx`, `TimelineSystemDivider.tsx`)**:
- Tool results stay inside their tool row; delegated child notifications render as a compact 1-line link (`SubagentNotificationLink`) inside the work log instead of a bordered system card.
- Agent-facing tool return text and instructions never leak into user-facing system cards.

**Proposed for Switchboard**:
- **Split `agentText` from `userSummary` at the producer** (`shared/agent-approval-cards.ts`, `src/main/hub/hub-start.ts`, `src/main/provider/provider-registry.ts`):
  - Keep raw MCP return strings (internal `agent_*` IDs, worktree paths, `"Ask the user before you merge..."`, `"Use read_child..."`) strictly on the agent delivery channel (`deliverApprovalResult` / MCP tool result).
  - Add structured user-facing fields (`userSummary`, optional `links: Array<{ label, kind, targetId }>`) to `ApprovalResultRow`, matching what `reportSecretCard` (`provider-registry.ts:3867`) already does by sending the file path to the agent while showing only `"Saved <name>."` to the user.
  - Strip all internal `agent_*` IDs, raw worktree paths, and agent-directed imperative hints from UI copy; render human titles as clickable links instead.
- **Triage every tool-result and system row**:
  - **Delete (disappear completely)**:
    - Auto-started `hub-start` system cards (`hub-start.ts:1785` `writeStartedRow` when no approval card was shown): the `start_children` tool call already lives in the turn's work group. Render a clean 1-line summary on that `WorkLogRow` (`"Started 1 child chat: collapsible projects section"` with an `Open` link) and emit no `system` message.
    - Duplicate `ApprovalResultRow` cards when the preceding approval card (`ApprovalCard` / `HostWriteApprovalCard`) succeeded in place: collapse the resolved approval card itself into one quiet line (like `SecretResultLine`) instead of printing a second bordered card below it.
  - **Quiet 1-line row inside the tool group (`WorkLogRow`, never starting a `System` turn)**:
    - `start_children`, `settle_children`, and `send_agent_message` tool rows (human title + clickable target link, no internal IDs).
    - Mid-turn background task completions (`SyntheticUserRow` `task-notification` / `command-output`), folded into the active work group instead of splitting the assistant turn as a `user` row.
    - Resolved secret / quiet approval outcomes (`SecretResultLine` shape: `"Saved STRIPE_KEY"`, `"Settled 1 child chat"`).
  - **Compact collapsible `TimelineDividerRow` (between turns, no `System` label, no bordered box)**:
    - Async `HubUpdateRow` child reports: 1-line row (`"Child done: collapsible projects section"` + truncated 1-line summary + `Open` button; click expands full summary).
    - Async approval outcomes answered later (e.g. from phone): 1-line divider (`"Posted reply on #123"`, `"Declined · Start child chats"`). Drop verbose `DELIVERY_LABEL` prose (`"Sent to the agent after its current turn"`) unless delivery is `hold` or `failed`.
    - Delivered `MergeBackRow`: fold from a dashed bordered card into a quiet collapsible divider (keep pending `MergeBackRow` as an actionable card).
  - **Compact `TimelineAlertRow` (left-accented, actionable only)**:
    - Failed approval/hub outcomes (`outcome === 'failed'`), `PeerUndeliveredRow`, `Error:`, `denial`, and TCC relaunch.

*Before -> After*: Today a hub `start_children` call renders `"Used 1 tool"` followed by a `"System"` turn header and a bordered `"Start child chats · Done"` card repeating `agent_1796975262884_00f96f5f` and `"Ask the user before you merge into a branch checked out there."`. After: the tool row itself shows `"Started 1 child chat: collapsible projects section"` with a clickable link, no duplicate system card appears, and agent-facing hints never reach the UI.

---

## Priority order and sizing

| Pri | Change | Size | Dependencies | Cross-surface note |
|---|---|---|---|---|
| **P0** | **Fix reasoning & thinking pipeline** (handle `streamKind: 'reasoning'` in reducer/registry/parser; distinct thinking row + collapsible `"Thought for Xs"`) | M | None | Desktop + backend event/history persistence; phones ignore unknown reasoning fields safely until parity follow-up (`docs/feature-parity/`). |
| **P0** | **Delete dead-end `OmittedFileDiffCard` noise** (stop rendering `"Changed N file"` when `diffOmitted` or unactionable) | S | None | Desktop + shared `turn-presentation`; check Android/iOS diff row gating. |
| **P0** | **Eliminate duplicate tool-result cards & leak of agent copy** (split `agentText` vs `userSummary`, drop auto-start `writeStartedRow` system card, collapse resolved approval/hub/background rows into quiet 1-line rows) | M | None | Backend + shared markers (`agent-approval-cards.ts`, `hub-start.ts`, `provider-registry.ts`); phones benefit automatically from clean `userSummary` (`docs/feature-parity/`). |
| **P0** | **Clean message timeline & contrast fixes** (bubble-less assistant prose, readable max-width, fix `PlanCard`/`drift` button contrast, add `PlanCard` resolved state) | M | None | Desktop-only UI polish (no wire/DB change). |
| **P1** | **Unify `WorkLogRow` & live tool groups** (live active step while running, semantic collapsed summaries, real tool status/duration, error badges, remove duplicate `TodoWrite` view) | M | P0 reasoning | Desktop UI + `ToolCall` status/duration fields in shared types/reducer. |
| **P1** | **Unify `ComposerBannerStack` & deduplicate queued messages** (merge 11 banners into 1 attached stack + 1 lineage strip; drop duplicate `QueuedTurnBar` bubbles; move drift chip out of footer; clean header status) | M | None | Desktop-only layout consolidation. |
| **P1** | **Dock blocking approvals & questions above composer + unify card chrome** (rebuild `ApprovalCard`/`QuestionCard`/`PlanCard` on `ui/button` + tokens) | M | P1 banner stack | Desktop-only interaction upgrade; wire protocol unchanged. |
| **P2** | **Demote terminals to bottom drawer + tabbed Context Panel (`Diff`, `Files`, `Preview`, `Visual`, `Hub`, optional `Terminal`)** | L | P0 diff cleanup | Desktop layout + `layout-store` migration (preserve `terminal-registry` PTYs and existing shortcuts `Cmd+J`, `Cmd+Shift+E`). |
| **P2** | **Adaptive Context Summary card** (inline on wide canvas / popover on narrow, showing machine, branch, PR, `+N -M` -> Diff tab, `TodoList`, lineage, context, usage) | M | P2 Context Panel | Desktop UI; reuses `chat-details-model.ts` and `useGitReads`. |
| **P3** | **Migrate remaining inline-styled chat rows & unify system dividers** (`TimelineDividerRow` / `TimelineAlertRow`, legible `ContextWindowMeter` pill, retire `dataScienceMode` order swap) | S | P1, P2 | Desktop-only cleanup; update screenshot baselines after visual sign-off. |
