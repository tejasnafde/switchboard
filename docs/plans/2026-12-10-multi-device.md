# Multi-Device Switchboard Design

Prior art: parts of this design (git repository identity, `alwaysOn`, multi-route connection supervision, and explicit git-bundle chat moves with `movedFrom`) draw on ideas from T3 Code.

## Goals and non-goals

**Goals**
- Anchor conversations to projects, not to machines.
- Let multiple laptops running Switchboard view and continue the same conversations.
- Support non-git folders with explicit linking. Never merge folders by basename.
- Keep Expo iOS and native Android phones working live alongside desktops and servers.
- Prepare for a future Cloud Run broker and static web client without proxying chat WebSockets through Cloud Run and without adding third-party vendors.

**Non-goals and later**
- Continuous multi-master transcript sync or CRDT merging across laptops.
- Silent cross-machine execution or automatic migration of active work.
- Matching non-git folders automatically by directory name.
- Remote browser preview tunneling over SOCKS5.
- Third-party auth, hosted database, or edge-worker vendors.
- Later: retargeting an unsent draft to another machine (not in v1).

## Current state

- **Transport and wire protocol**: `src/shared/ws-protocol.ts` (`hello`, `ready`, `ping`/`pong`, `BACKEND_CAPABILITIES`), `src/shared/client-capabilities.ts` (`GATED_EVENT_TYPES`), `src/main/backend/ws-host.ts` (`WsHost`, 15 s heartbeats, seq replay, epoch), `src/main/backend/tls.ts` (`DualWebSocketServer`, self-signed EC cert pinning), `src/preload/transport-router.ts` (`TransportRouter`).
- **Auth and keys**: `src/shared/device-auth.ts` (`chat`, `terminal`, `admin`, `pr-write`, `hub` scopes; `ADMIN_ONLY_SETTING_FAMILIES`), `src/main/backend/device-sessions.ts` (one-time QR codes, sha256 sessions), `src/shared/device-identity.ts` (`device_identity_v1`), `src/main/bridge/device-key.ts` (ECDSA P-256 in `safeStorage` under `bridge.device`, keyed by `hub.installId` from `src/main/db/hubs.ts`).
- **Remote machines and server**: `src/main/db/machines.ts` (`machines` table), `src/main/machines/connection-manager.ts` (`ConnectionManager`, 5 retries), `src/main/machines/ssh-tunnel.ts` (`ssh -L`, `gcloud compute ssh --tunnel-through-iap`), `src/main/machines/provisioner.ts` (`npm install` + Node >= 20), `src/main/machines/remote-bootstrap.ts`, `src/server/index.ts`.
- **Projects, hub, clone, handoff**: `src/renderer/components/sidebar/MachineLayer.tsx` (machine-first sidebar), `src/shared/project-grouping.ts` (workspace grouping), `src/shared/hub-remote.ts` (`remoteUrlKey`, `parseGitRemoteFetchUrls`, `HubMachineDescription`), `src/main/ipc/project-clone.ts` (git clone + opt-in `.env` copy), `src/shared/handoff.ts` (budgeted preamble replay).
- **Phones**: Expo iOS (`apps/mobile/src/stores/connections.ts`, `apps/mobile/src/lib/pinned-websocket.ts`, `apps/mobile/src/lib/home-recents.ts`) and native Android (`apps/android/app/src/main/java/app/switchboard/mobile/platform/protocol/AuthenticatedWsCoordinator.kt`, `data/connection/ConnectionFleet.kt`, `ui/home/HomePresentation.kt`) attach live with foreground fresh-socket racing.
- **Flags**: `src/shared/labs.ts` (`LABS_FLAGS`, `labs.<flag>` admin-only rows) and `src/main/backend/flag-capabilities.ts`.

---

## Step 1: Project anchor, folder linking, and sleep status (Size: M, ~5-7 days)

