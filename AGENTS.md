# Switchboard

The one agent-instructions file for this repo. `CLAUDE.md` imports it; do not
edit `CLAUDE.md` for anything that is not Claude-Code-specific.

Electron workspace that multiplexes terminals, agent chats (Claude Code + Codex + OpenCode), pull request reviews, and an embedded VS Code IDE into one surface per project.

## Stack

- **Shell**: Electron 43 + React 19 + TypeScript 5.7
- **Build**: electron-vite 3 + Vite 6
- **Terminal**: `@xterm/xterm` 6 + `node-pty` (native, rebuild after install)
- **IDE**: embedded VS Code workbench via code-server (Coder, MIT) in a single reused `<webview>`; binary downloaded on demand to userData, never bundled
- **UI primitives**: shadcn/ui (Radix) in `src/renderer/components/ui/` on Tailwind 4 utilities only (`styles/tailwind.css`: no preflight, no default theme, scanned from `components/ui` plus the files listed in `tailwind.css`, tokens mapped onto the theme variables). New menus, popovers and dialogs use `ui/popover` and `ui/dialog` (Radix) rather than hand-rolled outside-click, Escape and focus code (a few older ones, such as the sidebar context menu and the native session import modal, are still hand-rolled); `DialogContent` returns focus to whatever had it on open (or the composer), since these dialogs open from shortcuts with no `Dialog.Trigger`. Focus an input from `onOpenAutoFocus`, not `autoFocus`: autoFocus runs first, so Radix records the input itself as the element to return focus to. Never `window.confirm`: it is a native alert that blocks the renderer and Playwright cannot click it. Use `if (!(await confirm({ title, body, confirmLabel, destructive }))) return` from `components/ui/confirm` (`ConfirmHost` is mounted in `App`). A row of controls is a `ui/toolbar` `Toolbar` (one row, never wraps): wrap an item in `ToolbarItem hideBelow={step}` and list it in `ToolbarOverflow` with the same step, so below it the item moves into the "..." menu (steps and the rule in `ui/toolbar-steps.ts`, the menu reads the width through `useContainerTier`). Its controls are `ui/chip` chips (`ChipSelect`, `OptionList`). Never a native `<select>`: use `ChipSelect` in a toolbar or `Combobox` with `searchable={false}` in a form; ESLint and `tests/unit/no-native-select.test.ts` fail on one outside `components/ui`.
- **Chat input**: Lexical (`@lexical/react`) rich textarea with inline pill chips + `@`-mention file autocomplete
- **Agents** (all behind the `ProviderAdapter` interface):
  - Claude Code via `@anthropic-ai/claude-agent-sdk` (streaming-input mode, AsyncIterable prompt queue, `canUseTool` callback)
  - Codex via `codex app-server` over stdio JSON-RPC 2.0
  - OpenCode via `opencode acp` over the Agent Client Protocol (`@agentclientprotocol/sdk`), long-lived stdio child
  - Gemini CLI, Mistral Vibe, Cline and GitHub Copilot CLI through the same generic ACP adapter (see Generic ACP agents)
- **State**: Zustand - `agent-store`, `terminal-store`, `layout-store`, `theme-store`, `draft-store`, `provider-instance-store`, `skill-store`, `bookmark-store`
- **DB**: `better-sqlite3` at `~/Library/Application Support/switchboard/data/switchboard.db` (FTS5 enabled; path = `app.getPath('userData')/data/switchboard.db`)
- **Logger**: file-based in `~/Library/Application Support/switchboard/logs/` with 7-day retention

## Commands

- `npm run dev` - launches Electron (auto-unsets `ELECTRON_RUN_AS_NODE`)
- `npm test` - vitest
- `npm run test:affected` - only the tests your branch can affect (compared with `origin/main`), two workers. Use it while you edit; the full `npm test` stays the gate before a merge
- `npm run test:watch` - vitest in watch mode
- `npm run typecheck` - main, renderer and web tsc. Each keeps a gitignored `*.tsbuildinfo` cache, so only the first run in a worktree is a full check
- `npm run setup` - the one step after `npm ci`: runs the allowlisted dependency install scripts (`.npmrc` turns them off, see `docs/security.md`), downloads Electron, installs the git hook, then `npm run rebuild`
- `npm run build` - **gated build**: typecheck + test, then the build, then `scripts/smoke-test.mjs`
- `npm run build:fast` - escape hatch, skips the gate
- `npm run rebuild` - rebuild `node-pty` + `better-sqlite3` for Electron
- `npm run format` - oxfmt (pinned, `.oxfmtrc.json`); the pre-commit hook formats staged files and CI checks the tree. A branch from before the repo-wide reformat takes it with `scripts/merge-format-commit.sh <format-commit>`, not a plain merge

## Shipping checklist (MANDATORY, 2026-07-21)

Nothing merges to main or ships in a release without, in order:

1. `/deslop` - strip AI slop from the branch diff
2. `/review` (code review) - finder + verify pass over the diff; every CONFIRMED finding gets fixed or an explicit written deferral
3. `/deslop` again over the review fixes
4. Full gate green: `npm run typecheck` + `npm test`

Applies to every batch including "small" fixes. Releases additionally
require green CI on main first (see docs/releasing.md).

**High-risk changes (2026-10-24).** A change that touches any of these needs
two more things before it merges:

- stored encrypted data (for example `safeStorage` provider instance env,
  device keys, or any key or format that reads it back),
- the app's identity (product name, bundle id or package name, signing,
  update feed, `userData` path),
- an agent permission boundary (`decidePermission`, runtime modes, sandbox,
  `canUseTool`, approval routing, MCP tool exposure).

1. Test it on a real installed build (a packaged app, not `npm run dev`) that
   starts from existing user data, and write in the pull request what you
   checked. Unit tests and a fresh profile do not count: these changes break
   on upgrade, not on first launch.
