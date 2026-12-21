/**
 * Which account writes a chat's title. Pins the three ways a title used to
 * land on an account that could not answer: a signed-out reading counted as
 * no reading, the seeded empty Default row counted as an account, and Codex
 * took its first account with no check at all.
 */
import { describe, expect, it } from 'vitest'
import { pickTitleAccount, titleAccountRooms, type TitleAccountCandidate } from '../../src/shared/chat-titles'

const reading = (
  status: NonNullable<TitleAccountCandidate['usage']>['status'],
  sessionUsedPercent: number | null = null,
) => ({
  status,
  sessionUsedPercent,
})

describe('titleAccountRooms', () => {
  it('leaves out an account whose reading says it is signed out', () => {
    const rooms = titleAccountRooms([
      { instanceId: 'signed-out', seededEmpty: false, usage: reading('unauthenticated') },
      { instanceId: 'unread', seededEmpty: false, usage: null },
    ])
    expect(rooms.map((r) => r.instanceId)).toEqual(['unread'])
    expect(pickTitleAccount(rooms)).toBe('unread')
  })

  it('picks nothing when the only account is signed out', () => {
    const rooms = titleAccountRooms([{ instanceId: 'a', seededEmpty: false, usage: reading('unauthenticated') }])
    expect(pickTitleAccount(rooms)).toBeNull()
  })

  it('counts the seeded empty Default only when a reading shows it signed in', () => {
    expect(titleAccountRooms([{ instanceId: 'claude-code-default', seededEmpty: true, usage: null }])).toEqual([])
    expect(
      titleAccountRooms([{ instanceId: 'claude-code-default', seededEmpty: true, usage: reading('error') }]),
    ).toEqual([])
    expect(
      titleAccountRooms([{ instanceId: 'claude-code-default', seededEmpty: true, usage: reading('ok', 30) }]),
    ).toEqual([{ instanceId: 'claude-code-default', usedPercent: 30 }])
    expect(
      titleAccountRooms([{ instanceId: 'claude-code-default', seededEmpty: true, usage: reading('not-applicable') }]),
    ).toEqual([{ instanceId: 'claude-code-default', usedPercent: null }])
  })

  it('still prefers a measured account with room over an unread one', () => {
    const rooms = titleAccountRooms([
      { instanceId: 'unread', seededEmpty: false, usage: reading('error') },
      { instanceId: 'busy', seededEmpty: false, usage: reading('ok', 95) },
      { instanceId: 'roomy', seededEmpty: false, usage: reading('ok', 20) },
    ])
    expect(pickTitleAccount(rooms)).toBe('roomy')
  })
})
