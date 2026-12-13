/**
 * How a phone shows one stored system row (`role: 'system'`): a Switchboard
 * marker (`[[sb:<kind>]] ...`) or a persisted error. The desktop renders the
 * same rows with its own components (MessageBubble); this is the one rule both
 * phones follow, ported to Android as `SystemMarkers.kt` with the same vectors.
 */
import { approvalResultLabel, approvalResultLine, parseApprovalResultMarker } from './agent-approval-cards'
import { secretResultLine } from './agent-secret-request'
import { hubUpdateRowLines, hubUpdateRowTitle, parseHubUpdateMarker } from './hub'
import { LIMIT_RESUME_MARKER_PREFIX } from './limit-resume'
import { mergeBackRowDetails, mergeBackRowTitle, parseMergeBackMarker } from './merge-back'
import { parseUndeliveredMarker, type PeerUndelivered } from './peer-links'
import { CONTEXT_HANDOFF_MARKER_PREFIX, parseRotationMarker, type RotationMarker } from './rotation-marker'
import { SWITCH_ROW_PREFIX } from './switch-rows'
import { parseUsageLimitMarker, type UsageLimitRow } from './usage-limit-row'

export const SYSTEM_MARKER_PREFIX = '[[sb:'

/** The live `content` id of a Claude compaction's status row (see compactionStatusText). */
export const COMPACTING_STATUS_ID_PREFIX = 'sys_compacting_'

/** The desktop stores that row as a system row: `[[sb:compaction]] <status text>`. */
export const COMPACTION_MARKER_PREFIX = '[[sb:compaction]]'

/** What a marker this build does not know shows, instead of its raw payload. */
export const UNKNOWN_SYSTEM_MARKER_TITLE = 'Switchboard notice'

export type SystemRowView =
  | { kind: 'peer-undelivered'; row: PeerUndelivered }
  | { kind: 'usage-limit'; row: UsageLimitRow }
  | { kind: 'error'; message: string }
  | { kind: 'notice'; title: string; body: string }

/** The desktop's pill text for the `<from> → <to>` markers. */
export function rotationMarkerText(marker: RotationMarker): string {
  switch (marker.kind) {
    case 'agent':
      return `Switched agent: ${marker.fromName} → ${marker.toName}`
    case 'handoff':
      return `Context handoff: ${marker.fromName} → ${marker.toName}`
    case 'peer':
      return `Sent to ${marker.toName}`
    case 'peer-agent':
      return `The agent messaged ${marker.toName}`
    case 'instance':
      return `Switched profile: ${marker.fromName} → ${marker.toName}`
  }
}

/** Why a link refused the message, in plain words. */
export function peerUndeliveredReasonText(row: PeerUndelivered): string {
  if (row.held)
    return `The link's time ran out. Switchboard delivers it when the link is renewed or ${row.toLabel} next starts.`
  switch (row.reason) {
    case 'link-expired':
      return "The link's time ran out."
    case 'link-budget':
      return "The link's message budget was spent."
    case 'link-removed':
      return 'The link was removed before it was sent.'
  }
}

export function systemRowView(content: string): SystemRowView {
  const undelivered = parseUndeliveredMarker(content)
  if (undelivered) return { kind: 'peer-undelivered', row: undelivered }
  const usageLimit = parseUsageLimitMarker(content)
  if (usageLimit) return { kind: 'usage-limit', row: usageLimit }
  const approval = parseApprovalResultMarker(content)
  if (approval) {
    // A secret card's row is its one line, as on the desktop.
    const secret = secretResultLine(approval)
    if (secret) return { kind: 'notice', title: secret.text, body: '' }
    // The user's summary, never the text the agent was told (ids, instructions).
    return { kind: 'notice', title: approvalResultLabel(approval), body: approvalResultLine(approval).text }
  }
  // Read-only on a phone: the card's heading and bullets, not the whole summary.
  const mergeBack = parseMergeBackMarker(content)
  if (mergeBack)
    return { kind: 'notice', title: mergeBackRowTitle(mergeBack), body: mergeBackRowDetails(mergeBack).join('\n') }
  // Child updates delivered to a parent: the desktop's heading and one line
  // per child, never the transcript paths the agent's own turn carries.
  const hubUpdate = parseHubUpdateMarker(content)
  if (hubUpdate)
    return { kind: 'notice', title: hubUpdateRowTitle(hubUpdate), body: hubUpdateRowLines(hubUpdate).join('\n') }
  // A folded switch row (display only, see switch-rows): its text as it is.
  if (content.startsWith(SWITCH_ROW_PREFIX))
    return { kind: 'notice', title: content.slice(SWITCH_ROW_PREFIX.length).trim(), body: '' }
  const rotation = parseRotationMarker(content)
  if (rotation) return { kind: 'notice', title: rotationMarkerText(rotation), body: '' }
  // The profile-restart handoff has no `<from> → <to>`, only a sentence.
  if (content.startsWith(CONTEXT_HANDOFF_MARKER_PREFIX)) {
    return {
      kind: 'notice',
      title: 'Context handoff',
      body: content.slice(CONTEXT_HANDOFF_MARKER_PREFIX.length).trim(),
    }
  }
  if (content.startsWith(COMPACTION_MARKER_PREFIX))
    return { kind: 'notice', title: content.slice(COMPACTION_MARKER_PREFIX.length).trim(), body: '' }
  if (content.startsWith(LIMIT_RESUME_MARKER_PREFIX))
    return { kind: 'notice', title: content.slice(LIMIT_RESUME_MARKER_PREFIX.length).trim(), body: '' }
  // A newer marker, or a known one whose payload did not parse: never its JSON.
  if (content.startsWith(SYSTEM_MARKER_PREFIX)) return { kind: 'notice', title: UNKNOWN_SYSTEM_MARKER_TITLE, body: '' }
  if (/^Error:/i.test(content)) return { kind: 'error', message: content }
  return { kind: 'notice', title: UNKNOWN_SYSTEM_MARKER_TITLE, body: content }
}