2. Get the user's explicit approval in the pull request or the chat before
   the merge. A green gate and a clean review are not approval.

If the batch goes through a pull request, CodeRabbit reviews it automatically
(config in `.coderabbit.yaml`, no workflow). It is a second opinion, not a
replacement for step 2: it sees only the PR diff and it does not block the
merge button. Read its findings, then fix or dismiss each one. Work merged
from a local branch without a PR never gets reviewed by it.

## Cross-surface feature policy (merge-blocking)

Every feature or behavior change must be planned as one Switchboard product change, not as a Desktop-only implementation. Before editing, explicitly scope all of these impact areas:

1. Desktop Electron (`src/main`, `src/preload`, `src/renderer`)
2. React Native/iOS (`apps/mobile`)
3. Native Android (`apps/android`)
4. Shared backend/API contract
5. Stored data, migrations, and upgrade compatibility
6. Update channels, release packaging, and rollout

For each affected slice, carry the work through storage → API → state → UI → lifecycle → tests, keeping every app installable and releasable. Preserve package identity, signing, deep links, stored data, API semantics, and update compatibility. Do not claim cross-platform parity from compilation or unit tests alone; record automated, hardware, and unexercised verification separately.

Any pull request that changes behavior-bearing product paths must add or update `docs/feature-parity/<feature>.json`. The manifest must cover every impact area. Use `not_applicable` only with a concrete reason. Incomplete cross-surface work is allowed only as `staged`, with both a named feature flag and a named follow-up release; unflagged staged behavior must not merge. Run `npm run validate:feature-parity -- --base <base-ref>` locally. Two narrow exemptions need no manifest: an `npm version` bump, and a dependency-only bump (`package.json` dependency lines plus `package-lock.json`, root or `apps/mobile`), so dependabot pull requests pass. The schema and workflow are documented in `docs/plans/archive/2026-08-20-cross-surface-feature-policy-design.md`.

## CI and feature rollout

`ci.yml` tests on `ubuntu-latest`, `macos-15` and `windows-latest`; the visual job and macOS release build also use `macos-15`. Scope comes from `scripts/ci-scope.mjs`: Markdown and docs changes skip code test steps on pull requests while required matrix checks still report; a push to `main` always tests everything. Pull requests, pushes to `main` and a manual CI `workflow_dispatch` run the test rows on all three systems; a release (`release.yml`) reuses main's result and tests only a commit that has none. Visual regression jobs run only on a direct CI `workflow_dispatch` or on a pull request with the `visual` label (never on push to `main` or in the release gate). Desktop releases (`release.yml`) run only on manual `workflow_dispatch` or a `v*` tag push, not on push to `main`. The shipping checklist above still requires local typecheck and tests for documentation batches.

`chat_snooze` is on by default. Since 2026-12-12 `hub_children`, `agent_secret_request`, `agent_visual_preview` and `limit_auto_resume` are normal features, on by default, with switches on Settings > Chat (Child chats, Secret requests, Visual preview) and Settings > Accounts (Resume after a limit resets); their `labs.<flag>` rows stay readable, so a stored `'false'` still turns each off (`labsFlagOn` in `shared/labs.ts`). `instinct_bridge` is off by default and switched on Settings > Integrations. `hub_remote_children`, `opencode_v2_acp`, `opencode_v2_server`, `triage_issue`, `multi_device_projects`, `multi_device_routes`, and `device_panel` are the Labs page and stay off by default; `device_agents`, also off, is on Settings > Chat while `device_panel` is on. `phone_tool_previews` is on the Labs page too but on by default: it is the off switch for short tool outputs on phones. Phone live-page execution (`phone_html_live_run`) is off by default on both phones. `details_sheet_v1` and `chat_settle_v1` are advertised capabilities, not disabled rollout switches. See `docs/features.md` and the area instructions for behavior and enablement.

## Build gate (2026-04-20)

`npm run build` fails the entire build if typecheck or tests fail: the script chains `typecheck && test` before `electron-vite build`. It is a plain chain, not a `prebuild` hook, because `ignore-scripts=true` also skips pre and post hooks. This caught real regressions on the first run - see CHANGELOG.md.

The pre-commit hook (`scripts/pre-commit.sh`) formats and lints staged files, then runs the test suite. `SB_SKIP_TESTS=1 git commit ...` skips only the test suite; format and lint still run. Agents use it instead of `--no-verify`, which would also skip the global git-guard hook that runs before this one.

## Known gotchas

