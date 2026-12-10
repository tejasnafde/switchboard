# Multi-Device Switchboard Design

Prior art: parts of this design (git repository identity, `alwaysOn`, multi-route connection supervision, and explicit git-bundle chat moves with `movedFrom`) draw on ideas from T3 Code.

## Goals and non-goals

**Goals**
- Make remote machines (SSH and IAP VMs, paired laptops, headless servers) first-class: identical sidebar, composer, pickers, terminals, IDE, approvals, and speed signals as local.
- Anchor conversations to projects, not to machines.
- Let multiple laptops running Switchboard view and continue the same conversations.
- Support non-git folders with one-click link suggestions and explicit linking. Never merge folders silently by basename.
- Keep Expo iOS and native Android phones working live alongside desktops and servers.
- Prepare for a future Cloud Run broker and static web client without proxying chat WebSockets through Cloud Run and without adding third-party vendors.

**Non-goals and later**
- Continuous multi-master transcript sync or CRDT merging across laptops.
- Silent cross-machine execution or automatic migration of active work.
- Silently merging non-git folders by directory name.
- Remote browser preview tunneling over SOCKS5.
- Third-party auth, hosted database, or edge-worker vendors.
- Later: retargeting an unsent draft to another machine (not in v1).

## Current state

- **Transport and wire protocol**: `src/shared/ws-protocol.ts` (`hello`, `ready`, `ping`/`pong`, `BACKEND_CAPABILITIES`), `src/shared/client-capabilities.ts` (`GATED_EVENT_TYPES`), `src/main/backend/ws-host.ts` (`WsHost`, 15 s heartbeats, seq replay, epoch), `src/main/backend/tls.ts` (`DualWebSocketServer`, self-signed EC cert pinning), `src/preload/transport-router.ts` (`TransportRouter`), `src/preload/routing-table.ts` (`RoutingTable`).
- **Auth and keys**: `src/shared/device-auth.ts` (`chat`, `terminal`, `admin`, `pr-write`, `hub` scopes; `ADMIN_ONLY_SETTING_FAMILIES`), `src/main/backend/device-sessions.ts` (one-time QR codes, sha256 sessions), `src/shared/device-identity.ts` (`device_identity_v1`), `src/main/bridge/device-key.ts` (ECDSA P-256 in `safeStorage` under `bridge.device`, keyed by `hub.installId` from `src/main/db/hubs.ts`).
- **Remote machines and server**: `src/main/db/machines.ts` (`machines` table), `src/main/machines/connection-manager.ts` (`ConnectionManager`, 5 retries), `src/main/machines/ssh-tunnel.ts` (`ssh -L`, `gcloud compute ssh --tunnel-through-iap`), `src/main/machines/provisioner.ts` (`npm install` + Node >= 20), `src/main/machines/remote-bootstrap.ts`, `src/server/index.ts`.
- **Projects, accounts, hub, clone, handoff**: `src/renderer/components/sidebar/MachineLayer.tsx` (machine-first sidebar), `src/shared/project-grouping.ts` (workspace grouping), `src/shared/hub-remote.ts` (`remoteUrlKey`, `parseGitRemoteFetchUrls`, `HubMachineDescription`, `HubMachineAccount`), `src/main/db/provider-instances.ts`, `src/shared/provider-usage.ts` (`ProviderUsage.account`), `src/main/ipc/project-clone.ts` (git clone + opt-in `.env` copy), `src/shared/handoff.ts` (budgeted preamble replay).
- **Phones**: Expo iOS (`apps/mobile/src/stores/connections.ts`, `apps/mobile/src/lib/pinned-websocket.ts`, `apps/mobile/src/lib/home-recents.ts`) and native Android (`apps/android/app/src/main/java/app/switchboard/mobile/platform/protocol/AuthenticatedWsCoordinator.kt`, `data/connection/ConnectionFleet.kt`, `ui/home/HomePresentation.kt`) attach live with foreground fresh-socket racing.
- **Flags**: `src/shared/labs.ts` (`LABS_FLAGS`, `labs.<flag>` admin-only rows) and `src/main/backend/flag-capabilities.ts`.

---

## First-class remote

Remote machines (SSH/IAP VMs, paired laptops, and headless servers) must feel identical to the local machine across desktop and phones. Below are the gaps that still make remote second-class today, and how v1 closes each one:

