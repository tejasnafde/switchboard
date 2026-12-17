/**
 * How the runtime mode answers an ACP permission request. ACP agents have no
 * reviewer of their own, so Switchboard answers for them:
 * - a file read or search never waits, in any mode;
 * - auto and full access allow everything;
 * - accept-edits allows an edit whose every path is inside the chat's folder;
 * - the rest follows `decidePermission` (plan denies, sandbox asks).
 * The adapter still shows a card for a request it cannot answer alone (no
 * explicit allow and reject option, or one of the agent's own questions).
 */
import path from 'node:path'
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk'
import type { RuntimeMode } from '../../types'
import { decidePermission, type PermissionDecision } from '../../policy'
import { isInsideFolder } from './fs-access'

type ToolCall = Pick<RequestPermissionRequest['toolCall'], 'kind' | 'locations' | 'rawInput'>

export function decideAcpPermission(
  mode: RuntimeMode,
  toolName: string,
  call: ToolCall,
  cwd: string,
): PermissionDecision {
  if (call.kind === 'read' || call.kind === 'search') return 'allow'
  if (mode === 'auto') return 'allow'
  if (mode === 'accept-edits' && call.kind === 'edit' && editStaysInside(call, cwd)) return 'allow'
  return decidePermission(mode, toolName)
}

/** The paths an edit names: its locations and the usual path fields of its input (agy: `Path`). */
function editPaths(call: ToolCall): string[] {
  const paths = (call.locations ?? []).map((l) => l.path)
  const input = call.rawInput
  if (input && typeof input === 'object') {
    for (const key of ['Path', 'path', 'file_path', 'filePath']) {
      const value = (input as Record<string, unknown>)[key]
      if (typeof value === 'string') paths.push(value)
    }
  }
  return paths
}

/** True when the edit names at least one path and every one is absolute, has no `..` and is inside `cwd`. */
function editStaysInside(call: ToolCall, cwd: string): boolean {
  const paths = editPaths(call)
  return (
    paths.length > 0 &&
    paths.every((p) => path.isAbsolute(p) && !p.split(/[\\/]/).includes('..') && isInsideFolder(p, cwd))
  )
}

const WARNING_META_KEY = 'agy.security.warning'
const WARNING_LIMIT = 512

/**
 * Antigravity's security warning for a request (`_meta['agy.security.warning']`
 * on an option, `message` or else `title`), cut to 512 characters, for the
 * card's Reason line. Undefined when no option carries one.
 */
export function acpSecurityWarning(options: ReadonlyArray<{ _meta?: unknown }>): string | undefined {
  for (const option of options) {
    const meta = option._meta
    if (!meta || typeof meta !== 'object') continue
    const warning = (meta as Record<string, unknown>)[WARNING_META_KEY] as { message?: unknown; title?: unknown } | null
    if (!warning || typeof warning !== 'object') continue
    const pick = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
    const text = pick(warning.message) || pick(warning.title)
    if (text) return text.length > WARNING_LIMIT ? `${text.slice(0, WARNING_LIMIT - 3)}...` : text
  }
  return undefined
}
