/** Remote setup scripts: the managed CLIs, code-server and the workbench bridge. */
export { REMOTE_SERVER_DIR } from './provision-commands'
import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { REMOTE_SERVER_DIR } from './provision-commands'
import { JUPYTER_EXTENSION_IDS, BRIDGE_EXTENSION_DIRNAME } from '../ide/code-server-manager'

/**
 * Pinned `@openai/codex`, resolved from the npm registry's `latest` dist-tag at
 * the time of the bump and then FROZEN here. Deliberately not a range and
 * deliberately not re-resolved per connect: `npm install @openai/codex@latest`
 * on every session makes the remote's toolchain depend on when you happened to
 * reconnect, so two machines provisioned a day apart disagree and a bad
 * upstream release lands on every remote at once with no way to hold it back.
 * The pin is the reproducibility boundary: the server archive installs exactly
 * this version (`CODEX_VERSION` in scripts/build-server-archive.mjs, kept equal
 * by a test) and `managedToolsMarker` keys off it.
 *
 * Registry `latest` on 2026-09-04 was 0.153.2 (previous pin: 0.144.1). The
 * Claude side is NOT pinned here - it rides the app's own
 * `@anthropic-ai/claude-agent-sdk` dependency, because the bundle is compiled
 * against that exact SDK and the CLI we link is the one that SDK ships.
 */
export const REMOTE_CODEX_VERSION = '0.153.2'

/** Idempotent remote code-server install: tarball once, trust-off settings,
 *  notebook extensions guarded SEPARATELY so a failed extension install is
 *  retried on the next connect instead of being masked by the existing
 *  binary. The tunnel bootstrap starts it; this only installs. */
export function codeServerEnsureScript(codeServerVersion: string): string {
  const dir = `${REMOTE_SERVER_DIR}/code-server`
  const installBinary = [
    'case "$(uname -m)" in x86_64) A=amd64 ;; aarch64|arm64) A=arm64 ;; *) echo "unsupported arch $(uname -m)" >&2; exit 1 ;; esac',
    `curl -fsSL -o "$D/cs.tar.gz" "https://github.com/coder/code-server/releases/download/v${codeServerVersion}/code-server-${codeServerVersion}-linux-$A.tar.gz"`,
    `mkdir -p "${dir}" "$D/ide-data/User" "$D/ide-extensions"`,
    `tar -xzf "$D/cs.tar.gz" -C "${dir}" --strip-components=1`,
    `rm -f "$D/cs.tar.gz"`,
    // Trust prompt off (Restricted Mode blocks extensions), no welcome tab.
    `printf '%s' '{"security.workspace.trust.enabled": false, "workbench.startupEditor": "none", "telemetry.telemetryLevel": "off", "files.autoSave": "afterDelay"}' > "$D/ide-data/User/settings.json"`,
  ].join(' && ')
  const installExtensions =
    `ls "$D/ide-extensions" 2>/dev/null | grep -q "^${JUPYTER_EXTENSION_IDS[0]}-" || ` +
    `"${dir}/bin/code-server" --extensions-dir "$D/ide-extensions" --user-data-dir "$D/ide-data" ` +
    JUPYTER_EXTENSION_IDS.map((id) => `--install-extension ${id}`).join(' ')
  return [
    `D=${REMOTE_SERVER_DIR}`,
    `if [ -x "${dir}/bin/code-server" ]; then :; else ${installBinary}; fi`,
    installExtensions,
    // Clear the manifest LAST, on every connect: --install-extension above
    // rewrites extensions.json, and a manifest that omits sb-bridge marks it
    // removed - so the extension would sit on disk and never activate. Cheap
    // (no payload), and code-server rebuilds it from a folder scan on boot.
    `rm -f "$D/ide-extensions/extensions.json" "$D/ide-extensions/.obsolete"`,
  ].join(' && ')
}

/** One bundled sb-bridge file, base64'd so it survives ssh + sudo + bash. */
export interface BridgeFile {
  /** Path relative to resources/sb-bridge, POSIX separators (e.g. `themes/x.json`). */
  relPath: string
  base64: string
}

/**
 * Install the sb-bridge extension onto the remote's --extensions-dir. This is
 * the remote counterpart of seedBridgeExtension() (which cpSync's it locally):
 * without it the VM's code-server has no bridge extension at all, so nothing
 * inside the remote workbench can reach Switchboard.
 *
 * Only reached when the probe says the remote's marker differs (see
 * provisioner.ts): the payload is ~20KB and an upload to an IAP-tunneled host
 * costs ~2 minutes regardless of size, so this must not ride every connect.
 *
 * The marker is a hash of the PAYLOAD, not the app version: `seedBridgeExtension`
 * re-copies unconditionally on every local boot, so editing
 * resources/sb-bridge and reconnecting must re-seed the remote too. Keying on
 * appVersion would leave the VM on a stale extension, with no signal, until the
 * next release - the same silent no-bridge failure this whole path exists to fix.
 */
