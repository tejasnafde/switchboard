# Roadmap - deferred features

> **Worktree update (2026-08-24):** repository-scoped serialization, a real
> setup hook, cone sparse checkout, correlated progress, canonical ownership,
> and restart recovery shipped in the backend-owned `WorktreeCreation` saga.
> See `docs/plans/archive/2026-08-24-worktree-creation-transaction-design.md`; older
> renderer-side creation notes are historical and must not become a second path.

Features that have a clear product shape but are not in the immediate work
queue. Captured here so they don't get lost when the next conversation
boots fresh. Each section ends with a "what unblocks this" note so we
know what would have to change to pull it into the active queue.

Last refreshed: 2026-09-24.

---

## 1. Slack `@Switchboard` → kanban card (with two-way sync)

**Shape.** Install a Slack app (bot user). Subscribe to `app_mention`
events. When someone mentions `@Switchboard` in any thread:

1. Pull the thread via Slack API.
2. Run a single cheap-model turn (using whichever provider is configured -
   Claude / Codex / OpenCode) that emits structured JSON:
   `{title, description, suggested_project, suggested_runtime_mode}`.
3. Insert into `kanban_cards` (existing table). Card lands in `Backlog`
   for the suggested project, or in an "Inbox" column if the project is
   ambiguous.
4. Reply in-thread with a deep link `switchboard://card/<id>` and copy:
   "card added, fill it in to start work."

**Two-way sync (the differentiator).** When a kanban card transitions to
`done` (and has a `slack_thread_ts` recorded), post back into the
original thread:
> ✅ shipped - PR #123

Closes the loop without copy-paste. Same hook fires on `needs_input`:
> ⚠️ paused - agent is waiting for your input on `<card title>`

**Edge cases.**
- No provider configured → card lands as raw text, no auto-fill.
- Provider quota exceeded → same fallback.
- Project unclear → land in Inbox column.
- User invokes `@Switchboard` in a DM rather than a channel → still
  works; card is created against the user's default project.
- Mention without text → reply asking for description.

