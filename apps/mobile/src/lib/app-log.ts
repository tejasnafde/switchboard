/**
 * Settings > App log: the last connection events of this run, in memory, to
 * share with a bug report (Android has the same row). Only the connection,
 * push and update scopes are kept, and anything shaped like a key, a token
 * or a query string is masked before a line is stored.
 */

/** The logger scopes kept: connections, transports, push and updates. Never chats. */
const KEPT_SCOPES = new Set([
  'app',
  'store:connections',
  'ws-transport',
  'iap-transport',
  'lib:pinned-websocket',
  'lib:transport-gate',
  'push',
  'store:push',
  'mobile:ota-update',
])

const MAX_LINES = 400
const MAX_LINE_CHARS = 400

const lines: string[] = []
let installed = false

/** Masks query strings, bearer values and long key-like runs. */
export function redactLogText(text: string): string {
  return text
    .replace(/\?[^\s"']*/g, '?…')
    .replace(/(bearer|token|key|secret|password|authorization)(["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1$2…')
    .replace(/[A-Za-z0-9_\-+/=.]{32,}/g, '…')
}

function describe(value: unknown): string {
  if (value instanceof Error) return `${value.name}: ${value.message}`
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    // A cyclic object: its type is enough for a connection log.
    return Object.prototype.toString.call(value)
  }
}

/** Stores one logger call when its scope is kept. `args[0]` is the `[SB:scope]` prefix. */
export function recordLogLine(level: string, args: readonly unknown[], nowMs = Date.now()): void {
  const [prefix, ...rest] = args
  if (typeof prefix !== 'string') return
  const scope = /^\[SB:(.+)\]$/.exec(prefix)?.[1]
  if (!scope || !KEPT_SCOPES.has(scope)) return
  const body = redactLogText(rest.map(describe).join(' ')).slice(0, MAX_LINE_CHARS)
  lines.push(`${new Date(nowMs).toISOString()} ${level} ${scope} ${body}`)
  if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES)
}

/** Wraps console once at launch so logger calls also land in the App log. */
export function installAppLog(): void {
  if (installed) return
  installed = true
  for (const level of ['debug', 'log', 'warn', 'error'] as const) {
    const original = console[level].bind(console)
    console[level] = (...args: unknown[]) => {
      recordLogLine(level === 'log' ? 'info' : level, args)
      original(...args)
    }
  }
}

/** The kept lines as one text, oldest first. */
export function appLogText(): string {
  return lines.length > 0 ? lines.join('\n') : 'No connection events yet.'
}

/** For tests. */
export function clearAppLog(): void {
  lines.length = 0
}
