/**
 * Renderer-side store for provider instances (accounts), per machine.
 *
 * Every machine keeps its own accounts: a remote VM or a paired laptop has
 * other ids, names and credentials than this Mac. So the store holds one
 * slice per machine id ('local' for this Mac) and every read and write takes
 * the machine it is for. A remote chat reads only its machine's slice: it
 * never falls back to the local list, it shows loading, empty or the error.
 */

import type { MonthStats } from '@shared/month-stats'
import type { SpendPeriod, SpendReport, SpendRow } from '@shared/spend'
import { create } from 'zustand'
import type { ProviderInstance } from '@shared/types'
import type { ProviderUsage } from '@shared/provider-usage'
import type { CodexResetOutcome, CodexResetResult } from '@shared/codex-reset'
import { ProviderInstanceChannels } from '@shared/ipc-channels'
import type { ProviderInstanceUpsertInput } from '../../preload'
import { createRendererLogger } from '../logger'

const log = createRendererLogger('store:provider-instances')

export const LOCAL_MACHINE = 'local'

export interface MachineAccounts {
  instances: ProviderInstance[]
  loaded: boolean
  loading: boolean
  /** Last error from any call for this machine; cleared on the next successful refresh. */
  error: string | null
  /** Latest reading per instance id, kept across Settings visits so a
   *  reopened Accounts page shows it at once. */
  usages: Record<string, ProviderUsage>
  /** Ids with a read in flight; a card keeps its previous reading meanwhile. */
  usageLoading: Record<string, true>
}

/** What a machine with nothing read yet looks like. Shared and frozen so a
 *  selector returning it never makes a subscriber re-render. */
export const EMPTY_ACCOUNTS: MachineAccounts = Object.freeze({
  instances: [],
  loaded: false,
  loading: false,
  error: null,
  usages: {},
  usageLoading: {},
}) as MachineAccounts

type UsageOpts = { force?: boolean }

interface ProviderInstanceStore {
  machines: Record<string, MachineAccounts>
  refresh: (machineId?: string) => Promise<void>
  upsert: (input: ProviderInstanceUpsertInput, machineId?: string) => Promise<ProviderInstance>
  remove: (id: string, machineId?: string) => Promise<boolean>
  test: (id: string, machineId?: string) => Promise<{ ok: boolean; message: string }>
  /** Subscription usage for one instance. Never throws; failures come back
   *  as a ProviderUsage with a non-'ok' status. */
  usage: (id: string, opts?: UsageOpts, machineId?: string) => Promise<ProviderUsage>
  loadUsage: (id: string, opts?: UsageOpts, machineId?: string) => Promise<void>
  /** Reads every enabled instance not yet read at its current version in
   *  this Accounts visit (the backend drops its cached reading when one is saved). */
  syncUsage: (machineId?: string) => void
  /** Starts an Accounts visit: the next syncUsage reads every account once.
   *  Nothing else reads usage unasked, since each read starts the agent's CLI. */
  beginUsageVisit: (machineId?: string) => void
  /** Spend one banked Codex reset and store the reading the backend took after it.
   *  Never throws: a failed call is `unknown`, which the backend can retry safely. */
  consumeReset: (id: string, creditId: string | null, machineId?: string) => Promise<CodexResetOutcome>
  clearError: (machineId?: string) => void
}

/** One call to the machine that owns the accounts. This Mac goes through the
 *  typed bridge; any other machine through the transport router, so a call
 *  for a machine that is not connected fails instead of reaching this Mac. */
function call<T>(machineId: string, channel: string, ...args: unknown[]): Promise<T> {
  if (machineId === LOCAL_MACHINE) {
    const api = window.api.providerInstances
    switch (channel) {
      case ProviderInstanceChannels.LIST:
        return api.list() as Promise<T>
      case ProviderInstanceChannels.UPSERT:
        return api.upsert(args[0] as ProviderInstanceUpsertInput) as Promise<T>
      case ProviderInstanceChannels.DELETE:
        return api.delete(args[0] as string) as Promise<T>
      case ProviderInstanceChannels.TEST:
        return api.test(args[0] as string) as Promise<T>
      case ProviderInstanceChannels.USAGE:
        return api.usage(args[0] as string, args[1] as UsageOpts | undefined) as Promise<T>
      case ProviderInstanceChannels.SPEND:
        return api.spend(args[0] as SpendPeriod) as Promise<T>
      case ProviderInstanceChannels.MONTH:
        return api.month(args[0] as string) as Promise<T>
      case ProviderInstanceChannels.CONSUME_RESET:
        return api.consumeReset(args[0] as string, args[1] as string | null) as Promise<T>
    }
  }
  return window.api.routing.invokeOn<T>(machineId, channel, ...args)
}

/** Stored spend on one machine for a period. */
export async function loadSpend(machineId: string, period: SpendPeriod): Promise<SpendReport> {
  const r = await call<SpendReport | SpendRow[]>(machineId, ProviderInstanceChannels.SPEND, period)
  // An older remote backend answers with the rows alone.
  return Array.isArray(r) ? { rows: r, since: null } : r
}

/** One month counted on one machine. Rejects on a backend from before the recap. */
export const loadMonth = (machineId: string, month: string): Promise<MonthStats> =>
  call<MonthStats>(machineId, ProviderInstanceChannels.MONTH, month)

const key = (machineId: string, id: string) => `${machineId}\u0000${id}`
const usageReads = new Map<string, Promise<void>>()
/** A forced read asked for while one was in flight, run once it settles. */
const queuedUsage = new Map<string, UsageOpts>()
/** machine + instance id -> the version last read in this Accounts visit. */
const requestedUsage = new Map<string, string>()

function asMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** The slice of one machine, or the empty one. */
export function accountsFor(state: { machines: Record<string, MachineAccounts> }, machineId?: string): MachineAccounts {
  return state.machines[machineId ?? LOCAL_MACHINE] ?? EMPTY_ACCOUNTS
}

export const useProviderInstanceStore = create<ProviderInstanceStore>((set, get) => {
  const patch = (machineId: string, change: (slice: MachineAccounts) => Partial<MachineAccounts>) =>
    set((s) => {
      const slice = accountsFor(s, machineId)
      return { machines: { ...s.machines, [machineId]: { ...slice, ...change(slice) } } }
    })

  return {
    machines: {},

    refresh: async (machineId = LOCAL_MACHINE) => {
      if (accountsFor(get(), machineId).loading) return
      patch(machineId, () => ({ loading: true }))
      try {
        const list = await call<ProviderInstance[]>(machineId, ProviderInstanceChannels.LIST)
        patch(machineId, () => ({ instances: list, loaded: true, loading: false, error: null }))
      } catch (err) {
        log.warn(`account list failed on ${machineId}`, err)
        patch(machineId, () => ({ loading: false, error: `Failed to load accounts: ${asMessage(err)}` }))
      }
    },

    upsert: async (input, machineId = LOCAL_MACHINE) => {
      try {
        const next = await call<ProviderInstance>(machineId, ProviderInstanceChannels.UPSERT, input)
        await get().refresh(machineId)
        return next
      } catch (err) {
        patch(machineId, () => ({ error: `Save failed: ${asMessage(err)}` }))
        throw err
      }
    },

    remove: async (id, machineId = LOCAL_MACHINE) => {
      try {
        const ok = await call<boolean>(machineId, ProviderInstanceChannels.DELETE, id)
        if (ok) await get().refresh(machineId)
        else patch(machineId, () => ({ error: 'Cannot delete the last instance for this agent kind.' }))
        return ok
      } catch (err) {
        patch(machineId, () => ({ error: `Delete failed: ${asMessage(err)}` }))
        throw err
      }
    },

    test: async (id, machineId = LOCAL_MACHINE) => {
      try {
        return await call<{ ok: boolean; message: string }>(machineId, ProviderInstanceChannels.TEST, id)
      } catch (err) {
        log.warn(`account test failed on ${machineId}`, err)
        return { ok: false, message: asMessage(err) }
      }
    },

    usage: async (id, opts, machineId = LOCAL_MACHINE) => {
      try {
        return await call<ProviderUsage>(machineId, ProviderInstanceChannels.USAGE, id, opts)
      } catch (err) {
        log.warn(`usage read failed for ${id} on ${machineId}`, err)
        return {
          instanceId: id,
          agentType: accountsFor(get(), machineId).instances.find((i) => i.id === id)?.agentType ?? 'claude-code',
          status: 'error' as const,
          plan: null,
          account: null,
          windows: [],
          overage: [],
          message: asMessage(err),
          fetchedAtMs: Date.now(),
        }
      }
    },

    loadUsage: (id, opts, machineId = LOCAL_MACHINE) => {
      // The backend hands a second request the read already in flight, which
      // may predate an edit, so a forced one waits for it and then reads again.
      const k = key(machineId, id)
      const running = usageReads.get(k)
      if (running) {
        if (opts?.force) queuedUsage.set(k, { force: true })
        return running
      }
      patch(machineId, (slice) => ({ usageLoading: { ...slice.usageLoading, [id]: true } }))
      const task = get()
        .usage(id, opts, machineId)
        .then((usage) => {
          usageReads.delete(k)
          const next = queuedUsage.get(k)
          queuedUsage.delete(k)
          patch(machineId, (slice) => {
            const usageLoading = { ...slice.usageLoading }
            if (!next) delete usageLoading[id]
            return { usages: { ...slice.usages, [id]: usage }, usageLoading }
          })
          if (next) return get().loadUsage(id, next, machineId)
        })
      usageReads.set(k, task)
      return task
    },

    syncUsage: (machineId = LOCAL_MACHINE) => {
      for (const inst of accountsFor(get(), machineId).instances) {
        const k = key(machineId, inst.id)
        const version = `${inst.id}@${inst.updatedAt}`
        const previous = requestedUsage.get(k)
        if (!inst.enabled || previous === version) continue
        requestedUsage.set(k, version)
        // Edited since the last read: the backend's cached reading is for the old credential.
        void get().loadUsage(inst.id, previous === undefined ? undefined : { force: true }, machineId)
      }
    },

    beginUsageVisit: (machineId = LOCAL_MACHINE) => {
      const prefix = `${machineId}\u0000`
      for (const k of [...requestedUsage.keys()]) if (k.startsWith(prefix)) requestedUsage.delete(k)
    },

    consumeReset: async (id, creditId, machineId = LOCAL_MACHINE) => {
      try {
        const { outcome, usage } = await call<CodexResetResult>(
          machineId,
          ProviderInstanceChannels.CONSUME_RESET,
          id,
          creditId,
        )
        patch(machineId, (slice) => ({ usages: { ...slice.usages, [id]: usage } }))
        return outcome
      } catch (err) {
        log.warn(`consume reset failed for ${id} on ${machineId}`, err)
        return 'unknown'
      }
    },

    clearError: (machineId = LOCAL_MACHINE) => patch(machineId, () => ({ error: null })),
  }
})

/** Subscribe to one machine's accounts. `machineId` undefined means this Mac. */
export function useMachineAccounts<T>(machineId: string | undefined, select: (accounts: MachineAccounts) => T): T {
  return useProviderInstanceStore((s) => select(accountsFor(s, machineId)))
}
