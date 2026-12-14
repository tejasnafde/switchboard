import { describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/types'
import { limitListing, limitWaitingHint, nextLimitMark, type LimitMark } from '../../src/shared/limit-resume'
import { recentSessionStatus, type RecentLiveSession } from '../../src/renderer/components/sidebar/recent-sessions'
import { groupRecentSessions, recentGroupKey } from '../../src/renderer/components/sidebar/recent-groups'
import { chatActivity, chatGroupKey } from '../../apps/mobile/src/lib/chat-activity'

const RESET = new Date(2026, 11, 15, 6, 52).getTime()
const armed: LimitMark = { state: { kind: 'armed', resetAt: RESET }, seen: false }
const noResume: LimitMark = { state: { kind: 'no_reset' }, seen: false }

describe('limitListing', () => {
  it('an armed auto-resume waits, whether seen or not', () => {
    expect(limitListing(armed)).toBe('waiting')
    expect(limitListing({ ...armed, seen: true })).toBe('waiting')
  })

  it('a limit with no resume needs you until the chat is opened', () => {
    expect(limitListing(noResume)).toBe('needs_you')
    expect(limitListing({ ...noResume, seen: true })).toBe('quiet')
    expect(limitListing({ state: { kind: 'disarmed' }, seen: true })).toBe('quiet')
  })

  it('no limit is the usual listing', () => {
    expect(limitListing(undefined)).toBe('normal')
  })

  it('a mark is seen when it arrives on the open chat, keeps seen while the limit lasts, and goes when it ends', () => {
    expect(nextLimitMark(undefined, { kind: 'no_reset' }, true)).toEqual({ state: { kind: 'no_reset' }, seen: true })
    expect(nextLimitMark({ ...noResume, seen: true }, { kind: 'gave_up' }, false)?.seen).toBe(true)
    expect(nextLimitMark(armed, { kind: 'none' }, false)).toBeUndefined()
  })

  it('a waiting chat hints when it resumes', () => {
    expect(limitWaitingHint(armed, () => '6:52')).toBe('resumes 6:52')
    expect(limitWaitingHint(noResume, () => '6:52')).toBeNull()
  })
})

describe('desktop Recents', () => {
  const session: SessionSummary = {
    id: 'c1',
    source: 'switchboard',
    title: 'Chat',
    startedAt: 1,
    messageCount: 0,
    filePath: '',
  }
  const live = (limit: LimitMark | undefined, status: RecentLiveSession['status'] = 'error'): RecentLiveSession => ({
    id: 'c1',
    status,
    messages: [],
    limit,
  })

  it('a chat with an armed resume is Waiting for limit, not Needs you', () => {
    const status = recentSessionStatus(session, live(armed))
    expect(status).toBe('waiting')
    expect(recentGroupKey(status)).toBe('waiting')
    const { groups } = groupRecentSessions([{ status }], 4, 0)
    expect(groups.map((g) => g.label)).toEqual(['Waiting for limit'])
  })

  it('a limit with no resume needs you until seen, then leaves Needs you', () => {
    expect(recentGroupKey(recentSessionStatus(session, live(noResume)))).toBe('needs-you')
    expect(recentGroupKey(recentSessionStatus(session, live({ ...noResume, seen: true })))).toBe('done')
  })

  it('any other error keeps Needs you, and a resumed chat that runs is Working', () => {
    expect(recentGroupKey(recentSessionStatus(session, live(undefined)))).toBe('needs-you')
    expect(recentGroupKey(recentSessionStatus(session, live(armed, 'running')))).toBe('working')
  })
})

describe('iOS chat list', () => {
  it('follows the same rule', () => {
    expect(chatGroupKey(chatActivity({ status: 'error', limit: armed }))).toBe('waiting')
    expect(chatGroupKey(chatActivity({ status: 'error', limit: noResume }))).toBe('needs-you')
    expect(chatGroupKey(chatActivity({ status: 'error', limit: { ...noResume, seen: true } }))).toBe('done')
    expect(chatGroupKey(chatActivity({ status: 'error' }))).toBe('needs-you')
  })
})
