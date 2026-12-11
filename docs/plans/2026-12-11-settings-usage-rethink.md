# Settings and Usage Rethink

Prior art: the grouped sidebar, two-line row budget, folded sections, search jump, and pooled usage limit bars below draw on patterns in T3 Code (`pingdotgg/t3code`: `apps/web/src/routes/_chat.settings.tsx`, `apps/web/src/components/settings/{SettingsSidebarNav.tsx,settingsLayout.tsx,SettingsGroup.tsx,FoldedSettingsSection.tsx,ExpandableText.tsx,settingsSearch.ts}`, `oxlint-plugin-t3code/rules/max-settings-description-length.ts`, `apps/web/src/components/usage/{UsagePage.tsx,UsageLimits.tsx,UsageLimitsPooled.tsx}`, `apps/web/src/components/chat/{ComposerUsageLimits.tsx,ThreadDetailsUsage.tsx}`).

## Problem summary

Switchboard's Settings grew into 11 uneven tabs with ~1,520 visible prose words (and ~1,370 more in tooltips, disclosures, and conditional panels). Legacy inline-styled panels sit beside Tailwind cards, dead Labs switches ship alongside operator consoles, and prose repeats the same warnings up to five times. Usage displays contradict each other across surfaces: three severity scales, three date formatters, and bars that show `% left` text over a `% used` fill. Phones have no account usage view and diverge between iOS and Android.

## 1. Current desktop settings inventory

Prose counts below cover descriptions, intros, warnings, tooltips, and banners (Visible / Hidden or conditional).

| Page (`id`) | Files | Controls | Prose words | Top issues |
|---|---|---|---|---|
| **General** (`general`) | `SettingsPage.tsx`, `SnoozePresetsPanel.tsx`, `update-row-model.ts`, `update-footer-copy.ts` | Notifications + test, Updates, Sidebar recents, Snooze presets CRUD + preview, IDE idle timeout, Privacy | 247 / 115 | Kitchen sink. `SnoozePresetsPanel` takes 57% of the page (~140 words, DST rules, preview essay). `Updates` belongs in About. `ide.idleTtl` silently drops invalid numbers. |
| **Appearance** (`appearance`) | `SettingsPage.tsx` | Theme (`Dark / Light / Translucent / System`) | 20 / 0 | Whole top-level tab for 1 control. |
| **Chat & agents** (`chat`) | `SettingsPage.tsx`, `project-scope.ts`, `settings-rows.ts` | Project scope picker; Follow-up, Streaming, Link duration, Default workspace, Runtime mode, Generate titles, Title model, File diffs | 255 / 17 | Densest wall of text (~32 words/row; 3 rows >210 chars). Half the rows gray out in project scope. `titleModel` stays enabled when titles are off and hardcodes 2 models. `runtimeMode` silently mutates from chat. |
| **Accounts & models** (`accounts`) | `AccountsPanel.tsx`, `AddAgentDialog.tsx`, `CodexResetControls.tsx`, `SourceControlPanel.tsx` | Machine picker, 3 KPI tiles, agent account cards, Add agent wizard, Auto-resume (Labs), GitHub & Bitbucket | 77 / 134 | Mixes AI quotas with PR Review auth. `Default model` sits in each account's `...` menu but writes one per-agent setting. Legacy `ProviderInstanceDialog` modal has dead "New account" code and `OAuth dir` / `CODEX_HOME` jargon. |
| **Projects** (`projects`) | `SettingsPage.tsx`, `LaunchConfigsPanel.tsx`, `WorktreeProtectionPanel.tsx` | Project overrides list (`Open` jumps to Chat), Launch configs + YAML editor + worktree setup, Worktree protection list | 37 / 12 | Every project renders 3 separate times on one page. `LaunchConfigsPanel` uses legacy inline styles, raw YAML, and undiscoverable double-click rename. |
| **Keyboard** (`keyboard`) | `SettingsPage.tsx`, `shortcuts.ts` | Local filter, Reset all, 44 shortcut rows in 6 groups | 8 / 13 | Cleanest page. Recording hints (`Esc`/`Backspace`) exist only in a hover `title`. Duplicates global search. |
| **Devices & machines** (`devices`) | `MobilePairingTab.tsx`, `PairedDevices.tsx`, `GoogleMintPanel.tsx`, `RemotePhones.tsx` | Serve toggle, Host/Port, QR, Paired devices, `npm run server` snippet, Google Play QR, Google work-VM OAuth/PKCE, Remote phones, Hub reconnect | 145 / 326 | 7 unrelated panels stacked uncarded. Leaks `HOST=0.0.0.0 TCP_PORT=8766 npm run server`, `out/server/index.cjs`, `ndjson`, PKCE, and stale "coming to Google Play" text. Page intro says "Phones paired with this Mac." |
| **Archive & data** (`data`) | `ArchiveDataPage.tsx`, `ArchivedPanel.tsx`, `WorktreesPanel.tsx` | Archived chats (search, paginate, Unarchive), Worktrees summary card -> full sub-screen | 34 / 53 | Arbitrarily split from `Storage`. Cannot permanently delete archived chats. Legacy inline styles in `ArchivedPanel`. |
| **Storage** (`storage`) | `StoragePanel.tsx`, `MachineScopeChip.tsx`, `storage-usage.ts` | Disk breakdown (6 rows, Clear/Remove), Keep file diffs toggle | 137 / 58 | Excludes Worktrees from disk breakdown. `Chats and history` cites retired Kanban (`card and board`) and falsely tells users to delete chats in Archive. Heading says `On this Mac` even on remote machines. |
| **Labs** (`labs`) | `LabsPage.tsx`, `Bridge*Panel.tsx` (5 files), `labs.ts` | 14 rows across 8 sections + 5 dynamic Instinct bridge operator panels | 500 / 607 (+319 when Bridge on) | Up to 1,426 words. Exposes internal `labs.*` keys and `SB_*=1` env vars. Ships a broken stub (`acp_registry_search`), 2 read-only info rows (`Snooze`, `Phones`), and an operator console with unenforced action flags. |
| **About** (`about`) | `SettingsPage.tsx`, `TriageAgentDialog.tsx` | Static tagline, Feature tour (replay, autoplay, 11 clip buttons), Open `settings.json`, Diagnostics disclosure, Triage row | 66 / 52 | **Missing app version number.** 11-button clip list bloats the page. `DiagnosticsSection` uses inline styles. `settings.json` copy falsely claims it syncs every setting on the page. |

