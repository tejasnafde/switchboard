# Switchboard Web Client Deployment Runbook

Runbook for deploying the Switchboard static web client (`apps/web/`) and Cloud Run broker (`services/broker/`) onto `web.switchboard.tn07.dev` (broker at `/api` on the same origin).

> **High-risk change notice (`AGENTS.md`)**: This feature touches device keys (`bridge.device` on desktop, `~/.switchboard-server/device-key.json` on headless servers), auth scopes (`WEB_SCOPES = ['chat']`), and a new network endpoint (`WebEndpoint` on `127.0.0.1:8769`). Before merging to `main` or shipping a release:
> 1. Test on a real packaged desktop build starting from existing `userData` (verify existing `bridge.device`, provider instance env secrets, and paired phones keep working).
> 2. Obtain explicit owner approval in the PR or chat before merging.

## Architecture summary (v1 decisions)

- **Hostname**: `https://web.switchboard.tn07.dev` with the broker served under `/api/*` on the same origin (deletes CORS, keeps `SameSite=Lax` cookies first-party).
- **The app is the desktop app**: `apps/web/` builds the desktop renderer (`src/renderer`) and preload (`src/preload/index.ts`) for the browser with `vite build --mode web`. `electron` is aliased to `apps/web/src/electron-shim.ts`, so the preload's local IPC lands in `apps/web/src/web-backend.ts` (machine list from the broker, connection status, preferences in browser storage; everything else is refused). Each linked machine is a remote machine the renderer dials with a broker ticket and the browser key (`setRemoteTransportFactory`). `hostCan()` (`src/renderer/services/host-capabilities.ts`) hides terminals, the IDE, the local machine, the app window and updates, and the settings pages about a computer. In front of it, `apps/web/src/WebGate.tsx` shows sign-in, then the machine list (`#/machines`); Open shows the app (`#/chats`). The machines still refuse what the `chat` scope does not allow.
- **Static SPA**: `apps/web/` deployed as the static-assets Worker `switchboard-web` (`switchboard-web.nafdetejas.workers.dev`) behind a path-routing Cloudflare Worker (`apps/web/edge/`).
- **Broker**: `services/broker/` deployed to Google Cloud Run in project `teejayproject`, region `asia-south1`, stateless with Firestore storage, `--min-instances=0`, labeled `app=switchboard`.
- **Machine reachability (v1)**: Tailscale HTTPS only (`tailscale serve --bg https / http://127.0.0.1:8769`). No Tailscale Funnel, no Cloudflare Tunnel, and no Web Push in v1.
- **First-time browser approval**: On by default (`requireBrowserApproval: true`). Every unseen WebCrypto browser key must be approved via the desktop approval card.

---

## Step 1: Google Cloud identity and project rules

The shell's active `gcloud` configuration is `work`, **not** personal. Every GCP command below MUST use the Homebrew SDK with `--configuration=personal` and `--project=teejayproject` (never `~/Downloads/google-cloud-sdk`, which hits macOS TCC):

```sh
GC=/opt/homebrew/share/google-cloud-sdk/bin/gcloud
```

Do not re-mint Application Default Credentials (`gcloud auth application-default login`) on this Mac. On Cloud Run, the runtime service account provides credentials automatically.

---

## Step 2: Google OAuth web client (shared `tn07` consent screen)

All personal apps in `teejayproject` share ONE OAuth consent screen:

- **Brand / app name**: `tn07` (**NEVER rename the consent screen**)
- **Domain / privacy policy**: `tn07.dev` / `https://tn07.dev/privacy`
- **Requested scopes**: `openid email profile` only (no new sensitive scopes; no privacy policy scope change needed).

In GCP Console (signed in as `tejas@glycocare.in`, project `teejayproject` > APIs & Services > Credentials):

1. Create (or reuse) a **Web application** OAuth 2.0 Client ID for Switchboard Web (do not reuse the Desktop-type `switchboard-oauth-client` secret, which is for mobile IAP tunnels).
2. Add **Authorized JavaScript origin**:
   - `https://web.switchboard.tn07.dev`
