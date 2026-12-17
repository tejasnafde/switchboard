/**
 * Which ACP permission requests are read-only, so Auto answers them without
 * a card. ACP agents have no reviewer of their own (Claude's and Codex's auto
 * modes do), so in Auto every routine `ls` would otherwise ask.
 *
 * Conservative by design: anything it does not recognise asks. A false
 * "read-only" runs a command unasked; a false "asks" costs one click.
 */

import type { RuntimeMode } from '@shared/provider-events'
import { decidePermission, type PermissionDecision } from './policy'

const READ_ONLY_KINDS = new Set(['read', 'search', 'fetch', 'think'])

/** Shell syntax that can write, substitute or background: any of it asks. */
const UNSAFE_SHELL = /[`$<>()\n\r]|(?<!&)&(?!&)/

/** Commands that only read, and the arguments that would make each one write or run something. */
const COMMANDS: Record<string, (args: string[]) => boolean> = {
  ls: () => true,
  pwd: () => true,
  cat: () => true,
  head: () => true,
  tail: () => true,
  wc: () => true,
  grep: () => true,
  tree: (args) => !args.some((a) => a.startsWith('-o')),
  rg: (args) => !args.some((a) => a.startsWith('--pre')),
  find: (args) => !args.some((a) => /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/.test(a)),
  git: gitReadOnly,
}

const GIT_READ_ONLY = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'blame', 'describe', 'grep'])
const GIT_BRANCH_LIST_FLAGS = new Set(['-a', '-r', '-v', '-vv', '-l', '--all', '--remotes', '--list', '--show-current'])

function gitReadOnly(args: string[]): boolean {
  // Global options (-c, -C, --exec-path, ...) come before the subcommand: they ask.
  const [sub, ...rest] = args
  if (rest.some((a) => a.startsWith('--output') || a.startsWith('-O') || a === '--open-files-in-pager')) return false
  if (sub === 'branch') return rest.every((a) => GIT_BRANCH_LIST_FLAGS.has(a))
  if (sub === 'remote') return rest.length === 0 || (rest.length === 1 && rest[0] === '-v')
  return sub !== undefined && GIT_READ_ONLY.has(sub)
}

/** True when every command in the line (split on `&&`, `||`, `|`, `;`) is a known read-only one. */
export function isReadOnlyCommand(command: string): boolean {
  if (!command.trim() || UNSAFE_SHELL.test(command)) return false
  return command.split(/&&|\|\||\||;/).every((segment) => {
    const [name, ...args] = segment
      .trim()
      .split(/\s+/)
      .map((t) => t.replace(/["']/g, ''))
    const check = name && Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined
    return check !== undefined && check(args)
  })
}

/** The command line of an execute call, in the shapes ACP agents send it. */
function commandOf(rawInput: unknown): string | null {
  if (!rawInput || typeof rawInput !== 'object') return null
  const input = rawInput as Record<string, unknown>
  // Antigravity: CommandLine. Gemini CLI, OpenCode: command. Others: cmd.
  const value = input.CommandLine ?? input.command ?? input.cmd
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.every((v) => typeof v === 'string')) return value.join(' ')
  return null
}

export interface AcpToolCallFields {
  kind?: string | null
  title?: string | null
  rawInput?: unknown
}

/** True when the requested call only reads: a read-like kind, or an execute call whose command is read-only. */
export function isReadOnlyAcpCall(call: AcpToolCallFields): boolean {
  if (call.kind && READ_ONLY_KINDS.has(call.kind)) return true
  if (call.kind !== 'execute') return false
  // Never the title: it is free text the agent writes for display.
  const command = commandOf(call.rawInput)
  return command !== null && isReadOnlyCommand(command)
}

/**
 * The runtime-mode decision for an ACP permission request. A file read or
 * search never waits, in any mode (Claude's own reads never reach a card
 * either). Auto also allows any other read-only call. Everything else
 * follows `decidePermission`: full access allows, plan denies, sandbox,
 * accept-edits and the rest of auto ask.
 */
export function decideAcpPermission(mode: RuntimeMode, toolName: string, call: AcpToolCallFields): PermissionDecision {
  if (call.kind === 'read' || call.kind === 'search') return 'allow'
  if (mode === 'auto' && isReadOnlyAcpCall(call)) return 'allow'
  return decidePermission(mode, toolName)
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
