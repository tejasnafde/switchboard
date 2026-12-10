/**
 * Remote shell for installing and updating the headless server from its
 * checksummed archive (see src/shared/server-archive.ts). Two scripts, each one
 * ssh call so the connect UI shows a step for each:
 *
 *  1. Stage: download (or take the uploaded file), check sha256, unpack into
 *     `releases/<version>`, and load the native modules with the bundled Node.
 *     Nothing running is touched, so any failure here leaves the old server
 *     exactly as it was.
 *  2. Activate: stop the running server, snapshot the SQLite database
 *     (`switchboard.db`, `-wal`, `-shm`), point `current` at the new release,
 *     start it once as a health gate (it must answer `server:version` with the
 *     new version), and on any failure put the previous release, the database
 *     and the version marker back and exit 3.
 *
 * Layout under `$HOME/.switchboard-server`:
 *   releases/<version>/     unpacked archives (current + previous kept)
 *   current -> releases/<v> the release that runs
 *   index.cjs -> current/index.cjs
 *     a symlink, so the backend command line still contains `$D/index.cjs`
 *     and the bootstrap's identity guard matches old and new servers alike.
 *   version                 the version of `current` (the probe reads it)
 *   backups/<old>-<time>/   database snapshots, newest 3 kept
 *
 * The first update from an npm-installed server (a regular `index.cjs` and
 * `node_modules` in the server dir) moves those into `releases/legacy-<old>`,
 * so a rollback runs the old install again from there.
 *
 * Both scripts take one lock (`update.lock`, created with an atomic mkdir), so
 * two desktops connecting at once never interleave an update.
 */
import { REMOTE_SERVER_DIR } from './provision-commands'
import { buildStaleProcessKill, BACKEND_CMDLINE_MATCH } from './remote-bootstrap'
import { claudeSymlinkScript, codexEnsureScript } from './provision-setup'

/** Exit code of the activate script after a failed start was rolled back. */
export const ROLLED_BACK_EXIT = 3
/** Exit code of the activate script when a newer server is already installed (never downgraded). */
export const NEWER_INSTALLED_EXIT = 4
/** Exit code of the stage script when the remote could not download the archive itself. */
export const STAGE_DOWNLOAD_FAILED_EXIT = 10
/** Exit code of the stage script when the downloaded file does not match its checksum. */
export const STAGE_CHECKSUM_EXIT = 11

/** Where the headless server keeps its database (userDataDir() with no SWITCHBOARD_DATA_DIR). */
export const REMOTE_DB_PATH = '$HOME/.switchboard/data/switchboard.db'

/** An unpacked release needs about 700 MB, and the archive sits next to it while unpacking. */
const MIN_FREE_KB = 1_200_000
/** A lock older than this was left by a killed update. */
const STALE_LOCK_MINUTES = 30
const KEEP_BACKUPS = 3

/** Versions and names reach the shell: refuse anything that could break out of a quote. */
const SAFE = /^[A-Za-z0-9._+-]+$/
const SHA = /^[0-9a-f]{64}$/

function assertSafe(label: string, value: string): void {
  if (!SAFE.test(value)) throw new Error(`refusing unsafe ${label} "${value}"`)
}

/**
 * Releases are made read-only once staged: a desktop from before the archive
 * install writes its bundle with `cat > $D/index.cjs`, which now resolves into
 * a release and must fail rather than replace a checked file. Removing one
 * therefore makes it writable first.
 */
const RMREL_FN = 'rmrel() { chmod -R u+w "$1" 2>/dev/null; rm -rf "$1"; }'

function lockFragment(): string {
  return [
    'L="$D/update.lock"',
    'if ! mkdir "$L" 2>/dev/null; then',
    `  if [ -n "$(find "$L" -maxdepth 0 -mmin +${STALE_LOCK_MINUTES} 2>/dev/null)" ]; then rm -rf "$L"; fi`,
    '  mkdir "$L" 2>/dev/null || { echo "another server update is running on this machine, try again in a minute" >&2; exit 30; }',
    'fi',
    `trap 'rm -rf "$L"' EXIT`,
  ].join('\n')
}

