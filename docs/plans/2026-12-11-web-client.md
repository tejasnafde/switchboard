# Switchboard Web Client and Cloud Run Broker

Prior art: parts of this design (a broker outside the WebSocket data path, key-bound short-lived bootstrap tickets, and per-device key approval) draw on ideas from T3 Code.

## Goal and constraints

- Let the owner view and continue all Switchboard conversations from any browser, wherever the agent and code run (Macs, Windows laptops, and headless Linux VMs).
- Build on existing infrastructure only: Google Cloud Run, Firestore, Secret Manager, Google OAuth, and `tn07.dev`. Add no new third-party auth, database, or hosting vendors.
- Keep chat WebSockets off Cloud Run. Browsers connect directly to each machine's `WsHost`.
- Follow `docs/plans/2026-12-10-multi-device.md` (Step 4 outline and Decisions): project-anchored view, calm asleep state, revocable device scopes, and zero transcripts stored in the cloud.
- Non-goals for v1: embedded VS Code IDE in the browser, raw shell terminals enabled by default, multi-user accounts, and proxying chat traffic through Cloud Run.

## Architecture

The web client splits into two small pieces: a static web app and a stateless Cloud Run broker.

```text
Browser (static Vite SPA on *.tn07.dev)
  |-- HTTPS (OIDC sign-in, machine list, 60 s ticket) --> Cloud Run Broker --> Firestore
  |-- Direct WSS (?auth=frame, key-bound ticket) -------> Machine WsHost (Tailscale HTTPS / Funnel / proxy)
```

- **Static web app (`apps/web/`)**: Served from the existing `tn07.dev` Cloudflare Pages/Worker setup (or from the same Cloud Run container with immutable asset headers, zero new vendors). Holds zero secrets.
- **Cloud Run broker (`services/broker/`)**: Small stateless Node HTTP service in GCP project `teejayproject`, region `asia-south1`. Handles Google sign-in, machine registration and heartbeats, machine/route discovery, 60-second key-bound ticket minting, and optional Web Push fanout.
- **Direct browser-to-machine WebSockets**: Chat RPC, streaming tokens, approvals, and history windows travel straight from the browser to each machine's `WsHost` (`src/main/backend/ws-host.ts`). Cloud Run never sees or proxies a chat socket, avoiding its 3600 s max `--timeout`, cold-start drops, and per-minute socket billing.
- **Cloud Run operational rules**:
  - Deploy with `--configuration=personal`, `--labels app=switchboard`, and `--min-instances=0`. Tag Firestore and label Secret Manager and Artifact Registry resources with `app=switchboard` for BigQuery cost attribution.
  - Use `/health` for health checks, never `/healthz` (Google's front end answers paths ending in `z` with 404).
  - Mount all secrets via Secret Manager `--set-secrets` with `roles/secretmanager.secretAccessor` on a dedicated runtime service account. Never store plaintext secrets as env vars.
  - Never put tokens or tickets in URL query strings, because Cloud Run logs full request URLs.
  - Keep all broker state in Firestore so multiple instances work cleanly without `--max-instances=1`. Never write large files to `/tmp` (RAM-backed tmpfs).
  - If fronted by a Cloudflare Worker on `tn07.dev`, send a Worker-only secret header before trusting `CF-Connecting-IP` for rate limits, and never hold silent HTTP responses past 100 s.

## Browser-to-machine HTTPS reachability

Desktop and headless servers serve `DualWebSocketServer` (`src/main/backend/tls.ts`) with a self-signed EC certificate pinned by SHA-256. Native phones and Electron can pin a leaf certificate, but browsers cannot pin self-signed certs for `wss://` and reject mixed-content `ws://` from an HTTPS origin. Each machine reachable from the web therefore needs a browser-trusted HTTPS/WSS endpoint.

| Option | TLS terminates at | Browser needs client? | Works behind NAT? | Extra vendor/ops | Recommendation |
|---|---|---|---|---|---|
| **Tailscale HTTPS (`tailscale serve`)** | Machine's `tailscaled` (Let's Encrypt) | Yes (Tailscale on device) | Yes | None (already used) | **Default for private access** |
| **Tailscale Funnel (`tailscale funnel`)** | Machine's `tailscaled` (Let's Encrypt) | No (any public browser) | Yes | None (Tailscale opt-in) | **Opt-in for browsers without Tailscale** |
| **Cloudflare Tunnel (`cloudflared`)** | Cloudflare edge | No (any public browser) | Yes | Existing Cloudflare zone | **Alternative where Tailscale cannot run** |
| **User reverse proxy (Caddy / Nginx)** | User's host | No | Needs port forward / public IP | User-managed | **Supported custom URL** |

