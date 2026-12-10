/**
 * The models an account offers, as the agent itself reports them.
 *
 * Every picker outside a chat reads this: Settings > Accounts and the Add
 * agent dialog. The shipped catalog (`modelsForAgent`) is what shows until
 * the agent answers, and what stays when it cannot be reached, so a picker
 * is never empty. The composer has its own copy of this flow because a
 * running session's own list takes over there.
 *
 * `mode` decides whether asking may start the agent. Settings lists every
 * account at once and reads `cached`, which answers from what the backend
 * already knows; only a picker the user actually opened probes.
 */
import { useCallback, useEffect, useState } from 'react'
import { modelsForAgent, type ModelOption } from '@shared/models'
import type { AgentType } from '@shared/types'
import { createRendererLogger } from '../logger'

const log = createRendererLogger('models:catalog')

export interface ModelCatalog {
  models: ModelOption[]
  /** True once the agent itself answered, so "not offered" means something. */
  live: boolean
  loading: boolean
  /** Ask the agent again, past the backend's cached answer. */
  refresh: () => void
}

export type ModelCatalogMode = 'probe' | 'cached'

export function useModelCatalog(
  agentType: AgentType,
  instanceId?: string | null,
  mode: ModelCatalogMode = 'probe',
  /**
   * Changes when the account's own row does (its `updatedAt`). Edited
   * credentials can answer with other models, and the backend has already
   * forgotten the old catalog, so the read starts again.
   */
  revision?: number,
  /** The machine that owns the account (its own ids and models). Absent means this Mac. */
  machineId?: string,
): ModelCatalog {
  // The account the list belongs to travels with it: a slow answer for the
  // account the user just left must never land in the one they are on.
  const account = `${machineId ?? 'local'}:${agentType}:${instanceId ?? ''}:${revision ?? 0}`
  const [answer, setAnswer] = useState<{ account: string; models: ModelOption[] } | null>(null)
  const [loadingFor, setLoadingFor] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let cancelled = false
    setLoadingFor(account)
    window.api.provider
      // A Refresh is always a real ask, whatever the mode: the user asked
      // for one, so it is never answered from the cache.
      .listCatalog?.({
        ...(machineId ? { machineId } : {}),
        agentType,
        instanceId,
        force: attempt > 0,
        cached: mode === 'cached' && attempt === 0,
      })
      .then((catalog) => {
        // An answer with no models is an answer: the backend dropped that
        // account's catalog, so this falls back to the shipped list instead
        // of going on offering what the agent no longer reports.
        if (cancelled || !catalog) return
        setAnswer({ account, models: catalog })
      })
      .catch((err: unknown) => log.warn('catalog read failed, keeping the shipped list', err))
      .finally(() => {
        if (!cancelled) setLoadingFor(null)
      })
    return () => {
      cancelled = true
    }
  }, [account, agentType, instanceId, mode, attempt, machineId])

  const refresh = useCallback(() => setAttempt((n) => n + 1), [])
  const live = answer?.account === account && answer.models.length > 0 ? answer.models : null
  return { models: live ?? modelsForAgent(agentType), live: live !== null, loading: loadingFor === account, refresh }
}