**Architecture (the part that's deferred).** Switchboard is a desktop
app, so the Slack webhook receiver can't live inside Electron. Two
options:

- **Cloud relay.** Tiny stateless service (Cloud Run / Fly / Workers)
  that receives Slack events and proxies to the user's running
  Switchboard over a long-lived WebSocket. Handles the auth token issue
  and lets users on locked-down networks still receive events. Cost:
  small but ongoing. Risks: PII transit, multi-tenant auth.
- **User-hosted tunnel.** User exposes Switchboard via Tailscale Funnel
  / ngrok / cloudflared. Switchboard listens on a configurable port.
  Zero hosting cost, more setup friction, no PII concerns.

**What unblocks this.** A decision on cloud vs user-hosted (or "both,
user-hosted by default, cloud as paid SaaS"). Until then, the desktop
side of the work is straightforward: add a `kanban_cards.slack_thread_ts`
column, an "Inbox" column to the kanban, and a webhook listener that we
can wire up to either transport later.

**Reference.** A user-hosted tunnel needs a client, a control channel,
a host registry, a wire protocol, the tunnel itself (WebSocket, with
WebRTC as an option) and shared types. Design each part before
committing to a transport.

---

## 2. Mobile remote-control app

**Shape.** A real iOS / Android app that:

- Lists active local Switchboard sessions.
- Renders the message stream live (via the same wire protocol the read-
  only viewer would use).
- Sends new turns.
- Approves `AskUserQuestion` and tool-approval prompts.
- Switches runtime mode.
- Shows context-window meter and cost.

**Why deferred.** Real scope. Auth model (Switchboard issuing a pairing
token), wire protocol stability (bumping the protocol breaks every
mobile version not on the latest), App Store review cycle, the full
Slack-style cloud-relay-vs-Tailscale decision - all the same
architectural calls.

**What unblocks this.**
1. Cloud-vs-Tailscale decision (shared with Slack feature).
2. Apple Developer account + TestFlight setup.
3. Pairing-token auth design.

**Reference.** The same relay parts as above. A desktop-paired mobile
controller sits on top of them.

---

## 3. Voice input

**Shape.** Push-to-talk on a global shortcut (proposed: `⌘⇧V`,
hold-to-talk). Speech transcribed to text → inserted into the focused
chat input (or, if nothing is focused, into the active session's draft).

**Three tiers, ship all three.**
- **Default: whisper.cpp via WASM, fully local.** ~150 MB model
  download, runs faster than realtime on M-series CPUs. Cost: $0/month.
  Quality: solid for clear speech, mediocre on technical terms with
  background noise.
- **Optional: Groq Whisper API (BYOK).** $0.04/hour ≈ $1/month for 30
  min/day of dictation. Quality matches OpenAI, much faster. User pastes
  their Groq key in Settings.
- **Optional: OpenAI Whisper API (BYOK).** $0.006/minute ≈ $5/month for
  30 min/day. Best quality on jargon ("Prisma", "PubSub", file paths).

**Differentiator over Superwhisper.** Switchboard knows the active
project, so transcription can be biased toward project terminology
("PR" not "P R", "Prisma" not "prism uh"). Pass a small vocabulary hint
derived from `package.json` deps + recent CLAUDE.md content as a prompt
to the transcription endpoint when supported.

**What unblocks this.** Nothing technical. It's deferred only to keep
the immediate queue focused on harness ergonomics. ~3-5 days of work
including the BYOK plumbing and the project-terminology biasing.

---

## 4. Provider hot-swap mid-conversation - context preservation - ✅ SHIPPED

> **Update (2026-08-24):** The adapter-agnostic bounded handoff path shipped.
> Cross-provider changes schedule `pending_handoff_from`; the first accepted
> turn injects a versioned, bounded transcript preamble and clears the marker
> atomically. Same-provider OAuth profile changes preserve the provider-native
> transcript through validated, conflict-aware migration and resume. Cursor
> imports use the same one-time handoff into their runnable Claude continuation.
> Regression coverage lives in `conversation-rotation-fallback.test.ts`,
> `provider-switch-ws.test.ts`, and `user-turn-submission-contract.test.ts`.

**Shape.** Switchboard already lets the user swap agent type mid-chat
via `handleAgentTypeChange` in `ChatPanel.tsx`. Today's behaviour: tear
down the outgoing provider session, the next `handleSend` calls
`startSession` on the new provider. The visible message stream persists
in the zustand store, so the chat *looks* continuous - but the new
adapter starts with **zero conversation context**. Every prior turn
might as well not exist as far as the new agent is concerned.

The deferred work is closing that gap so swapping providers preserves
real context the new agent can reason over.

**Two implementation options.**

- **A. Replay-summary on swap (simpler).** When the user picks a
  different provider/instance, run a cheap-model turn on the *outgoing*
  provider that summarizes the conversation so far. The new provider's
  first turn receives the summary as system context, then continues.
  Loses true context continuity (the new adapter doesn't see raw
  history) but is cheap to implement and adapter-agnostic.
- **B. Maintain parallel sessions per adapter (richer).** Switchboard
  conversation = N provider sessions, one per adapter ever used. On
  swap, fast-forward the *target* adapter's session by replaying any
  messages it hasn't yet seen, then continue. True context continuity
  per adapter. Costs token replay every time you swap to an adapter
  that has never seen recent turns.

**Recommended path.** Ship A first (faster, lower risk, covers 80% of
the use case). Promote to B if users start swapping more than once
per conversation regularly.

**Why deferred.** The naïve swap mechanism is good enough for casual
use ("retry this turn under a different provider"). The richer
context-preserving version is multi-day work and depends on schema
changes (#5 below) to identify which credential/instance is in use.

**What unblocks this.** Decision on A vs B. Multi-instance schema (#5)
ships first. Adapter changes to accept an `instanceId` at
`startSession`.

---

## 5. Multi-instance provider picker - ✅ SHIPPED

> **Update (2026-06-01):** This shipped. `provider_instances` table +
> `ipc/provider-instances.ts` + `UnifiedProviderPicker` + Settings →
> Providers tab are all live (env or `oauth_dir` auth, safeStorage-encrypted
> env, per-instance accent color, session migration across credential
> rotation). The auto-rotation-on-rate-limit follow-up described below is
> still deferred. Original shape kept below for history.

**Shape.** Today, each agent type (Claude Code / Codex / OpenCode) is
configured by a single set of env vars / OAuth tokens / API keys.
Users with multiple Codex accounts (`codex-work`, `codex-personal`,
`codex-frontier`) currently have to swap shell environments to use
them.

The answer is **multiple named instances per driver kind**:
each instance has its own display name, accent color, env vars, and
shows up in a sidebar of icon-rounds (CW / CF / CP) above the model
picker. See the screenshot the user shared 2026-05-04 for the
reference UI: left rail of instance icons + searchable model list
scoped to the selected instance + `⌘1`–`⌘N` keyboard shortcuts on the
visible models.

**What needs to change in Switchboard.**

- `provider_instances` table in settings DB: `(id, agent_type,
  display_name, accent_color, env_json, created_at)`. Multiple rows per
  `agent_type` allowed.
- Settings → Providers gets a list-of-instances UI (one card per
  instance).
- Model picker dropdown becomes two-pane: left rail of instances for
  the active agent type, right pane of models for the selected
  instance.
- Adapter `startSession` accepts `instanceId`; the registry resolves it
  to env vars at spawn time.
- StatusBar shows the active instance name next to the model id.

**Auto-rotation between instances (follow-up, not v1).** Once we have
multiple instances stored, a natural extension is: on rate-limit error
from one instance, mark it cooling-off for N minutes and route the
next request to the next-available instance. Pool selection policy
options: round-robin, least-recently-used, cost-prioritized. UI: per-
instance pill with a colored dot (green / yellow / cooling-off-with-
countdown). This was originally tracked as "subscription autorotate"
but the screenshot the user shared is the static picker, not
auto-rotation. Picker first, rotation as a v2.

**What unblocks this.** Schema design (`provider_instances`
migrations) + a pass over each adapter to thread `instanceId` through
`startSession`.

**Reference.** Once instances multiply we will want a
`(base_model, reasoning) → full_model_id` mapping table, so that each
model and reasoning pair resolves to one full model id.

---

## 6. Attention-ordered chat list (mobile first)

**Not in the first app release.** Recorded 2026-08-02.

Agent desktop apps are moving their sidebar from a static tree of
folders/chats/repos to an attention model: whatever needs you bubbles up,
everything settled drops away. The case for it is much stronger on MOBILE,
where reaching a chat costs four screens (Connections → Projects →
Conversations → Thread) and the thing you actually want is "which of my agents
needs me right now".

Why this is cheap for us: the signal already exists and is already classified.
`pushForEvent` (`src/shared/push-policy.ts`) sorts events into approval /
question / done / error, which is exactly the ordering a list would want. The
same classifier can drive the UI, which also keeps the list and the
notifications from ever disagreeing.

Three things to get right:

- **Segment, do not re-sort.** Sorting the whole list by attention destroys
  spatial memory - "my repo is third from the top" is real muscle memory, and
  a list that reorders under you is worse than a static one. Pin an attention
  section above a stable list instead.
- **"Settled" needs a definition.** An explicit `thread.settled` event would
  do it. We have no such concept, and inferring it from `turn.completed` is wrong for
  a thread whose last turn ended in an error or an unanswered question. This is
  the actual work; the sorting is the easy part.
- **On mobile it should REPLACE the middle levels for the default path**, not
  sit on top of them. Adding an attention screen above four existing ones makes
  navigation worse, not better.

Desktop is a weaker case (its sidebar is already one level and always visible)
but not a null one: the same "which agent needs me" question is what drives
push suppression by presence, added in the same batch. Same question, three
surfaces.

## 7. Build size, desktop and mobile

Recorded 2026-08-02, measured against the 0.8.0 / mobile 0.3.0 releases. Every
number below was measured, not estimated.

**Where it stands**

| Artifact | Size |
|---|---|
| macOS arm64 `.zip` | 168 MB |
| Windows `.zip` | 204 MB |
| Windows installer | 148 MB |
| Android APK | 107 MB |

Our own compiled output is 4.6 MB of that (`out/`: renderer 2.6, server 1.3,
main 0.7). So this is almost entirely Electron plus what electron-builder packs
out of `dependencies`, and the wins are in the dependency list rather than in
our code.

**Two concrete desktop findings**

- **`effect` is 33 MB and is not used.** `src/main/provider/types.ts` has
  `import type { Effect } from 'effect'` and re-exports it; nothing imports
  that re-export. A type-only import is erased at compile time, so the runtime
  dependency buys nothing at all. Deleting the import and the package should be
  a straight 33 MB off every desktop artifact. Verify by searching for the
  re-export before removing - the grep that found this excluded `useEffect`,
  `dropEffect`, `NSVisualEffectView` and "Effective", and all 17 remaining hits
  were those false positives.
- **`node-pty` is 63 MB, of which `prebuilds/` is 58 MB.** Those are prebuilt
  binaries for every platform and architecture; a packaged app needs the one it
  was rebuilt for. Pruning needs care rather than a blanket ignore: `npm run
  rebuild` (@electron/rebuild) produces the binary actually loaded, and the
  interplay with `prebuilds/` decides whether the app finds it. Get this wrong
  and terminals break at runtime on one platform only, which is the worst
  failure shape available.

**One mobile finding**

- **`expo-dev-client` is in `dependencies`, not `devDependencies`**, so the
  PRODUCTION APK ships the dev launcher and dev menu. Confirmed by extracting
  the release APK: `expo.modules.devclient`, `devlauncher` and `devmenu` are all
  in `classes3.dex`. Moving it means `expo start --dev-client` still needs it
  installed locally, so check that the development EAS profile still builds
  before assuming this is free.

**Also worth a look, not yet investigated**

- The renderer is one 2.5 MB JS chunk. Vite warns about it on every build. Code
  splitting the IDE pane and the kanban view would help first paint more than
  it helps download size, since the file ships either way.
- `@pierre/diffs` (8 MB) and the three `@xterm` packages (~9 MB combined) are
  used, but neither has been checked for a lighter entry point.

**Do not start here.** Nothing above is a correctness problem, and the desktop
floor is Electron regardless. The `effect` removal is the exception: it is one
line, 33 MB, and carries no runtime risk because the import is type-only.

## 8. Settled completion (don't call it "done" while an agent is waiting on a peer)

**Shape.** Today "turn finished" - the system notification plus the sidebar
going idle - fires the moment the model stops generating, even when the model
stopped because it is waiting on a `/send-to` or `send_agent_message` reply
from a peer session (see "Cross-session messaging" in AGENTS.md). The user
gets a "done" signal for work that is not actually done; the real answer is
still in flight on another session. Instead, a session with an outstanding
peer message should show "waiting on `<peer>`" in the sidebar and in the
status bar, and the turn-completed notification should be suppressed until
the whole chain has settled - either the peer replies and this session's
agent produces its own real completion, or the reply times out.

The backend has part of what is needed. `ProviderRegistry.deliverPeerMessage`
delivers a peer message and publishes `sent` and `received` events, and the
pure guards in `src/shared/peer-messaging.ts` handle dedupe, hop depth and the
per-sender budget. It does NOT correlate a reply with the message it answers,
and it has no reply timeout: the peer tool contract defines delivery as one
way. So the backend first needs a reply lifecycle (which message is still
waiting, which reply answers it, when it times out). Only then can the UI show
"waiting on `<peer>`" and gate the existing `turn.completed` notification
(`src/renderer/services/notifications.ts`) on it.

**What unblocks this.** Agent-to-agent sends becoming common enough that
early "done" notifications are a real annoyance - right now peer messaging is
new and lightly used, so the wrong signal is a minor nuisance rather than a
trust problem. Worth revisiting once `/send-to` and the Claude-only MCP
peer-tools see regular use.

## 9. Copy-on-write sandboxes (APFS clonefile instead of git worktrees)

**Shape.** Git worktrees share the object DB but not the working tree, so
`node_modules`, build caches, and `.env` files are absent in a fresh worktree
and have to be recreated or cloned in per-card (see the worktree node_modules
clone below). An APFS `clonefile()` copy of the whole project folder -
`node_modules`, build caches and `.env` included - sidesteps that: the copy
takes time that grows with the number of files, not their size (measured:
a 934 MB `node_modules` cloned in 6 to 9 seconds for PR #107), consumes near-zero
disk until files actually change (copy-on-write at the filesystem level, not
git's object model), and the card workflow becomes Apply to project / Open
diff / Discard instead of branch-and-merge. This is macOS APFS only (`cp -c`
/ `clonefile(2)`); the nearest equivalent is Linux reflink on btrfs/XFS, and
there is nothing comparable on Windows, so git worktrees stay as the
cross-platform fallback rather than being replaced outright. Apply also needs
its own merge step - "Discard" is a plain directory delete, but "Apply" has
to reconcile the clone's changes back into the real project the same way a
worktree's changes get merged back today, which is new work, not a side
effect of the clone.

Partly addressed already: the worktree `node_modules` clone (PR #107,
`src/main/git/dependency-clone.ts`) solves the dependency-reinstall half of
this problem for the existing git-worktree path, via `cloneDependencyDirsInBackground`.
It does not touch worktree creation time or total disk use for the rest of
the project tree - that's the part a full APFS clone would additionally buy.

**What unblocks this.** The node_modules clone turning out not to be enough -
either because worktree creation time (still a `git worktree add` plus a
background dependency copy) or total disk use across many concurrent cards
becomes a real complaint. Until then the existing worktree + dependency-clone
path covers the common case at lower implementation risk.

## 10. Settings UI overhaul

**Shape.** The Settings dialog moved onto a Radix Dialog in #128, but only its
shell uses Tailwind. The tab bodies still carry about 126 inline `style={{}}`
objects, and the layout grew one tab at a time. The owner wants to redesign the
whole Settings UI rather than port those styles one by one, so the inline
styles stay until that redesign.

**What unblocks this.** A design for the new Settings layout (mock first, as
with the sidebar and composer).

## 11. Next-prompt suggestion (Tab to accept)

**Shape.** After a root chat turn ends, ask the chat's own provider session
for the user's likely next message (one short line). Show it as the
placeholder of an EMPTY composer with a Tab key badge. Tab fills it in
(editable), Escape dismisses it for that turn, typing hides it. Never on
subagent or hub-child chats, never while a menu, approval or question card
is open, and not on phones (no Tab key). Labs setting, off by default.

- Claude: the installed Agent SDK already has `promptSuggestions: true` and
  a `prompt_suggestion` message after `result`; `claude-adapter.ts` does not
  use them yet. Claude itself skips the first turn and turns near the limit.
- Codex: app-server `thread/sample` with low effort on a hidden fork that
  shares the parent's prompt cache (Codex 0.165 or later).
- Do not reuse the chat-title runner: it starts a fresh process per call,
  with no cache and no chat context.
- Tab already means "pick" in the send-to, @ and slash pickers
  (`picker-keydown.ts`); check "a picker is open" first.

**Usage measured on the owner's Mac (2026-11-05 to 11-12, all profiles).**
Typed prompts in root chats: 56 to 545 a day, about 225 on average. Hub
and agent wake-ups (child reports, task notices, peer messages): 31 to 302
a day. Child chats: 0 to 24. Subagents: 3 to 66 (never suggested). Codex: 0.
If a suggestion fires after every completed root turn (typed plus wake-ups),
that is about 160 to 850 a day, about 400 on average. Each one re-reads the
thread context, mostly from the prompt cache: about 11k input tokens on a
small thread, growing with the thread, plus 20 to 50 output tokens. At 400 a
day and 11k to 50k cached input each, that is about 4 to 20 million cached
input tokens and about 15k output tokens a day, on the subscription.

**Scope to keep it cheap.**
1. Fire only after a turn the user started (a typed prompt), not after a
   wake-up turn: that cuts the count by about 40 percent.
2. Fire only for the chat in the focused pane. The SDK `promptSuggestions`
   option is set when `query()` starts, and the documented `Query` methods
   show no per-turn setter. The same holds for gates 1 and 3 on Claude.
   Confirm a control that stops generation for a background chat (or drop
   the suggestion message unread, which does not save tokens) before
   counting on these gates for cost; Codex `thread/sample` is per call, so
   all three gates work there.
3. Skip when the 5-hour window is above a threshold (the usage probes
   already read it), as Claude does near the limit.
4. Claude only first (S, about 1 to 2 days with tests and the parity
   manifest); Codex later (+0.5 day), after the Codex pin is 0.165 or later.

**What unblocks this.** The owner asks for it, or the 5-hour limit has
room to spare after the limit-burn fixes (entrypoint, context-usage call).

## 12. Sign in to remote MCP servers from the app

**Shape.** A remote MCP server that needs OAuth today has to be signed in
from a terminal (`claude mcp` / `/mcp`). Explore an in-app sign-in: list the
remote MCP servers each provider instance sees, show which ones need auth,
and run the OAuth flow from Switchboard (system browser, loopback or deep
link redirect), so the agent session picks up the token without a terminal.
Open questions: where each agent CLI stores MCP tokens (per config dir, so
per provider instance), whether the SDK exposes an auth hook or the token
has to be written where the CLI reads it, and how phones start a sign-in
on the desktop. Prompted by https://x.com/TheAnirudh/status/2124054960031801529
(added 2026-11-21).

**Known mechanism (2026-11-24).** A Sign in button on the agent's "MCP server
is not logged in" notice. It opens the provider's sign-in page; the user then
pastes the address the browser ended on (usually a dead localhost page), and
the backend finishes the sign-in on the agent's machine. Pasting works the
same for a local agent and for one on an SSH machine, where the loopback
callback is not reachable from the browser.
- Codex: a startup failure with `reauthenticationRequired` (or text that says
  to run `codex mcp login`); `mcpServer/oauth/login` with the thread, check
  the pasted address against the sign-in's `redirect_uri` and `state`, call
  the loopback callback on the agent's machine, wait for
  `mcpServer/oauthLogin/completed`.
- Claude: a missing sign-in shows only as MCP status `needs-auth` after init;
  check statuses once after the first result and add one notice per server
  per session (skip claude.ai connectors: every unused one reports
  `needs-auth`). Sign in with the SDK control requests `mcp_authenticate` and
  `mcp_oauth_callback_url` (present in the SDK, not in its types), then
  reconnect the server.
- OpenCode: not covered.
- It stores a credential for the agent, so it is a high-risk change (packaged
  test and owner approval).

**What unblocks this.** The owner asks for it. Effort: medium (about 2 to 3
days with tests, phones staged).

## Researched, specced, not started (2026-08-09)

Both were briefed and scoped from the competitor research below; each died to
an org spend limit before any code landed. The worktrees were clean, so start
from these notes rather than looking for a branch.

### 1. Durable event-log resume (highest payoff for the phone)

Today `WsHost` keeps replayable events in a bounded in-memory
`EventReplayBuffer` and mints a random `epoch` per process, so a server
RESTART forces every client into a full re-seed (`ready { gap: true }`).
Persisting events in SQLite with monotonic sequences and resuming with
`afterSequence` survives restarts and deletes the epoch/gap machinery
for the common case.

Design constraints worked out already:
- `content` deltas are high frequency, so the DB is a spillover for restart
  survival, not the hot path: keep the in-memory buffer, batch DB writes in a
  transaction on a short interval and on turn boundaries.
- Persist the epoch in `settings` so a restarted server presents the SAME
  epoch when its log is intact.
- Prune on boot and periodically; a pruned-away `since` still answers
  `gap: true`, so that path stays live, just rare.
- `NON_REPLAYABLE_EVENT_CHANNELS` (terminal output/exit) stays excluded.
- Acceptance test: stream events, tear down the WsHost, rebuild over the same
  store, reconnect with `hello { since }`, assert no gap and exact replay.

### 2. Mobile offline outbox

`ws-transport.ts` already has an in-memory outbox for in-flight invokes; the
durable gap is the app dying while offline. Queue turn payloads as JSON via
`expo-file-system`, drain FIFO on reconnect removing each entry only after its
send resolves, and carry a stable `origin` so a retry cannot double-post
(`TurnDeduper` on the backend already keys on it). Queued turns render as
pending and are discardable; removing a connection wipes its entries. Decision
logic belongs in `apps/mobile/src/lib/outbox.ts` under root vitest per the
two-runner rule. JS only, so it stays on the OTA lane.

## Reference index

Other projects that informed this roadmap are credited in the README
(Acknowledgements).