- **Recommended path**: Run a dedicated browser `WsHost` listener on `127.0.0.1` and expose it with `tailscale serve --bg https / http://127.0.0.1:<port>` (giving `https://<host>.<tailnet>.ts.net`). Traffic stays private inside the tailnet, and TLS ends on the user's own machine. This dedicated listener always requires `?auth=frame` and never uses the tokenless loopback trust granted to managed SSH forwards.
- **Public browser opt-in**: When the owner needs access from a browser without Tailscale, `tailscale funnel` exposes the same Let's Encrypt hostname without adding a TLS-terminating CDN edge. Funnel stays off by default and requires explicit per-machine opt-in.
- **Guided setup and fallback**: Desktop Settings > Web Access and the headless server CLI (`switchboard web-access`) detect `tailscale`, verify HTTPS cert readiness, and register the machine's HTTPS route with the broker. If a machine only has a self-signed cert, the web app shows a clear "Set up browser access" prompt instead of a silent TLS failure.

## Sign-in and machine enrollment

- **Google OIDC sign-in**: Standard Authorization Code + PKCE flow in `teejayproject`. Create a dedicated web OAuth client with redirect URI `https://<web-host>/auth/callback` and store its secret in Secret Manager as `SWITCHBOARD_WEB_OAUTH_CLIENT_SECRET`.
- **Consent screen rule**: All personal apps in `teejayproject` share one OAuth consent screen. Keep the existing brand name **`tn07`** and domain **`tn07.dev`** (`tn07.dev/privacy`). **Never rename the consent screen.**
- **Owner allowlist**: The broker enforces an allowlist of verified Google subject IDs (`sub`) configured via Secret Manager/env (owner-only at launch). Any other Google account is rejected before session creation.
- **Browser session cookie**: After OIDC callback, the broker sets an `HttpOnly; Secure; SameSite=Lax` signed session cookie (7-day idle expiry, revocable in Firestore). All mutating broker endpoints require a custom header (`X-SB-Requested-With: 1`) or CSRF token.
- **Machine enrollment**:
  - Desktop reuses its existing ECDSA P-256 keypair (`bridge.device` in `safeStorage`, `src/main/bridge/device-key.ts`) and `hub.installId`. Headless servers mint an ECDSA P-256 keypair stored mode `0600` in `~/.switchboard-server/device-key.json`.
  - To link a machine, the owner signs in on desktop (or runs `switchboard web-link` on a headless server), gets a 5-minute approval code bound to the machine's public key fingerprint, and confirms it in the signed-in web app or desktop Settings.
  - The machine registers its `installId`, public key, label, `alwaysOn`, and HTTPS route(s) with the broker by signing requests with its device key. It never sends credentials, paths, or transcripts. Store broker link metadata under a new `webBroker.*` settings prefix added to `ADMIN_ONLY_SETTING_FAMILIES` (`src/shared/device-auth.ts`).

## Browser device keys, tickets, and scopes

- **Per-browser keypair**: On first sign-in, the browser generates a non-extractable WebCrypto ECDSA P-256 keypair (`extractable: false`) and stores the `CryptoKey` handle in IndexedDB (when "Remember this browser" is checked) or in memory only (on shared/public browsers). Its JWK SHA-256 thumbprint (`browserKeyId`) and a per-browser `installId` populate `device_identity_v1` with `platform: 'web'`.
- **Short-lived key-bound tickets**:
  1. The signed-in browser calls `POST /api/tickets` on the broker with `{ machineId, browserPublicKeyJwk }`.
  2. The broker verifies the owner cookie and machine ownership, then signs a 60-second ticket (`sub`, `machineId`, `browserKeyId`, `jti`, `iat`, `exp`, `scopes: ['chat']`) using its ES256/Ed25519 signing key.
  3. The browser opens `wss://<machine-https-route>/?auth=frame`. `WsHost` checks the HTTP `Origin` header against its allowlist (`https://<web-host>` plus local dev origin) and rejects unknown origins during upgrade.
  4. `WsHost` sends a random `challenge` nonce. The browser sends an `auth` frame containing `{ ticket, browserPublicKeyJwk, challengeSig, device }` where `challengeSig` signs `(challenge || machineId || jti)` with its WebCrypto private key.
  5. `WsHost` verifies the broker signature against the broker's cached JWKS public key (pinned to the enrolled broker origin), checks `machineId`, `exp`, and single-use `jti`, verifies `challengeSig` against `browserPublicKeyJwk`, and creates a 1-hour non-renewable session in `deviceSessions` (`platform: 'web'`).
  6. Before the 1-hour session expires, the browser silently fetches a new 60-second broker ticket and re-authenticates in place without losing replay state. Signing out at the broker or unlinking the machine stops renewals within 1 hour, and revoking the browser on the machine drops its socket immediately.
