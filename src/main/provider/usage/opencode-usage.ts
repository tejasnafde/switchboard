/**
 * OpenCode 2.x limits: the Go plan and the spend budgets of the OpenCode
 * Console workspace the account is signed in to. OpenCode reads them with its
 * own sign-in; an account on its own API keys has none.
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { buildWindow, type ProviderUsage, type UsageWindow } from '@shared/provider-usage'
import { userDataDir } from '../../runtime'
import { applyEnvOverlay } from '../env-overlay'
import { buildOpencodeEnv, findOpencodePath } from '../adapters/opencode/env'
import { NO_AUTOMATIONS, opencodeV2Env } from '../adapters/opencode/server/database'
import { OpencodeApiError, startOpencodeServer } from '../adapters/opencode/server/process'
import { assertSupportedOpencode, opencodeV2ServerEnabled } from '../adapters/opencode/version'

/** OpenCode gives its own two requests 15 s. */
const TIMEOUT_MS = 20_000

interface Meter {
  percent: number
  limited: boolean
  resetsAt: number
}

/** What `/api/experimental/usage/limits` answers, null without a Console sign-in. */
export interface OpencodeLimits {
  workspace: { name?: string }
  go?: { rolling: Meter; weekly: Meter; monthly: Meter }
  budgets: Array<{
    id: string
    limit: number
    spent: number
    per: 'set' | 'model'
    coverage: 'all' | 'models'
    models: Array<{ name: string }>
    vendors: string[]
    shared: boolean
    resetsAt: number
  }>
}

const NO_PLAN = 'No OpenCode plan or budget on this account. Your own provider API keys have no quota to report.'

const GO_WINDOWS = [
  { key: 'rolling', label: '5-hour session', kind: 'session', windowMinutes: 300 },
  { key: 'weekly', label: 'Weekly', kind: 'weekly', windowMinutes: 10080 },
  { key: 'monthly', label: 'Monthly', kind: 'monthly', windowMinutes: null },
] as const

export function opencodeUsageWindows({ go, budgets }: OpencodeLimits): UsageWindow[] {
  const plan = go
    ? GO_WINDOWS.map(({ key, ...window }) => ({
        ...buildWindow({
          ...window,
          id: `go_${key}`,
          percent: go[key].limited ? 100 : go[key].percent,
          resetsAtMs: go[key].resetsAt,
        }),
        ...(go[key].limited ? { reached: true } : {}),
      }))
    : []
  return [
    ...plan,
    ...budgets.map((budget) => {
      const name = `${budget.shared ? 'Shared budget' : 'Budget'}${budget.per === 'model' ? ' per model' : ''}`
      const covers = [...budget.vendors, ...budget.models.map((model) => model.name)].join(', ')
      return buildWindow({
        id: `budget_${budget.id}`,
        label: budget.coverage === 'models' && covers ? `${name} (${covers})` : name,
        kind: 'other',
        percent: budget.limit > 0 ? (budget.spent / budget.limit) * 100 : 100,
        resetsAtMs: budget.resetsAt,
        windowMinutes: null,
        detail: `$${budget.spent.toFixed(2)} of $${budget.limit.toFixed(2)}`,
      })
    }),
  ]
}

export async function fetchOpencodeUsage(
  instanceId: string,
  instanceEnv: Record<string, string>,
): Promise<ProviderUsage> {
  const result = (status: ProviderUsage['status'], extra: Partial<ProviderUsage>): ProviderUsage => ({
    instanceId,
    agentType: 'opencode',
    status,
    plan: null,
    account: null,
    windows: [],
    overage: [],
    fetchedAtMs: Date.now(),
    ...extra,
  })
  const bin = opencodeV2ServerEnabled() ? findOpencodePath() : null
  if (!bin) return result('not-applicable', { message: NO_PLAN })
  const overlay: Record<string, string> = {}
  applyEnvOverlay(overlay, instanceEnv)
  const env = buildOpencodeEnv(overlay)
  if ((await assertSupportedOpencode(bin, env)) !== 2) return result('not-applicable', { message: NO_PLAN })
  const limits = await readLimits(bin, await opencodeV2Env(bin, env))
  if (typeof limits === 'string') return result('error', { message: limits })
  const windows = limits ? opencodeUsageWindows(limits) : []
  if (!limits || windows.length === 0) return result('not-applicable', { message: NO_PLAN })
  return result('ok', { windows, plan: limits.go ? 'go' : null, account: limits.workspace.name ?? null })
}

/** The limits, or why OpenCode could not read them. */
async function readLimits(bin: string, env: Record<string, string>): Promise<OpencodeLimits | null | string> {
  // An empty config folder, or the read would start the user's MCP servers and plugins.
  const dir = join(userDataDir(), 'opencode', 'no-config')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const { OPENCODE_CONFIG: _file, ...bare } = env
  const config = { OPENCODE_CONFIG_DIR: dir, OPENCODE_CONFIG_CONTENT: JSON.stringify(NO_AUTOMATIONS) }
  const server = await startOpencodeServer({ bin, cwd: dir, env: { ...bare, ...config } })
  try {
    const path = `/api/experimental/usage/limits?location[directory]=${encodeURIComponent(dir)}`
    return await server.request<OpencodeLimits | null>('GET', path, undefined, TIMEOUT_MS)
  } catch (err) {
    // An OpenCode from before this route has nothing to report.
    if (err instanceof OpencodeApiError) return err.status === 404 ? null : err.message
    throw err
  } finally {
    await server.close()
  }
}