### Cross-cutting desktop defects

- **Leaked jargon and internals**: `ACP`, `stdio`, `IAP`, `PKCE`, `ndjson`, `loopback`, `OAuth multiplexing`, `CODEX_HOME`, `code-server`, `out/server/index.cjs`, `npm run server`, `Secret Manager`, `operator key`, `Stop generation`, `xattr -dr`, raw Bitbucket scope strings, `git worktree off HEAD`, `labs.*`, `SB_*=1`.
- **Repeated explanations**: Snooze phone sync (4x on General), Instinct bridge "acts as you" (5x in Labs), Worktree protection (4x), "Stored encrypted" (4x), Triage read-only (3x), Pairing tooltip vs empty state (2x), Bridge stop warning vs confirm dialog (2x).
- **Dead, duplicate, and broken settings**: `acp_registry_search` always returns `unreachable`; `labsInfo.snooze` and `labsInfo.phoneLivePages` are non-interactive changelog blurbs; `storage-usage.ts:46` and `worktree-manager.ts:275,359` still mention retired Kanban cards/boards; `BridgeProjectsPanel.tsx:220` admits its action flags do nothing; `limit_auto_resume` is double-gated with `autoResumeAfterLimit` and hidden from Search by compile-time `false` flags (`settings-rows.ts:734-738`); `Keep file diffs` (Storage) silently breaks `Show file diff cards` (Chat) with no link; `"this Mac"` is hardcoded across 15+ strings; legacy buttons paint white text on `--accent`, failing 4.5:1 contrast.

## 2. Current usage displays audit

