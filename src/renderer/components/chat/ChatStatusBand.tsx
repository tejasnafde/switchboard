/**
 * The chat-level states of the composer's status band: the remote machine is
 * offline, the usage limit holds the chat, or the chat is snoozed (primary
 * slot only). Returns the band that wins, or null. The composer adds the Long
 * message band only when this returns null (`composerStatusKind` holds the order).
 */
import type { ReactNode } from 'react'
import { snoozeLineText } from '@shared/chat-snooze'
import { useSnoozeStore } from '../../stores/snooze-store'
import { useMachineStore } from '../../stores/machine-store'
import { wakeChat } from '../../services/chat-inbox'
import { composerStatusKind, limitBandDetail } from '../../services/composer-status'
import { useMachineHealth } from '../../hooks/useMachineHealth'
import { ComposerStatusBand, GaugeIcon, MoonIcon, PlugIcon } from './ComposerStatusBand'
import { useLimitResumeState } from './use-limit-resume-state'

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

export function useChatStatusBand({
  sessionId,
  primary,
  title,
  machineId,
}: {
  sessionId: string | null | undefined
  /** Snoozed shows only in the primary slot. */
  primary: boolean
  title: string
  machineId: string
}): ReactNode {
  const limit = useLimitResumeState(sessionId)
  const snooze = useSnoozeStore((s) => (sessionId ? s.byId[sessionId] : undefined))
  // Quiet while healthy or briefly reconnecting: the sidebar dot carries that.
  const health = useMachineHealth(machineId)
  const connect = useMachineStore((s) => s.connect)

  if (!sessionId) return null
  const offline = health?.band
    ? {
        asleep: health.level === 'asleep',
        title: health.level === 'asleep' ? 'Asleep' : health.level === 'offline' ? 'Offline' : 'Reconnecting',
        detail: health.detail,
        canReconnect: health.canRetry,
      }
    : null
  const limitDetail = limitBandDetail(limit.state, clock)
  const snoozed = primary && snooze?.snoozedAt != null
  const kind = composerStatusKind({
    offline: offline !== null,
    limited: limitDetail !== null,
    snoozed,
    longMessage: false,
  })

  if (kind === 'offline' && offline)
    return (
      <ComposerStatusBand
        kind="offline"
        tone={offline.asleep ? 'info' : 'warn'}
        icon={offline.asleep ? <MoonIcon /> : <PlugIcon />}
        title={offline.title}
        detail={offline.detail}
        actions={
          offline.canReconnect
            ? [
                {
                  label: offline.asleep ? 'Check now' : 'Reconnect',
                  primary: !offline.asleep,
                  onClick: () => void connect(machineId),
                },
              ]
            : []
        }
      />
    )
  if (kind === 'limit')
    return (
      <ComposerStatusBand
        kind="limit"
        tone={limit.note ? 'error' : 'warn'}
        icon={<GaugeIcon />}
        title="Usage limit"
        detail={limit.note ?? limitDetail}
        alert={Boolean(limit.note)}
        actions={
          limit.state.kind === 'armed'
            ? [
                { label: 'Cancel auto-resume', disabled: limit.busy, onClick: () => void limit.act('cancel') },
                { label: 'Resume now', primary: true, disabled: limit.busy, onClick: () => void limit.act('now') },
              ]
            : []
        }
      />
    )
  if (kind === 'snoozed' && snooze)
    return (
      <ComposerStatusBand
        kind="snoozed"
        tone="info"
        icon={<MoonIcon />}
        // No detail: a message the user sends does not wake a snoozed chat.
        title={snoozeLineText(snooze.snoozedUntil ?? null, snooze.snoozePr ?? null, new Date())}
        actions={[
          {
            label: 'Wake now',
            primary: true,
            onClick: () => void wakeChat({ id: sessionId, title, machineId }, 'composer'),
          },
        ]}
      />
    )
  return null
}
