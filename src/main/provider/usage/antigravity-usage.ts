/**
 * Antigravity limits, read with `agy usage --json` (agy 1.5.22 and later).
 * The CLI is the only source: never call a Google endpoint or reuse agy's
 * sign-in in a request of our own.
 */
import { execFile } from 'child_process'
import { homedir } from 'os'
import {
  buildWindow,
  isoToMs,
  kindForMinutes,
  windowLabelForMinutes,
  type ProviderUsage,
  type UsageWindow,
} from '@shared/provider-usage'
import { createMainLogger } from '../../logger'
import { crossLaunch } from '../platform-exec'

const log = createMainLogger('provider:usage:antigravity')

/** Each read starts agy, which unpacks a large bundle: one read per account per 5 minutes. */
const MIN_INTERVAL_MS = 5 * 60_000
const TIMEOUT_MS = 30_000
const MAX_STDOUT = 256 * 1024

const lastRead = new Map<string, ProviderUsage>()

const WINDOW_MINUTES: Record<string, number> = { '5h': 300, weekly: 10080 }

interface UsageBucket {
  id?: unknown
  name?: unknown
  window?: unknown
  remaining_fraction?: unknown
  reset_time?: unknown
}

function result(
  instanceId: string,
  status: ProviderUsage['status'],
  windows: UsageWindow[],
  extra: Pick<ProviderUsage, 'message' | 'command'> = {},
): ProviderUsage {
  return {
    instanceId,
    agentType: 'antigravity',
    status,
    plan: null,
    account: null,
    windows,
    overage: [],
    ...extra,
    fetchedAtMs: Date.now(),
  }
}

/** The windows in `agy usage --json` output, or null when it is not a successful reading. */
export function parseAntigravityUsage(stdout: string): UsageWindow[] | null {
  let parsed: { status?: unknown; command?: { data?: { groups?: unknown } } }
  try {
    parsed = JSON.parse(stdout)
  } catch {
    log.warn(`agy usage printed ${stdout.length} bytes that are not JSON`)
    return null
  }
  const groups = parsed?.command?.data?.groups
  if (parsed?.status !== 'SUCCESS' || !Array.isArray(groups)) return null
  // Gemini first, then the other models; agy's own order can change.
  const ordered = [...groups].sort((a, b) => Number(!isGeminiGroup(a)) - Number(!isGeminiGroup(b)))
  return ordered.flatMap((group: { name?: unknown; buckets?: unknown }) => {
    if (!Array.isArray(group?.buckets)) return []
    const groupName = typeof group.name === 'string' ? group.name : 'Antigravity'
    const rows = group.buckets.map((bucket: UsageBucket, index: number) => {
      const minutes = typeof bucket.window === 'string' ? (WINDOW_MINUTES[bucket.window] ?? null) : null
      const reset = isoToMs(bucket.reset_time)
      const name = minutes ? windowLabelForMinutes(minutes) : typeof bucket.name === 'string' ? bucket.name : 'Usage'
      return buildWindow({
        id: typeof bucket.id === 'string' ? bucket.id : `${groupName}-${index}`,
        label: `${groupName} · ${name}`,
        kind: kindForMinutes(minutes),
        percent: typeof bucket.remaining_fraction === 'number' ? (1 - bucket.remaining_fraction) * 100 : null,
        // A window that has not started reports the epoch.
        resetsAtMs: reset !== null && reset > 0 ? reset : null,
        windowMinutes: minutes,
      })
    })
    // The 5-hour window before the weekly one; a window of unknown length last.
    return rows.sort(
      (a, b) => (a.windowMinutes ?? Number.MAX_SAFE_INTEGER) - (b.windowMinutes ?? Number.MAX_SAFE_INTEGER),
    )
  })
}

function isGeminiGroup(group: { name?: unknown } | null | undefined): boolean {
  return typeof group?.name === 'string' && /gemini/i.test(group.name)
}

/** What a failed `agy usage` run means for the user. */
export function antigravityUsageFailure(instanceId: string, stderr: string, code: unknown): ProviderUsage {
  if (/unexpected argument "usage"/.test(stderr)) {
    return result(instanceId, 'unsupported', [], {
      message: 'Antigravity reports usage from agy 1.5.22 on. Update agy, then try again.',
      command: 'brew upgrade --cask antigravity-cli',
    })
  }
  if (/please sign in/i.test(stderr)) {
    return result(instanceId, 'unauthenticated', [], {
      message: 'Run agy in a terminal and sign in.',
      command: 'agy',
    })
  }
  // Only the exit code: stderr can name the account.
  log.warn(`agy usage failed: exit ${String(code)}`)
  return result(instanceId, 'error', [], {
    message:
      code === 'timeout' ? 'agy usage did not answer in 30 seconds.' : `agy usage failed (exit ${String(code)}).`,
  })
}

function runUsage(
  bin: string,
  env: Record<string, string>,
): Promise<{ stdout: string; stderr: string; code: unknown }> {
  return new Promise((resolve) => {
    const child = execFile(
      ...crossLaunch(bin, ['usage', '--json'], { env, cwd: homedir(), timeout: TIMEOUT_MS, maxBuffer: MAX_STDOUT }),
      (err, stdout, stderr) => {
        const failed = err as (Error & { code?: unknown; killed?: boolean }) | null
        resolve({ stdout, stderr, code: !failed ? 0 : failed.killed ? 'timeout' : (failed.code ?? 'unknown') })
      },
    )
    // agy reads a prompt from stdin when one is piped in.
    child.stdin?.end()
  })
}

export async function fetchAntigravityUsage(
  instanceId: string,
  bin: string,
  env: Record<string, string>,
  opts: { force?: boolean } = {},
): Promise<ProviderUsage> {
  // Only a reading is kept, so the read after an update or a sign-in runs at
  // once. A refresh the user pressed (`force`) always reads.
  const last = opts.force ? undefined : lastRead.get(instanceId)
  if (last && Date.now() - last.fetchedAtMs < MIN_INTERVAL_MS) return last
  const { stdout, stderr, code } = await runUsage(bin, env)
  const windows = code === 0 ? parseAntigravityUsage(stdout) : null
  const usage = windows
    ? result(instanceId, 'ok', windows)
    : code === 0
      ? result(instanceId, 'error', [], { message: 'agy usage returned no reading.' })
      : antigravityUsageFailure(instanceId, stderr, code)
  if (usage.status === 'ok') lastRead.set(instanceId, usage)
  return usage
}

/** An account was edited or deleted: its next read runs at once. */
export function forgetAntigravityUsage(instanceId?: string): void {
  if (instanceId === undefined) lastRead.clear()
  else lastRead.delete(instanceId)
}

export function _resetAntigravityUsageForTests(): void {
  lastRead.clear()
}