| Surface | Files | Shows today | Problems |
|---|---|---|---|
| **Accounts summary + cards** | `AccountsPanel.tsx`, `accounts-model.ts`, `CodexResetControls.tsx` | 3 KPI tiles, 2-col `% used` bars, overage text, Codex resets | `Most room left` tile prints `% used`. No Refresh All button. `fetchedAtMs` is never rendered. `plan` and email hide in hover `title`. 2-col grid breaks on 3-4 windows. Overage is unstyled prose with raw enum words. |
| **Composer context ring + cost** | `ContextWindowMeter.tsx`, `ChatInput.tsx`, `ChatPanel.tsx` | 24x24px SVG ring (`7px` text) + OpenCode `$cost` | Illegible `7px` digits, overflows on `"158k"`, no `aria-label`. Coerces null `maxTokens` to `200000`. Desktop reducer (`provider-event-reducer.ts:390`) drops `turn.completed.costUsd`, hiding Claude and Codex cost. |
| **Details popover / phone sheets** | `ChatDetailsPopover.tsx`, `chat-details-model.ts`, `ChatDetailsSheet.{tsx,kt}` | 3 bars: `Weekly`, `5-hour session`, `Context` | **Inverted fill**: text says `20% left` while bar fills to `80%` (`used`). Hardcodes first `weekly` + `session` only, hiding Claude model windows, Antigravity second bucket, Codex spend/credits, and reset times. Shows `Unavailable` bars for OpenCode/ACP. |
| **Limit & spend bands** | `ChatStatusBand.tsx`, `ComposerStatusBand.tsx`, `spend-block.ts`, `ThreadScreen.kt:3265` | Limit auto-resume bar, pre-send Spend block warning | Desktop `32px` status band truncates multi-sentence status. Spend block omits reset time on desktop and prints **raw epoch ms** (`resets: 1791234567000`) on Android. |
| **Phone usage** | `ThreadHeaderTitle.tsx`, `AgentSettingsSheet.tsx`, `ThreadScreen.kt`, `RemoteDecoders.kt` | Hidden header tap for tokens/cost, Details sheet bars | No Accounts/Usage screen on phones. Header tap has no affordance. Android `RemoteDecoders.kt:154-161` strips `ProviderUsage` down to two percentages, discarding plan, resets, model windows, and credits. |

**Systemic usage bugs**:
- **Three severity scales**: `>60 / >85%` (`provider-usage.ts`, `ContextWindowMeter`, Codex reset eligibility), `>=75 / >=90%` (`accounts-model.ts`), and `<=20% / <=10% left` (`usage-left.ts`). An account at 86% used is amber in Accounts, amber in Details, red in Context, and critical for Codex reset.
- **Three reset formatters**: `accounts-model.ts` uses `in 2 h 14 min` and `en-GB` dates; `codex-reset.ts` prints `en-US` dates right below it on the same card; `fmtResetsIn` uses `in 2h 14m`.
- **No history storage**: `ProviderUsage` lives in a 45s memory cache and token/cost counters live in renderer memory only; SQLite stores zero usage history.

## 3. Phone settings audit (`apps/mobile` & `apps/android`)

- **iOS (`apps/mobile/src/screens/SettingsScreen.tsx`)**: Demo (`Leave demo`), Account (`Google account` -> `SignInScreen.tsx`), Connections (`Machines`), Help (`Triage`), Chat (`Follow-up` with zero explanation of Steer vs Queue, `Run live pages`), App (`BuildStamp`, `Privacy policy`). Missing: `App log` share, sign-out confirmation, masked credential input (shows raw JSON schema placeholder), and `AgentSettingsSheet.tsx` omits mode descriptions. `SignInScreen.tsx:131` has a 57-word IAP/PKCE disclosure; `ConnectionsScreen.tsx:256` and `PairScreen.tsx:353` tell end users to run `npm run dev` / `npm run server`.
- **Android (`apps/android/.../ui/settings/SettingsScreen.kt`)**: Demo, Account (`GoogleAccountScreen.kt`), Connections (`ConnectionsScreen.kt`), Chat (`Follow-up` with no explanation), Labs (`Run live pages` 30-word blurb + `Triage`), App (`Version`, `Privacy policy`, `App log` Share). Bugs and drift: `Run live pages` and `Triage` sit in different sections than iOS with different copy; `GoogleAccountScreen.kt:240,416` repeats the IAP line twice and says `"device keychain"` on Android; `ConnectionsScreen.kt` lacks iOS's `Sleep status` override and leaks `npm run dev`; `ThreadScreen.kt:1569` exposes raw `oauth dir` / `env` on profiles; Settings omits `BuildStamp`.

