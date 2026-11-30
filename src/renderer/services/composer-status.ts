/**
 * The rules of the status band above the composer. Pure, so the band, the
 * composer and the tests share them. The band shows one state at a time.
 */
import { limitStateDetail, limitStateText, type LimitState } from '@shared/limit-resume'
import type { MachineStatus } from '../components/sidebar/machine-list'
import { parseBodyToSegments } from './chat-input-body'

export type ComposerStatusKind = 'offline' | 'limit' | 'snoozed' | 'long-message'

/** The state the band shows: offline, then usage limit, then snoozed, then long message. */
export function composerStatusKind(s: {
  offline: boolean
  limited: boolean
  snoozed: boolean
  longMessage: boolean
}): ComposerStatusKind | null {
  if (s.offline) return 'offline'
  if (s.limited) return 'limit'
  if (s.snoozed) return 'snoozed'
  if (s.longMessage) return 'long-message'
  return null
}

/** Typed characters (pill chips not counted) above this show the Long message band and the counter. */
export const LONG_MESSAGE_CHARS = 20_000

/** The editor value without its `[[pill:id]]` tokens. */
export function typedText(value: string): string {
  return parseBodyToSegments(value)
    .map((seg) => (seg.type === 'text' ? seg.text : ''))
    .join('')
}

/** "48.2k" under 100k, "120k" from there. */
function shortCount(chars: number): string {
  const k = chars / 1000
  return k < 100 ? `${(Math.floor(k * 10) / 10).toFixed(1)}k` : `${Math.floor(k)}k`
}

/**
 * Null at or under the threshold; else the count, the counter's label, and
 * whether "Make it a chip" applies. It does not with inline chips in the
 * draft: one chip of the text around them would move them out of order.
 */
export function longMessageState(value: string): { chars: number; label: string; canChip: boolean } | null {
  const segments = parseBodyToSegments(value)
  const chars = segments.reduce((n, seg) => n + (seg.type === 'text' ? seg.text.length : 0), 0)
  if (chars <= LONG_MESSAGE_CHARS) return null
  return { chars, label: shortCount(chars), canChip: segments.every((seg) => seg.type === 'text') }
}

/** The usage limit band's sentence: the existing row text without its "Usage limit." title, then what happens next. */
export function limitBandDetail(state: LimitState, formatTime: (ms: number) => string): string | null {
  const text = limitStateText(state, formatTime)
  if (!text) return null
  const rest = text.replace(/^Usage limit\.\s*/, '')
  const next = limitStateDetail(state)
  return [rest, next].filter(Boolean).join(' ')
}

/** Offline band copy for a chat on a remote machine; null while it is connected. */
export function offlineBand(
  status: MachineStatus | undefined,
  reconnecting: boolean,
  machineName: string,
): { title: string; detail: string; canReconnect: boolean } | null {
  const current = status ?? 'offline'
  if (current === 'connected') return null
  if (current === 'connecting' || reconnecting)
    return { title: 'Reconnecting', detail: `Trying ${machineName} again. Your draft is kept.`, canReconnect: false }
  return { title: 'Offline', detail: `Lost the connection to ${machineName}. Your draft is kept.`, canReconnect: true }
}
