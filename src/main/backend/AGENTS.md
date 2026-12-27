# Backend transport and phone protocol

Detail for this part of the code. The root `AGENTS.md` holds the rules that apply everywhere (shipping checklist, cross-surface policy, logging, writing style); they apply here too.

## Backend transport seam (local in-process ↔ remote server)

The renderer NEVER touches `ipcRenderer` directly - it calls `window.api.*` → a `Transport` (`src/shared/transport.ts`: `invoke/send/on`). The same backend handlers (`src/main/ipc/*` + `ProviderRegistry`) run behind one of two hosts (`src/main/backend/host.ts`):

- **`ElectronIpcHost`** - default. Handlers run in the Electron main process, over `ipcMain`. Fully local, no network.
- **`WsHost`** (`src/main/backend/ws-host.ts`) - the SAME handlers served over a `ws` WebSocket. Used by the standalone headless server.

**Standalone server**: `src/server/index.ts` → bundled to `out/server/index.cjs` (`scripts/build-server.mjs`, esbuild, `electron` external). A headless Node process wrapping the identical handlers under `WsHost` (default `127.0.0.1:8765`, pidfile `~/.switchboard-server/server.pid`). Run via `npm run server`. This is what runs on a remote VM; PTYs/agents/git/fs spawn THERE and stream back.

**Wire protocol**: `src/shared/ws-protocol.ts` - JSON frames `req/res/snd/evt` plus `hello/ready/ping/pong` (`encodeFrame`/`decodeFrame`), `invoke`→req/res correlated by id. `decodeFrame` validates shape, not just the `k` discriminant.