- **Scopes (`src/shared/device-auth.ts`)**:
  - Add `WEB_SCOPES: readonly DeviceScope[] = ['chat']` (identical baseline to `PHONE_SCOPES`).
  - **Never `admin`**: A browser cannot call `mobile-pairing:*`, `source-control:*`, `agent-secret:*`, `bridge:*`, `storage:*`, `worktree-manager:remove`, or read/write `ADMIN_ONLY_SETTING_FAMILIES`.
  - **Never `terminal` or `hub` by default**: A browser cannot spawn PTYs or run `project-clone:*` unless the owner explicitly grants `terminal` on that machine later (not offered in v1).
  - **Opt-in `pr-write` and `move`**: Off at enrollment. Grantable per browser device from desktop Settings > Devices with the same live-socket `WsHost.setSessionScopes` propagation and 30-day inactivity drop (`PR_WRITE_INACTIVE_MS`).

## Web app scope and code reuse

The web app presents the same consolidated multi-machine surface as the phones, tailored for desktop and mobile browser viewports.

- **Views in v1**:
  - **Consolidated sidebar / home**: Project-anchored list across all connected machines (`src/shared/project-anchor.ts`), machine badges, quiet RTT health dots, calm "Asleep" / "Offline" indicators, and recent chats list.
  - **Chat view**: History windows (`history_window_v1`, `history_image_refs_v1`, `history_tool_previews_v1`), incremental streaming (`content-stream.ts`), markdown and compact diffs, collapsible tool previews, pending approval/question/plan cards (`pending_requests_v1`), snooze controls (`chat-snooze.ts`), hub children status (`hub_children_v1`), and composer with owning-machine account/model/effort pickers, slash commands, and image/file upload (`files:upload-attachment`).
  - **Reviews tab**: Read-only PR list and diffs across connected machines; inline replies and drafts enabled only when the machine grants `pr-write` to that browser.
  - **Sandboxed visuals**: Render `mermaid`, `chart`, and `html-live` blocks inside sandboxed iframes (`sandbox="allow-scripts"`, no `allow-same-origin`, CSP `connect-src 'none'`).
- **Direct reuse from `src/shared/`** (zero `electron` or `react` imports):
  - Transport and protocol: `ws-protocol.ts`, `ws-transport.ts` (already uses standard browser `WebSocket`, 15 s heartbeats, and `seq`/`epoch` replay; hook `visibilitychange` to call `probe()` on tab wake), `client-capabilities.ts`, `backoff.ts`, `connection-health.ts`, `device-auth.ts`, `device-identity.ts`.
  - Domain and rendering logic: `project-anchor.ts`, `content-stream.ts`, `history-image-refs.ts`, `history-tool-previews.ts`, `pending-requests.ts`, `turn-activity.ts`, `turn-delivery.ts`, `chat-snooze.ts`, `pull-request-phone.ts`, `pull-request-phone-writes.ts`, `compact-file-diff.ts`, `unified-diff.ts`, `result-copy.ts`, `hub.ts`.
- **Extract from `apps/mobile/src/lib/` into shared package (`packages/client-core/` or `src/shared/client/`)**:
  - Typed RPC client (`api.ts`), event row reducer (`event-rows.ts`), transcript merger (`transcript.ts`), history pager (`thread-history.ts`), home recents builder (`home-recents.ts`), approval action helpers (`approval-actions.ts`), turn submit/outbox model (`turn-submit.ts`, `outbox-model.ts`).
  - Keeping these pure modules in one place lets Expo iOS and the web app share protocol upgrades and bug fixes without drift.
- **UI stack**: Vite + React 19 + TypeScript + Tailwind 4 + shadcn/ui (Radix) in `apps/web/`, reusing Switchboard's theme variables (`--bg-primary`, `--text-muted`, `--color-primary-fill`, `--color-destructive-fill`) and Zustand store patterns.

