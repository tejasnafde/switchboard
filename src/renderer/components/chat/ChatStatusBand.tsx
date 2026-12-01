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
import { composerStatusKind, limitBandDetail, offlineBand } from '../../services/composer-status'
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
  const remote = machineId !== 'local'
  const status = useMachineStore((s) => (remote ? s.connections[machineId] : 'connected'))
  const reconnecting = useMachineStore((s) => (remote ? Boolean(s.reconnecting[machineId]) : false))
  const machineName = useMachineStore((s) => s.remotes.find((m) => m.id === machineId)?.name ?? machineId)
  const connect = useMachineStore((s) => s.connect)

  if (!sessionId) return null
  const offline = remote ? offlineBand(status, reconnecting, machineName) : null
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
        tone="warn"
        icon={<PlugIcon />}
        title={offline.title}
        detail={offline.detail}
        actions={
          offline.canReconnect ? [{ label: 'Reconnect', primary: true, onClick: () => void connect(machineId) }] : []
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