Protocol behavior beyond plain RPC, all driven by the phone case:
- **Resume.** `evt` frames carry a monotonic `seq` and `WsHost` keeps a bounded `EventReplayBuffer` (`src/shared/event-replay-buffer.ts`). A reconnecting client sends `hello { since, epoch }` and is replayed exactly what it missed. `terminal:output`/`terminal:exit` are excluded from the sequence space (`NON_REPLAYABLE_EVENT_CHANNELS`): it is high-volume and re-seeds itself on reattach, so buffering it would evict the provider events that cannot be recovered.
- **A gap can hide a turn's end.** On `onResumeGap` the desktop also re-reads the backend's sessions (`provider:list-sessions`): a chat the backend no longer runs stops showing Working, and a displayed chat that is not mid-turn reloads its transcript (a newer gap on the same machine supersedes an older one). `provider:interrupt` answers `{ live }`; every client clears a running status on `live: false` (an older backend answers nothing, and the client keeps waiting for the closing event). A Stop or `STOP_SESSION` while `startSession` is in flight is recorded: the start stops the session as soon as it exists and rejects with `SESSION_START_STOPPED`, so the waiting turn is never submitted.
- **Epoch.** `WsHost` mints a random `epoch` per process. A restarted server resets `seq` to 0, so without this a client holding a high cursor would silently discard every later event. A changed epoch, or an evicted cursor, answers `ready { gap: true }` and the client re-seeds via `onResumeGap` rather than showing a transcript with a hole in it.
- **Liveness.** The host pings every 15s and terminates clients that stop answering; the client re-dials after 40s of silence and exposes `probe()`/`forceReconnect()`. On a foreground return (`resume()`) both phones ping an open socket and dial a fresh one beside it (`WsTransport.raceFreshSocket`, Android `AuthenticatedWsCoordinator.dialSpare`): a frame on the old socket closes the fresh one before it sends anything, and the fresh one opening first closes the old one and then authenticates and says hello from the saved cursor, so there is one subscription and replay covers the switch. A long absence keeps this race for a ready socket and starts over only when the socket is not open. A mobile socket dies with no FIN, so elapsed silence is the only signal a client that cannot send protocol pings has. Both sides require proof the peer speaks the heartbeat before acting on its silence, because a phone updates over OTA independently of the desktop it pairs with.
- **Auth in a frame, not the URL** (`src/shared/device-auth.ts`, `src/main/backend/device-sessions.ts`). The QR carries a one-time pairing code (5 min); a device redeems it once for its own session, stored as a sha256 hash and revocable on its own. Scopes deny only what is dangerous (`terminal:*` and `mobile-pairing:*` for a phone, so a stolen phone credential can neither open a shell nor revoke your other devices) rather than allowing only what is listed - deny-by-default needs a hand-maintained channel list whose failure mode is a feature breaking silently for paired devices. The headless server's `SWITCHBOARD_TOKEN` still accepts `?token=`; the desktop's phone endpoint does not (see below). That pairing token is in the QR, so it grants PHONE_SCOPES; a desktop dialing the headless server directly presents the desktop token (`SWITCHBOARD_DESKTOP_TOKEN`, else `~/.switchboard-server/desktop-token`, printed apart from the QR) for every scope, by URL or auth frame (`src/server/ws-credentials.ts`). On a loopback bind no phone can reach the port, so `SWITCHBOARD_TOKEN` (the managed bootstrap's 0600 token) is the desktop token itself. A tokenless loopback bind, the managed ssh forward, trusts every connection with every scope. `?auth=frame` declares in-band auth, and an unauthenticated socket is closed after 10s.
- **Credential settings rows are admin only, for reads and writes** (`ADMIN_ONLY_SETTING_FAMILIES` in `src/shared/device-auth.ts`, enforced by `isSettingsFrameAllowed` in both hosts). `settings:get`/`set`/`remove` are open channels, so the gate is per key: `deviceSessions`, `devicePairingCode`, `mobilePairing.*`, `pushTokens`, `opencode.env.*` and `google.clientSecret`. A name ending in `.` is a prefix family. A new settings key that holds a credential or a grant goes in that list; `tests/unit/settings-device-auth-gate.test.ts` pins it. The desktop's own IPC is not gated.
- **TLS on the same port** (`tls.ts`, `src/shared/transport-security.ts`). The phone endpoint and the headless server mint one self-signed EC certificate per install (`<data dir>/tls/`, key 0600; hand-built DER because Node cannot create certificates) and serve it through `DualWebSocketServer`, which reads the first byte of each connection: a TLS handshake record goes to an https server, anything else to plain http, both feeding one `ws` server. The QR stays `ws://host:port?pair=<code>` plus `&fp=<sha256 hex>` (`withCertPin`), so a phone that predates this ignores `fp` and keeps ws://. A phone that pins dials wss:// on the same port and treats a different certificate as terminal (re-pair). Deleting `tls/` therefore breaks every pinned phone until it re-pairs. Store builds refuse plain ws:// to a non-loopback host (`cleartextRefusal`); loopback, `10.0.2.2` and the IAP tunnel keep their transport. The native Android release build is stricter: cleartext only to `localhost`, `127.0.0.1` and `::1` (`res/xml/network_security_config.xml` and `CleartextPolicy`, kept equal, the scaffold contract test refuses `10.0.2.2` there), because on a real phone `10.0.2.2` is an ordinary LAN address. Debug builds allow any host.
- **Apple TLS verification**: `tests/unit/backend-apple-tls.test.ts` compiles a small Swift URLSessionWebSocketTask probe on macOS (requires `swiftc`) against the real `DualWebSocketServer` and persisted `loadOrCreateTlsIdentity` certificate. It checks matching and mismatching leaf SHA-256 pins, default TLS and forced TLS 1.2. `backend-tls.test.ts` splits a ClientHello after its first byte for TLS 1.2 and 1.3. A macOS CLI pass does not establish iPhone or Expo bridge compatibility. Preserve install certificates unless an actual incompatibility is reproduced; rotating one requires every paired phone to re-scan.
- **Content is incremental.** `content` events carry a delta with `append`, folded by `applyContentText` (`src/shared/content-stream.ts`). Cumulative text cost O(n^2) bytes per reply. `mergeContentChunks` is associative, which is what lets the renderer's 30fps coalescer and the phone's 50ms batcher drop intermediate commits losslessly.

**Client transports** (`src/preload/`): `IpcTransport` (local), `WsTransport` (`src/shared/ws-transport.ts`, browser WebSocket + reconnect/outbox), `HybridTransport` (desktop-only channels → IPC, everything else → remote WS), `TransportRouter` + `routing-table.ts` (one transport per machine keyed by threadId/terminal id, so one window drives local + multiple remotes at once). `SWITCHBOARD_BACKEND_URL=ws://host:8765` flips the base transport to hybrid (a headless server bound beyond loopback wants `?token=<desktop token>`); unset = pure local. A WsTransport refuses a saved secret answer to plain ws:// off this computer (`isCleartextOffDevice`).

`src/shared/*` is the transport-agnostic contract layer (channels, wire protocol, transport interface, events, types) - **no `electron`, no `react` imports**. Consumed by preload AND both backend hosts.

**Remote machines / SSH** (`src/main/machines/`): `ssh-tunnel.ts` builds `ssh -L localPort:127.0.0.1:remotePort … <bootstrap>` (uses the system `ssh` binary - no `ssh2`/native deps; `BatchMode`, `accept-new`), `connection-manager.ts` owns connect/provision/health-probe/auto-reconnect, plus `provisioner.ts`/`remote-exec.ts`/`src/shared/backoff.ts`/`ssh-config.ts`. The renderer then connects to `ws://127.0.0.1:<localPort>` as if local. The bootstrap (`remote-bootstrap.ts`) starts the backend and code-server detached and reuses a live backend of the installed version on the next connect (reaped only on a version change or a failed 3 s HTTP probe), so a tunnel drop or a quit does not end the VM's sessions. The backend always has a token (`~/.switchboard-server/token`, 0600), printed once on the ssh channel as `SWITCHBOARD_BACKEND_TOKEN=`; `spawnTunnel` reads that line and never logs it, the health probe sends it, and the renderer gets it from `machines:backend-token`, an `ipcMain` handler and never a backend-host channel (the host also serves phones). The renderer sends it in an auth frame, which `WsHost` accepts like the URL token. Install and update (2026-12-10): `provisioner.ts` probes with plain shell (`provision-commands.ts`, no Node needed), then installs the release's self-contained archive (`src/shared/server-archive.ts`, `server-archive-source.ts`, built by `scripts/build-server-archive.mjs`) in two steps from `server-install.ts`: stage (remote download or desktop upload, sha256, native module load) and activate (stop, snapshot `~/.switchboard/data/switchboard.db` with `-wal`/`-shm`, switch `releases/<v>` via the `current` and `index.cjs` links, start check on `server:version`, rollback of release, database and marker on failure, exit 3 = `rolled-back`). An npm-installed server becomes `releases/legacy-<v>` on its first update. A newer server is never downgraded, and the health check accepts one. `rolled-back` and `unsupported` fail the connect without automatic retry. Windows hosts (2026-12-11, `windows-remote.ts`): a PowerShell probe runs only when the POSIX probe's stderr names `printf` (cmd.exe and PowerShell refuse it that way in every language; they exit 255 like ssh), and a machine once seen as Windows is probed with PowerShell first (in-memory per machine). The probe reports the host's OpenSSH `DefaultShell`: under PowerShell a native exit code survives only through `; exit $LASTEXITCODE`, which cmd.exe cannot parse, so every later command is built for that shell. Every Windows script travels on stdin to a fixed `powershell -EncodedCommand` launcher (cmd.exe cuts a command line at 8191 characters). The upload fallback is System32 `curl.exe -T - file:///...` (path percent-encoded), because PowerShell code reading stdin stalls a binary stream; `tar.exe` also comes from System32, never PATH (a GNU tar reads `C:` as a host). The update lock records its owner pid, so an ssh drop frees it at once; activation checks the staged sha256 and removes `server.version` before the health server starts, so a health server orphaned by a drop is never reused. Layout `%USERPROFILE%\.switchboard-server` with a `current` junction (remove it with `rmdir`, never `Remove-Item -Recurse`, which empties the target) and the database under `userdata\` (`SWITCHBOARD_DATA_DIR`). The server starts through WMI `Win32_Process.Create`, outside the ssh session's job, so it survives the tunnel; it stops gracefully on `server.stop` (`SWITCHBOARD_STOP_FILE`, polled by `src/server/index.ts`), then `taskkill /T /F` after 10 s. Processes are matched by the full `current\index.cjs` path in their command line. No remote IDE (code-server has no Windows build), no managed-CLI links (the release's own `claude.exe` and `codex.exe` are found by the server), and no run-as user. Docs: `docs/notes/ssh-remote-plan.md`, `docs/notes/remote-machines-handoff.md`, `docs/releasing.md` (Remote server archives). The desktop uses the SSH tunnel. Phones connect to a paired desktop or headless backend through WebSocket or IAP; there is no hosted cloud relay. At launch, `reconnectHubMachinesOnLaunch` (`ipc/machines.ts`) connects the machines that hold open hub children (see the hub section of `src/main/mcp/AGENTS.md`); it uses the same `connect` and backoff as a user's connect. Sleep and wake (`machines/wake-watch.ts`): on `suspend` the manager notes which tunnels were connected, connecting or waiting to retry (`noteSuspend`); on `resume` or `unlock-screen` (one wake per 10 s) `checkAfterResume` probes live tunnels and redials the noted ones that dropped, through the backoff path with a fresh budget. A user-disconnected tunnel stays down.

**High-CPU alert** (`machines/cpu-alert-monitor.ts`, rules in `shared/machine-cpu-alert.ts`): the desktop and the headless server each sample their own host CPU (`hostCpuTimes` in `hub/hub-measure.ts`) once a minute. Five samples at or above `machines.cpuAlert.thresholdPct` (default 85) send one `pushToAllDevices` push (kind `machine-cpu`, empty threadId) and one `machines:cpu-high` event; the desktop renderer listens with `onWithSource`, so the notification names the machine it came from. Quiet until a sample drops below. `machines.cpuAlert.enabled` defaults on.

**Open a project on another machine** (`shared/project-clone.ts`, `main/ipc/project-clone.ts`, `renderer/services/project-clone.ts`, capabilities `project_clone_v1` and `project_clone_folder_v1` (the optional request `path`, a folder other than `~/projects/<name>`; an older target drops it, so the desktop refuses a changed folder without the capability), channels `project-clone:*` behind the `terminal` scope). The source backend picks the remote the current branch tracks (`chooseCloneRemote`: tracked remote, then `origin`, then the first) and lists ignored files that may be copied; the target clones into the chosen folder (`resolveCloneTarget`: absolute or `~/`, no `.`/`..` or `-` parts; an existing folder must be empty) in the background, records it in `<data dir>/project-clones.json` (`project-clone-journal.ts`, with the folder's device and inode) until it ends, and on the next start removes what a cut-off clone made, only when the folder is still that device and inode, answering status `failed`; lists the project at once, and answers `project-clone:status` (the desktop polls it, so no invoke waits on a transfer). The desktop then reads each picked file from the source and writes it to the target (`write-ignored`: a finished clone made by that backend, ignored there too, never overwrites, mode 0600). Copying is opt-in with nothing checked. `waitForProjectClone` holds a chat start in that project; a clone's end bumps `readyVersion`, which `ProjectFavicon` and `useCurrentBranch` read to drop a cached miss.

## History windows (`history_window_v1`, `history_image_refs_v1`, `history_tool_previews_v1`)

`app:load-session-by-id(id, { window: true, limit: 200, beforeId?, imageRefs?, toolPreviews? })`
returns at most 200 chronological rows, `total`, `truncated`,
`nextBeforeId` (the oldest returned id when more older rows exist, else null),
and `cursorReset` (a removed cursor returns a fresh tail). Phones feature-detect
`history_window_v1`; an older backend still gets the legacy `{ limit }` call.
Callers without `window` keep the original contract.
A window request never builds the full history: `loadConversationHistoryWindow`
(`conversations/history-window.ts`, `mergeHistoryWindow`) takes the transcripts
through their byte-offset index (`agent/transcript-index.ts`), materializing
only the lines near the window, and reads SQLite rows by index range only, from one whole
turn before the window to one turn after it, plus the rows that share an id
with a transcript line in that range (`messageWindowRows` in `db/messages.ts`),
then merges and enriches only those. An assistant row matches only inside its
turn and a user row within a minute, so the result equals the same window cut
from the full merge (`history-window-merge.test.ts`, `history-window-sql.test.ts`
page both and compare). Every older page costs the same. In window mode `total`
is an estimate (the larger of the transcript and stored counts). A window is
also capped at 1 MiB of JSON (`capWindowBytes`, at least one row), so a phone
that takes whole tool calls may get fewer than 200 rows and pages on through
`nextBeforeId`; `chat-load-payload-ceiling.test.ts` fails CI when a window or
an older page grows past its ceiling. `app:load-history-image` and
`app:load-tool-call` misses read one message the same way (`throughId`).
`messageWindowRows` and `getDisplayBodyEnrichments` read on `getReadDb()`, a read-only, query-only second connection to the WAL database (main connection for `:memory:`, a non-WAL file or a failed open); never write through it.
Full-history readers, on purpose: fork (anchors need every row), the handoff
preamble and the merge-back summary (`provider-registry.ts`), and the desktop's
`ensureFullHistory` (cmd+F, global search, export, a jump to an old row).
The desktop opens every chat with the newest 200 rows (`NEWEST_HISTORY_WINDOW`
in `renderer/services/history-loader.ts`), keeps the session's
`olderHistoryCursor`, and prefetches the previous window (`shouldLoadOlder` in
`renderer/services/history-window.ts`: the first turn in view is among the
oldest quarter of the loaded turns, or within 3,000 px of the top, or 6,000 px
while the pointer is in the top fifth of the list or the list has focus), keeping
the row in view in place. `MessageList` applies a size correction above the
view itself and re-renders in the same frame (the virtualizer's own correction
re-rendered a frame late, which painted the jump), and after a prepend renders
the rows around the kept row before paint. `e2e/history-prepend.e2e.mjs`
checks the row in view never moves. A chat holds at most 1,500 rows or an
estimated 16 MiB in the renderer (`renderer/services/history-memory-budget.ts`):
past either, `trimHistoryToBudget` drops whole oldest turns down to 75% and sets
`olderHistoryCursor` to the new first row, so a scroll to the top loads them
again. It runs after an append or an older window, when a list returns to the
bottom, and when no list shows the chat; it waits while any list is scrolled up,
a load or a jump to a row is in flight, or cmd+F holds the chat
(`holdFullHistory`), and never drops a rendered row, the last 8 turns or a
pending card. The new first row is never one appended live (`liveAppendedIds`):
its id, such as a sent message's `remote_` id, may be missing from a full read. Full readers call `ensureFullHistory`, which reloads what a trim dropped. An idle chat you leave is emptied (`evictMessages`) and a chat adopted while it runs starts empty: both set `historyUnloaded`, which rows that arrive live do not clear, so opening the chat still loads its history (`needsMessageReload`, `applyReloadedHistory`). Never judge that by an empty `messages`. It also asks `imageRefs: true`: base64
images come back as `MessageImage.ref` (message id, index, byte size, with
`mimeType`) and `app:load-history-image` serves the bytes when a thumbnail
scrolls into view. A fork anchor digested over a referenced image still
matches (`fork-anchor.ts`). It asks `toolPreviews: true` too: a tool call with
more than 2,000 characters of input or output arrives shortened with
`preview: true` (`shared/history-tool-previews.ts`; JSON input keeps its keys,
each string cut to 200 characters, so the collapsed row reads the same), and
`HistoryToolCall` loads the whole call through `app:load-tool-call` on the
first click. A fork anchor digested over a preview matches too, and export
reloads a chat that holds previews (`holdsWholeHistory`). Phones never ask
for image references, so they keep data URLs; both ask for tool previews while
`live_tool_previews_v1` is advertised; an older backend ignores
these options and answers in full.

`loadConversationHistory` keeps the merged history of up to 8 chats (200,000
messages) and reuses it while the parse cache returns the same transcript
arrays and `message_revisions` (one counter per conversation, bumped by
SQLite triggers on every insert, update and delete of its `messages` rows)
is unchanged. The revision is read before the rows, so a write in between
leaves the memo stale-by-revision, never stale-by-content. A returned history
is shared: never mutate it. `app:load-tool-call` reads a finished call from
that memo without re-checking it.

WsHost servers (`wsServerOptions`: the headless server and the phone
endpoint) negotiate permessage-deflate for frames of 4 KiB or more, with no
context takeover. Chromium and OkHttp (Android, Expo on Android) offer it;
iOS's WebSocket does not and gets plain frames. OkHttp refuses a response
naming `client_max_window_bits`, which `ws` sends only when the client offered
it (`ws-host-deflate.test.ts` pins OkHttp's offer). TcpHost (IAP) is NDJSON
and unchanged.

Clean replay resumes reuse the in-memory history cache; disk restores and real
gaps reload it. Android's ProtocolEventHub updates the cache synchronously
before publishing replay events, so an absent screen cannot lose the replay.
Live events render during a refresh and are reconciled when its snapshot lands.
Never hide a connected thread behind the saved-messages banner for a background
refresh. A foreground return after under 10 s resumes; a longer absence reconnects.
Resume (Android `AuthenticatedWsCoordinator.resume`, `WsTransport.resume`) never
trusts the state the app left: a ready socket gets a 3 s ping and is redialled at
once when silent, a connection between retries or parked offline (Android also
after a handshake timeout) dials now, and a handshake in flight gets a fresh
timeout. Android destroys a frozen app's TCP sockets, and a frozen process's
executor clock keeps running, so a timer armed before a freeze fires on thaw.
Desktop logs from 2026-10-19 show it: every phone disconnect closed from the
phone side with no heartbeat warning, and an FCM push woke the app for a 3 to
5 s reconnect. Android's OkHttp client also sends WebSocket pings every 15 s,
which the ws server answers on its own, and a default-network change while
visible resumes every connection. Auth rejection, a changed certificate and a
user disconnect stay stopped. `FleetLeasedRemoteRpc` listeners match the
coordinator's current generation, which a redial inside the lease bumps.
On the WebSocket host `ready` and ping answers shipped together (74dcf945), so a
`ready` frame is heartbeat proof there. The IAP TCP host needs `heartbeat_v1`; without
it the phone hands the tunnel to connect() instead of probing.

## Phones on a remote machine (`remote-phone-endpoint.ts`)

A machine the desktop runs over SSH listens on loopback behind the tunnel, so
it also has its own phone listener, `RemotePhoneEndpoint`, created only by the
headless server and fanned into its `MultiHost`. It is off until the desktop
calls `mobile-pairing:remote-configure` on that machine; the config is the
admin-only row `mobilePairing.remote` there (`shared/remote-phone.ts`). It
binds the first Tailscale IPv4 address (100.64.0.0/10) and, when chosen, the
first address of one more interface, never a wildcard. Each listener is a
`DualWebSocketServer` with `tlsOnly`, which drops a connection that does not
open with TLS, and no certificate means no listener: plain ws:// off loopback
is never served. Its `WsHost` has no token (a `?token=` dial gets 4001) and
redeems and authenticates device sessions in that machine's own store with
`PHONE_SCOPES`. `mobile-pairing:remote-pair(label, address?)` mints the code
over the tunnel and answers the QR payload (`remotePhonePairingUrl`, the
desktop's shape plus `name=`); `mobile-pairing:devices` and `revoke` are
registered there too, and the endpoint owns the revocation and scope-change
listeners on that machine. Default port 8768. Planned routes
(`machines:describe-routes` in the multi-device plan) can list these same
addresses with kind `tailscale` or `lan`.

## Paired laptops and machine routes (`multi_device_routes`, `machine_routes_v1`)

Off by default (Labs, desktop only). A laptop pairs with another through the
same `MobileEndpoint` a phone uses; `main/machines/laptop-pairing.ts` holds the
flow, `shared/machine-routes.ts` the rules.

- **Card** (`peer-pairing:create-card`, admin like every `peer-pairing:*`):
  `createPairingCode(now, { kind: 'laptop', scopes, mutual })` stores the
  ticked scopes (`laptopPairingScopes`: chat always, `move`/`terminal`/`pr-write`
  optional, never `admin` or `hub`) and a six-character `shortCode` on the
  one code slot (a laptop card replaces an unused phone QR). `redeemPairingCode`
  grants a laptop code's own scopes whatever the endpoint passes, accepts the
  long code or the normalised short code, and counts misses: five
  (`PAIRING_MAX_FAILED_ATTEMPTS`) burn the code. The card needs the endpoint
  listening with a certificate; it never turns it on.
- **Join** (`peer-pairing:join`): a link carries `wss://` routes, the
  fingerprint and the long code. The typed path first reads the certificate at
  the address (`peer-pairing:inspect`), the person compares its
  `fingerprintCheck` (the first 80 bits, five groups: a 32-bit check can be
  ground out by a machine in the middle in seconds) with the card, and only
  that fingerprint is pinned.
  `PeerClient.open` checks the pin on `secureConnect` before the first frame,
  so a mismatch never sends the code. Then `machines:describe-routes` (open to
  any session: install id, label, alwaysOn, fingerprint, LAN/Tailscale routes)
  and one `peer` machine row per install id (`machines.install_id`), routes in
  `machine_routes`, the session token in `machine.peerSessions`
  (`peer-credentials.ts`, safeStorage with the `\0SBE` sentinel, admin-only
  family; no keychain means no pairing).
- **Both ways or nothing** (2026-12-13): every card is mutual and stamps
  `pairBackUntil` (2 min) on the new session. Both dialogs read
  `peer-pairing:readiness` first; when connections from other devices are
  off, their one button turns them on (`peer-pairing:enable-connections`, the
  person started the pairing so the click is the consent) and continues. The
  joiner refuses to send the code while unreachable, mints a session for the
  other install (`mintPeerSession` with `replaceExisting: false`) and calls
  `peer-link:pair-back`; the handler takes the caller's `deviceSessionId` from
  the request context, consumes the grant, requires the description's install
  id to be the caller's, and DIALS THE JOINER BACK with the handed session
  (`reachBack`, 5 s per route in parallel) before keeping anything. The joiner
  keeps the machine and token only after that answers, then revokes its older
  sessions for that install. On any failure it revokes every session for that install,
  calls `peer-link:unpair` (the other side drops the redeemed session and any
  row) and drops its own row for that install.
- **Finishing a one-way pair** (left by an older build): `listOneWayPairs`
  is a live laptop session with no peer machine holding a token for that
  install. The desktop renderer (`LaptopPairPrompts`) reads it at start and on
  `peer-pairing:one-way-changed` (emitted when such a laptop authenticates).
  Finish pairing (`peer-pairing:request-finish`) grants that session one
  pair-back for 24 hours (`FINISH_PAIRING_WINDOW_MS`, stored as the session's
  `pairBackUntil`) and broadcasts `peer-link:pair-requested`. The other laptop
  is often asleep when asked (2026-12-14: the Mac asked at 07:38 with no
  client connected, dock woke at 11:25, and the old 10-minute grant had
  expired), so the ask stays pending: when that laptop's session
  authenticates while none of its sockets is open (`finishRequestOnConnect`),
  the event goes out again a tick later (the auth runs before the socket
  holds scopes). The other laptop asks `peer-link:pair-request` (answers
  only about the caller's own session) on that event and whenever a peer
  becomes connected, shows Pair / Cancel; Pair runs `peer-pairing:finish` (a
  session handed over the stored one, which consumes the grant) and Cancel
  sends `peer-link:pair-decline` (drops it). An expired ask is cleared when
  next read. Both sides log sent (connected now or not), picked up,
  confirmed, declined and expired; the card's own events reach the log file
  through `peer-pairing:note-request`, because renderer console lines do not.
  No code, no new scope: the side that gains access is confirmed on the
  other laptop.
- **Discovery** (Labs `laptop_discovery`, staged, needs
  `multi_device_routes`): `peer-pairing:discover` reads the local
  `tailscale status --json`, asks each online desktop for its certificate on
  the pairing port and lists the ones that answer in the Join dialog's typed
  path (`laptop-discovery.ts`). No LAN discovery: nothing here speaks mDNS.
  `pairingNumber` (six digits from both fingerprints) waits for the
  confirm-without-code follow-up.
- **Connection**: `PeerRuntime` (`peer-runtime.ts`) runs one
  `MachineSupervisor` (DI-pure, `machine-supervisor.ts`) over every peer
  machine and one `PeerRelay` per machine: a loopback TCP port piped to the
  active route over pinned TLS. The renderer dials it as `ws://127.0.0.1:<port>/?auth=frame`
  and sends the peer session from `machines:backend-token`, exactly like an ssh
  tunnel. A route change drops the relayed sockets; the transport resumes on
  the same URL from its cursor and never replays a mutation. Rules: fastest
  answering route; a dead one cools 5 min; a 60 s check moves back to a
  faster one; `powerMonitor` resume or a dropped upstream probes the live route
  (3 s) before failing over; `pin_mismatch` or `unauthorized` stops for good;
  unreachable shows Asleep for a laptop (see Status) and retries with backoff
  to 5 min. SSH and IAP machines stay with `ConnectionManager`, which gets the
  same probe-before-replace after resume (`checkAfterResume`).
- **Who manages them**: `machines:*` is open to every paired device, so a
  peer row is changed, connected, disconnected or removed only from this
  desktop or an admin session (`requireLocalOrAdmin`), and `machines:create`
  and `update` never set `transportKind: 'peer'` or `installId`
  (`withoutPeerFields`): only pairing makes a peer row. Laptop-to-laptop calls
  trust the session's `pairedInstallId`, fixed at pairing, never the identity
  a later auth reports. Misses count only against a laptop code; a phone QR
  (72 random bits) is never burned by junk auths.
- **Status**: an unreachable laptop is emitted as `error` with no text and no
  retry flag (the renderer reads Asleep from alwaysOn), never `offline`, which
  the renderer treats as a deliberate disconnect and drops chat bindings for.
  A (re)pairing starts a fresh relay port so the renderer rereads the token.
- **Removal**: deleting a peer machine (Settings or `machines:delete`) revokes
  this side's sessions for that install (sockets close at once), calls
  `peer-link:unpair` on the other side (it revokes the caller and forgets its
  machine), then drops routes, token and row here.
- **Upgrade**: migration adds `machines.install_id` and `machine_routes`, and
  gives every ssh and gcloud-iap machine one `<id>:tunnel` route that mirrors
  its row (kept in sync on edit). An older build ignores both and reads a peer
  row's `ssh_host` as an ssh host, which fails to connect and nothing more.
- Phones and the headless server do not use routes yet (manifest
  `laptop-pairing-routes`, staged).

## Chat moves (`multi_device_move`, `chat_move_v1`)

Off by default (Labs; desktop and headless server). Rules in
`shared/chat-move.ts` (fixture `tests/fixtures/chat-move-cases.json`, also run
by the phones), flow in `main/chat-move/service.ts`, git in
`main/chat-move/git-bundle.ts`, channels in `main/ipc/chat-move.ts`, rows in
`main/db/chat-moves.ts`.

- **Scope**: every `chat-move:*` channel needs `move` or `admin`
  (`isChannelAllowed`). A paired laptop holds `move` by default; a phone never
  does unless granted. `chatMove.maxMode` is an admin-only setting.
- **Who talks to whom**: a client asks the chat's own machine
  (`chat-move:prepare`, `chat-move:start`); that machine dials the target from
  main (`machineDialInfo`: the peer relay and peer session, or the SSH tunnel
  and token), refuses one without `chat_move_v1`, and sends the bundle in 8 MB
  `chat-move:import` chunks, then the commit (at most 100 MB staged for all
  moves at once). The source marks itself departed from the import's answer;
  there is no client channel for that. The headless server lists no machines,
  so it only takes moves.
- **The target decides**: the account must be an enabled one of the same agent,
  the project one it has open, the mode `clampMoveMode(source, chatMove.maxMode)`,
  the model the account lists (else its default). Nothing from the source
  widens these. It writes the row with `moved_from_*` and
  `pending_handoff_from` (the first turn carries the conversation), messages
  under new ids (`<id>~<conversation>`), links and bookmarks re-keyed.
  No setup script runs; the worktree is made with `--no-checkout` and
  `core.hooksPath` at a folder that does not exist, so no hook runs either.
  Every moved commit is scanned (one `git log --raw`, more than 2000 refused)
  for symlinks and submodules, on both ends.
- **States**: `conversation_moves` (`move_id`, `direction` out or in) makes
  start and import idempotent; a failed move can be started again with the
  same id unless the chat changed after the failure. `conversations.move_state`
  pending (a running turn: a user send cancels it), departing and departed
  (`moved_to_*` names the target). The registry's `setMoveTurnGate` refuses
  every turn to a departing or departed chat: user sends, managed turns, peer
  messages, approval results and resume turns. A quit mid-move cannot finish
  it, so the service marks open moves failed at start and frees their chats.
  Every read and write goes through `resolveRootThreadId`.
- **Taking a chat back** (`chat-move:take-over`, from a client on the machine
  where the user sends): a departed chat keeps its composer. The machine
  dials the holder named in `moved_to_*` (following up to four hops) and
  pulls: `chat-move:release` (the holder records a `releasing` move, makes its
  copy read-only and exports), `chat-move:release-chunk`, a local import as a
  new live chat, then `chat-move:release-commit` (the holder departs). The old
  departed row is repointed at the new chat. `releasing` is never freed by a
  restart (the taking machine may hold the chat already); only
  `chat-move:release-cancel` from the taking machine frees it, sent when
  nothing was imported. One-way pairing is enough: the holder never dials back.
  Phones do not take over; they send to the holder (`moveSendTarget`).
- **Lists**: `SessionSummary.move` (and the phone row's `move`) carries the
  fields; `movedRowVisibility` hides a departed source while its target is
  connected, and a source the moved chat names unless it was written after the
  move (diverged: both stay).
- Never copied: native agent transcripts (Claude JSONL, Codex rollouts),
  saved secrets, ignored files. History goes through `maskStoredValue`.

## Push token ownership and revocation

`push:register` records `deviceSessionId` from the backend request context,
never from client arguments. `revokeSession` deletes that session's push tokens
and viewing leases before closing its live sockets. Socket revocation runs in
`finally` even if push-settings persistence fails. The existing
`push:unregister(token)` request is idempotent and is used by both phones before
unpair teardown. A token with no owner (registered before ownership tracking,
or by a legacy shared-token or IAP phone) is deleted by ANY revoke, because it
may be the revoked phone's; a phone that keeps access registers again on its
next connect. `listSessionViews` leaves revoked sessions out (a row that stays
reads as if Revoke did nothing); its tombstone stays in the store.
The desktop's phone endpoint (`MobileEndpoint`) accepts device sessions only.
The old shared token (`mobilePairing.token`) is retired: `apply()` deletes the
stored value, the endpoint starts only from `mobilePairing.enabled`, and a
phone that still dials `?token=` is closed with 4001. Phones show
`CONNECTION_SECURITY_COPY.removed` ("This computer removed this phone. Pair
again.") on any 4001, so no phone change was needed
(`mobile-legacy-token-retired.test.ts`).

## Device names and the Devices tab

A custom name (`customName`, optional, on the session row) is set from the
desktop only, through `mobile-pairing:rename` (`renameSession`; null or blank
clears it, bounded to 128 characters). It sits under the `admin` scope like
every `mobile-pairing:` channel. A re-reported identity never overwrites it,
and `deviceDisplayName` (custom, then reported, then the pairing label) is the
one name the desktop shows. The Settings list rules (groups, search, the
30-day inactive fold, relative and absolute dates) are pure, in
`renderer/components/settings/device-list.ts`; nothing expires a device on its
own, "Revoke inactive" asks first and lists what goes. Details has an Access
block: the baseline every paired phone has, and "Pull request writes" with
Allow (after a confirm that names the risk, `prWriteConfirm`) or Remove (at once,
no confirm) through `mobileSetPrWrite`; a device with the scope gets one "PR
writes" badge on its row.

## Pull request writes (`pr-write` scope)

`DeviceScope` `'pr-write'` is not in `PHONE_SCOPES`, so no pairing gives it.
The desktop grants or removes it through `mobile-pairing:set-pr-write(id,
allowed)` (`setPrWriteScope`, admin like every `mobile-pairing:` channel), and
the change reaches live sockets through `setScopeChangeListener` ->
`WsHost.setSessionScopes`, so a removal holds from the next frame. Scopes are
read on every auth, so a grant made while the phone is offline applies at its
next connect, and `authenticateSession` drops the grant from a device unseen
for `PR_WRITE_INACTIVE_MS` (30 days). `isChannelAllowed` opens a channel in
`SCOPE_ANY_OF_CHANNELS` to any one listed scope: the phone write channels take
`admin` or `pr-write`. `device-session:scopes` (open) answers the caller's
current scopes, so a phone learns a grant without reconnecting. The IAP TCP
host runs with `PHONE_SCOPES` and never holds `pr-write`. What a write must
carry is in `src/main/pull-requests/AGENTS.md` (Phone writes).

## Client capabilities (`hub_children_events_v1`)

The mirror of the backend's own list: `hello` carries an optional
`capabilities` (`shared/client-capabilities.ts`, `CLIENT_CAPABILITIES`), and a
runtime event named in `GATED_EVENT_TYPES` reaches only a connection that
advertised its capability. `WsHost` and the IAP `TcpHost` both apply it, in
`emit` and in the replay (the buffer keeps each frame's gate next to its
channel, so a resume is not a way around it). A malformed list reads as none,
and `decodeFrame` never drops the frame for it: a resume must not fail over a
cosmetic field. The list is read at every `hello`, so a client that updated in
place advertises its new one on its next connect.

This exists because a backend update reaches phones installed months earlier.
`hub.children-changed` (2026-11-06) is the case that proved it: native Android
0.5.25 had no branch for the type, so `ThreadStoreReducer` drew one
"Unsupported runtime event" row per event, keyed by the frame's own sequence
number, and a hub parent with open children grew that feed without bound until
the app died about a minute after each send. A client that advertises nothing
stops receiving the event; it still reads a parent's children when it opens the
hub, it just does not learn of a change live.

**A new event a client must understand goes in that map, not out on its own.**
Name the capability, map the event types, and have each client advertise it in
the release that learns to read them. The gate is the only thing that protects
a phone that is already installed.

`hub.children-changed` is also coalesced per parent, 500 ms trailing edge
(`main/hub/hub-change-coalescer.ts`, `HUB_CHANGED_COALESCE_MS` in
`shared/hub.ts`, the window `hub-remote:children-changed` already used):
twenty call sites publish it and a working parent fires it many times a second,
and every client re-reads the parent's view for each one. Trailing, because the
event carries no state of its own and a reader asks for the view after it, so
the last one must always go out. `publishHubChange` still syncs lineage edges
at once: they decide whether a child may message its parent at all.

## Live tool previews (`live_tool_previews_v1`, Labs `phone_tool_previews`, on by default)

A client that names `live_tool_previews_v1` in `hello` gets a `tool.completed`
whose output is over 2,000 characters as its start with `preview: true`
(`shared/live-event-previews.ts`, `lightEventArgs`), from `WsHost` and
`TcpHost`, live and in the replay (the buffer keeps both copies). The switch is
read at each `hello` (`takesLightEvents`). `ready` names the same capability
while it is on, and a phone asks for `toolPreviews` in its history window only
then. Both phone apps name it (`PHONE_CLIENT_CAPABILITIES`, `WsProtocol.kt`). It
is not in `CLIENT_CAPABILITIES`: the desktop's own remote client sends that
list and shows whole outputs. Images are
never cut. Subagent reports, a subagent's failed step and child chat results
stay whole here and in history previews (`needsWholeOutput`), since clients show
them without a tap, and so does a call the registry cannot name
(`toolName`, stamped on long outputs only).
The rest of a live output comes from `app:load-tool-call` with an empty message
id: the running turn's buffer (`pendingToolCall`, masked again for a secret
saved after the call), else the stored
`toolRowId` row. Both keep at most 32 KiB, head and tail
(`STORED_TOOL_TEXT_MAX_CHARS`), so a longer output misses its middle.

## Flag capabilities (`hub_children_v1`, `hub_remote_children_v1`, `agent_secret_request_v1`)

A `ready` frame carries `readyCapabilities()` (`flag-capabilities.ts`): the
fixed `BACKEND_CAPABILITIES` plus what the reader set with
`setFlagCapabilities` answers at that moment (`labsFlagCapabilities` in
`shared/labs.ts`, set in `main/index.ts` and `server/index.ts` once the
database is open): each Labs flag that is on and names a capability. A phone
learns a staged flag from it, and a flag change on its next connect.
`agent_secret_request_v1` is one of them since 2026-11-06; before, the fixed
list carried it with the flag off. Phones
show their hub UI only with `hub_children_v1` (the hub view, the rows' `hub`
field, `hub.children-changed`), and a remote child's machine badge only with
`hub_remote_children_v1`. Without it Open on a remote child still shows its
newest report and "Read on the desktop." (never a local chat), and Stop still
goes to its own id. A reader that throws advertises the fixed set.

## Hub client scope (`hub`, `hub_remote_child_v1`)

`DeviceScope` `'hub'` is what one desktop's hub client holds on another
machine's backend. `isChannelAllowed` opens `hub-remote:*` (`HubRemoteChannels`)
to `hub` or `admin` only, and requires `chat` for every other channel, so a
session with only `['hub']` reaches `hub-remote:*` and nothing else: no
`terminal:*`, settings, accounts, chats, pull requests or pairing. Events
follow the same rule in `WsHost.emit` and the resume filter. Every other scope
set holds `chat`: `PHONE_SCOPES`, `FULL_SCOPES`, the IAP TCP host, the server
token, and stored device sessions (`deviceSessionScopes` adds `chat` to a row
without it and drops `hub`). Only the server token grants `hub`: its auth frame
may carry `scopes`, and `WsHost` grants the asked scopes it holds
(`narrowTokenScopes`; `hub` counts as held when the token has `admin`), and
refuses the auth when none is left. A device session or a pairing ignores
`scopes`, and `WsHost` strips `hub` from any device credential, so a phone never
holds it. An older backend drops `scopes` and grants the token's full set, so
the hub client accepts only an `authed` of exactly `['hub']`
(`isHubAuthGrant` in `shared/hub-remote.ts`). `hub-remote:describe`
(`main/hub/hub-remote-describe.ts`, registered by `ProviderRegistry` on the
desktop and the headless server) answers a `HubMachineDescription`: flag,
OS, architecture, backend version, agents with an enabled account and their
catalog models, up to 200 projects with branch and fetch remote URLs, free
disk, open children and run slots. It never holds a host name, cloud project,
zone or user name, and answers with `hub_remote_children` off too. `hub-remote:start-child` (capability `hub_remote_start_v1`, registered next to it) runs `HubStarter.startRemote` and is refused while the flag is off on that machine. `hub-remote:outbox-pull` and `hub-remote:outbox-ack` (capability `hub_remote_outbox_v1`) answer and ack the items its children wrote for a hub on another machine, with the flag off too, and the backend emits `hub-remote:outbox` (no payload) after each insert; `WsHost.emit` sends it only to sessions holding `hub` or `admin`. `hub-remote:view`, `read-child`, `deliver`, `interrupt`, `stop`, `move` and `stop-all` (capability `hub_remote_control_v1`, `main/hub/hub-remote-serve.ts`) act only on a child here whose parent stub belongs to the install id the call names, answer with the flag off too, and check every field; `hub-remote:children-changed` (the stub ids that changed, coalesced) goes, like `hub-remote:outbox`, only to sessions holding `hub` or `admin`. The desktop's caller is `RemoteHubClients` (`main/hub/remote-hub-clients.ts`, see `src/main/mcp/AGENTS.md`, Machines).

## Device identity (`device_identity_v1`)

Phones send `device { installId, name, manufacturer, model, platform,
osVersion, appVersion }` (`src/shared/device-identity.ts`) on the pairing auth
and on every session auth. They send it before they know the capability,
because `ready` (which carries capabilities) only follows a successful auth; an
older backend's `decodeFrame` rebuilds the auth frame from known keys and drops
it. `decodeFrame` drops a malformed identity, never the credential. The
identity and the normalised remote address (`lastAddress`) are stored on the
session in the `deviceSessions` setting; rows from before have neither and
stay valid. A pairing whose installId an unrevoked session holds revokes that
session through `revokeSession` (socket closes, push tokens go). Only a
pairing does this, because it already needs the one-time QR code. `WsHost`
refreshes `lastSeenAt` on traffic at most once a minute per connection
(`LAST_SEEN_REFRESH_MS`; the 15 s heartbeat pongs keep traffic flowing), and
`onlineSessionIds()` feeds the in-memory `online` flag of
`mobile-pairing:devices`. All new view fields are optional. iOS stores its install
id in the keychain with `WHEN_UNLOCKED_THIS_DEVICE_ONLY`, so it survives a
reinstall but not a restore to another phone. Android mints its own in
`noBackupFilesDir` (`NoBackupInstallIdStorage`), out of Auto Backup and device
transfer for the same reason, so a reinstall there gets a new id and the old
row stays until it is revoked. A failure to store it sends no identity.