export function bridgeMarker(files: BridgeFile[]): string {
  return createHash('sha256')
    .update(files.map((f) => `${f.relPath}:${f.base64}`).join('\n'))
    .digest('hex')
    .slice(0, 16)
}

export function bridgeSeedScript(files: BridgeFile[]): string {
  if (files.length === 0) throw new Error('bridgeSeedScript: no extension files to seed')
  const extDir = `$D/ide-extensions/${BRIDGE_EXTENSION_DIRNAME}`
  const marker = bridgeMarker(files)
  // Every distinct parent dir, so nested payloads (themes/) land in place.
  const dirs = [...new Set(files.map((f) => posix.join(extDir, posix.dirname(f.relPath))))]
  return [
    `D=${REMOTE_SERVER_DIR}`,
    // Backstop for the probe-side gate in provisioner.ts: re-running this after
    // an interrupted seed must be a no-op once the payload is complete.
    `if [ "$(cat "${extDir}/.sb-marker" 2>/dev/null)" = "${marker}" ]; then exit 0; fi`,
    // Replace wholesale so a file dropped from a later build cannot linger.
    `rm -rf "${extDir}"`,
    `mkdir -p ${dirs.map((d) => `"${d}"`).join(' ')}`,
    ...files.map((f) => `printf %s '${f.base64}' | base64 -d > "${extDir}/${f.relPath}"`),
    // Marker last: an interrupted seed must re-run on the next connect.
    `printf %s '${marker}' > "${extDir}/.sb-marker"`,
  ].join(' && ')
}

/**
 * The node_modules the managed CLIs come from: the running release's, or the
 * server dir's own on an npm-installed server that has not taken its first
 * archive update yet.
 */
const MODULES_DIR_FRAGMENT = `M="${REMOTE_SERVER_DIR}/current/node_modules"; [ -d "$M" ] || M="${REMOTE_SERVER_DIR}/node_modules"`

/**
 * Symlink the SDK-bundled claude CLI onto PATH so remote shells can run
 * `claude` directly. The archive holds the glibc build; prefer it and fall back
 * to musl (an npm-installed server may carry either), mirroring
 * findSdkClaudeBin in claude-adapter.ts. Exits non-zero when neither variant
 * is installed - the caller treats this step as best-effort.
 */
export function claudeSymlinkScript(): string {
  return [
    MODULES_DIR_FRAGMENT,
    'ARCH="$(uname -m | sed \'s/aarch64/arm64/;s/x86_64/x64/\')"',
    'GLIBC="$M/@anthropic-ai/claude-agent-sdk-linux-$ARCH/claude"',
    'MUSL="$M/@anthropic-ai/claude-agent-sdk-linux-$ARCH-musl/claude"',
    'if [ -f "$GLIBC" ]; then BIN="$GLIBC"; elif [ -f "$MUSL" ]; then BIN="$MUSL"; else echo "no bundled claude CLI for linux-$ARCH" >&2; exit 1; fi',
    'chmod +x "$BIN" 2>/dev/null || true',
    'mkdir -p "$HOME/.local/bin"',
    // -n so an existing symlink is replaced rather than followed into its
    // target directory (`ln -sf x link-to-dir` writes INSIDE the dir).
    'ln -sfn "$BIN" "$HOME/.local/bin/claude"',
    // Prove the link resolves to something runnable. Without this the step
    // "succeeded" while leaving a dangling link, and the provider then silently
    // fell through to whatever `claude` happened to be earlier on PATH.
    'test -x "$HOME/.local/bin/claude"',
  ].join('\n')
}

/**
 * Link the managed Codex CLI onto PATH, only when the installed package is
 * the pin. Nothing installs here: the server archive carries the pinned Codex,
 * so a different version means the server itself needs an update, and the
 * step fails (best-effort) instead of linking a stale CLI.
 */
export function codexEnsureScript(version: string = REMOTE_CODEX_VERSION): string {
  return [
    MODULES_DIR_FRAGMENT,
    'BIN="$M/.bin/codex"',
    'PKG="$M/@openai/codex/package.json"',
    'V="$(grep -o \'"version"[[:space:]]*:[[:space:]]*"[^"]*"\' "$PKG" 2>/dev/null | head -n 1 | sed \'s/.*"\\([^"]*\\)"$/\\1/\')"',
    `if [ "$V" != "${version}" ]; then echo "codex \${V:-is not installed}, need ${version}: update the server" >&2; exit 1; fi`,
    'test -x "$BIN"',
    'mkdir -p "$HOME/.local/bin"',
    'ln -sfn "$BIN" "$HOME/.local/bin/codex"',
    'test -x "$HOME/.local/bin/codex"',
  ].join('\n')
}

/**
 * Record which pinned tool versions provisioning completed. Written LAST, like
 * the server marker, so an interrupted tool repair re-runs on the next connect
 * instead of probing as done.
 */
export function managedToolsMarkerScript(marker: string): string {
  return `cd ${REMOTE_SERVER_DIR} && printf %s ${marker} > tools-version`
}