## Offline and asleep machines

- **Machine state in broker**: Each enrolled machine reports `{ installId, label, alwaysOn, kind, routes, lastSeenAt }` on startup, route change, sleep/wake (`powerMonitor`), and a sparse 10-minute heartbeat while awake. No chat metadata or paths are sent.
- **Asleep laptops (`alwaysOn: false`)**: Shown with a muted moon icon and "Asleep" badge, never a red error banner. Skipped as default new-chat targets. Opening a cached chat shows a calm footer ("Asleep: wake [Machine] to reply") with sending disabled.
- **Offline servers (`alwaysOn: true`)**: Shown as "Offline" with a Retry button and last-seen time.
- **Browser read-only cache**:
  - When "Remember this browser" is checked, the web app caches project lists, chat lists, and up to 20 recently opened transcripts per machine in IndexedDB (capped at 50 MB, LRU-evicted, matching Step 1).
  - On shared/public browsers (checkbox unchecked), no transcripts or keys touch IndexedDB; everything stays in memory and vanishes on tab close.
  - Signing out, receiving close code `4001` (revoked), or clicking "Clear local data" wipes the IndexedDB cache immediately.
- **Web Push (optional in Phase 2)**: A remembered browser can subscribe via the browser Push API (VAPID keys in Secret Manager). When an online machine finishes a turn or waits on approval, it sends an opaque wake payload (`{ machineId, conversationId, kind }`, no prompt or transcript text) to the broker, which fans out to registered Web Push subscriptions.

## Security review

- **What the broker CAN see**: Owner's Google `sub` and email, enrolled machine IDs (`hub.installId`), user-chosen machine labels, machine ECDSA public keys, machine HTTPS route URLs, `alwaysOn` and `lastSeenAt`, registered browser key thumbprints and labels, and Web Push endpoints (if enabled).
- **What the broker CANNOT see**: Chat transcripts, prompts, assistant replies, tool outputs, file contents, git diffs, repo paths, chat titles, provider credentials, machine device sessions, or any WebSocket frame.
- **Compromised broker threat model**: A compromised broker signing key could mint a valid 60-second ticket for an attacker's browser key. Four controls contain this risk:
  1. **Per-machine browser key approval (`requireBrowserApproval: true` by default)**: A machine refuses any browser public key it has not seen until the owner approves its thumbprint on that machine (or via an already-approved device). A compromised broker cannot admit a new attacker key.
  2. **Private network boundary**: Under Tailscale HTTPS (the default), the machine's `WsHost` is unreachable from the public internet even with a forged ticket.
  3. **Short TTL and single-use `jti`**: Tickets expire in 60 s, bind to one `machineId` and one browser public key, and cannot be replayed.
  4. **Scope ceiling**: Broker tickets can only ask for `chat`; `admin`, `terminal`, and `hub` are rejected by `WsHost` regardless of ticket claims.
- **End-to-end encryption**:
  - **Tailscale HTTPS / Funnel**: Let's Encrypt TLS terminates inside `tailscaled` on the user's own machine. No third-party CDN edge decrypts traffic, so standard WSS is end-to-end between browser and machine.
  - **Cloudflare Tunnel**: Cloudflare's edge terminates TLS and can inspect frames. For sensitive codebases, prefer Tailscale HTTPS/Funnel. If Cloudflare Tunnel is used widely, add an optional application-layer E2E envelope (`ws_e2e_v1`: ephemeral ECDH P-256 + AES-256-GCM authenticated by the machine's pinned ECDSA key) in a follow-up step.
- **Browser-specific hardening**: Strict `Origin` allowlist on `WsHost` upgrade (prevents Cross-Site WebSocket Hijacking). The browser `WsHost` port never trusts loopback without framed ticket auth (even behind `tailscale serve`). Serve the static app with a strict CSP (`default-src 'self'`, `connect-src` limited to broker and enrolled `wss:` origins), non-extractable WebCrypto keys, no credentials in URLs, and sandboxed iframes for `html-live`.
- **High-risk change gate (`AGENTS.md`)**: Touches device keys, auth boundaries, and `safeStorage` (`bridge.device`). Before shipping, test on a packaged desktop build starting from existing `userData` (verifying existing `bridge.device`, provider secrets, and paired phones keep working) and get explicit owner approval.

## Cloud Run cost