## 4. Reference design takeaways

From the reference settings and usage architecture:
- **Grouped sidebar with live search**: flat 11-tab lists get harder to scan as settings grow; grouping pages under 3-4 quiet headers with search jumping directly to a row (and auto-opening folded sections) keeps navigation fast.
- **Strict row anatomy and length budget**: every setting sits in a grouped card row with a 672px max measure, right-aligned control, inline reset icon only when changed, and a lint rule capping descriptions at 200 characters (we will tighten ours to 180).
- **Progressive disclosure**: advanced blocks use collapsible rows (`FoldedSettingsSection`) with a one-line summary, and long errors or details clamp behind `Show more` (`ExpandableText`).
- **Dedicated Usage surface**: separating `Usage` from `Accounts` lets users compare subscription limits across accounts in pooled bars with a pace tick showing window time left, and inspect spend/tokens without cluttering credential setup.

## 5. New information architecture (desktop)

Replace the 11 flat tabs with **10 pages in 4 sidebar groups** plus a standalone **Usage** surface (`Cmd+Shift+U` and sidebar button, also linked from Accounts and Chat Details). Keep sidebar search at the top; search opens folded sections and jumps to the matching row.

| Group | Page | Controls & scope |
|---|---|---|
| *(Top, no heading)* | **General** | Theme (`Dark / Light / Translucent / System`), Notifications (toggle + inline Test + OS status), Sidebar recent count, Editor idle timeout (validated), Privacy (anonymous counts + policy link). |
| *(Top, no heading)* | **Chat** | Project scope selector at top. Card 1 (project-scopable only): Follow-up (`Steer / Queue`), Default workspace (`Local / Worktree`), Default runtime mode, Show file diff cards (linked to Storage). Card 2 (all projects): Stream replies, Generate chat titles (+ model selector disabled when off, backed by live catalog). Folded `Advanced`: `/link` default duration, Snooze presets editor (also opened from Snooze menu). |
| *(Top, no heading)* | **Keyboard** | Shortcuts grouped by area, visible `"Click to record · Esc cancels · Backspace clears"` hint, Reset all. Use the main Settings search instead of a second search box. |
| **Agents & code** | **Accounts** | Machine scope selector. Agent groups with per-agent **Default model** in the group header. Compact account cards (status, plan, compact quota bar linking to Usage, `...` menu, Codex reset). `Add agent` wizard (reused for Edit too). Auto-resume after usage limit toggle. |
| **Agents & code** | **Projects** | Single project list; selecting a project opens one unified view with its Chat overrides, Launch configs (structured form, YAML behind `Edit YAML`), Worktree setup, and Worktree protection toggle. |
| **Agents & code** | **Integrations** | Source control (GitHub `gh` status + Bitbucket token with plain-English scope summary). Instinct bridge (only when Labs flag is on; moves the 5-panel setup out of Labs). |
| **Devices & data** | **Devices** | Phone pairing QR + serve switch, Paired devices list, Remote machines & remote phones, Hub reconnect on launch. Folded `Advanced network & work VMs`: custom host/port, TLS info, and Google work-VM OAuth (hidden unless enabled or already configured). |
| **Devices & data** | **Storage & data** | Machine scope selector. Unified disk table (including Worktrees) with Clear/Remove. `Keep file diffs` toggle (cross-linked to Chat). Archived chats (search, Unarchive, permanent Delete). Worktree cleanup table. |
| **System** | **Labs** | Real, active experimental flags only. Clean 1-line summary + `Learn more` disclosure. No `labs.*` / `SB_*=1` keys, no shipped changelog rows, no broken stubs. |
| **System** | **About** | App version + Check/Install updates row. Feature tour (`Replay tour` button + auto-open toggle; step list moves inside tour modal). Diagnostics folded section (`Copy report`, `Open logs`, `Triage an issue`). Folded `Advanced`: `Open settings.json` with accurate scope note. |

