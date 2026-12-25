/**
 * GitHub Copilot limits, read from the CLI's own headless server
 * (`copilot --headless --stdio`: JSON-RPC with `Content-Length` frames) with
 * `auth.getStatus` and `account.getQuota`. The CLI is the only source: never
 * call a GitHub endpoint or reuse its sign-in in a request of our own. No
 * session starts, so nothing is spent.
 */
import { homedir } from 'node:os'
import type { ChildProcess } from 'node:child_process'
import spawn from 'cross-spawn'
import { buildWindow, isoToMs, type ProviderUsage, type UsageWindow } from '@shared/provider-usage'
import { createMainLogger } from '../../logger'
import { killAgent } from '../kill-agent'

const log = createMainLogger('provider:usage:copilot')

const TIMEOUT_MS = 20_000
const MAX_STDOUT = 512 * 1024
const MONTH_MINUTES = 30 * 24 * 60

/** The quotas a chat spends, in display order. Inline completions belong to the editor. */
const QUOTAS = [
  ['premium_interactions', 'Premium requests'],
  ['chat', 'Chat'],
] as const

interface QuotaSnapshot {
  isUnlimitedEntitlement?: unknown
  entitlementRequests?: unknown
  remainingPercentage?: unknown
  resetDate?: unknown
}

function result(
  instanceId: string,
  status: ProviderUsage['status'],
  extra: Partial<Pick<ProviderUsage, 'windows' | 'account' | 'message' | 'command'>> = {},
): ProviderUsage {
  return {
    instanceId,
    agentType: 'copilot',
    status,
    plan: null,
    account: null,
    windows: [],
    overage: [],
    ...extra,
    fetchedAtMs: Date.now(),
  }
}

/** The limits in an `account.getQuota` answer. A quota the plan does not have, or has without a limit, is left out. */
export function parseCopilotQuota(answer: unknown): UsageWindow[] {
  const snapshots = (answer as { quotaSnapshots?: Record<string, QuotaSnapshot | undefined> } | null)?.quotaSnapshots
  return QUOTAS.flatMap(([id, label]) => {
    const quota = snapshots?.[id]
    if (!quota || quota.isUnlimitedEntitlement === true || !quota.entitlementRequests) return []
    const left = quota.remainingPercentage
    return buildWindow({
      id,
      label,
      kind: 'monthly',
      percent: typeof left === 'number' ? 100 - left : null,
      resetsAtMs: isoToMs(quota.resetDate),
      windowMinutes: MONTH_MINUTES,
    })
  })
}

/** Splits `Content-Length` framed JSON-RPC out of a stream of chunks. */
export function frameReader(onMessage: (message: unknown) => void): (chunk: Buffer) => void {
  let buffer: Buffer = Buffer.alloc(0)
  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk])
    if (buffer.length > MAX_STDOUT) throw new Error('copilot answered with too much output')
    for (;;) {
      const headerEnd = buffer.indexOf('\r\n\r\n')
      if (headerEnd < 0) return
      const length = Number(/Content-Length: *(\d+)/i.exec(buffer.toString('latin1', 0, headerEnd))?.[1])
      if (!Number.isFinite(length)) throw new Error('copilot sent a frame with no length')
      const end = headerEnd + 4 + length
      if (buffer.length < end) return
      const body = buffer.toString('utf8', headerEnd + 4, end)
      buffer = buffer.subarray(end)
      onMessage(JSON.parse(body))
    }
  }
}

const REQUESTS = ['auth.getStatus', 'account.getQuota'] as const
type Answers = Partial<Record<(typeof REQUESTS)[number], { result?: unknown; error?: unknown }>>

function askCopilot(bin: string, env: Record<string, string>): Promise<Answers> {
  return new Promise((resolve, reject) => {
    const child: ChildProcess = spawn(bin, ['--headless', '--no-auto-update', '--stdio'], {
      cwd: homedir(),
      env,
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    const answers: Answers = {}
    let settled = false
    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      killAgent(child)
      if (err) reject(err)
      else resolve(answers)
    }
    const timer = setTimeout(() => finish(new Error('copilot did not answer in 20 seconds')), TIMEOUT_MS)
    const read = frameReader((message) => {
      const { id, result: value, error } = message as { id?: unknown; result?: unknown; error?: unknown }
      const method = typeof id === 'number' ? REQUESTS[id - 1] : undefined
      if (!method) return
      answers[method] = { result: value, error }
      if (REQUESTS.every((name) => answers[name])) finish()
    })
    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return
      try {
        read(chunk)
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)))
      }
    })
    child.stdin?.on('error', (err) => log.debug(`copilot usage stdin: ${err.message}`))
    child.on('error', finish)
    child.on('close', (code) => finish(new Error(`copilot exited before it answered (code ${code ?? 'null'})`)))
    REQUESTS.forEach((method, index) => {
      const body = JSON.stringify({ jsonrpc: '2.0', id: index + 1, method, params: {} })
      child.stdin?.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
    })
  })
}

export function copilotUsageFrom(instanceId: string, answers: Answers): ProviderUsage {
  const auth = answers['auth.getStatus']?.result as { isAuthenticated?: unknown; login?: unknown } | undefined
  if (auth?.isAuthenticated === false)
    return result(instanceId, 'unauthenticated', {
      message: 'Sign in to GitHub Copilot in a terminal.',
      command: 'copilot login',
    })
  const quota = answers['account.getQuota']
  if (!quota?.result) return result(instanceId, 'error', { message: 'GitHub Copilot did not report its limits.' })
  const windows = parseCopilotQuota(quota.result)
  const account = typeof auth?.login === 'string' ? auth.login : null
  if (windows.length === 0)
    return result(instanceId, 'not-applicable', { account, message: 'This Copilot plan reports no limits.' })
  return result(instanceId, 'ok', { account, windows })
}

export async function fetchCopilotUsage(
  instanceId: string,
  bin: string,
  env: Record<string, string>,
): Promise<ProviderUsage> {
  try {
    return copilotUsageFrom(instanceId, await askCopilot(bin, env))
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log.warn(`copilot usage failed: ${message}`)
    return result(instanceId, 'error', { message: `Usage could not be read: ${message}.` })
  }
}