1. **Local-only account, model, effort, and usage pickers (`Size: M`)**:
   - *Today*: `useProviderInstanceStore` (`src/renderer/stores/provider-instance-store.ts`) only reads local `providerInstances.list()`, so `UnifiedProviderPicker.tsx`, `ChatPanel.tsx`, and `Settings > Accounts` list local accounts on remote chats; `ChatDetailsPopover.tsx` hides usage bars when `machineId !== 'local'`.
   - *v1 fix*: Key `provider-instance-store` by `machineId` (`invokeOn(machineId, ...)`) so account, model, effort, and usage pickers read and manage the active chat's machine on desktop and phones.

2. **ACP agents blocked on remote (`Size: S`)**:
   - *Today*: `remoteBlockedProviderLabel` (`src/main/provider/remote-gate.ts`) rejects every ACP agent (OpenCode, Gemini CLI, Mistral Vibe, Cline, Copilot CLI) under `SWITCHBOARD_REMOTE`.
   - *v1 fix*: Replace the blanket `speaksAcp` block with per-machine CLI availability checks so installed ACP agents run remotely just like locally.

3. **File attachments and long-paste folding blocked on remote (`Size: S`)**:
   - *Today*: `ChatInput.tsx` (`onRemoteMachine`) rejects non-image files, folder drops, and folded long pastes with `ONLY_ON_THIS_MAC`.
   - *v1 fix*: Add a size-capped `files:upload-attachment` channel on `WsHost` (stored in the remote's `pruneAttachments()` temp dir) so dropped files and folded pastes work identically on remote chats.

4. **Fragile remote setup, `npm install`, and unsafe server updates (`Size: M`, folds in server packaging)**:
   - *Today*: `AddMachineModal.tsx` defaults `remoteUser` to `'ubuntu'` and closes on submit without progress; `src/main/machines/provisioner.ts` requires Node >= 20 and remote `npm install` with no DB backup or rollback; phones pair headless servers by pasting a raw `ws://...?token=...` URL.
   - *v1 fix*: Replace `npm install` with self-contained checksummed server tarballs (`SHA256SUMS`, Linux x64/arm64 first, hosted on GitHub Releases, staged under a noclobber lock). A thin launcher snapshots SQLite (`switchboard.db`, `-wal`, `-shm`) before swapping versions, runs a health gate, rolls back on failure, and never downgrades a newer server. Replace the blind add form with a guided flow (auto-detect login user, live step progress, actionable SSH/IAP errors, automatic update handling, and QR/6-char pairing from headless servers).

5. **Path-routing collisions and noisy connection status (`Size: M`)**:
   - *Today*: `RoutingTable` (`src/preload/routing-table.ts`) keys path calls (`cwd`, `repoRoot`, `projectPath`) by raw path without `machineId`, so matching paths on two machines collide; `ChatStatusBand.tsx` treats every offline remote as an error with no RTT or health signal.
   - *v1 fix*: Key every path call by `(machineId, path)`. Surface `WsHost` 15 s `ping`/`pong` RTT and state through a quiet header/sidebar indicator (silent green dot when healthy, subtle slow/reconnecting badge on lag or drops, calm "Asleep" for sleeping laptops, "Offline + Retry" for servers) plus optimistic message echo.

6. **Remote IDE, server handlers, and local-only stores (`Size: M`)**:
   - *Today*: `IdePane.tsx` requires an SSH-forwarded port (missing on direct-WSS paired laptops); `src/server/index.ts` omits `registerStorageHandlers` and `registerDiagnosticsHandlers`; `skill-store`, `bookmark-store`, `review-store`, and `getSnoozePresets` read `'local'` only, and phone `ReviewsScreen` reads one machine's accounts.
   - *v1 fix*: Register storage and diagnostics handlers on the headless server; route skills, bookmarks, snooze presets, and reviews per machine (aggregating Reviews across connected machines with machine badges on desktop and phones); proxy remote code-server over authenticated `WsHost` or forwarded port so paired laptops and VMs share the same embedded IDE pane.

7. **Scoped approval cards on remote peers (`Size: S`)**:
   - *Today*: Paired laptops and phones without `admin` or `pr-write` can receive `HostWriteApprovalCard` or `SecretRequestCard` (`agent-secret:` is `admin`-only in `src/shared/device-auth.ts`) with unclear failure states.
   - *v1 fix*: Allow toggling `pr-write` per paired laptop (matching phones), keep `agent-secret:` restricted to the owning machine's console/SSH admin session, and show a clear inline prompt ("Answer on [Machine]" or "Enable PR writes in Settings > Devices") when a scope is absent.

**First-class remote draft parity scope**: `desktop`, `reactNativeIos`, `nativeAndroid`, `sharedBackendApi`, `storageDataMigration`, and `updateRelease` (checksummed server tarball + launcher): all `implemented`.

---

## Key screens and UX

### Pairing a second laptop or adding a remote VM (Settings > Machines)
- **Add laptop**: Laptop A opens a card with a 5-minute QR and 6-character code (`chat` locked on; `move` and `terminal` checked and editable; `admin` never offered). Laptop B scans or types the code with "Pair both ways" checked by default so both laptops pin each other's TLS cert, exchange LAN/Tailscale routes, and load projects in one flow.
- **Add SSH / IAP VM**: Pick an SSH alias, IAP VM, or host (login user auto-detected, never hardcoded to `ubuntu`). The dialog stays open through live steps (`Connecting` -> `Checking server` -> `Installing/updating` -> `Ready`) with actionable error copy and Retry; headless servers also print a QR/6-char code for phones.
- **Connection status**: Every connected machine shows a quiet dot in the header and sidebar (silent when healthy, subtle latency/reconnecting badge only when slow or retrying). Revoking a device drops its socket and wipes its local cache immediately.

### Sidebar with several machines
- Projects sit at the top level sorted by recent activity, with one row per git repo or linked folder across all machines (local, paired laptops, and remote VMs).
- Each chat row shows a compact machine badge (icon + short label) and a quiet status dot. Clicking "+" on a project starts a new chat on the local machine by default, or lets the user pick any awake machine holding that project.
- When two paired machines hold unlinked non-git folders with the same basename, a dismissible row prompt ("Same folder on [Machine]? Link / Dismiss") offers one-click linking instead of manual setup or silent merging.

### Asleep state
- An offline laptop (`alwaysOn: false`) shows a muted moon icon and "Asleep" label instead of a red error banner. Offline `alwaysOn: true` servers show "Offline" with a Retry button.
- Its projects, chat list, and recently opened transcripts remain readable from the local encrypted read-only cache so users never hit an empty error screen.
- Opening a sleeping machine's chat replaces the send button with a calm footer ("Asleep: wake [Machine] to reply or move"), and sleeping laptops are skipped as default new-chat targets.

### Move dialog (desktop and phone)
- Pick an awake target machine (sleeping machines dimmed with "Asleep"). If a git repo is absent on the target, an inline "Clone repo first" step runs via `project-clone:*` with opt-in `.env` copy before transfer.
- The target account row shows "Matched by email/org" with a Change link, or a highlighted picker pre-selected to the remembered machine-pair choice or target default. If the chosen account lacks the chat's model or effort option, an inline note shows the fallback; if the target lacks that agent, the dialog blocks cleanly with a Settings prompt.
- A short summary lists what moves (history, git changes up to 50 MB, linked PRs, bookmarks) and what stays behind (secrets, ignored files, or local files for non-git folders). Live progress (`Waiting for turn` / `Exporting` / `Importing`) allows Cancel while pending.

### Source chat after a move
- Completing a move switches the user straight into the new chat on the target machine. In the sidebar, the source row hides automatically while the target is connected.
- Opening the source chat via a bookmark, deep link, or while the target is offline shows the full read-only transcript with a top banner ("Moved to [Target Machine] · Open chat") and no composer.
- If an offline source was edited after the chat moved elsewhere, both rows stay visible with a "Diverged from moved chat" badge so neither copy is overwritten.

---

## Step 1: Project anchor, folder linking, and sleep status (Size: M, ~5-7 days)

### User flow
- Laptop B sees laptop A's projects by attaching over `WsHost` once paired in Step 2. Without Step 2 laptop pairing, desktop groups already-connected SSH/IAP remotes while phones group across their paired backends.
- The sidebar groups by project instead of by machine. Git clones of the same repo collapse into one project row, and each chat row shows its owning machine badge.
- Non-git folders never merge silently by basename. When two paired machines share a non-git folder name, Switchboard shows a dismissible one-click link suggestion. The project menu also offers "Link folder to project..." and "Keep separate" to ungroup an auto-grouped repo.
- Attached chats always run on their owning machine using that machine's stored account. Desktop and phone headers show the owning machine's account label (display name, plus email/org subtitle when known); switching accounts lists only accounts on that owning machine.
- Laptops (`alwaysOn: false` via battery-hardware detection) appear as "Asleep" when offline, with cached read-only lists and recently opened transcripts. Headless servers default to `alwaysOn: true`. Users can override `alwaysOn` per machine in Settings.

### Data model and migrations
- **Repository identity**: Each backend computes `RepositoryIdentity { canonicalKey, originKey, rootPath, isGit }` from `git remote -v` via `remoteUrlKey` (`src/shared/hub-remote.ts`), stripping credentials and ignoring local/file remotes.
- **SQLite migration** (`src/main/db/projects.ts`):
  - `project_links(machine_id TEXT, project_path TEXT, anchor_id TEXT, link_kind TEXT, updated_at INTEGER, PRIMARY KEY (machine_id, project_path))` where `link_kind` is `'manual' | 'separate' | 'dismissed'`.
  - Optional opt-in `.switchboard-project` file (plain UUID) inside a non-git folder so cloud-synced folders auto-link without guessing by basename.
  - Per-machine `alwaysOn` override in Settings (`machine.alwaysOnOverride`).
- **Encrypted local read-only cache**: Stores sidebar snapshots and recently opened transcripts (capped at 50 MB / 20 recent chats per peer, LRU-evicted) in a dedicated file (`<userData>/data/peer-cache.db` on desktop, app-private storage excluded from cloud backup on phones), encrypted with AES-256-GCM. The per-install 256-bit key lives in `safeStorage` on desktop (`cache.peerReadOnlyKey` with `\0SBE` framing in `ADMIN_ONLY_SETTING_FAMILIES`), iOS Keychain (`expo-secure-store`), and Android Keystore. A peer's cached rows wipe immediately on unpair, machine removal, auth-revoked close frame, or Settings > Storage clear.
- **Upgrade compatibility**: Existing `projects` and `conversations` tables keep `project_path` unchanged. `project_links` starts empty and does not affect `resolveRootThreadId`.

### Wire protocol and capabilities
- Backend capability `project_anchor_v1` (gated by `labs.multi_device_projects`).
- `ready` and `app:get-machine-descriptor` include `{ installId, label, alwaysOn, kind: 'desktop' | 'server' }`.
- `app:get-projects` and `hub-remote:describe` attach optional `identity: { canonicalKey, originKey, anchorId, isGit }` per project. Account descriptors include `{ instanceId, agentType, displayName, identityKey, identityLabel, isDefault, enabled }` where `identityKey` is normalized from provider-reported email/org (`ProviderUsage.account`), never display name or credentials.
- Local client channels: `projects:link-folder`, `projects:unlink-folder`, `projects:set-grouping-override`, `projects:dismiss-link-suggestion`.

### Surface impact
- **Desktop**: Pure grouper in `src/shared/project-anchor.ts`; project-first sidebar view alongside `MachineLayer.tsx` behind the flag; machine badges, new-chat target picker, link suggestions, owning-machine account labels, and encrypted read-only cache.
- **iOS and Android**: Port `project-anchor.ts` rules with a shared JSON fixture; group Home/Projects by anchor; show machine badges and owning-machine account labels; suppress error banners for sleeping laptops and serve recently opened chats from local encrypted cache.
- **Headless server**: Computes `RepositoryIdentity` per project, publishes `alwaysOn: true`, and exposes account identity metadata.

### Security
- Remote URLs strip userinfo and embedded tokens before leaving any backend.
- `.switchboard-project` holds only an opaque UUID, never paths or account names.
- `identityKey` carries only non-secret email/org strings when reported, never tokens.
- Read-only transcript cache is AES-256-GCM encrypted with an OS-keychain-wrapped key, excluded from backups, and wiped on unpair or revoke.

### Failure cases
- **Sleeping laptop**: Shown as "Asleep" with cached lists and recently opened chats readable; excluded from default new-chat targeting.
- **Offline always-on server**: Cached snapshot stays readable; sending disabled with Offline banner and Retry button.
- **Name collisions**: Two non-git folders named `notes` never merge silently; user can Link or Dismiss the suggestion.
- **Same project on two machines**: Chats stay keyed by `(machineId, conversationId)` and paths by `(machineId, path)`, avoiding collisions.
- **Fork/mirror mismatch**: User picks "Keep separate" to store a `separate` override.

### Tests
- Unit tests for `RepositoryIdentity`, shared JSON fixture tests for `project-anchor` grouping and same-basename suggestions across desktop/iOS/Android, migration tests, and encrypted cache tests (key wrapping, LRU eviction, wipe on unpair/revoke).

### Draft parity scope
- `desktop`: implemented; `reactNativeIos`: implemented; `nativeAndroid`: implemented; `sharedBackendApi`: implemented; `storageDataMigration`: implemented; `updateRelease`: not_applicable.

---

## Step 2: Multi-route connection manager and sleep recovery (Size: L, ~8-12 days)

### User flow
- Users pair a second laptop via the 5-minute QR or 6-character code flow, or connect a remote VM via the guided SSH/IAP flow.
- Each machine appears once even when reachable over several routes (LAN, Tailscale, SSH, IAP).
- On laptop wake or network switch, Switchboard probes live sockets and tunnels before replacing them, fails over to the next healthy route, and upgrades back to a faster direct route automatically.

### Data model and migrations
- **SQLite migration** (`src/main/db/machines.ts`):
  - Add nullable `install_id TEXT` to `machines` to deduplicate one machine across routes.
  - Add `machine_routes(id TEXT PK, machine_id TEXT FK, kind TEXT, priority INTEGER, endpoint TEXT, tls_fingerprint TEXT, last_ok_at INTEGER, cooldown_until INTEGER)` where `kind` is `'lan' | 'tailscale' | 'ssh' | 'gcloud-iap' | 'direct-wss'`.
  - Store laptop-to-laptop device session tokens in `safeStorage` (`machine.peerSessions`, in `ADMIN_ONLY_SETTING_FAMILIES`, using `\0SBE` framing like `bridge.device`).
- **Upgrade compatibility**: Existing `machines` rows migrate into one `ssh` or `gcloud-iap` row in `machine_routes` with original parameters preserved. Existing paired phones keep working untouched.

### Wire protocol and capabilities
- Backend capability `machine_routes_v1` (gated by `labs.multi_device_routes`).
- New channel `machines:describe-routes` returns `{ installId, tlsFingerprint, routes: Array<{ kind, url }> }` for LAN and Tailscale interfaces so clients auto-learn faster routes.
- Direct laptop-to-laptop connections authenticate in-band (`?auth=frame`) with a paired device session and `device_identity_v1`. Add `'move'` to `DeviceScope` in `src/shared/device-auth.ts`.
- Keep 15 s heartbeats (exposing RTT for connection health), `seq`/`epoch` replay, and `onResumeGap` re-seed. Reconnect never auto-replays mutations.

### Surface impact
- **Desktop**: Replace SSH-only retry logic in `src/main/machines/connection-manager.ts` with one `MachineSupervisor` per machine. Hook `electron.powerMonitor.on('resume')` to probe sockets/tunnels before replacing. Add 60 s faster-route upgrade checks, 5 min per-route cooldown, and guided laptop/VM setup in Settings > Machines.
- **iOS and Android**: Store ordered routes per `installId` in `connections.ts` and `ConnectionFleet.kt`; keep the 150 ms foreground fresh-socket race (`raceFreshSocket` / `dialSpare`) and fail over across learned routes on wake or network change. Keep release cleartext refusal.
- **Headless server**: Serves `machines:describe-routes` with bound non-loopback addresses, leaf cert SHA-256 fingerprint, and QR/6-char pairing codes.

### Security
- **High-risk surface.** Each machine identifies itself by `hub.installId` and its leaf TLS cert SHA-256 fingerprint (`DualWebSocketServer`). Non-loopback direct WSS routes enforce cert pinning; plain `ws://` off loopback is refused.
- Paired laptops default to `['chat', 'move', 'terminal']` with visible checkboxes on the pairing card (`admin` is never granted; `pr-write` toggleable per device). Phones keep `PHONE_SCOPES = ['chat']`, with `move` toggleable per phone in Settings > Devices or at pairing.
- Credentials live in `safeStorage` and never travel in URLs or logs. Revoking a device drops its socket immediately.

### Failure cases
- **Sleeping laptop**: On wake, `powerMonitor.resume` probes the old SSH tunnel/WSS first (3 s timeout). If dead, it replaces the tunnel or fails over.
- **Stale LAN route**: Leaving the office fails over to Tailscale or SSH and puts LAN in a 5 min cooldown.
- **Cert mismatch**: Terminal failure requiring re-pairing, never silent downgrade.
- **Offline machine**: Backoff caps retries without error spam; manual connect or network change resets backoff.

### Tests
- DI-pure `MachineSupervisor` unit tests (route priority, failover, 5 min cooldown, 60 s upgrade, `powerMonitor.resume` probe, no mutation replay), migration test from legacy `machines` rows, cert-pin mismatch refusal test, iOS/Android route-failover tests, and packaged-build upgrade test.

### Draft parity scope
- `desktop`: implemented; `reactNativeIos`: implemented; `nativeAndroid`: implemented; `sharedBackendApi`: implemented; `storageDataMigration`: implemented; `updateRelease`: not_applicable.

---

## Step 3: Explicit chat move between machines (Size: L, ~10-14 days)

### User flow
- From a chat menu on desktop or phone, the user picks "Move to machine..." and selects an awake target. When both machines are paired, the source streams the bundle straight to the target so phones never relay 50 MB over mobile data. If the two machines are not paired yet, the phone tells the user to pair them on desktop first.
- **Git project**: If the repo is absent on the target, Switchboard offers an inline clone step via `project-clone:*` (opt-in `.env` copy). Unpushed commits, staged/unstaged edits, and untracked files pack into a bundle (50 MB cap) and unpack into a fresh worktree on the target.
- **Non-git folder**: User picks a linked folder on the target and confirms a conversation-only move (local files stay on the source).
- **Agent continuity**: Target starts a fresh provider session seeded with a bounded handoff preamble (`src/shared/handoff.ts`, 64 KB cap) while keeping the full masked visible transcript in SQLite. Native agent transcripts (Claude JSONL, Codex rollouts, OpenCode segments) are not copied in v1 because they embed machine paths, CLI versions, and unredacted secrets. (If native Claude resume is added later, transcripts must be rewritten and filed under `encodeClaudeProjectPath` from `src/main/projects/session-scanner.ts`, which replaces every non-alphanumeric char with `-`.)
- **Account mapping across machines**:
  - Accounts may differ in name, count, and available options across machines. Match strictly within the same `agentType` across enabled target accounts, never by display name.
  - Resolution order: (1) unique target account matching the source account's non-null `identityKey` (provider-reported email or org); (2) remembered pair choice `(sourceInstallId, sourceInstanceId, targetInstallId) -> targetInstanceId` if still enabled; (3) target's default enabled account for that agent.
  - When step 1 matches, the desktop move dialog and phone move sheet confirm the matched account with a Change link. When step 1 does not match, they highlight an account picker pre-selected to step 2 or step 3, showing each account's display name and email/org (if known). Confirming saves the choice for that machine pair.
  - If the chosen target account lacks the chat's model or effort option, Switchboard falls back to the target account's default and notes the change in the dialog and phone sheet. If the target has no enabled account for that agent, both desktop and phone block cleanly naming the agent and target machine.
- **What else travels**: Per-conversation settings (runtime mode, model, effort) via `resolveRootThreadId` with mode clamped to `min(sourceMode, targetMaxMoveMode)`; linked PRs (`pull_request_links`) and bookmarks (`bookmarks`) re-keyed to the target ID. Open hub parents/children cannot move until settled. Secrets (`agent_secret_dirs`, `agent_secrets`, `agent_secret_retired`) never travel; exported text is masked via `src/main/db/secret-mask.ts`.
- Source transitions `pending` -> `departing` -> `departed` (read-only banner linking to target). Target opens with `movedFrom` stamped.

### Data model and migrations
- **SQLite migration** (`src/main/db/conversations.ts`, always via `resolveRootThreadId`):
  - Add nullable columns to `conversations`: `move_state TEXT`, `moved_to_machine_id TEXT`, `moved_to_conversation_id TEXT`, `moved_from_machine_id TEXT`, `moved_from_conversation_id TEXT`, `moved_at INTEGER`.
  - Add `conversation_moves(move_id TEXT PK, conversation_id TEXT, direction TEXT, target_machine_id TEXT, state TEXT, bundle_sha256 TEXT, error TEXT, created_at INTEGER, updated_at INTEGER)` for idempotency.
  - Add client-local `account_mappings(source_machine_id TEXT, source_instance_id TEXT, target_machine_id TEXT, target_instance_id TEXT, updated_at INTEGER, PRIMARY KEY (source_machine_id, source_instance_id, target_machine_id))`.
- **Upgrade compatibility**: All new columns are nullable; older conversations keep `move_state = NULL`.

### Wire protocol and capabilities
- Backend capability `chat_move_v1` (gated by `labs.multi_device_move`); client capability `chat_move_events_v1` in `src/shared/client-capabilities.ts` and `GATED_EVENT_TYPES`.
- Channels (`chat-move:*`): `chat-move:prepare`, `chat-move:start` (direct machine-to-machine transfer from desktop or phone), `chat-move:export`, `chat-move:import`, `chat-move:commit-source`, `chat-move:cancel`. Event: `chat-move:changed`.

### Surface impact
- **Desktop**: Move dialog with account mapping picker, progress states, auto-switch to target chat, read-only `departed` banner with target link, and sidebar deduplication hiding the source row while target is connected.
- **iOS and Android**: Full move sheet (target machine picker, matched or selectable target account with remembered default, missing-agent blocker, progress states, auto-open target chat), `departed` read-only state, and `movedFrom` deduplication.
- **Headless server**: Hosts the same `chat-move:*` handlers under `WsHost`.

### Security
- **High-risk surface.** `chat-move:*` requires `move` scope (default on for paired laptops, opt-in per phone from desktop, never added to legacy `PHONE_SCOPES` on upgrade).
- Target enforces the 50 MB cap, rejects symlinks and path traversal, skips setup scripts on non-full-access moves, and clamps target runtime mode. Export runs `secret-mask.ts`; `.env` never copies automatically. Agents can only propose a move via an editable approval card.

### Failure cases
- **Active turn on source**: Enters `pending` until turn end; a new user send cancels the move.
- **Mid-transfer drop**: `move_id` makes `chat-move:import` idempotent. Target's `movedFrom` hides a stale source once it reconnects.
- **Offline divergence**: Editing an offline source after it moved keeps both rows visible with a "Diverged from moved chat" badge.
- **Non-git / LFS**: Non-git warns local files stay behind; git LFS travels as pointers.

### Tests
- Unit tests for bundle pack/unpack (dirty/untracked/>50 MB/symlinks/LFS), non-git move, account mapping (identity match, never display name, remembered pair, default/option fallback, missing agent), `movedFrom` dedup, state transitions, secret masking, and `resolveRootThreadId` rotation fallback.

### Draft parity scope
- `desktop`: implemented; `reactNativeIos`: implemented; `nativeAndroid`: implemented; `sharedBackendApi`: implemented; `storageDataMigration`: implemented; `updateRelease`: not_applicable.

---

## Step 4: Cloud Run broker and static web client (Later outline, Size: L, ~12-18 days)

- Deploy a minimal Cloud Run broker (Google OIDC sign-in + Firestore; no extra vendors) handling device enrollment via ECDSA P-256 `bridge.device` keys, machine/route discovery, short-lived key-bound WS tickets, and push fanout.
- Host a static web client connecting directly over browser-trusted HTTPS/WSS via guided Tailscale HTTPS setup or a user-supplied HTTPS reverse proxy, keeping chat WebSockets off Cloud Run. Machines with only self-signed certs show a clear "Set up browser access" guide instead of a browser TLS error.
- Broker stores only opaque IDs, public keys, minimal route hints, and push tokens; never transcripts, file paths, or chat titles.
- **Draft parity scope**: all six impact areas plus web client and Cloud Run deployment/release path.

---

## Rollout plan

**Phasing**:
1. **Phase 1: Reliable multi-route transport + self-contained remote server** (~13-20 days): Step 2 (`multi_device_routes` / `machine_routes_v1`, L) plus First-class remote Gap 4 (checksummed server tarball, pre-update SQLite snapshot/rollback, guided add/update flow, QR pairing on headless server, M).
2. **Phase 2: Project anchor + first-class remote parity** (~13-17 days): Step 1 (`multi_device_projects` / `project_anchor_v1`, M) plus First-class remote Gaps 1-3 and 5-7 (per-machine pickers/usage, remote ACP agents, remote file/paste uploads, `(machineId, path)` routing + quiet RTT status, remote IDE/handlers/stores, scoped approval prompts, M-L).
3. **Phase 3: Explicit chat move** (~10-14 days): Step 3 (`multi_device_move` / `chat_move_v1`, needs Phases 1-2, L) across desktop, iOS, Android, and server with real-identity account mapping.
4. **Phase 4 (Later)**: Step 4 Cloud Run broker and static web client (L).

All v1 features land behind off-by-default flags in `src/shared/labs.ts` (admin-only `labs.*`, env overrides `SB_MULTI_DEVICE_*`). Enable defaults in order only after each feature's `docs/feature-parity/<feature>.json` passes validation and hardware checks.

## High-risk changes and packaged verification

Under `AGENTS.md`, these parts are **high-risk** and require explicit owner approval before merge plus packaged-build testing from existing user data:
- **Step 1**: encrypted local read-only cache key in `safeStorage` / OS keychain (`cache.peerReadOnlyKey`).
- **Step 2 + Remote packaging**: `safeStorage` peer sessions (`machine.peerSessions`), device pairing/scopes, TLS cert pinning, release server tarball, and SQLite snapshot/rollback on server upgrade.
- **Step 3**: agent permission boundaries (mode clamping, agent move approval card, secret masking).
- **Step 4**: device keys, OIDC auth, and external reachability.

**Required packaged-build checks (starting from an existing user profile, not `npm run dev`)**:
1. Launch packaged app over existing `userData`: confirm existing `bridge.device` and provider env keys still decrypt, and `cache.peerReadOnlyKey` wraps/unwraps cleanly.
2. Confirm already-paired iOS and Android phones reconnect without re-pairing and keep their existing scopes.
3. Confirm existing SSH/IAP machines migrate to `machine_routes`, upgrade via checksummed server tarball with SQLite snapshot/rollback, and recover after laptop sleep/wake.
4. Confirm Step 3 moves refuse oversized bundles, clamp runtime modes, map accounts safely, and preserve masked secrets across upgrade.

## Decisions

1. **Non-git folder linking**: Store links in Switchboard's DB (`project_links`), support an opt-in `.switchboard-project` UUID file for synced folders, and show a dismissible one-click "Same folder? Link" suggestion when two paired machines share a non-git folder name.
   - *Reason*: Avoids manual folder-by-folder bookkeeping while never silently merging unrelated folders.
2. **Sleeping laptop continuation**: Require an explicit move while the source laptop is awake to continue work, paired with an AES-256-GCM local read-only cache (50 MB / 20 recent chats per peer; key in `safeStorage` on desktop, iOS Keychain, and Android Keystore; wiped immediately on unpair, revoke, or storage clear) so sleeping laptops remain browsable.
   - *Reason*: Prevents split-brain writes while eliminating dead-end empty screens whenever a laptop closes, with clear key custody and teardown.
3. **Paired laptop scopes**: Default new laptop pairings to `chat` + `move` + `terminal` with editable checkboxes on the pairing card (mutual pairing checked by default, `pr-write` toggleable per device), and never grant `admin`.
   - *Reason*: A newly paired laptop works for terminals and chat moves right away without walking back to the first machine, while keeping permissions explicit and revocable.
4. **Phone-initiated moves**: Ship phone-initiated moves in Step 3 for both iOS and Android (via direct machine-to-machine transfer, gated by an explicit `move` scope toggle on desktop) alongside `departed` display and `movedFrom` deduplication.
   - *Reason*: Keeps phones first-class instead of hitting a "use desktop" dead end, without pushing 50 MB git bundles over mobile data.
5. **Web client TLS (Step 4)**: Support browser-trusted direct WSS via guided Tailscale HTTPS setup plus any user-hosted HTTPS reverse proxy, keeping Cloud Run strictly a broker and showing a clear setup prompt when a machine only has a self-signed cert.
   - *Reason*: Delivers fast, vendor-free browser access without trapping users in silent TLS certificate errors.
