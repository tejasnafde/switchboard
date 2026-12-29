/**
 * Which account writes a chat's title. Pins the three ways a title used to
 * land on an account that could not answer (a signed-out reading counted as
 * no reading, and Codex took its first account with no check at all), and the
 * one way titles stopped: the seeded Default was dropped on any reading but
 * `ok`, so a single-account user or an SSH machine never got a title.
 */
import { describe, expect, it } from 'vitest'
import { orderTitleAccounts, titleAccountRooms, type TitleAccountCandidate } from '../../src/shared/chat-titles'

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
      { instanceId: 'signed-out', usage: reading('unauthenticated') },
      { instanceId: 'unread', usage: null },
    ])
    expect(rooms.map((r) => r.instanceId)).toEqual(['unread'])
    expect(orderTitleAccounts(rooms)[0]).toBe('unread')
  })

  it('picks nothing when the only account is signed out', () => {
    const rooms = titleAccountRooms([{ instanceId: 'a', usage: reading('unauthenticated') }])
    expect(orderTitleAccounts(rooms)).toEqual([])
  })

  it('keeps the Default login on any reading but signed out', () => {
    // The seeded Default is the user's own ~/.claude or ~/.codex login.
    for (const usage of [null, reading('error'), reading('unsupported'), reading('not-applicable')]) {
      expect(titleAccountRooms([{ instanceId: 'claude-code-default', usage }])).toEqual([
        { instanceId: 'claude-code-default', usedPercent: null },
      ])
    }
    expect(titleAccountRooms([{ instanceId: 'claude-code-default', usage: reading('ok', 30) }])).toEqual([
      { instanceId: 'claude-code-default', usedPercent: 30 },
    ])
    expect(titleAccountRooms([{ instanceId: 'claude-code-default', usage: reading('unauthenticated') }])).toEqual([])
  })

  it('still prefers a measured account with room over an unread one', () => {
    const rooms = titleAccountRooms([
      { instanceId: 'unread', usage: reading('error') },
      { instanceId: 'busy', usage: reading('ok', 95) },
      { instanceId: 'roomy', usage: reading('ok', 20) },
    ])
    expect(orderTitleAccounts(rooms)).toEqual(['roomy', 'unread'])
  })
})