## 6. Row anatomy and copy rules

Every row across Settings uses one shared `SettingsRow` inside `SettingsCard` (no raw inline styles):

```text
+-------------------------------------------------------------------+
| Label  [Reset icon if changed]  [Scope badge on hover]  [Control] |
| At most one short sentence of plain help.  Learn more >           |
+-------------------------------------------------------------------+
```

**Copy rules (enforced by a new unit/lint test on `settings-rows.ts` and `settings/*.tsx`)**:
1. **Short label**: 2 to 5 words, sentence case, names what the setting controls (not how it works).
2. **One short sentence of help**: target <=120 characters, **hard cap 180 characters**. Omit the description if the label and control are self-evident.
3. **Never explain the opposite state** when obvious (do not write `"Off keeps..."` after describing On unless Off has a surprising side effect).
4. **Details behind `Learn more`**: caveats, edge cases, DST rules, and limits live in a collapsed disclosure or short tooltip (max 1 sentence in tooltips; never 50-word `?` popups).
5. **Plain words only**: ban internal jargon (`ACP`, `stdio`, `IAP`, `PKCE`, `ndjson`, `loopback`, `code-server`, `OAuth multiplexing`, `CODEX_HOME`, `out/server/index.cjs`, `npm run dev/server`, `Secret Manager`, `labs.*`, `SB_*=1`, raw scope strings).
6. **Platform-neutral**: say `"this computer"` instead of `"this Mac"`, or interpolate the detected OS name.
7. **One place per fact**: never repeat the same warning in a card intro, a row description, and a confirm dialog.

## 7. Before and after copy rewrites (17 examples)