### User flow
- Laptop B sees laptop A's projects by attaching to A as a client over the same `WsHost` protocol that phones use, once paired in Step 2. Without Step 2 laptop pairing, Step 1 on desktop groups only machines already connected (today: SSH and IAP remotes), while phones group across their paired backends.
- The sidebar groups by project instead of by machine. Git clones of the same repository across laptops and servers collapse into one project row. Each chat row shows a small badge for the machine that owns it.
- Starting a new chat lets the user pick which connected machine runs it.
- For a non-git folder (or a git repo the user wants linked across different remotes), the project menu offers "Link folder to project..." to bind two folders to one shared anchor ID, or "Keep separate" to split an auto-grouped repo.
- A desktop on battery hardware (a laptop) reports `alwaysOn: false`. A headless server or desktop without a battery reports `alwaysOn: true`. Users can override this per machine in Settings. Offline `alwaysOn: false` laptops appear dimmed as "Asleep" with cached read-only lists instead of red disconnect errors.

### Data model and migrations
- **Repository identity**: Each backend computes `RepositoryIdentity { canonicalKey, originKey, rootPath, isGit }` from `git remote -v` using `remoteUrlKey` (`src/shared/hub-remote.ts`). It strips credentials, ignores local/file remotes, and records fork origin when present.
- **SQLite migration** (`src/main/db/projects.ts` + new `project_links` table):
  - `project_links(machine_id TEXT, project_path TEXT, anchor_id TEXT, link_kind TEXT, updated_at INTEGER, PRIMARY KEY (machine_id, project_path))` where `link_kind` is `'manual' | 'separate'`.
  - Optional opt-in `.switchboard-project` file (plain UUID) inside a non-git folder so syncing that folder via cloud drive or USB auto-links it without guessing by basename.
  - Per-machine `alwaysOn` override stored in Settings (`machine.alwaysOnOverride`); default comes from OS battery-hardware detection on desktop and `true` on headless server.
- **Upgrade compatibility**: Existing `projects` and `conversations` tables keep `project_path` unchanged. `project_links` starts empty and does not affect `resolveRootThreadId`.

### Wire protocol and capabilities
- Backend capability `project_anchor_v1` (gated by `labs.multi_device_projects`).
- `ready` and `app:get-machine-descriptor` include `{ installId, label, alwaysOn, kind: 'desktop' | 'server' }`.
- `app:get-projects` and `hub-remote:describe` attach optional `identity: { canonicalKey, originKey, anchorId, isGit }` per project.
- Local client channels: `projects:link-folder`, `projects:unlink-folder`, `projects:set-grouping-override`.

### Surface impact
- **Desktop**: Pure grouper in `src/shared/project-anchor.ts`; project-first sidebar view alongside `MachineLayer.tsx` behind the flag; machine badge on chat rows and new-chat target picker.
- **iOS and Android**: Port `project-anchor.ts` grouping rules with a shared JSON fixture; group Home/Projects by anchor across connected machines; show machine badges; suppress error banners for offline `alwaysOn: false` laptops.
- **Headless server**: Computes `RepositoryIdentity` per project and publishes `alwaysOn: true` in its descriptor.

### Security
- Remote URLs strip userinfo and embedded tokens before leaving any backend.
- `.switchboard-project` holds only an opaque UUID, never paths or account names.
- `projects:link-folder` and overrides stay client-local (or admin-scoped if synced to a backend).

### Failure cases
- **Sleeping laptop**: Shown as "Asleep" with cached projects/chats; excluded from default new-chat target selection.
- **Offline machine**: Cached snapshot stays readable; sending is disabled with clear offline copy.
- **Name collisions**: Two non-git folders named `notes` on different laptops never merge unless explicitly linked.
- **Same project on two machines**: Chats remain keyed by `(machineId, conversationId)` in `TransportRouter`, so reads and sends always route to the owning machine with no ID collision.
- **Fork/mirror mismatch**: User clicks "Keep separate" to record a `separate` override.

### Tests
- Unit tests for `RepositoryIdentity` (SSH/HTTPS/scp, credentials stripped, local remotes ignored, forks, non-git).
- Shared JSON fixture tests for `project-anchor` grouping across desktop, iOS, and Android.
- Migration test verifying existing `projects` and `conversations` open cleanly.

