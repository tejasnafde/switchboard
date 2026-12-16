import { describe, expect, it } from 'vitest'
import { QUEUED_BATCH_SEPARATOR, takeQueuedBatch } from '@shared/turn-delivery'

const line = '<switchboard-sender>desktop</switchboard-sender>'

describe('takeQueuedBatch', () => {
  it('starts every queued message as one turn, in order, separated clearly', () => {
    const queue = [
      { id: 'q1', message: `${line}\n\nfirst` },
      { id: 'q2', message: `${line}\n\nsecond` },
      { id: 'q3', message: `${line}\n\nthird` },
    ]
    const batch = takeQueuedBatch(queue)
    expect(queue).toEqual([])
    expect(batch?.turn.id).toBe('q1')
    expect(batch?.joined.map((t) => t.id)).toEqual(['q2', 'q3'])
    // One sender line, at the start.
    expect(batch?.turn.message).toBe(`${line}\n\nfirst${QUEUED_BATCH_SEPARATOR}second${QUEUED_BATCH_SEPARATOR}third`)
  })

  it('keeps a message with another mode for its own turn', () => {
    const queue = [
      { id: 'q1', message: 'a', runtimeMode: 'plan' },
      { id: 'q2', message: 'b', runtimeMode: 'plan' },
      { id: 'q3', message: 'c', runtimeMode: 'full-access' },
      { id: 'q4', message: 'd', runtimeMode: 'plan' },
    ]
    const batch = takeQueuedBatch(queue)
    expect(batch?.joined.map((t) => t.id)).toEqual(['q2'])
    expect(queue.map((t) => t.id)).toEqual(['q3', 'q4'])
  })

  it('runs a slash command alone, since it only works at the start of a prompt', () => {
    const queue = [
      { id: 'q1', message: 'a' },
      { id: 'q2', message: `${line}\n\n/compact` },
      { id: 'q3', message: 'c' },
    ]
    expect(takeQueuedBatch(queue)?.joined).toEqual([])
    expect(takeQueuedBatch(queue)?.joined).toEqual([])
    expect(queue.map((t) => t.id)).toEqual(['q3'])
  })

  it('carries the images of every joined message', () => {
    const queue = [
      { id: 'q1', message: 'a', images: [{ url: 'data:1' }] },
      { id: 'q2', message: 'b' },
      { id: 'q3', message: 'c', images: [{ url: 'data:3' }] },
    ]
    expect(takeQueuedBatch(queue)?.turn.images).toEqual([{ url: 'data:1' }, { url: 'data:3' }])
  })

  it('returns null for an empty queue', () => {
    expect(takeQueuedBatch([])).toBeNull()
  })
})
