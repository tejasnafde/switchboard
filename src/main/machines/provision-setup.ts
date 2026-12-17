/** Remote setup scripts: code-server, the workbench bridge and old CLI link cleanup. */
export { REMOTE_SERVER_DIR } from './provision-commands'
import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { REMOTE_SERVER_DIR } from './provision-commands'
import { JUPYTER_EXTENSION_IDS, BRIDGE_EXTENSION_DIRNAME } from '../ide/code-server-manager'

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
 * Remove the `claude` and `codex` links an older Switchboard put in
 * `~/.local/bin`, which point into its own server dir. Only a symlink whose
 * target (readlink, so a dangling link counts too) contains
 * `/.switchboard-server/` goes; a regular file or a link elsewhere is the
 * user's own install and stays. Also drops the old managed-tools marker.
 * Always exits 0.
 */
export function oldToolLinksCleanupScript(): string {
  return [
    'for L in "$HOME/.local/bin/claude" "$HOME/.local/bin/codex"; do',
    '  if [ -L "$L" ]; then',
    '    case "$(readlink "$L" 2>/dev/null)" in',
    '      */.switchboard-server/*) rm -f "$L" ;;',
    '    esac',
    '  fi',
    'done',
    `rm -f "${REMOTE_SERVER_DIR}/tools-version"`,
    'exit 0',
  ].join('\n')
}