| # | Location | Before (word count) | After |
|---|---|---|---|
| 1 | `MobilePairingTab.tsx:414` | "This computer needs no command: it serves the endpoint itself. On a VM, the server bundle (out/server/index.cjs) must be present first, and binding beyond loopback mints a token and saves it to ~/.switchboard-server/token. TCP_PORT starts a second listener on 8766 speaking ndjson, which is what an IAP-tunnelled phone dials. Running it here as well would take the port and stop the app from serving." (64w) | *(Remove developer command from Settings; move headless server guide to docs.)* |
| 2 | `MobilePairingTab.tsx:269` | "Opens a listener on the port below, reachable from your local network, so a paired phone sees the same chats and sessions as this window. Off by default: nothing listens until you turn it on, and turning it off stops it immediately. Paired devices keep their credentials and reconnect when it is on again." (54w) | "Allow paired phones on your local network to connect to this computer." (12w) |
| 3 | `device-list.ts:145` | "It posts as you on GitHub and Bitbucket, with the accounts signed in on this computer. Anyone who can unlock the phone can do the same. The Switchboard app asks for Face ID or the passcode and shows each write in full before it posts. You can remove this here at any time." (53w) | "Lets this phone post PR comments and reviews as you after device unlock. You can revoke it anytime." (18w) |
| 4 | `SnoozePresetsPanel.tsx:341` | "Each device uses its own local time when it opens the menu. If a clock change skips the time on that day, the time moves forward by the skipped amount (02:30 becomes 03:30). If the time occurs two times, the first one is used. A day in a duration is 24 hours." (52w) | "Presets use each device's local time and sync to paired phones." (11w; move DST edge cases to `Learn more`) |
| 5 | `BridgeStopPanel.tsx:122` | "Stop all bridge work stops every chat the bridge started or messaged here, and refuses new bridge work. It can interrupt a turn you started when the bridge steered a message into it, and it does not undo a commit, push or other action that already happened." (47w) | "Stops active bridge chats and blocks new ones. Already completed edits or commits are kept." (15w) |
| 6 | `settings-rows.ts:273` | "After the first turn of a new chat, a small model writes a short title from that turn. Off keeps the first words of your message, which is what the chat is called until then. Renaming a chat always wins, and an existing chat is never renamed." (47w) | "Name new chats automatically after the first reply. Manual titles are never overwritten." (13w) |
| 7 | `BridgeProjectsPanel.tsx:128` | "The bridge can find, open and message chats only in the projects you tick. Those chats run with your own access to this Mac. Highest mode is the widest mode the bridge may drive a chat in there, and a chat that runs wider is refused." (46w) | "Choose which projects the assistant can access and the highest permission mode it can use." (15w) |
| 8 | `settings-rows.ts:341` | "Named credential sets for Claude Code, Codex and OpenCode with their usage limits and reset times. Each account's menu sets the default account and default model, renames it, tests or repeats the sign-in, refreshes usage, copies its folder path, or deletes it." (42w) | "Agent accounts, sign-in status, and default models for this computer." (10w) |
| 9 | `settings-rows.ts:349` | "A new named account for a built-in agent (Claude Code, Codex, OpenCode, Gemini CLI, Mistral Vibe, Cline, GitHub Copilot) or for any local command that speaks the Agent Client Protocol: pick the agent, sign it in and test it, then name it." (42w) | "Connect a built-in agent or a custom local agent command." (10w) |
| 10 | `settings-rows.ts:282` | "Automatic uses Claude Haiku on the account with the most room left in its 5-hour window, and a cheap Codex model when no Claude account has room. A chat keeps the first words of your message when none of them answers." (41w) | "Fast model used to generate titles. Automatic picks an available low-cost model." (12w) |
| 11 | `GoogleMintPanel.tsx:140` | "A Desktop-type OAuth client from Google Cloud. The secret is not a real secret for this client type - PKCE is what protects the exchange - but the token it mints is, so treat the QR below like a password." (40w) | "Google OAuth credentials for remote VM relays. Treat the generated QR code like a password." (15w) |
| 12 | `settings-rows.ts:434` | "Keep both versions of every file an agent changes, so you can read the diff and revert single hunks later. Off keeps the path and the line counts only, and new cards offer no diff and no revert." (38w) | "Save before-and-after file snapshots so you can inspect diffs and undo edits later." (13w) |
| 13 | `SnoozePresetsPanel.tsx:355` | "The menu shows the soonest first, so the list order does not change it. Two presets that wake in the same minute show once: the one higher in the list wins. The preview changes when a change saves." (38w) | "Snooze options always sort by soonest wake time." (8w) |
| 14 | `settings-rows.ts:297` | "Which option is highlighted first. You still choose for every new thread. Local runs the agent in the project root; New worktree creates a fresh git worktree off HEAD so parallel threads don't trample each other." (36w) | "Default checkout for new chats. Worktrees isolate parallel chats in separate folders." (12w) |
| 15 | `settings-rows.ts:235` | "What Enter does with a message sent mid-turn. Steer hands it to the agent at its next step; Queue holds it until the turn ends. Option+Enter does the other one. OpenCode always queues." (33w) | "Choose whether Enter steers a running turn or queues your message. Press Option+Enter for the other." (16w) |
| 16 | `settings-rows.ts:216` | "Sends launch, session, tour and crash counts with the app version, platform, chip and a random install id, never a path, name or message; one click here turns it off." (30w) | "Send anonymous app health and crash counts. Paths, names, and chat content are never sent." (15w) |
| 17 | `SourceControlPanel.tsx:241` | "An Atlassian API token with the scopes read:user:bitbucket, read:repository:bitbucket, read:pullrequest:bitbucket, write:pullrequest:bitbucket, and optionally read:workspace:bitbucket to suggest workspace members as reviewers. Stored encrypted on this computer." (25w, 261c) | "Atlassian API token with Bitbucket pull-request access. Stored encrypted on this computer." (12w; list scopes under `Learn more`) |

Also fix two factually wrong strings immediately:
- `storage-usage.ts:46` ("every chat, message, card and board. Remove chats from Archive & data instead.") -> `"Saved chats, messages, and search index."`
- `settings-rows.ts:696` ("The file is the same source as this page...") -> `"Edit local preferences directly in JSON. Accounts, devices, and Labs switches stay in Settings."`

