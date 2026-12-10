/**
 * ssh commands for auto-provisioning. The probe is plain POSIX shell, so it
 * runs on a machine with no Node at all (the server archive brings its own),
 * and prints one JSON line `parseProbeOutput` reads: the OS and CPU, the
 * installed server version marker, and the managed CLIs' resolved paths and
 * installed versions.
 */
import type { Machine } from '@shared/machines'
import { buildMachineRemoteCommand, SSH_COMMON_OPTS } from './ssh-tunnel'
import { asUserScript } from './remote-exec'
import { BRIDGE_EXTENSION_DIRNAME } from '../ide/code-server-manager'

/** Where the provisioned server + its version marker live on the remote. */
export const REMOTE_SERVER_DIR = '$HOME/.switchboard-server'

/** First line of the probe script; tests and logs recognise the probe by it. */
export const PROBE_MARKER = '# switchboard-probe'

/**
 * Every value is cut to a safe character set before it is printed, so a
 * strange marker file or path can never break the JSON line.
 */
const PROBE_SOURCE = [
  PROBE_MARKER,
  'D="$HOME/.switchboard-server"',
  "clean() { tr -cd 'A-Za-z0-9._+/@-'; }",
  'rd() { [ -r "$1" ] && head -c 256 "$1" | clean; }',
  // readlink -f plus an existence test: a DANGLING managed symlink is the case
  // a plain existence check of the link passes and the later spawn fails on.
  'rp() { p="$(readlink -f "$1" 2>/dev/null)" && [ -e "$p" ] && printf %s "$p" | clean; }',
  // The tools' own installed versions, read from the packages we installed. A
  // server version marker says nothing about whether `codex` is the pin.
  'pv() { [ -r "$1" ] && grep -o \'"version"[[:space:]]*:[[:space:]]*"[^"]*"\' "$1" | head -n 1 | sed \'s/.*"\\([^"]*\\)"$/\\1/\' | clean; }',
  'j() { if [ -n "$2" ]; then printf \'"%s":"%s"\' "$1" "$2"; else printf \'"%s":null\' "$1"; fi; }',
  'N="$D/current/node/bin/node"; [ -x "$N" ] || N="$(command -v node 2>/dev/null)"',
  'NV=; [ -n "$N" ] && NV="$("$N" --version 2>/dev/null | clean)"',
  'M="$D/current/node_modules"; [ -d "$M" ] || M="$D/node_modules"',
  "printf '{'",
  'j node "$NV"; printf ,',
  "j platform \"$(uname -s 2>/dev/null | tr 'A-Z' 'a-z' | clean)\"; printf ,",
  'j arch "$(uname -m 2>/dev/null | clean)"; printf ,',
  'j server "$(rd "$D/version")"; printf ,',
  // The sb-bridge payload marker, so provisioning can skip shipping the
  // extension when the remote already has it (an upload over IAP costs ~2 min).
  `j bridge "$(rd "$D/ide-extensions/${BRIDGE_EXTENSION_DIRNAME}/.sb-marker")"; printf ,`,
  'j claudeBin "$(rp "$HOME/.local/bin/claude")"; printf ,',
  'j claudeVersion "$(pv "$M/@anthropic-ai/claude-agent-sdk/package.json")"; printf ,',
  'j codexBin "$(rp "$HOME/.local/bin/codex")"; printf ,',
  'j codexVersion "$(pv "$M/@openai/codex/package.json")"; printf ,',
  'j tools "$(rd "$D/tools-version")"',
  "printf '}\\n'",
].join('\n')

export function buildProbeCommand(machine: Machine): { command: string; args: string[] } {
  return buildMachineRemoteCommand(machine, asUserScript(machine.remoteUser, PROBE_SOURCE), SSH_COMMON_OPTS)
}

/** ssh that runs an arbitrary remote shell command (stdin is forwarded). */
export function buildRemoteShellCommand(machine: Machine, remoteCommand: string): { command: string; args: string[] } {
  return buildMachineRemoteCommand(machine, remoteCommand, SSH_COMMON_OPTS)
}