### Draft parity scope
- `desktop`: implemented; `reactNativeIos`: implemented; `nativeAndroid`: implemented; `sharedBackendApi`: implemented; `storageDataMigration`: implemented; `updateRelease`: not_applicable (no bundle or packaging change).

---

## Step 2: Multi-route connection manager and sleep recovery (Size: L, ~8-12 days)

### User flow
- Users can pair a second laptop using the existing one-time QR or 6-character code flow, or connect a remote VM via SSH/IAP.
- Each machine appears once, even when reachable over several routes (LAN, Tailscale, SSH, IAP).
- On laptop wake or network switch, Switchboard probes live sockets and tunnels before replacing them, fails over to the next healthy route, and upgrades back to a faster direct route automatically.

### Data model and migrations
- **SQLite migration** (`src/main/db/machines.ts`):
  - Add nullable `install_id TEXT` to `machines` to deduplicate one machine across routes.
  - Add `machine_routes(id TEXT PK, machine_id TEXT FK, kind TEXT, priority INTEGER, endpoint TEXT, tls_fingerprint TEXT, last_ok_at INTEGER, cooldown_until INTEGER)` where `kind` is `'lan' | 'tailscale' | 'ssh' | 'gcloud-iap' | 'direct-wss'`.
  - Store laptop-to-laptop device session tokens in `safeStorage` (`machine.peerSessions`, added to `ADMIN_ONLY_SETTING_FAMILIES`, using `\0SBE` framing like `bridge.device`).
- **Upgrade compatibility**: Existing `machines` rows migrate into one `ssh` or `gcloud-iap` row in `machine_routes` with original parameters preserved. Existing paired phones keep working untouched.

### Wire protocol and capabilities
- Backend capability `machine_routes_v1` (gated by `labs.multi_device_routes`).
- New channel `machines:describe-routes` returns `{ installId, tlsFingerprint, routes: Array<{ kind, url }> }` for LAN and Tailscale interfaces so connected clients auto-learn faster routes.
- Direct laptop-to-laptop connections authenticate in-band (`?auth=frame`) with a paired device session and `device_identity_v1`. Add scope `'move'` (or grant explicit per-device scopes; never grant `admin` automatically).
- Keep 15 s heartbeats, `seq`/`epoch` replay, and `onResumeGap` re-seed. Reconnect never auto-replays mutations.

### Surface impact
- **Desktop**: Replace SSH-only retry logic in `src/main/machines/connection-manager.ts` with one `MachineSupervisor` per machine. Hook `electron.powerMonitor.on('resume')` to mark tunnels/sockets unverified and probe before replacing. Add 60 s faster-route upgrade checks and a 5 min per-route failure cooldown. Add laptop pairing UI in Settings > Machines.
- **iOS and Android**: Store ordered routes per `installId` in `connections.ts` and `ConnectionFleet.kt`; keep the 150 ms foreground fresh-socket race (`raceFreshSocket` / `dialSpare`) and fail over across learned routes on wake or network change. Keep release cleartext refusal.
- **Headless server**: Serves `machines:describe-routes` with its bound non-loopback addresses and leaf cert SHA-256 fingerprint.

### Security
- **High-risk surface.** Each machine identifies itself by `hub.installId` and its leaf TLS cert SHA-256 fingerprint (`DualWebSocketServer`). All non-loopback direct WSS routes enforce cert pinning; plain `ws://` off loopback is refused.
- Who can reach what: paired laptops redeem a 5-min one-time code for a revocable sha256 session (`device-sessions.ts`) with explicit scopes (`chat` plus optional `terminal`/`move`, never `admin` by default). Phones stay on `PHONE_SCOPES`. Credentials live in `safeStorage` and never travel in URLs or logs.
- Revoking a laptop in Settings > Devices drops its live socket immediately.