## 8. What to remove or move

- **Remove**: `acp_registry_search` dead stub; `labsInfo.snooze` and `labsInfo.phoneLivePages` read-only Labs rows; `labs.*`/`SB_*=1` keys in `LabsPage.tsx`; `npm run server` snippet and stale Google Play banner in `MobilePairingTab.tsx`; dead "New account" path in `ProviderInstanceDialog` (use `AddAgentDialog` for edit too); unenforced action-flag prose in `BridgeProjectsPanel.tsx`; retired Kanban references in `storage-usage.ts` and `worktree-manager.ts`; `npm run dev/server` commands in phone empty states.
- **Move**: `Updates` -> `About` (with app version); `Snooze presets` -> folded under `Chat > Advanced` and reachable from the Snooze menu; `Send test notification` -> inline button on the Notifications row; `Feature tour` 11-clip list -> inside the Tour modal; `Source control` -> `Integrations`; `Default model` -> per-agent group header (matching its storage scope); `Google work VMs` -> folded `Devices > Advanced`; `Instinct bridge` 5-panel console -> `Integrations` when enabled; `Storage` + `Archive & data` -> merged `Storage & data` (adding Worktrees to disk totals and permanent delete to Archived).
- **Fix mechanics**: remove double-gating between `limit_auto_resume` and `autoResumeAfterLimit`, and fix `settings-rows.ts:734-738` so runtime-enabled Labs rows appear in search; disable `titleModel` when `generateTitles` is off; stop mutating the global `chat.runtimeMode` default whenever a single chat switches mode; migrate all legacy inline-styled panels and white-on-`--accent` buttons to `ui/` primitives.

## 9. Usage redesign (compact, comparable, per-account and per-agent)

**One shared contract across Desktop, iOS, and Android (`src/shared/provider-usage.ts`)**:
- **Consistent polarity**: Default to **`% left`** with the bar filled to **`% left`** (add a single `Show % used` preference that flips both number and bar together so text and bar never disagree).
- **One severity scale**: `>20% left` neutral/agent accent, `<=20% left` amber (`--warning`), `<=10% left` red (`--error`). Apply everywhere: Usage view, Account cards, Details bars, Context meter, and Codex reset eligibility.
- **Pace tick**: draw a 2px vertical tick inside each limit bar at `% of window time left`, so users immediately see whether burn rate is ahead of or behind the reset clock.
- **One reset formatter**: `resets in 2h 14m` (<24h), `resets Tue 3 Nov` (>=24h), respecting user locale everywhere (eliminating `en-GB` vs `en-US` clashes).

**Dedicated `Usage` view (Desktop modal/page via `Cmd+Shift+U` or sidebar, plus linked from Accounts and Details)**:
- Top bar: Machine filter, Agent filter, segmented **`Limits | Spend & tokens`** switch, global **Refresh** button, and `"Updated 2m ago"` from `fetchedAtMs`.
- **Limits view**: grouped by agent (Claude, Codex, Antigravity). For each window (`5-hour`, `Weekly`, plus model-scoped rows like `Weekly (Opus)` and Codex `Spend limit` / `Credits`), show a compact horizontal pooled bar where each account is a clickable segment sorted by most room left, or aligned compact rows with `name · plan`, bar + pace tick, `% left`, reset countdown, and Codex reset-credit pill. Hover/click opens a small popover with account email, exact reset timestamp, overage detail, and `Use reset credit`.
- **Spend & tokens view** (Phase 2 after SQLite rollup): `24h / 7d / 30d` window, total USD + processed/cached tokens, per-agent share bar, and per-model table. Fix Desktop `provider-event-reducer.ts:390` first so Claude and Codex `turn.completed.costUsd` are recorded.

**In-chat surfaces**:
- **Composer context meter**: replace the `24x24` `7px` ring with a crisp `14px` radial ring + tabular `42%` label (or icon-only below 50%), proper `aria-label`, and never coerce null `maxTokens` to `200000`.
- **Chat Details (Desktop + phones)**: show all active windows for the chat's account/model with reset times, hide `Unavailable` rows for agents without quotas, and link to `Usage`.
- **Account switcher**: show a tiny `% left` pill beside each account in `UnifiedProviderPicker` and mobile `ProfilePicker` so users pick an account with room left without leaving chat.
- **Limit & Spend bands**: allow 2-line wrap on narrow panes instead of truncating, display reset time on Spend block, and format Android's reset timestamp instead of printing raw epoch ms.

