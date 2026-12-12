import { describe, expect, it } from 'vitest'
import type { DeviceSessionView } from '@shared/device-auth'
import {
  POST_REVIEWS_HELP,
  deviceSummary,
  prWriteDescription,
} from '../../src/renderer/components/settings/device-list'

const NOW = Date.UTC(2026, 11, 12, 12)
const DAY = 24 * 60 * 60_000

function device(over: Partial<DeviceSessionView> = {}): DeviceSessionView {
  return {
    id: 'd1',
    label: 'Pixel 9',
    scopes: [],
    createdAt: NOW - 40 * DAY,
    lastSeenAt: NOW - 3 * DAY,
    revoked: false,
    ...over,
  }
}

describe('paired device summary line', () => {
  it('a connected phone that may post reviews says both', () => {
    expect(deviceSummary(device({ online: true, scopes: ['pr-write'] }), NOW)).toBe('Connected · posts reviews as you')
  })

  it('a connected phone without writes says Connected', () => {
    expect(deviceSummary(device({ online: true }), NOW)).toBe('Connected')
  })

  it('an offline phone says when it was last seen', () => {
    expect(deviceSummary(device(), NOW)).toBe('Last seen 3 days ago')
  })

  it('an offline phone with writes keeps the writes note', () => {
    expect(deviceSummary(device({ scopes: ['pr-write'] }), NOW)).toBe('Last seen 3 days ago · posts reviews as you')
  })
})

describe('post reviews copy', () => {
  it('is one short sentence', () => {
    expect(POST_REVIEWS_HELP).toBe('A phone posts PR comments and reviews as you, after its unlock.')
  })

  it('a phone without writes is offered them in plain words', () => {
    expect(prWriteDescription(device(), NOW)).toBe(
      'Comment, reply, resolve and review as you, from this phone. Never merge.',
    )
  })
})