export interface StageScriptOpts {
  version: string
  archiveName: string
  sha256: string
  /** The remote downloads from here; null means the desktop uploaded the file to `staging/`. */
  url: string | null
}

/** Remote path an uploaded archive must be written to before the stage script runs. */
export function stagedArchivePath(archiveName: string): string {
  assertSafe('archive name', archiveName)
  return `${REMOTE_SERVER_DIR}/staging/${archiveName}`
}

/** Single-quote-safe command for asUserUpload: write stdin to the staging path. */
export function stageUploadCommand(archiveName: string): string {
  return `mkdir -p "${REMOTE_SERVER_DIR}/staging" && cat > "${stagedArchivePath(archiveName)}"`
}

export function serverStageScript(opts: StageScriptOpts): string {
  assertSafe('version', opts.version)
  assertSafe('archive name', opts.archiveName)
  if (!SHA.test(opts.sha256)) throw new Error('refusing a malformed sha256')
  if (opts.url !== null && !/^https:\/\/[A-Za-z0-9._~:/?#@!$&()*+,;=%-]+$/.test(opts.url)) {
    throw new Error('refusing a non-https archive url')
  }
  const url = opts.url ?? ''
  return [
    'set -u',
    `D="${REMOTE_SERVER_DIR}"`,
    `V='${opts.version}'`,
    `A='${opts.archiveName}'`,
    `SUM='${opts.sha256}'`,
    `URL='${url}'`,
    'R="$D/releases/$V"',
    RMREL_FN,
    'mkdir -p "$D/releases" "$D/staging" || { echo "could not create $D/releases" >&2; exit 20; }',
    // Already unpacked and checked by an earlier connect: nothing to do.
    'if [ -f "$R/.sb-verified" ] && [ "$(cat "$R/.sb-verified")" = "$SUM" ] && [ "$(cat "$R/version" 2>/dev/null)" = "$V" ] && [ ! -w "$R/index.cjs" ]; then echo "server $V already staged"; exit 0; fi',
    lockFragment(),
    'command -v sha256sum >/dev/null 2>&1 || { echo "sha256sum is missing on the remote (install coreutils)" >&2; exit 21; }',
    'FREE="$(df -Pk "$D" 2>/dev/null | awk \'NR==2{print $4}\')"',
    `if [ -n "$FREE" ] && [ "$FREE" -lt ${MIN_FREE_KB} ]; then echo "not enough disk space in $D: the server update needs about ${Math.round(MIN_FREE_KB / 1000)} MB free" >&2; exit 22; fi`,
    'F="$D/staging/$A"',
    'if [ -n "$URL" ]; then',
    '  rm -f "$F.part"',
    '  if command -v curl >/dev/null 2>&1; then curl -fsSL --retry 2 --connect-timeout 20 -o "$F.part" "$URL"; else wget -q -O "$F.part" "$URL"; fi \\',
    `    || { rm -f "$F.part"; echo "the remote could not download $URL" >&2; exit ${STAGE_DOWNLOAD_FAILED_EXIT}; }`,
    '  mv -f "$F.part" "$F"',
    'fi',
    `[ -s "$F" ] || { echo "no server archive at $F" >&2; exit ${STAGE_DOWNLOAD_FAILED_EXIT}; }`,
    `[ "$(sha256sum "$F" | cut -d ' ' -f 1)" = "$SUM" ] || { rm -f "$F"; echo "checksum mismatch for $A" >&2; exit ${STAGE_CHECKSUM_EXIT}; }`,
    'T="$R.partial.$$"',
    'rm -rf "$T" && mkdir -p "$T" || exit 20',
    'tar -xzf "$F" -C "$T" --strip-components=1 || { rm -rf "$T"; echo "could not unpack $A" >&2; exit 12; }',
    '[ "$(cat "$T/version" 2>/dev/null)" = "$V" ] || { rm -rf "$T"; echo "$A does not hold server $V" >&2; exit 12; }',
    // Load both native modules with the bundled Node before anything is
    // stopped: an old glibc or a wrong CPU fails here, with the old server
    // still running.
    `(cd "$T" && ./node/bin/node -e "require('better-sqlite3')(':memory:').prepare('select 1').get(); require('node-pty')") > "$T/.smoke.log" 2>&1 \\`,
    '  || { { grep -m 1 "Error" "$T/.smoke.log" || tail -n 3 "$T/.smoke.log"; } >&2; rm -rf "$T"; echo "server $V does not run on this machine (see the line above)" >&2; exit 13; }',
    'printf %s "$SUM" > "$T/.sb-verified"',
    'chmod -R a-w "$T" || { rmrel "$T"; echo "could not seal the release" >&2; exit 20; }',
    'rmrel "$R"; mv "$T" "$R" || { rmrel "$T"; echo "could not move the release into place" >&2; exit 20; }',
    'rm -f "$F"',
    'echo "server $V staged"',
  ].join('\n')
}

export interface ActivateScriptOpts {
  version: string
  /** The loopback port the backend binds (the tunnel's remote port). */
  port: number
  /** How long the new server gets to answer before the update rolls back. */
  healthSeconds?: number
}

/**
 * Best-effort relink of the managed CLIs from whatever `current` is now. Runs
 * after the swap and after a rollback: the legacy move and the release switch
 * both change where `~/.local/bin/claude` and `codex` must point.
 */
function relinkTools(): string {
  return (
    `( ${claudeSymlinkScript()}\n) >/dev/null 2>&1 || echo "could not relink the claude CLI" >&2\n` +
    `( ${codexEnsureScript()}\n) >/dev/null 2>&1 || echo "could not relink the codex CLI" >&2`
  )
}

/**
 * The health check asks the new server for its version over the same
 * WebSocket frame the desktop's waitForHealth sends. Node 22's global
 * WebSocket, so nothing outside the archive is needed. A process that merely
 * holds the port (an unrelated listener) cannot pass it.
 */
function versionCheck(port: number): string {
  const js =
    `const w=new WebSocket('ws://127.0.0.1:${port}/?token='+encodeURIComponent(process.env.HT));` +
    `const t=setTimeout(()=>process.exit(1),3000);` +
    `w.onopen=()=>w.send(JSON.stringify({k:'req',id:1,ch:'server:version',args:[]}));` +
    `w.onmessage=(e)=>{let f;try{f=JSON.parse(String(e.data))}catch(x){process.exit(1)}` +
    `process.exit(f&&f.k==='res'&&f.id===1&&f.ok&&f.result===process.env.V?0:1)};` +
    `w.onerror=()=>process.exit(1);`
  return `HT="$HT" V="$V" "$D/current/node/bin/node" -e "${js}" >/dev/null 2>&1`
}

export function serverActivateScript(opts: ActivateScriptOpts): string {
  assertSafe('version', opts.version)
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) throw new Error('invalid port')
  const health = opts.healthSeconds ?? 30
  return [
    'set -u',
    `D="${REMOTE_SERVER_DIR}"`,
    `V='${opts.version}'`,
    'R="$D/releases/$V"',
    `DB="${REMOTE_DB_PATH}"`,
    'HL="$D/update-health.log"',
    RMREL_FN,
    '[ -f "$R/.sb-verified" ] || { echo "server $V is not staged" >&2; exit 40; }',
    lockFragment(),
    'OLD="$(cat "$D/version" 2>/dev/null | tr -cd \'A-Za-z0-9._+-\')"',
    // Re-read under the lock: another desktop may have finished an update
    // while this one staged. Same version: done. Newer: never downgrade.
    'if [ "$OLD" = "$V" ] && [ "$(readlink "$D/current" 2>/dev/null)" = "releases/$V" ]; then echo "server $V already active"; exit 0; fi',
    `if [ -n "$OLD" ] && [ "$OLD" != "$V" ] && [ "$(printf '%s\\n%s\\n' "$V" "$OLD" | sort -V | tail -n 1)" = "$OLD" ]; then echo "server $OLD is newer than $V, not downgrading" >&2; exit ${NEWER_INSTALLED_EXIT}; fi`,
    // Every backend of this server dir: the recorded pid, and any other
    // process running $D/index.cjs (a desktop's bootstrap that raced this
    // update). Identity-guarded, TERM then KILL. No /proc (tests on macOS):
    // only the guarded pidfile path, which then matches nothing.
    'stop_backends() {',
    '  P="$(cat "$D/server.pid" 2>/dev/null)"',
    `  ${buildStaleProcessKill({ pidVar: 'P', cmdlineMatch: BACKEND_CMDLINE_MATCH, graceSeconds: 10 })}`,
    '  for c in /proc/[0-9]*/cmdline; do',
    '    [ -r "$c" ] || continue',
    '    Q="${c#/proc/}"; Q="${Q%/cmdline}"',
    '    [ "$Q" = "$$" ] && continue',
    `    ${buildStaleProcessKill({ pidVar: 'Q', cmdlineMatch: BACKEND_CMDLINE_MATCH, graceSeconds: 10 })}`,
    '  done',
    '}',
    // 1. Stop the running backend.
    'stop_backends',
    // 2. Snapshot the database while nothing writes to it. First, so a
    //    failure here leaves the old install exactly as it was.
    'B=; DBWAS=',
    'if [ -f "$DB" ]; then',
    '  DBWAS=1',
    '  B="$D/backups/${OLD:-none}-$(date +%Y%m%d%H%M%S)"',
    '  mkdir -p "$B" || { echo "could not create $B" >&2; exit 42; }',
    '  SNAP=1',
    '  for s in "" -wal -shm; do if [ -f "$DB$s" ]; then cp -p "$DB$s" "$B/switchboard.db$s" || SNAP=; fi; done',
    '  [ -n "$SNAP" ] || { rm -rf "$B"; echo "could not back up the database, the update did not start" >&2; exit 42; }',
    `  ls -1t "$D/backups" 2>/dev/null | tail -n +${KEEP_BACKUPS + 1} | while read -r n; do rm -rf "$D/backups/$n"; done`,
    'fi',
    // 3. An npm-installed server becomes a release of its own, so a rollback
    //    can run it again. A failed move puts back what already moved.
    'if [ -f "$D/index.cjs" ] && [ ! -L "$D/index.cjs" ]; then',
    '  LG="legacy-${OLD:-unknown}"',
    '  rmrel "$D/releases/$LG"; mkdir -p "$D/releases/$LG" || { echo "could not prepare $D/releases/$LG" >&2; exit 41; }',
    '  MOVED=',
    '  for f in index.cjs package.json package-lock.json node_modules; do',
    '    [ -e "$D/$f" ] || continue',
    '    if mv "$D/$f" "$D/releases/$LG/"; then MOVED="$MOVED $f"; else',
    '      for m in $MOVED; do mv "$D/releases/$LG/$m" "$D/"; done',
    '      echo "could not move $f aside, the update did not start" >&2; exit 41',
    '    fi',
    '  done',
    '  printf %s "$OLD" > "$D/releases/$LG/version"',
    '  ln -sfn "releases/$LG" "$D/current"',
    '  ln -sfn current/index.cjs "$D/index.cjs"',
    'fi',
    'PREV="$(readlink "$D/current" 2>/dev/null)"',
    'HP=',
    'stop_health() {',
    '  [ -n "$HP" ] || return 0',
    '  kill -TERM "$HP" 2>/dev/null',
    '  n=0; while [ $n -lt 10 ] && kill -0 "$HP" 2>/dev/null; do sleep 1; n=$((n+1)); done',
    '  kill -KILL "$HP" 2>/dev/null; wait "$HP" 2>/dev/null; HP=',
    '}',
    'rollback() {',
    '  stop_health',
    // A backend another desktop started meanwhile must not hold the
    // database while it is restored underneath it.
    '  stop_backends',
    '  echo "server $V failed its start check: $1" >&2',
    '  [ -f "$HL" ] && tail -n 20 "$HL" >&2',
    '  if [ -n "$PREV" ]; then ln -sfn "$PREV" "$D/current"; else rm -f "$D/current" "$D/index.cjs"; fi',
    '  if [ -n "$B" ]; then',
    '    for s in "" -wal -shm; do if [ -f "$B/switchboard.db$s" ]; then cp -p "$B/switchboard.db$s" "$DB$s"; else rm -f "$DB$s"; fi; done',
    '  elif [ -z "$DBWAS" ]; then rm -f "$DB" "$DB-wal" "$DB-shm"; fi',
    '  if [ -n "$OLD" ]; then printf %s "$OLD" > "$D/version"; else rm -f "$D/version"; fi',
    `  ${relinkTools().replace(/\n/g, '\n  ')}`,
    // Start the previous server again so phones and other desktops keep
    // working. Without server.version, the next bootstrap replaces it with a
    // fully configured one (bridge, managed PATH) instead of reusing it.
    '  if [ -n "$PREV" ] && [ -s "$D/token" ]; then',
    '    rm -f "$D/server.version"',
    '    NODE="$D/current/node/bin/node"; [ -x "$NODE" ] || NODE=node',
    '    S=; command -v setsid >/dev/null 2>&1 && S=setsid',
    `    PATH="$HOME/.local/bin:$PATH:$D/current/node/bin" SWITCHBOARD_REMOTE=1 PORT=${opts.port} SWITCHBOARD_TOKEN="$(cat "$D/token")" $S nohup "$NODE" "$D/index.cjs" > "$D/server.log" 2>&1 < /dev/null &`,
    '  fi',
    '  echo "rolled back to ${OLD:-no server}" >&2',
    `  exit ${ROLLED_BACK_EXIT}`,
    '}',
    // 4. Switch. `ln -sfn` replaces the link itself, never writes inside the
    //    directory it points to; nothing runs from it while the lock is held.
    'ln -sfn "releases/$V" "$D/current" || rollback "could not switch current"',
    'ln -sfn current/index.cjs "$D/index.cjs" || rollback "could not link index.cjs"',
    relinkTools(),
    // 5. Health gate on the real port and the real database (migrations run here).
    'HT="$( (cat /proc/sys/kernel/random/uuid 2>/dev/null || od -An -tx1 -N16 /dev/urandom) | tr -dc \'a-f0-9\')"',
    `SWITCHBOARD_REMOTE=1 PORT=${opts.port} SWITCHBOARD_TOKEN="$HT" nohup "$D/current/node/bin/node" "$D/index.cjs" > "$HL" 2>&1 < /dev/null &`,
    'HP=$!',
    'OK=; n=0',
    `while [ $n -lt ${health} ]; do`,
    '  kill -0 "$HP" 2>/dev/null || break',
    `  if ${versionCheck(opts.port)}; then OK=1; break; fi`,
    '  sleep 1; n=$((n+1))',
    'done',
    `[ -n "$OK" ] || rollback "no answer within ${health}s"`,
    'stop_health',
    'printf %s "$V" > "$D/version" || rollback "could not write the version marker"',
    // 6. Keep the new release and the one before it.
    'for r in "$D"/releases/*; do',
    '  [ -e "$r" ] || continue',
    '  b="$(basename "$r")"',
    '  [ "releases/$b" = "releases/$V" ] || [ "releases/$b" = "$PREV" ] || rmrel "$r"',
    'done',
    'echo "server $V is running the new release"',
  ].join('\n')
}