3. Add **Authorized redirect URI**:
   - `https://web.switchboard.tn07.dev/api/auth/callback`
4. Record the client ID and client secret for Step 3 (never commit or print them in shell logs).

---

## Step 3: Runtime service account, Firestore, and Secret Manager

Create a dedicated runtime service account (`switchboard-broker`, 6+ chars), grant Firestore access, and store all broker secrets in a single JSON Secret Manager secret labeled `app=switchboard` (never plaintext Cloud Run env vars):

```sh
# 1. Create dedicated runtime service account
$GC --configuration=personal iam service-accounts create switchboard-broker \
  --project=teejayproject \
  --display-name="Switchboard Web Broker"

SA="switchboard-broker@teejayproject.iam.gserviceaccount.com"

# 2. Grant Firestore access for stateless session and machine state
$GC --configuration=personal projects add-iam-policy-binding teejayproject \
  --member="serviceAccount:${SA}" \
  --role="roles/datastore.user"

# 3. Create Secret Manager secret with cost-attribution label app=switchboard
$GC --configuration=personal secrets create switchboard-broker-config \
  --project=teejayproject \
  --replication-policy=automatic \
  --labels=app=switchboard

# 4. Grant runtime SA read access to the secret
$GC --configuration=personal secrets add-iam-policy-binding switchboard-broker-config \
  --project=teejayproject \
  --member="serviceAccount:${SA}" \
  --role="roles/secretmanager.secretAccessor"
```

Generate the broker's ES256 signing key, session HMAC secret, and Cloudflare Worker edge secret locally (never echo secrets to terminal output; avoid zsh `2>&1 >/dev/null | head` MULTIOS trap):

- `OAUTH_CLIENT_ID`: Web OAuth client ID from Step 2
- `OAUTH_CLIENT_SECRET`: Web OAuth client secret from Step 2
- `OWNER_SUBS`: Owner's verified Google OIDC `sub` ID (comma-separated string or JSON array; all other Google accounts are rejected with 403 before session creation)
- `SESSION_SECRET`: 32 random bytes (hex/base64url)
- `SIGNING_KEY_PEM`: PKCS#8 PEM ECDSA P-256 private key (`openssl ecparam -name prime256v1 -genkey -noout | openssl pkcs8 -topk8 -nocrypt`)
- `SIGNING_KEY_ID`: e.g. `sb-broker-2026-12`
- `EDGE_SECRET`: 48-char random shared secret sent by the Cloudflare edge Worker in `X-SB-Edge` before trusting `CF-Connecting-IP`

Upload the JSON payload as a secret version from a temporary 0600 file and shred/remove the file immediately:

```sh
$GC --configuration=personal secrets versions add switchboard-broker-config \
  --project=teejayproject \
  --data-file=/tmp/sb-broker-config.json
rm -f /tmp/sb-broker-config.json
```

Also add `switchboard-broker-config` to `NOTES` in `~/Desktop/projects/tn07-site/secrets.sh` and run `./secrets.sh docs`.

---

## Step 4: Deploy Cloud Run broker (`services/broker/`)

Run the provided script (it deploys with `--configuration=personal`, `--project=teejayproject`, `--region=asia-south1`, `--labels=app=switchboard`, `--min-instances=0`, and `--set-secrets`):

```sh
./services/broker/deploy.sh
```

