import { snoozeLineText } from '@shared/chat-snooze'
import { useSnoozeStore } from '../../stores/snooze-store'
import { useMachineStore } from '../../stores/machine-store'
import { wakeChat } from '../../services/chat-inbox'
import { limitBandDetail } from '../../services/composer-status'
import { useMachineHealth } from '../../hooks/useMachineHealth'
import { useLimitResumeState } from './use-limit-resume-state'
import type { ComposerNotice } from '../../services/composer-notices'

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

export function useChatStatusNotices({
  sessionId,
  primary,
  title,
  machineId,
}: {
  sessionId: string | null | undefined
  primary: boolean
  title: string
  machineId: string
}): ComposerNotice[] {
  const limit = useLimitResumeState(sessionId)
  const snooze = useSnoozeStore((s) => (sessionId ? s.byId[sessionId] : undefined))
  const health = useMachineHealth(machineId)
  const connect = useMachineStore((s) => s.connect)
  if (!sessionId) return []
  const notices: ComposerNotice[] = []
  if (health?.band)
    notices.push({
      id: 'offline',
      priority: 0,
      text: health.detail,
      available: health.canRetry,
      actions: [
        { label: health.level === 'asleep' ? 'Check now' : 'Reconnect', onClick: () => void connect(machineId) },
      ],
    })
  const detail = limitBandDetail(limit.state, clock)
  if (detail)
    notices.push({
      id: 'limit',
      busy: limit.busy,
      alert: Boolean(limit.note),
      priority: 20,
      text: `Usage limit: ${limit.note ?? detail}`,
      actions:
        limit.state.kind === 'armed'
          ? [
              { label: 'Resume now', disabled: limit.busy, onClick: () => void limit.act('now') },
              { label: 'Cancel auto-resume', disabled: limit.busy, onClick: () => void limit.act('cancel') },
            ]
          : [],
    })
  if (primary && snooze?.snoozedAt != null)
    notices.push({
      id: 'snoozed',
      priority: 60,
      text: snoozeLineText(snooze.snoozedUntil ?? null, snooze.snoozePr ?? null, new Date()),
      actions: [{ label: 'Wake now', onClick: () => void wakeChat({ id: sessionId, title, machineId }, 'composer') }],
    })
  return notices
}