- **Transcript caches**: `jsonl-cache.ts` keys by parser source and path plus size, mtime, ctime, inode and device, and a hit or an append also needs the sha256 of the last 64 KiB before the cached end to match (`GUARD_BYTES`), so a reopen never reads the whole file; changed reads are not cached, and a file that only grew during both read attempts returns what was read (`onlyGrew`, also in the index) instead of dropping its transcript-only turns. Metadata alone never proves two different files equal. Its 256-entry/128 MiB LRU budgets estimated retained message memory, not raw JSONL bytes, and never evicts the entry it just added. `transcript-compatibility.ts` reads the source and target side by side in one pass, hashing each whole file (sha256) and comparing bytes, so a profile switch never parses or hashes per record; a stat change during a read makes that read `unreadable`. It caches only JSON validity verdicts keyed by the whole-file sha256 of the read that uses them (64 entries), never by path or stat. After the clone it hashes the clone and the installed file alone against the checked source digest. `loadJsonlCopies` parses the largest profile copy of a session and skips a smaller copy only when its sha256 equals the same-length prefix digest of the largest; the proof is kept while the copy's stat is unchanged and the largest copy only grew (same lineage). A cached file that grew from a state ending on a newline parses only the new bytes, once the guard matches. A history window does not use this cache for its transcripts: `transcript-index.ts` keeps a byte-offset index per transcript under `<userData>/data/transcript-index/` (ids, roles, times, line ranges, and the result lines that change a tool call), validated by inode, device and the same 64 KiB guard before its indexed end, extended with only new bytes, and rebuilt from byte 0 otherwise; a slice that does not match throws `StaleTranscriptIndexError` and the window parses in full. Prefix proofs of profile copies live in the head's index while the copy's stat is unchanged, so a cold start hashes no copy. A transcript copied for an account switch (both copy paths, `copyToResumePath` and `synchronizeCompatibleTranscript`) takes over its source's index (`handOverTranscriptIndex`): only when the source's index still matches the source (inode, device, length, guard) and the copy has the same guard before the indexed end; the complete lines after that end that both files hold are then indexed too (`scanCopiedTail`: read from the copy, up to the shorter file's size, kept only when both files have the same guard at the new end). The copy's index records the source as a proven prefix only when it reaches the source's end; then the first open reads only bytes past that end and hashes no copy. A source that grew after the copy, or ends in a line with no line break, is still hashed. Anything else leaves the copy to be indexed from byte 0, and a later inode, length or guard change rebuilds it as for any index. Preserve these checks and the source-only settle retries. The desktop and phones open a window (see History windows); cmd+F, global search, fork anchors, export and the handoff preamble load the full history (`ensureFullHistory`, or a backend read).

- **Line endings**: `.gitattributes` stores and checks out every text file with LF (`.bat` with CRLF) and marks binaries. A new binary extension (an image, font or key format not listed there) needs a `binary` line, or git may normalise it.
- `ELECTRON_RUN_AS_NODE=1` is set by Claude Code's shell - `dev` script unsets it explicitly
- `electron` MUST be in `devDependencies`, not `dependencies`
- After `npm ci`, run `npm run setup` (install scripts are off; it runs the allowlisted ones and `npm run rebuild` for `node-pty` + `better-sqlite3`). A new dependency with an install script fails `install-native.test.ts` until it is added to `RUN` or `SKIP` in `scripts/install-native.mjs`
- Claude Code encodes project paths by replacing EVERY non-alphanumeric char (`/`, `_`, `.`, etc.) with `-` in `~/.claude/projects/` - so `/.claude/worktrees/x` becomes `--claude-worktrees-x` (double dash). `encodeClaudeProjectPath` must match this exactly; a stale `/[/_]/g` (missing `.`) mis-filed migrated transcripts under `-.claude-...` and broke resume across profile switches with "No conversation found with session ID"
- Scanner uses **exact dir match** (not substring) - parent paths don't pick up child-project sessions (pre-2026-04-20 bug)
- `canUseTool` overrides the SDK's `permissionMode: 'plan'` - we enforce plan mode explicitly via `decidePermission`
- **Any new per-conversation setting must resolve through `resolveRootThreadId` before touching the `conversations` table.** Claude assigns a session UUID after the first turn; the sidebar then surfaces that UUID as `session.id` instead of the synthetic `agent_<ts>` id the setting was saved under, so a raw `WHERE id = ?` read/write silently misses the row and the setting appears to reset. `thread_sessions` (+ `resolveRootThreadId`) already maps rotated ids back to the original - hit twice so far (`getConversationRuntimeMode`/`setConversationRuntimeMode`, `getConversationProviderInstanceId`/`setConversationProviderInstanceId`, implemented in `src/main/db/conversations.ts` and re-exported by `database.ts`) because each was added without reusing that helper. This must be enforced by the shared code path (or a test, see `tests/unit/conversation-rotation-fallback.test.ts`), not by memory - check every future per-conversation getter/setter against this.
- **macOS TCC for project paths under `~/Desktop`/`~/Documents`/`~/Downloads`**: PTYs and the embedded SDK inherit Switchboard.app's TCC grants. If the user toggles "Files and Folders" on after launching, the running process is still denied - every FS call returns `EPERM` until ⌘Q + relaunch. We mitigate two ways:
  1. `electron-builder.yml` declares `NSDesktopFolderUsageDescription` / `NSDocumentsFolderUsageDescription` / `NSDownloadsFolderUsageDescription` via `mac.extendInfo`, so first access triggers a proper consent dialog.
  2. `src/main/path-access.ts` (`assertCwdReadable`) runs as a pre-flight in `provider-registry`'s `START_SESSION` handler. If the cwd is TCC-protected and `fs.access(R_OK)` returns `EPERM`/`EACCES`, we throw `TccAccessError` with copy that names the cause and the fix. The error surfaces in chat as a system message instead of a deep-stack SDK failure, complete with an inline "Relaunch to Apply Permissions" button.

## Architecture

Detail for each area lives in an `AGENTS.md` next to its code. Claude Code
loads one on its own when it reads a file in that folder (each folder also has
a `CLAUDE.md` that imports it). Codex and OpenCode load only the files on the
path to their working directory, so **read the area's file before you edit
there**. Add new area detail to the nearest one, not to this file.