Verify the deployed service using `/health` (NEVER `/healthz`, which Cloud Run's front end answers with 404):

```sh
BROKER_URL=$($GC --configuration=personal run services describe switchboard-broker \
  --project=teejayproject --region=asia-south1 --format='value(status.url)')
curl -sf "${BROKER_URL}/health"
curl -sf "${BROKER_URL}/api/jwks.json"
```

---

## Step 5: Deploy static web app (`apps/web/`)

Wrangler 4 makes a Worker with static assets, not a Pages project, so the app is the assets-only Worker `switchboard-web` at `https://switchboard-web.nafdetejas.workers.dev` (deployed 2026-12-12). `PAGES_ORIGIN` in `apps/web/edge/wrangler.jsonc` points at it.

Try it locally first: `npm run dev:web` serves the app on port 5174 and proxies `/api` to a broker on 127.0.0.1:8080. The CSP in `apps/web/public/_headers` allows only `script-src 'self'`, so keep scripts in files (`public/theme.js` paints the theme before the bundle loads).

```sh
npm run build:web
D=$(mktemp -d); cat > $D/wrangler.jsonc <<EOF
{ "name": "switchboard-web", "compatibility_date": "2026-10-01",
  "assets": { "directory": "$PWD/apps/web/dist", "not_found_handling": "single-page-application" } }
EOF
npx wrangler deploy -c $D/wrangler.jsonc; rm -rf $D
```

---

## Step 6: Wire `web.switchboard.tn07.dev` path-routing Worker and DNS

Cloud Run cannot sit behind a plain proxied CNAME (Host header mismatch), and `switchboard.tn07.dev` stays the promo site, served by the `switchboard-apk` Worker (with its `/apk` redirect). The web client has its own host, `web.switchboard.tn07.dev` (owner decision, 2026-12-12).

`apps/web/edge/worker.js` routes `/api/*`, `/health`, and `/.well-known/jwks.json` to Cloud Run (injecting `X-SB-Edge` and rewriting `Location` headers) and serving all other paths from Cloudflare Pages:

```sh
cd apps/web/edge
npx wrangler secret put BROKER_ORIGIN           # paste $BROKER_URL from Step 4
npx wrangler secret put SWITCHBOARD_EDGE_SECRET # paste EDGE_SECRET from Step 3
```

Before deploying `switchboard-web-edge` with `custom_domain = true` on `web.switchboard.tn07.dev`:

1. `web.switchboard.tn07.dev` is a new hostname, so there is no route conflict. Do not attach the edge Worker to `switchboard.tn07.dev`: that is the promo site.
2. Deploy the unified path-routing Worker:
   ```sh
   cd apps/web/edge
   npx wrangler deploy
   ```
   Cloudflare automatically creates/maintains the proxied `AAAA 100::` record and per-hostname TLS cert (allow up to ~15 minutes for initial cert issuance).
3. Update the `SERVES` entry for `web.switchboard.tn07.dev` in `~/Desktop/projects/tn07-site/dns.sh` and regenerate the live DNS table in `INFRA.md`:
   ```sh
   cd ~/Desktop/projects/tn07-site
   ./dns.sh docs
   ```
4. Verify all three paths end-to-end:
   - `curl -sf https://web.switchboard.tn07.dev/health` -> `{"ok":true,"service":"switchboard-broker"}`
   - `curl -sI https://switchboard.tn07.dev/` -> the promo site, unchanged
   - Open `https://web.switchboard.tn07.dev` in a browser -> Google sign-in page (`tn07` consent screen).

---

## Step 7: Connect machines (Tailscale HTTPS only in v1)

### Desktop (macOS / Windows / Linux)

1. Open **Settings > Labs** and turn on **Web client access** (`labs.web_client`).
2. In **Settings > Devices > Web access**:
   - Turn on **Accept browser connections** (listens on `127.0.0.1:8769` only).
   - Keep **Ask before a new browser connects** on.
   - Next to **Tailscale address**, click **Set up** (runs `tailscale serve --bg https / http://127.0.0.1:8769`).
   - Click **Link machine** to get a 5-minute approval code.
3. Open `https://web.switchboard.tn07.dev`, sign in with Google, type the code under **Link a machine** (`XXXX-XXXX`), and click **Link**.
4. On first connection, verify the browser key fingerprint shown on the desktop approval card and click **Approve browser**.
5. Manage or revoke approved browsers (or grant optional `pr-write`) under **Settings > Devices**.

### Headless Linux server

1. Run the server with `SB_WEB_CLIENT=1` and `webBroker.enabled=true` (and `tailscale serve --bg https / http://127.0.0.1:8769`).
2. Enroll via `web-access:enroll-start` (stores ECDSA P-256 device key mode `0600` in `~/.switchboard-server/device-key.json`) and confirm the 5-minute code in the signed-in web app.
