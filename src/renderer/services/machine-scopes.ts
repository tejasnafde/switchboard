/**
 * Granted device scopes per backend machine.
 *
 * The local backend always holds `FULL_SCOPES`. A remote machine may be an
 * SSH/admin server (`FULL_SCOPES`) or a scoped peer (for example a paired
 * laptop holding `['chat', 'terminal']` with optional `'pr-write'`).
 */
import { useEffect, useState } from 'react'
import { FULL_SCOPES, isDeviceScope, type DeviceScope } from '@shared/device-auth'
import { createRendererLogger } from '../logger'

const log = createRendererLogger('service:machine-scopes')

const scopesByMachine = new Map<string, readonly DeviceScope[]>()

function isNoHandlerError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /no handler/i.test(msg)
}

/** Read a machine's scopes once; caches the latest answer per machineId. */
export async function fetchMachineScopes(machineId: string): Promise<readonly DeviceScope[]> {
  if (!machineId || machineId === 'local') return FULL_SCOPES
  const api = window.api?.app?.deviceScopes
  if (!api) {
    scopesByMachine.set(machineId, FULL_SCOPES)
    return FULL_SCOPES
  }
  try {
    const raw = await api(machineId)
    const valid = Array.isArray(raw) ? raw.filter(isDeviceScope) : []
    scopesByMachine.set(machineId, valid)
    return valid
  } catch (err) {
    if (isNoHandlerError(err)) {
      // Older headless backends predating `device-session:scopes` are SSH/admin tunnels.
      scopesByMachine.set(machineId, FULL_SCOPES)
      return FULL_SCOPES
    }
    log.warn(`could not read device scopes for ${machineId}`, err)
    return scopesByMachine.get(machineId) ?? FULL_SCOPES
  }
}

/**
 * Current granted scopes for `machineId`: `FULL_SCOPES` synchronously for
 * `'local'`, else the cached scopes (or `null` while the first read is in
 * flight) refreshed whenever a card mounts so live `pr-write` toggles apply.
 */
export function useMachineScopes(machineId: string | undefined): readonly DeviceScope[] | null {
  const target = machineId || 'local'
  const [scopes, setScopes] = useState<readonly DeviceScope[] | null>(() =>
    target === 'local' ? FULL_SCOPES : (scopesByMachine.get(target) ?? null),
  )

  useEffect(() => {
    if (target === 'local') {
      setScopes(FULL_SCOPES)
      return
    }
    setScopes(scopesByMachine.get(target) ?? null)
    let active = true
    void fetchMachineScopes(target).then((resolved) => {
      if (active) setScopes(resolved)
    })
    return () => {
      active = false
    }
  }, [target])

  return scopes
}

export function _resetMachineScopesForTests(): void {
  scopesByMachine.clear()
}