- **Traffic shape**: Single owner, HTTP-only control plane (sign-in, machine list, 60 s tickets, 10-minute machine heartbeats while awake). Roughly 100 to 500 small HTTP requests per day.
- **`--min-instances=0` (recommended)**: Scales to zero when idle. Usage stays well inside Cloud Run's free tier (2M requests, 180k vCPU-s, 360k GiB-s per month) and Firestore's free tier (50k reads, 20k writes, 1 GiB/day). Expected monthly cost: **$0/month**. First load after idle pays one cold start (~300 to 800 ms on a small Node container).
- **`--min-instances=1` (optional)**: Keeps one 1 vCPU / 256 to 512 MiB instance warm in `asia-south1` for roughly **$8 to $15/month**. Not needed for a single owner.
- **Static web app**: **$0/month** on Cloudflare Pages/Worker static assets (`tn07.dev`) or served directly from the same Cloud Run container.

## Build plan

All work lands behind an off-by-default Labs flag (`labs.web_client`, capability `web_client_v1`) with a cross-surface parity manifest (`docs/feature-parity/web-client.json`).

1. **Extract shared client core (4 agent-hours)**: Move pure protocol/client modules (`api.ts`, `event-rows.ts`, `transcript.ts`, `thread-history.ts`, `home-recents.ts`, `approval-actions.ts`, `turn-submit.ts`) from `apps/mobile/src/lib/` into a shared workspace package; verify Expo tests stay green.
2. **Backend ticket auth and browser `WsHost` listener (4 agent-hours)**: Add `WEB_SCOPES`, `Origin` allowlist on upgrade, challenge-response verification of broker tickets + browser WebCrypto keys, per-machine browser key approval table, and `platform: 'web'` in Settings > Devices.
3. **Cloud Run broker service (5 agent-hours)**: Build stateless Node/Hono service in `services/broker/` with `/health`, Google OIDC (`tn07` brand), owner allowlist, Firestore machine/route registry, 60 s ticket minter, Dockerfile, Secret Manager refs, and `app=switchboard` labels.
4. **Machine enrollment and Tailscale HTTPS helper (3 agent-hours)**: Add Settings > Web Access on desktop and `switchboard web-link` / `web-access` on the headless server to enroll with `bridge.device` keys, configure `tailscale serve` (and optional `funnel`), and push route heartbeats.
5. **Static web client MVP (`apps/web/`) (6 agent-hours)**: Build Vite + React 19 + Tailwind 4 + shadcn/ui SPA with Google sign-in, WebCrypto key handling, multi-machine `WsTransport` fleet, project-anchored sidebar, live chat view, approvals, pickers, and Reviews tab.
6. **Offline cache, sleep polish, and sandboxed visuals (3 agent-hours)**: Add opt-in IndexedDB read-only cache (wipe on sign-out / `4001`), calm Asleep/Offline UI, and sandboxed `mermaid`/`chart`/`html-live` rendering.
7. **Security checks, parity manifest, and packaged-build verification (3 agent-hours)**: Add unit/integration tests for ticket replay, `Origin` rejection, scope gates, and `ADMIN_ONLY_SETTING_FAMILIES`; write `docs/feature-parity/web-client.json`; verify on a packaged desktop build over existing `userData`.

Total estimated build size: **28 agent-hours** across 7 steps (Web Push and optional `ws_e2e_v1` for Cloudflare Tunnel deferred to a 5 agent-hour follow-up).

## Open questions

1. **Hostname on `tn07.dev`**: Should the web app live at `sb.tn07.dev` or `switchboard.tn07.dev`, and should the broker share that origin under `/api/*` (simplifies cookies and CORS) or use a separate `broker.tn07.dev`?
2. **Static asset hosting**: Serve `apps/web/` from Cloudflare Pages/Worker static assets (0 ms cold start for UI shell) or directly from the same Cloud Run container (one deploy unit)?
3. **First-time browser approval**: Keep per-machine approval on by default for every new browser key (`requireBrowserApproval: true`), or allow any Google-signed-in browser to connect automatically over private Tailscale HTTPS?
4. **Reachability scope for v1**: Ship Tailscale HTTPS + opt-in Tailscale Funnel only in v1, or include guided Cloudflare Tunnel setup in v1 too (accepting edge TLS termination until `ws_e2e_v1` lands)?
5. **Web Push in v1**: Defer browser push notifications to Phase 2 (relying on existing Expo/Android phone pushes in v1), or include VAPID Web Push in v1?
