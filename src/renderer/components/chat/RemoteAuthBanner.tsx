/** Remote login preflight for the composer's notice line.
 * Verdicts are cached per machine, provider and account directory. The
 * backend still checks credentials at session start to cover a later expiry.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ComposerNotice } from '../../services/composer-notices'
import { ProviderInstanceChannels } from '@shared/ipc-channels'
import type { AgentType, ProviderInstance } from '@shared/types'
import { useMachineStore } from '../../stores/machine-store'
import { createRendererLogger } from '../../logger'

const log = createRendererLogger('chat:remote-auth')

export interface RemoteAuthCheckResult {
  loggedIn: boolean
  loginCommand?: string
  configDir?: string
}

/**
 * Pure banner decision: show only for a supported remote provider whose
 * completed check says it is NOT logged in. A missing check
 * (still probing, or the probe itself failed - e.g. machine offline) renders
 * nothing.
 */
export function shouldShowRemoteAuthBanner(
  session: { machineId?: string | null; agentType?: AgentType | null } | null | undefined,
  check: RemoteAuthCheckResult | null | undefined,
): boolean {
  if (!session || !check) return false
  if (!session.machineId || session.machineId === 'local') return false
  if (session.agentType !== 'claude-code' && session.agentType !== 'codex') return false
  return !check.loggedIn
}

/** Cache key: one auth verdict per machine, provider, and config directory. */
export function remoteAuthCacheKey(
  machineId: string,
  configSegment: string | null | undefined,
  agentType: 'claude-code' | 'codex' = 'claude-code',
): string {
  return `${machineId}::${agentType}::${configSegment ?? (agentType === 'codex' ? '.codex' : '.claude')}`
}

const checkCache = new Map<string, RemoteAuthCheckResult>()

/**
 * Drop cached verdicts for one machine (or all when omitted). Called on
 * Re-check and when a session's provider instance rotates - the new instance
 * may map to a config dir probed earlier under a now-stale verdict.
 */
export function invalidateRemoteAuthCache(machineId?: string): void {
  if (machineId === undefined) {
    checkCache.clear()
    return
  }
  for (const key of checkCache.keys()) {
    if (key.startsWith(`${machineId}::`)) checkCache.delete(key)
  }
}

/**
 * Same derivation the preload startSession path uses. An account the machine
 * lists is its own: the remote checks that account's home (no segment, the
 * id goes along). Otherwise ask the LOCAL backend for the desktop profile's
 * oauth_dir basename (a path segment, not a secret) so the remote check
 * probes the mirrored per-instance config dir.
 */
async function resolveConfigSegment(
  machineId: string,
  instanceId: string | undefined,
  agentType: 'claude-code' | 'codex',
): Promise<string | null> {
  if (instanceId) {
    try {
      const own = await window.api.routing.invokeOn<ProviderInstance[]>(machineId, ProviderInstanceChannels.LIST)
      if (own.some((inst) => inst.id === instanceId && inst.agentType === agentType)) return null
    } catch (err) {
      log.warn('account list of the machine unreadable; treating the account as a desktop profile', err)
    }
  }
  return window.api.routing.invokeOn<string | null>(
    'local',
    ProviderInstanceChannels.RESOLVE_OAUTH_DIR,
    agentType,
    instanceId,
  )
}

/** Cache segment of one of the machine's own accounts (no forwarded dir). */
function ownSegment(instanceId: string | undefined): string | null {
  return instanceId ? `account:${instanceId}` : null
}

interface RemoteAuthBannerProps {
  sessionId: string | null
  machineId?: string
  agentType: AgentType
  instanceId?: string
}