| Area | Read before you touch |
|---|---|
| Transport seam (`ElectronIpcHost`/`WsHost`), wire protocol, resume, epoch, liveness, device auth, phone history windows, SSH machines | `src/main/backend/AGENTS.md` |
| Provider adapters, runtime events, images, question/plan flow, cross-session messaging and links, provider instances and usage, skills, generic ACP agents, OpenCode 1.x/2.x | `src/main/provider/AGENTS.md` |
| Switchboard MCP server, agent PR tools, approval cards, phone approvals | `src/main/mcp/AGENTS.md` |
| Reviews, PR providers, chat-to-PR links, human writes | `src/main/pull-requests/AGENTS.md` |
| Conversation forking and merge-back | `src/main/conversations/AGENTS.md` |
| Device panel: helper downloads, screen stream, agent control and consent | `src/main/devices/AGENTS.md` |
| Embedded IDE (code-server), HTML preview pane, inline ```html-live pages and file IPC | `src/main/ide/AGENTS.md` |
| Reclaiming database space, the backup, packed message columns | `src/main/storage-reclaim/AGENTS.md` |
| Expo mobile app: update lanes, push, jest setup | `apps/mobile/AGENTS.md` |
| Screenshot regression tests and background windows | `e2e/AGENTS.md` |
| What ships today, feature by feature | `docs/features.md` |

### Row → Window → Pane model (terminals)

- `Row` = horizontal container (full-width stack of columns)
- `Window` = column within a row; holds stacked panes as tabs
- `Pane` = a single xterm instance (tab inside a window)
- `⌘T` new window in row · `⌘⇧T` new window in new row · `⌘\` new tab in window · `⌘⇧]`/`⌘⇧[` cycle tabs · `⌘1-9` focus window · `⌘⌥+arrows` navigate
- Panes default `cwd` to the active session's execution root (`worktreePath` when set, else `projectPath`)
- `services/terminal-dock.ts` - every shortcut and button that opens, closes, moves or adds terminals calls it, so focus lands the same way; do not call the layout store's `revealTerminals`/`hideTerminals` from a component
- `terminal-registry.ts` - module-level `Map<id, TerminalInstance>` outside React; panes survive re-renders / panel toggles / StrictMode double-mount
- `PaneResizeHandle.tsx` / `ResizeHandle.tsx` - pointer-capture + rAF drag handles, callbacks in refs to avoid tearing down mid-drag

### Archive system

- `archived INTEGER` column on `conversations` table
- `getArchivedConversationIds()` returns a **global** ID set (not per-project) - fixes pre-2026-04-20 bug where a session listed under two project views would reappear after archiving from only one
- Filter applies in `GET_PROJECTS`, `SCAN_SESSIONS`, and `OPEN_FOLDER` handlers

### Slash commands (2026-04-20)

- `SlashCommandMenu` popover wired into `ChatInput` textarea
- Trigger: `/` at start of line, matched by `^\/([^\s/]*)$` (mid-line slashes like paths don't fire)
- Registry in `src/renderer/components/chat/slash-commands.ts`
- Built-ins: `/plan`, `/sandbox`, `/edits`, `/auto`, `/full`, `/send-to`, `/link`, `/unlink`, `/merge-back`, `/clear`, `/archive`, `/image`, `/stop`, `/help`
- `/help` opens an overlay listing everything

### Theme system

- CSS variables: `.theme-dark`, `.theme-light`, `.theme-translucent` in `global.css`
- Translucent uses macOS vibrancy (`setVibrancy('sidebar')`) + transparent BG
- Theme picker in Settings page (`⌘,`)
- An icon button and its icon use whole even pixels (`size-[24px]` with a 14 px icon). The Tailwind spacing scale is rem on a 13 px root, so `size-7` is 22.75 px, and a fraction or an odd leftover pushes the icon off centre on a 100% display.
- Filled buttons paint fixed fills, not theme colours: `--color-primary-fill` (default variant) and `--color-destructive-fill` in `tailwind.css`, one value for every theme, with white text at 4.5:1 or better (`primary-fill-contrast.test.ts`, `destructive-fill-contrast.test.ts`). Do not paint a white label on `--accent` or `--error`: in dark they are 2.5:1 and 3.4:1.
- `--text-muted` must read at 4.5:1 or better on `--bg-primary` (dark and light) and on `--bg-secondary` (light): `theme-css-contract.test.ts` and `light-theme-contrast.test.ts` parse `global.css` and fail below it (maths in `tests/unit/helpers/contrast.ts`). A change to either value refreshes every screenshot that shows muted text.

### Git tooling + worktrees

- `ipc/git.ts` (`GitChannels`): `list-refs` (locals + remotes, annotated with current/sha/worktreePath), `switch-ref` (validated), `current-branch`, `diff-stat` (working-tree added/removed totals for Details), and `watch-head`/`unwatch-head` with `head-changed` events. Git primitives live in `git/refs.ts` and `git/head-watcher.ts`.
- Worktree **creation** lives in one place, not in `worktree.ts`: `worktree-creation/git-adapter.ts` drives the transactional flow behind new-chat worktrees, hub children and conversation forking (fork-to-worktree, `fork/<name>`). It still recovers a `kanban-card` journal an older build left in flight (branch `kanban/<slug>-<id>`). `worktree.ts` itself only lists, finds-stale, and removes worktrees now (`removeWorktree`, `listWorktrees`, `findStaleWorktrees`) - its own creation functions were dead code with no production caller and were deleted.
- **Worktree manager** (Settings > Archive & data > Worktrees, `WorktreeManagerChannels`): rules in `shared/worktree-manager.ts` (`classifyWorktree`, `removalVerdict`), backend in `main/worktree-manager.ts` + `main/worktree-inspect.ts`. Every removal goes through `removeManagedWorktree`, which re-reads ownership, protection and git state and refuses when the losses exceed what the client acknowledged. Owned worktrees (chat, card, catalog, in-flight creation) are never removed there. Protection is the backend settings row `worktrees.protection` (`{ projects, worktrees }`), honoured by `findStaleWorktrees` too.
- **Existing branch** (`checkout.existingBranch { name, fetch? }`, capability `worktree_existing_branch_v1`): `planMaterialization` refuses a branch any worktree has checked out (`BranchCheckedOutError`, message names the checkout), fetches `fetch.ref` from a CONFIGURED remote (named, or the first whose configured URL, before any `insteadOf`, is `fetch.repo`: clients cannot know the desktop's remote names) into `refs/switchboard/fetch/<suffix>` and deletes it after reading, then uses the local branch (moved forward by compare-and-swap only when it is an ancestor of the fetched head) or creates it at the fetched commit (upstream set only for a branch-name ref). The plan's `existingBranch.preexisting` means no rollback ever deletes that branch (a compensated one moves a fast-forwarded branch back by compare-and-swap), and `inspectMaterialization` reads such a branch with no worktree as `absent`. Never switch the main checkout for this.
- Worktrees live under `.switchboard/worktrees/` deliberately - avoids re-tripping the macOS TCC trap on `~/Desktop`-rooted repos and centralizes cleanup.
- **Agents needing another branch**: the main checkout is shared by many sessions and is often on someone else's branch, so don't switch it. Use `git worktree add .switchboard/worktrees/<name> -b <branch> origin/main`, never `/tmp` - each one is ~1.5GB after `npm install` and nothing reaps `/tmp` (leaked worktrees there have filled the disk). Once the PR merges, `git worktree remove .switchboard/worktrees/<name>`.

### Retired: kanban board and split chat view (2026-12-10)

- Both are gone from every client. The `kanban_cards` table stays (only worktree ownership and the worktree Chat column read it), so a downgrade still finds its cards: never drop it in a migration. `listOwnedWorktreePaths` still counts a card's `worktree_path` as owned, so the Settings worktree manager never offers it for removal (`retired-kanban-worktrees.test.ts`).
- A stored `layout.appView = 'kanban'` loads as Chats; the split view was never persisted (`retired-layout-settings.test.ts`). The workspace shows one chat: `layout-store.primarySessionId`, reduced by `services/chat-workspace.ts`.

### Lexical chat input (pill chips + @-mentions)

- `RichChatTextarea.tsx` - Lexical `PlainTextPlugin` editor that serializes to a plain string with `[[pill:id]]` tokens (draft store stays string-shaped). Replaced the plain `<textarea>`.
- **Pill chips** (`PillNode` decorator + shared `PillChipVisual`, the same chip in the composer and in sent bubbles): kinds `file`, `terminal`, `chat-message`, `review`, plus the visual kind `you` (a `chat-message` pill whose label starts `you: "`, the ⌘L quote of the user's own bubble). Each has a source icon, a tint (`--chip-tint-*` in global.css, darker in light), the name (a long file name is cut in the middle, keeping the extension), a hairline and a count (lines, an en dash file range, review threads; none for one). Everything is read from the stored `{ label, kind }` and, when known, the pill's expansion (`services/pill-chip-model.ts`, pure); stored metadata and `[[pill:id]]` are unchanged. A sent bubble finds each pill's expansion in the message text (`pillContentInMessage`). A 300 ms hover or Space on a selected chip opens a Radix popover card (first four lines, "N more lines") that never takes focus; it says "Click to view" for the pointer and shows the Enter hint on a keyboard-selected chip. A click or Enter opens the chip viewer (`lexical/PillChipViewer.tsx`, a `ui/dialog`): all of the captured text (`PillChipModel.lines`, numbered from `firstLine`; terminal and file monospace, a terminal at its end with error lines tinted by `isErrorLine`), Copy and Cmd+C, and a "Go to source" button only when `pillSourceAction` resolves (`services/pill-chip-open.ts`: Open pane while it exists, Open in editor, Show in chat named after a loaded other chat, Open in Reviews for a review chip). An open that does not land drops the button for a note that this is the text that was sent. The viewer is portalled but a React child of the chip, so it stops its events from reaching the bubble and composer handlers. A Cmd+L quote stores optional `sourceConversationId` and `sourceMessageId` on the draft pill and in `pills_meta` (`parsePersistedPillsMeta` keeps them only as a pair; phones ignore them). Its Go to source (`services/pill-message-open.ts`) opens that chat through App's sidebar path (`registerPillChatOpener`, on the host chat's machine when it is not loaded), loads the full history when the message is older than the window, falls back to the quote when the id is not found (a reloaded history can carry other ids), then scrolls with `requestScrollToMessage` (the virtualized list's path) and flashes the bubble. A pill without ids opens by its quote in the chat it sits in. In the composer Left/Right next to a chip selects it (Lexical node selection, `PillSelectPlugin`), and the selected chip takes Backspace/Delete (remove), the arrows (leave), Space (card), Enter (viewer) and typed characters (inserted after it). The cross and every removal fire `sb-pill-remove` to prune metadata. Copy and cut (`lexical/PillClipboardPlugin.tsx`, `services/pill-clipboard.ts`) write labels as `text/plain` and the chips as `application/x-switchboard-pills`; a paste rebuilds them in any chat under new ids. The chip refuses the browser's own mouse selection, so `PillMouseSelectPlugin` draws a drag that starts on one. For text copied from messages, `sb-copying` (`services/copy-chip-text.ts`) lays chips out inline while the browser builds the copy. Drafts reload through `[[pill:id]]`. `renderPillBody` rebuilds chips in sent bubbles.
- **@-mentions**: `@` at a word boundary opens `AtMentionMenu`; `detectAtTrigger` + `filterAtMatches` rank with `services/fuzzy-score`; Enter inserts a file ref.
- `shared/rotation-marker.ts` - when the user swaps provider instance mid-chat, a `[[sb:instance-rotated]] <from> → <to>` system marker is stored. The timeline never shows the switch markers one by one: `shared/switch-rows.ts` (`planSwitchRows`, Android `SwitchRows.kt`, fixture `tests/fixtures/switch-row-cases.json`) folds the agent, account and handoff markers between two user messages into one display-only `[[sb:switch-row]]` pill before the later message, and hides a switch nothing was sent after. The composer shows that pending switch as a hint line (`SwitchHint`, desktop Undo). Search, export and the handoff preamble read the stored markers.
- `BranchPicker` (`main ▾` chip) switches the session's git ref via `git:switch-ref` (policy in `branch-picker-policy.ts`: current first, then locals, then remotes; substring filter).

### Project favicons (`sb-favicon://` protocol)

- `favicon-resolver.ts` probes static icon paths (root → public/ → app/ → src/ → assets/ → .idea/, each `.svg`/`.ico`/`.png`), cached by `(projectPath, parent mtime)`. Fallback `favicon-html-scan.ts` scans `index.html` / framework root files for `<link rel="icon">` (skips data:/http: hrefs, containment-checked).
- Served via the `sb-favicon://favicon?path=<encoded>` custom protocol (`protocol/sb-favicon.ts`) - path must match a known DB project. `ProjectFavicon.tsx` renders it in the sidebar, falling back to a folder glyph on error.

## Test suite

Screenshot tests and how to run e2e without stealing focus: `e2e/AGENTS.md`.

Run the whole suite: `npm test`. Vitest runs test files in worker threads (`pool: 'threads'` in `vitest.config.ts`), not forked processes: the fork pool's ~630 processes per run pinned macOS `launchservicesd` at 100-190% CPU. A test must not call `process.chdir`; pass `cwd` to the code under test instead. Limit local workers: `npx vitest run --maxWorkers=2`. Targeted runs: `npx vitest run tests/unit/<file>.test.ts --maxWorkers=2`. Notable files:

- `message-list.test.ts` - `groupIntoTurns` keeper-list (regression for empty-content attachment drops)
- `slash-commands.test.ts` - slash trigger + registry
- `session-scanner.test.ts` - exact-match matching (parent/child bleed)
- `claude-adapter-plan-mode.test.ts` / `provider-policy.test.ts` - plan mode permission policy
- `provider-adapter-tool-filter.test.ts` - `CUSTOM_UI_TOOLS` set membership
- `jsonl-parser.test.ts` / `jsonl-truncate.test.ts` - Claude + Codex schemas, historical images, fork truncation
- `provider-instances-db.test.ts` / `*-instance-env.test.ts` - multi-instance credentials + env overlay
- `worktree.test.ts` / `worktree-paths.test.ts` - worktree list/find-stale/remove + deterministic session worktree paths
- `code-server-manager-*.test.ts` / `ide-bridge-server.test.ts` / `sb-bridge-protocol.test.ts` - embedded IDE: manager lifecycle, bridge routing, extension protocol
- `at-mention.test.ts` / `render-pill-body.test.ts` / `draft-pills.test.ts` - Lexical pills + @-mentions
- `favicon-resolver.test.ts` / `favicon-html-scan.test.ts` / `favicon-protocol.test.ts` - favicons
- `visual-image.test.ts` / `visual-preview-tool.test.ts` / `html-live.test.ts` - image actions, agent preview and live-page rules
- `secret-store.test.ts` / `secret-redactor.test.ts` - secret lifetime and masking
- `chat-settle-phones.test.ts` / `chat-snooze-rules.test.ts` / `snooze-presets-backend.test.ts` - inbox actions and shared presets

The Play store screenshots in `docs/store/play/` come from the Robolectric `StoreScreenshotsTest` (Android demo mode, 1080x1920), skipped unless `SB_STORE_SHOTS_DIR` is set; rerun it after a change to a screen they show (command in `docs/store/play/listing.md`).

better-sqlite3 loads under vitest. For a test of the `db/*` modules, import `createMigratedDb` from `tests/unit/helpers/test-db.ts` (it makes every connection `:memory:`, so `getDb()` runs the real open path and `migrate()`) rather than writing a fake SQL matcher.

`tests/fixtures/model-catalog.json` is `src/shared/models.ts`'s catalogs as data; `model-catalog-fixture.test.ts` keeps it equal (regenerate with `SB_UPDATE_FIXTURES=1`) and Android's `NewSessionDecisionsCatalogFixtureTest` checks its copy against it.

### E2E temp-dir cleanup (MANDATORY)

The e2e scripts (`e2e/ide.e2e.mjs`, `e2e/ide-workflow.e2e.mjs`, etc.) create ~600MB temp dirs per run via `mkdtempSync` (`sb-ide-e2e-*`, `sb-ide-wf-*`, `sb-ide-proj-*`, `sb-update*`, `sb-ide-probe*`) and do NOT clean up after themselves - this has filled the entire disk before (600+ leaked dirs, ~18GB). You are welcome to run e2e tests, but after every e2e run (pass, fail, or crash) you MUST delete the leftovers:

```sh
setopt nullglob
for p in sb-ide-e2e- sb-ide-wf- sb-ide-proj- sb-update sb-ide-probe; do rm -rf "$TMPDIR$p"* /tmp/"$p"*; done
```

Only these prefixes: never `rm -rf /tmp/sb-*`, which also deletes other sessions' live worktrees.

If you touch the e2e scripts themselves, prefer fixing the leak at the source: register a `process.on('exit')` handler that `rmSync`s every `mkdtempSync` dir the script created.

## File structure (condensed)

```
src/
├── server/index.ts                    # Standalone headless backend (WsHost) for remote VMs → out/server/index.cjs
├── main/
│   ├── index.ts                       # Electron main
│   ├── backend/                       # host.ts (BackendHost: ElectronIpcHost | WsHost) · ws-host.ts
│   ├── machines/                      # ssh-tunnel · connection-manager · provisioner · remote-bootstrap (remote-over-SSH)
│   ├── agent/
│   │   ├── jsonl-parser.ts            # Source-aware (claude-code | codex) + image extraction
│   │   └── jsonl-truncate.ts          # Pure fork truncation (assembleClaudeForkAtEvent)
│   ├── conversations/                 # conversation-fork-coordinator · conversation-fork-runtime · history · merge-back · chat-snooze
│   ├── db/
│   │   ├── database.ts                # getDb + migrate(); re-exports the domain modules below, so import from here
│   │   ├── projects.ts · conversations.ts (+ thread ancestry, archive) · messages.ts · settings.ts (+ session layouts) · bookmarks.ts
│   │   └── provider-instances.ts       # provider_instances CRUD (safeStorage-encrypted env)
│   ├── files/                         # listing (gitignore-annotated) · writing (atomic+conflict) · gitignore matcher
│   ├── git/                           # refs · head-watcher · worktree-paths · checkpoint (diff review)
│   ├── ide/                           # code-server-manager · binary (download) · bridge-server (ws)
│   ├── worktree-creation/             # git-adapter.ts - transactional new-chat/fork/hub worktree creation
│   ├── worktree.ts                    # worktree list / find-stale / remove (creation lives elsewhere, see above)
│   ├── hub/                           # child launch, remote clients, outbox, settle and restart recovery
│   ├── secrets/                       # private files, redaction, retired matchers and expiry
│   ├── preview/                       # HTML sandbox, inline capture and agent visual preview
│   ├── mcp/                           # stdio bridge · loopback server · tokens · approval cards · PR + peer + secret tools
│   ├── ipc/
│   │   ├── terminal.ts · terminal-sessions.ts · app.ts # PTY · projects/sessions/archive/fork
│   │   ├── files.ts · git.ts · ide.ts # files + git + IDE IPC
│   │   ├── provider-instances.ts       # instance LIST/UPSERT/DELETE/TEST/CREATE_OAUTH_DIR
│   │   └── enrich-display-body.ts       # pill/display-body enrichment for stored messages
│   ├── projects/
│   │   ├── session-scanner.ts         # exact-match Claude + Codex scanners (encodeClaudeProjectPath)
│   │   ├── favicon-resolver.ts         # static icon probe (cached by path+mtime)
│   │   └── favicon-html-scan.ts         # <link rel=icon> fallback scan
│   ├── protocol/sb-favicon.ts         # sb-favicon:// custom protocol handler
│   ├── provider/
│   │   ├── provider-registry.ts       # IPC handlers, instance resolution, event forwarding
│   │   ├── turn-submission-results.ts # pure turn-result helpers (legacyAcceptanceResult, rejectedAtomicTurn, ...)
│   │   ├── policy.ts                  # decidePermission/denialMessage/PLAN_READ_ONLY_TOOLS/CUSTOM_UI_TOOLS
│   │   ├── event-bus.ts               # RuntimeEventBus (decoupled fan-out)
│   │   ├── env-overlay.ts             # instance env merge · claude-session-migrate.ts # oauth_dir rotation
│   │   ├── instance-env.ts            # resolveInstanceEnv (shared by Test + usage probes)
│   │   ├── peer-tools.ts              # cross-session tool names/descriptions/handlers + PeerToolHost
│   │   ├── usage/                     # claude-keychain · claude-usage (HTTP) · codex-usage (app-server probe) · index (dispatch/cache)
│   │   ├── types.ts                   # ProviderAdapter + re-exports from shared/provider-events
│   │   └── adapters/
│   │       ├── claude-adapter.ts      # SDK integration, canUseTool, image blocks
│   │       ├── codex-adapter.ts       # JSON-RPC over stdio (images + plan + AskUserQuestion done)
│   │       ├── opencode-acp-adapter.ts # OpenCode wrapper around the shared ACP adapter
│   │       ├── acp/                    # shared adapter · launch configs · generic agents
│   │       ├── opencode/env.ts        # Shared env-probe helper
│   │       └── question-answers.ts    # Shape AskUserQuestion answers for SDK wire format
│   ├── terminal/pty-manager.ts · path-access.ts · updater.ts · logger.ts
│   └── launch-config/launch-config-store.ts   # launch-config.yaml hydration (+ legacy workspace.yaml read)
├── preload/index.ts                   # Typed window.api (SwitchboardAPI), strongly-typed provider.onEvent
├── renderer/
│   ├── App.tsx                        # Flat flex-row layout, all keybindings, view switching
│   ├── services/global-keybindings.ts  # resolveGlobalKeydown: pure keydown → app shortcut action (App dispatches)
│   ├── components/
│   │   ├── CommandPalette.tsx (⌘⇧P) · QuickPromptModal.tsx (⌘K) · SearchModal.tsx (⌘⇧F) · GoToChatDialog.tsx (⌘P)
│   │   ├── SettingsPage.tsx · settings/AccountsPanel.tsx · settings/SnoozePresetsPanel.tsx
│   │   ├── chat/
│   │   │   ├── ChatPanel.tsx · ChatInput.tsx · MessageList.tsx · MessageBubble.tsx
│   │   │   ├── provider-event-reducer.ts # desktop provider event → agent-store reducer (ChatPanel's listener)
│   │   │   ├── ChatWorkspace.tsx # the one ChatPanel, or ChatLanding when no chat is open
│   │   │   ├── useChatSearch.ts (in-pane ⌘F) · SlashHelpOverlay.tsx · chat-session-settings.ts (mode/model/effort writes)
│   │   │   ├── picker-keydown.ts (send-to/@/slash picker keys) · EffortPicker.tsx (thinking effort, rules in shared/effort.ts)
│   │   │   ├── ApprovalCard · PlanCard · QuestionCard · FileDiffCard · SlashCommandMenu · slash-commands.ts
│   │   │   ├── UnifiedProviderPicker.tsx # agent tabs → instance rail → model search
│   │   │   ├── BranchPicker.tsx + branch-picker-policy.ts · SkillChip
│   │   │   ├── AtMentionMenu.tsx + at-mention.ts · render-pill-body.tsx
│   │   │   └── lexical/               # RichChatTextarea · PillNode · PillChipVisual
│   │   ├── layout/                    # ResizeHandle · ViewToggle (Chats/Reviews title-bar toggle)
│   │   ├── ide/                       # IdePane (code-server <webview>)
│   │   ├── sidebar/                   # Sidebar · ProjectFavicon · WorkspaceManager · dragLogic
│   │   ├── onboarding/               # FeatureTourModal + featureRegistry
│   │   ├── context/                   # ContextPanel (Diff/Files/Preview/Visual/Hub/Device/Terminal tabs) · ContextDiffTab
│   │   └── terminal/                  # TerminalDrawer · TerminalStrip · TerminalWindow · TerminalPane · TerminalHeader · TemplatePicker
│   ├── hooks/                         # useTerminalLifecycle · useTerminal
│   ├── services/                      # terminal-registry · session-events · contextBridge · fuzzy-score · notifications
│   └── stores/                        # agent · terminal · layout · theme · draft · provider-instance · skill · bookmark
├── preload/                           # transport.ts (IpcTransport) · ws-transport (via shared) · hybrid-transport · transport-router · routing-table
└── shared/
    ├── ipc-channels.ts · provider-events.ts · types.ts · auto-title.ts · models.ts · format.ts · file-path-ref.ts
    ├── provider-usage.ts · claude-usage-parse.ts · codex-usage-parse.ts   # normalised subscription usage limits
    └── transport.ts · ws-protocol.ts · ws-transport.ts · machines.ts   # backend transport seam (local ↔ remote)

# At repository root: tests/unit/ (vitest), e2e/, apps/mobile/ and apps/android/
```

## Logging conventions

Every module that can produce observable side-effects **must** use the scoped logger, not bare `console.*`. This keeps logs filterable, readable in both DevTools and the on-disk log file, and noise-free.

### Performance timing

Use `perfSpan(name, fields?)` from `src/main/perf.ts` or `src/renderer/perf.ts`
and call `end(extraFields?)` once at the measured boundary. Spans use
`performance.now()` and the `perf` logger. Log only identifiers, counts, sizes,
outcomes and durations, never message text, credentials or extra file paths.
`src/shared/perf-timing.ts` owns thresholds: chat open/load 300 ms, switches
1000 ms, IPC 200 ms. Explicit spans use info above the threshold and debug
otherwise; generic IPC records only slow calls. Renderer perf lines reach the
main log through Electron's console forwarding. Run `node scripts/perf-summary.mjs`
to summarize the newest three log files across desktop and headless data
directories, or pass explicit log filenames. Discovery uses platform app-data
paths and honors `SB_USER_DATA` and `SWITCHBOARD_DATA_DIR`; absent log directories
are skipped. History responses carry optional `loadStatus` diagnostics so a
failed load is not counted as a rendered empty chat.
The script prints count, nearest-rank p50/p90, max and the worst five samples.
The phones log reopen timing as `[perf] cold <mark> <ms>` (`home_painted`, `live`; Android counts from the process start, Expo from the JS bundle start) and `[perf] warm live <ms>` (foreground to the first frame on a socket), from `platform/log/PerfMarks.kt` and `apps/mobile/src/lib/perf-marks.ts`. On Android read them with `adb logcat -s SB | grep perf`.
IPC excludes send-turn, submit-user-turn, respond-to-request, answer-question
and deliver-peer-message because they can wait for a turn or a human answer.

### Main process - `src/main/logger.ts`

```ts
import { createMainLogger } from '../logger'
const log = createMainLogger('domain:subsystem')   // e.g. 'ipc:files', 'ide:bridge'
log.debug('spawnArgs', args)
log.info('session started', { id })
log.warn('retry', err)
log.error('unrecoverable', err)
```

Writes to both the terminal (dev) and `~/Library/Application Support/switchboard/logs/switchboard-<date>-<pid>.log` (always). Log files rotate at 7 days.

### Renderer process - `src/renderer/logger.ts`

```ts
import { createRendererLogger } from '../../logger'   // adjust relative path
const log = createRendererLogger('domain:subsystem')  // e.g. 'store:agent', 'editor:host'
log.info('buffer opened', { path })
log.warn('save conflict detected', err)
```

Outputs to DevTools console with `[SB:scope]` prefix matching the main-process convention.

### Rules

- **Quit source**: any new code path that calls `app.quit()` must call `noteQuitSource(kind, detail)` from `src/main/quit-source.ts` first, so the `quit requested` log line names it. An untagged quit logs as `system`.

- **Module-level constant**: `const log = createXxxLogger('scope')` - never inside functions.
- **Scope format**: `'domain:subsystem'` - e.g. `'ipc:files'`, `'store:agent'`, `'ide:pane'`.
- **No silent swallowing**: every `catch` block that doesn't re-throw must `log.warn` or `log.error`. `catch { /* ignore */ }` is a bug.
- **No AI slop patterns**: don't log "successfully did X" on the happy path unless it's a slow/async operation worth tracking. Log state changes, errors, retries, and lifecycle events.

## Writing style

- **No em dashes (U+2014) anywhere** - not in code, comments, UI copy, log messages, commit messages, PR descriptions, or docs. Use a hyphen with surrounding spaces (` - `), a comma, or two sentences instead. This is enforced repo-wide; a stray em dash is a review-blocker. (Arrows and middots are fine.)
- **Describe behaviour, not its source; other projects are credited once in the README Acknowledgements.** Code, comments, docs, tests, CHANGELOG and parity manifests say what the code does, not which product it resembles. Code copied from another project keeps its licence notice in `THIRD_PARTY_NOTICES.md`.