### Failure cases
- **Sleeping laptop**: On wake, `powerMonitor.resume` probes the old SSH tunnel/WSS first (3 s timeout). If dead, it replaces the tunnel or fails over to the next route.
- **Stale LAN route**: Leaving the office triggers failover to Tailscale or SSH and puts LAN in a 5 min cooldown.
- **Cert mismatch**: Treated as terminal; requires re-pairing rather than silent downgrade.
- **Offline machine**: Backoff caps retries without error spam; manual connect or network change resets backoff.

### Tests
- DI-pure `MachineSupervisor` unit tests (route priority, failover, 5 min cooldown, 60 s upgrade, `powerMonitor.resume` probe, no mutation replay).
- Migration test from legacy `machines` rows; cert-pin mismatch refusal test; iOS/Android route-failover tests; packaged-build upgrade test (see High-risk).

### Draft parity scope
- `desktop`: implemented; `reactNativeIos`: implemented; `nativeAndroid`: implemented; `sharedBackendApi`: implemented; `storageDataMigration`: implemented; `updateRelease`: not_applicable (reuses existing cert and pairing flow).

---

## Step 3: Explicit chat move between machines (Size: L, ~10-14 days)

### User flow
- From a chat menu, the user picks "Move to machine..." and selects a connected target.
- **Git project**: If the repo is absent on the target, Switchboard offers to clone it via `project-clone:*` (with opt-in `.env` copy). Unpushed commits, staged/unstaged edits, and untracked files pack into a bundle (50 MB cap) and unpack into a fresh worktree on the target.
- **Non-git folder**: User picks a linked folder on the target and confirms a conversation-only move (local files remain on the source).
- **Agent continuity**: Target starts a fresh provider session seeded with a bounded handoff preamble (`src/shared/handoff.ts`, 64 KB cap) while keeping the full masked visible transcript in SQLite. Native agent transcripts (Claude JSONL, Codex rollouts, OpenCode segments) are not copied in v1 because they embed machine-specific absolute paths, CLI versions, and unredacted secrets. (If native Claude resume is added later, transcripts must be rewritten and filed under the target path's `encodeClaudeProjectPath` from `src/main/projects/session-scanner.ts`, which replaces every non-alphanumeric char with `-`.)
- **What travels with the chat**:
  - Per-conversation settings (runtime mode, provider instance, model, reasoning effort): resolved via `resolveRootThreadId`; mode clamps to `min(sourceMode, targetMaxMoveMode)`. If the source provider instance does not exist on the target, Switchboard falls back to the target's default account for that agent and shows it in the move dialog; if that agent has no enabled account on the target, `chat-move:prepare` refuses with a clear error naming the agent.
  - Linked PRs (`pull_request_links`) and bookmarks (`bookmarks`): travel with the chat, re-keyed to the target conversation ID.
  - Kanban card links (`kanban_cards`): stay on the source machine; the dialog warns and clears the live link on the target.
  - Hub children (`hub_children`, `hub_parents`): a parent chat with open children cannot move (refused until stopped or settled); an open child cannot move.
  - Secrets (`agent_secret_dirs`, `agent_secrets`, `agent_secret_retired` in `src/main/db/agent-secrets.ts`): never travel; live secret files remain on the source and exported text is masked via `src/main/db/secret-mask.ts`.
- Source transitions `pending` -> `departing` -> `departed` (read-only banner linking to target). Target opens with `movedFrom` stamped.

### Data model and migrations
- **SQLite migration** (`src/main/db/conversations.ts`, always via `resolveRootThreadId`):
  - Add nullable columns to `conversations`: `move_state TEXT`, `moved_to_machine_id TEXT`, `moved_to_conversation_id TEXT`, `moved_from_machine_id TEXT`, `moved_from_conversation_id TEXT`, `moved_at INTEGER`.
  - Add `conversation_moves(move_id TEXT PK, conversation_id TEXT, direction TEXT, target_machine_id TEXT, state TEXT, bundle_sha256 TEXT, error TEXT, created_at INTEGER, updated_at INTEGER)` for idempotency.
- **Upgrade compatibility**: All columns are nullable; older conversations keep `move_state = NULL`.

### Wire protocol and capabilities
- Backend capability `chat_move_v1` (gated by `labs.multi_device_move`).
- Client capability `chat_move_events_v1` in `src/shared/client-capabilities.ts` and `GATED_EVENT_TYPES` so older phones never render unknown move events.
- Channels (`chat-move:*`): `chat-move:prepare` (checks link, git state, 50 MB cap), `chat-move:export` (builds git bundle + masked history + handoff preamble), `chat-move:import` (creates worktree or binds linked folder, applies bundle, writes `moved_from_*` and history atomically), `chat-move:commit-source` (marks `departed`), `chat-move:cancel`.
- Event: `chat-move:changed` (gated by `chat_move_events_v1`).

### Surface impact
- **Desktop**: Move dialog, progress states, read-only `departed` banner with target link, and sidebar deduplication hiding the source row when a connected target carries `movedFrom`.
- **iOS and Android**: Render `departed` read-only state and apply `movedFrom` deduplication on launch of Step 3. Initiating a move from a phone is staged behind `labs.multi_device_move` if orchestration requires desktop relay.
- **Headless server**: Hosts the same `chat-move:*` handlers under `WsHost`.

### Security
- **High-risk surface.** `chat-move:*` requires `terminal` or explicit `move` scope (never included in default `PHONE_SCOPES`).
- Target enforces the 50 MB bundle cap, rejects symlinks and path traversal, skips setup scripts on non-full-access moves, and clamps target runtime mode to `min(sourceMode, targetMaxMoveMode)`.
- Export runs `src/main/db/secret-mask.ts` so saved secret values never cross machines. Ignored files (`.env`) never travel automatically.
- Agents can only propose a move via an editable approval card, never trigger one silently.

### Failure cases
- **Active turn on source**: Enters `pending` and waits for turn end; a new user send cancels the move.
- **Offline machine or mid-transfer drop**: `move_id` makes `chat-move:import` idempotent. If `commit-source` fails while source goes offline, the target's `movedFrom` hides the stale source copy once source returns.
- **Conflict when two machines hold the same chat**: Live viewers update on `chat-move:changed`. If the user edits an offline source after it moved, clients keep both rows visible with a "Diverged from moved chat" badge instead of overwriting either copy.
- **Non-git / LFS**: Non-git warns that files stay behind; git LFS travels as pointers.

### Tests
- Unit tests for git bundle pack/unpack (unpushed commits, dirty files, untracked files, >50 MB refusal, symlink refusal, LFS pointers), non-git conversation-only move, `movedFrom` deduplication, state transitions (`pending`/`cancel`/`departing`/`departed`/`failed`), secret masking, and `resolveRootThreadId` rotation fallback.

### Draft parity scope
- `desktop`: implemented; `reactNativeIos`: staged (`labs.multi_device_move`, follow-up release for move initiation; read-only/dedup implemented); `nativeAndroid`: staged (same); `sharedBackendApi`: implemented; `storageDataMigration`: implemented; `updateRelease`: not_applicable.

---

## Step 4: Remote server packaging and safe updates (Outline, Size: M, ~5-8 days)

- Replace `src/main/machines/provisioner.ts`'s remote `npm install` and Node >= 20 requirement with a self-contained checksummed server tarball (`SHA256SUMS`) staged under a noclobber lock.
- Add a thin service launcher that snapshots SQLite (`switchboard.db`, `-wal`, `-shm`) before swapping server versions, runs an activation health gate, rolls back on failure, and never downgrades a newer live server.
- **Draft parity scope**: `desktop`, `sharedBackendApi`, `storageDataMigration`, `updateRelease` (implemented); `reactNativeIos` and `nativeAndroid` (`not_applicable`: wire protocol unchanged).
- **Open questions**: Which target platforms ship first (Linux x64/arm64 only, or macOS too)? Should GitHub Releases host the checksummed tarballs?

## Step 5: Cloud Run broker and static web client (Outline, Size: L, ~12-18 days)

- Deploy a minimal Cloud Run broker (Google OIDC sign-in + GCP-native state; no extra vendors) that handles device enrollment via existing ECDSA P-256 `bridge.device` keys, machine/route discovery, short-lived key-bound WS tickets, and push fanout.
- Host a static web client that connects directly over browser-trusted HTTPS/WSS to each reachable laptop or server (for example via Tailscale HTTPS or a user tunnel), keeping chat WebSockets off Cloud Run to avoid 60 min timeouts and cold starts.
- Broker stores only opaque IDs, public keys, encrypted/minimal route hints, and push tokens. It never stores transcripts, file paths, or chat titles.
- **Draft parity scope**: all six impact areas plus web client and Cloud Run deployment/release path.
- **Open questions**: Is Tailscale HTTPS acceptable as the browser-trusted route to laptops? Which GCP store (Firestore vs Cloud SQL) fits maintenance goals?

---

## Rollout plan

**Phasing**: Step 2 laptop-to-laptop pairing and multi-route supervision first (~8-12 days, L), then Step 1 project anchoring and folder linking (~5-7 days, M), then Step 3 explicit chat move (~10-14 days, L).

All three features land behind off-by-default flags in `src/shared/labs.ts` (admin-only `labs.*` settings, env overrides `SB_MULTI_DEVICE_*`):

1. `multi_device_routes` (`machine_routes_v1`): ship Step 2 first after packaged upgrade verification so two laptops can pair and recover across LAN, Tailscale, SSH, and sleep.
2. `multi_device_projects` (`project_anchor_v1`): ship Step 1 across desktop, iOS, Android, and server. Dogfood project-anchored grouping across paired laptops, VMs, and phones.
3. `multi_device_move` (`chat_move_v1`, needs `multi_device_projects` and `multi_device_routes`): ship Step 3 with git and non-git moves. Complete phone move initiation before enabling by default.
4. Enable defaults in order only after each feature's `docs/feature-parity/<feature>.json` passes validation and hardware checks.

## High-risk changes and packaged verification

Under `AGENTS.md`, the following parts are **high-risk** and require explicit owner approval before merge plus packaged-build testing from existing user data:

- **Step 2**: touches `safeStorage` encrypted credentials (`machine.peerSessions`), device pairing/scopes, and TLS cert pinning.
- **Step 3**: touches agent permission boundaries (mode clamping on target, approval card for agent-proposed moves, secret masking on export).
- **Step 4**: touches release packaging and SQLite snapshot/rollback on upgrade.
- **Step 5**: touches device keys, OIDC auth, and external reachability.

**Required packaged-build checks (starting from an existing user profile, not `npm run dev`)**:
1. Launch packaged app over existing `userData`: confirm existing `bridge.device` and provider env keys still decrypt.
2. Confirm already-paired iOS and Android phones reconnect without re-pairing and keep their existing scopes.
3. Confirm existing SSH/IAP machines migrate to `machine_routes` and reconnect cleanly after laptop sleep/wake.
4. Confirm Step 3 moves refuse oversized bundles, clamp runtime modes, and preserve masked secrets across upgrade.

## Open questions for the owner

1. **Non-git folder linking**: Should links live only in Switchboard's DB, or should we also support an opt-in `.switchboard-project` UUID file inside non-git folders?
2. **Sleeping laptop continuation**: Is explicit move (Step 3) enough, or should we plan an optional encrypted read-only transcript cache later? **Recommended for v1**: explicit move only ("Move to this laptop" pulled from laptop B while laptop A is awake; a pre-sleep reminder banner on A is not reliable because macOS sleep offers no blocking hook).
3. **Paired laptop scopes**: Should a second paired laptop start with `chat` + `move` + `terminal`, or start with `chat` and grant `terminal` and `move` per device like `pr-write`?
4. **Phone-initiated moves**: Is staging phone move initiation behind `multi_device_move` acceptable while shipping `departed` display and `movedFrom` deduplication in Step 3?
5. **Web client TLS (Step 5)**: Is Tailscale HTTPS acceptable for direct browser-to-laptop WSS so Cloud Run stays strictly a broker?