## 10. Phones (`apps/mobile` and `apps/android`)

Align both phones onto the same 6 sections, labels, and <=1-sentence copy:
1. **Account**: `Google account` (23-word disclosure, masked input, sign-out confirm on both; replace `"device keychain"` on Android with `"device secure storage"`).
2. **Connections**: `Machines` (add `Sleep status` override to Android; remove `npm run dev` / `npm run server` from empty states).
3. **Usage** *(new screen)*: per-agent and per-account `% left` bars with pace ticks and reset times from `provider-instances:usage`; update Android `RemoteDecoders.kt:154-161` to preserve full `ProviderUsage` fields.
4. **Chat**: `Follow-up while working` (`Steer / Queue` with 1-sentence help), `Auto-resume after limit` (when enabled), `Theme` (once mobile theming ships).
5. **Labs**: `Run live pages` and `Triage an issue` live here on **both** phones with identical 1-sentence descriptions.
6. **App**: `BuildStamp` (version + build/OTA) on both, `App log > Share` added to iOS, `Privacy policy`, `Leave demo` (demo mode only).

Also align in-chat Agent Settings: use one label (`Permission mode` with 1-line mode descriptions on both), move token/cost summary into Chat Details (retiring the hidden header tap), stop printing raw `oauth dir` / `env` on Android, and fix Android Spend block epoch ms (`ThreadScreen.kt:3265`).

## 11. Build order and sizes

Each implementation PR must include a `docs/feature-parity/<feature>.json` manifest covering Desktop, iOS, Android, backend, storage, and rollout.

| Phase | Size | Scope |
|---|---|---|
| **P0. Copy, bugs & lint guardrail** | **S** | Rewrite worst Settings copy per Section 7, remove dead stubs (`acp_registry_search`, read-only Labs rows, `npm run server` copy, Kanban leftovers), fix Android Spend block epoch ms, fix Desktop `turn.completed.costUsd`, add 180-char + jargon/OS lint test. |
| **P1. Unified Settings primitives** | **M** | Standardize `SettingsRow`, `SettingsCard`, `FoldedSettingsSection`, and `Learn more` disclosure; replace inline-styled panels (`Diagnostics`, `Updates`, `LaunchConfigs`, `Archived`, `GoogleMint`, `ProviderInstanceDialog`) and fix white-on-`--accent` contrast. |
| **P2. Desktop IA reorganization** | **M** | Ship 4-group sidebar, merge `Appearance -> General` and `Storage + Archive & data`, unify `Projects` into one per-project view, move `Updates`, `Tour steps`, `Source control`, `Snooze presets`, `Google work VMs`, and `Bridge` console; fix Labs search indexing and `runtimeMode` mutation. |
| **P3. Unified usage contract & in-chat polish** | **M** | Single `% left` polarity + matching bar fill, single 20%/10% severity scale, single reset formatter, pace tick, global Refresh + `fetchedAtMs`, crisp `ContextWindowMeter`, full windows + resets in Chat Details, `% left` pills in account pickers. |
| **P4. Dedicated Usage surface (Desktop + phones)** | **M** | Build pooled per-agent/per-account `Usage > Limits` view on Desktop (`Cmd+Shift+U`) and `Settings > Usage` on iOS & Android; update Android `RemoteDecoders.kt`. |
| **P5. Phone settings parity** | **M** | Align iOS & Android Settings sections/copy, add Steer/Queue help, add iOS `App log` share + sign-out confirm + masked input, add Android `Sleep status` + clean profile labels, align in-chat Agent Settings. |
| **P6. Usage history rollup (follow-up)** | **L** | Persist per-turn token/cost rollups in SQLite and light up the `Usage > Spend & tokens` 24h/7d/30d breakdown across Desktop and phones. |
