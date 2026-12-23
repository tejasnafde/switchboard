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
import { NO_AUTOMATIONS, opencodeSignInCommand, opencodeV2Env } from '../adapters/opencode/server/database'
import { OpencodeApiError, startOpencodeServer, type OpencodeServer } from '../adapters/opencode/server/process'
import { assertSupportedOpencode, opencodeV2ServerEnabled } from '../adapters/opencode/version'

/**
 * OpenCode gives the renewal of a sign-in 30 s, and then its own two requests
 * 15 s. Giving up earlier would close the server with a token taken and not saved.
 */
const TIMEOUT_MS = 50_000

/** Renews the Console sign-in. Until it runs, OpenCode uses an expired one as it is. */
const CONSOLE_PLUGIN = 'opencode.provider.opencode'
const PLUGIN_TIMEOUT_MS = 10_000
const PLUGIN_POLL_MS = 50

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
  if (!limits) {
    const message = `Not signed in to the OpenCode Console, so there is no plan or budget to show. OpenCode 2 chats need their own sign-in: ${opencodeSignInCommand(env)}`
    return result('not-applicable', { message })
  }
  const windows = opencodeUsageWindows(limits)
  if (windows.length === 0) return result('not-applicable', { message: NO_PLAN })
  return result('ok', { windows, plan: limits.go ? 'go' : null, account: limits.workspace.name ?? null })
}

/** The limits, or why OpenCode could not read them. */
async function readLimits(bin: string, env: Record<string, string>): Promise<OpencodeLimits | null | string> {
  // An empty config folder, so the MCP servers and plugins of the user's own files do not start. One MCP server can:
  // from an organisation's config URL, which OpenCode keeps in its database.
  const dir = join(userDataDir(), 'opencode', 'no-config')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const { OPENCODE_CONFIG: _file, ...bare } = env
  // Every plugin off but the two OpenCode always keeps, the Console's and policies: another provider's could be
  // renewing its sign-in when this server closes.
  const content = JSON.stringify({ ...NO_AUTOMATIONS, plugins: ['-*'] })
  const config = { OPENCODE_CONFIG_DIR: dir, OPENCODE_CONFIG_CONTENT: content }
  const server = await startOpencodeServer({ bin, cwd: dir, env: { ...bare, ...config } })
  try {
    const at = `location[directory]=${encodeURIComponent(dir)}`
    await consolePluginReady(server, at)
    const path = `/api/experimental/usage/limits?${at}`
    return await server.request<OpencodeLimits | null>('GET', path, undefined, TIMEOUT_MS)
  } catch (err) {
    // An OpenCode from before this route has nothing to report.
    if (err instanceof OpencodeApiError) return err.status === 404 ? null : err.message
    throw err
  } finally {
    await server.close()
  }
}

async function consolePluginReady(server: OpencodeServer, at: string): Promise<void> {
  const deadline = Date.now() + PLUGIN_TIMEOUT_MS
  while (Date.now() < deadline) {
    const plugins = await server.request<Array<{ id?: string; state: { status: string } }>>('GET', `/api/plugin?${at}`)
    if (plugins.some((plugin) => plugin.id === CONSOLE_PLUGIN && plugin.state.status === 'active')) return
    await new Promise((wait) => setTimeout(wait, PLUGIN_POLL_MS))
  }
}