export function useRemoteAuthNotice({
  sessionId,
  machineId,
  agentType,
  instanceId,
}: RemoteAuthBannerProps): ComposerNotice | null {
  const [result, setResult] = useState<RemoteAuthCheckResult | null>(null)
  const [recheckState, setRecheckState] = useState<'idle' | 'checking' | 'success'>('idle')
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<number | null>(null)
  const successTimerRef = useRef<number | null>(null)

  const authAgentType = agentType === 'codex' ? 'codex' : 'claude-code'
  const isRemoteProvider =
    Boolean(sessionId) &&
    Boolean(machineId) &&
    machineId !== 'local' &&
    (agentType === 'claude-code' || agentType === 'codex')
  // While the machine is disconnected its session-id bindings are wiped, so a
  // probe would silently route to the LOCAL backend and cache a false
  // "logged in". Only probe while connected.
  const machineConnected = useMachineStore((s) => (machineId ? s.connections[machineId] === 'connected' : false))

  // Probe on session open / switch / instance change. Cached verdicts are
  // reused so flipping between tabs doesn't re-hit the machine.
  useEffect(() => {
    setResult(null)
    setRecheckState('idle')
    setCopied(false)
    if (!sessionId || !machineId || !isRemoteProvider || !machineConnected) return
    let cancelled = false
    ;(async () => {
      try {
        const seg = await resolveConfigSegment(machineId, instanceId, authAgentType)
        const key = remoteAuthCacheKey(machineId, seg ?? ownSegment(instanceId), authAgentType)
        const cached = checkCache.get(key)
        if (cached) {
          if (!cancelled) setResult(cached)
          return
        }
        const res = await window.api.provider.checkRemoteAuth(sessionId, authAgentType, seg ?? undefined, instanceId)
        checkCache.set(key, res)
        if (!cancelled) setResult(res)
      } catch (err) {
        // Probe failure (machine offline, tunnel not up) renders nothing -
        // the START_SESSION backstop still guards the actual send.
        log.warn('remote auth preflight failed', { sessionId, machineId, err })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [sessionId, machineId, instanceId, isRemoteProvider, machineConnected, authAgentType])

  // Clear feedback timers on unmount so a dead component never sets state.
  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
      if (successTimerRef.current !== null) window.clearTimeout(successTimerRef.current)
    },
    [],
  )

  const handleCopy = useCallback(async () => {
    const cmd = result?.loginCommand
    if (!cmd) return
    try {
      await navigator.clipboard.writeText(cmd)
      setCopied(true)
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1500)
    } catch (err) {
      log.warn('clipboard write failed', err)
    }
  }, [result?.loginCommand])

  const handleRecheck = useCallback(async () => {
    if (!sessionId || !machineId || !machineConnected || recheckState === 'checking') return
    setRecheckState('checking')
    try {
      const seg = await resolveConfigSegment(machineId, instanceId, authAgentType)
      const key = remoteAuthCacheKey(machineId, seg ?? ownSegment(instanceId), authAgentType)
      checkCache.delete(key)
      const res = await window.api.provider.checkRemoteAuth(sessionId, authAgentType, seg ?? undefined, instanceId)
      checkCache.set(key, res)
      if (res.loggedIn) {
        // Brief "Logged in" confirmation, then dismiss (setResult flips
        // shouldShowRemoteAuthBanner to false).
        setRecheckState('success')
        if (successTimerRef.current !== null) window.clearTimeout(successTimerRef.current)
        successTimerRef.current = window.setTimeout(() => {
          setResult(res)
          setRecheckState('idle')
        }, 1200)
      } else {
        setResult(res)
        setRecheckState('idle')
      }
    } catch (err) {
      log.warn('remote auth re-check failed', { sessionId, machineId, err })
      setRecheckState('idle')
    }
  }, [sessionId, machineId, instanceId, recheckState, machineConnected, authAgentType])

  if (!shouldShowRemoteAuthBanner({ machineId, agentType }, result)) return null

  return {
    id: 'remote-auth',
    busy: recheckState === 'checking',
    priority: 10,
    text: `This machine isn't logged in to ${agentType === 'codex' ? 'Codex' : 'Claude'}`,
    actions: [
      ...(result?.loginCommand
        ? [{ label: copied ? 'Copied' : 'Copy login command', onClick: () => void handleCopy() }]
        : []),
      {
        label: recheckState === 'checking' ? 'Checking…' : 'Re-check',
        disabled: recheckState === 'checking',
        onClick: () => void handleRecheck(),
      },
    ],
  }
}
