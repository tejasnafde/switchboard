/**
 * The send queue's decisions.
 *
 * These matter because the outbox is the ONLY send path, not a fallback. Every
 * message the user commits to passes through them, so a wrong answer here is
 * either a lost message or a duplicated one, and both are worse than any
 * failure the queue exists to absorb.
 */
import { describe, it, expect } from 'vitest'
import {
  decodeTurnAcceptance,
  deliveryAction,
  deliveryFailureDisposition,
  freezePreparedTurn,
  outboxPresentation,
  markRejected,
  nextDeliverablePerThread,
  parseQueuedMessage,
  queuedTurnBody,
  removeAcceptedOrigin,
  recoverRejectedDraft,
  returnedDraft,
  selectRejectedForEdit,
  queuedBubbleExists,
  resolvedAmbiguousBubbleAction,
  retryDelayMs,
  shouldRetry,
  MAX_RETRY_DELAY_MS,
  type QueuedMessage,
} from '../../apps/mobile/src/lib/outbox-model'

const base = {
  connected: true,
  threadBusy: false,
  threadExists: true,
  editing: false,
  nowMs: 1_000,
  retryNotBeforeMs: 0,
}

describe('deliveryAction', () => {
  it('sends when the backend is up and the thread is free', () => {
    expect(deliveryAction(base)).toBe('send')
  })

  it('waits while offline rather than failing the message', () => {
    expect(deliveryAction({ ...base, connected: false })).toBe('wait')
  })

  it('waits while the provider cannot take a mid-turn message', () => {
    expect(deliveryAction({ ...base, threadBusy: true })).toBe('wait')
  })

  it('waits while the user has the message open for editing', () => {
    // Delivering here would send a payload the user is still changing.
    expect(deliveryAction({ ...base, editing: true })).toBe('wait')
  })

  it('waits while the chat opens or switches provider', () => {
    expect(deliveryAction({ ...base, holding: true })).toBe('wait')
  })

  it('waits until the backoff has elapsed', () => {
    expect(deliveryAction({ ...base, nowMs: 1_000, retryNotBeforeMs: 5_000 })).toBe('wait')
    expect(deliveryAction({ ...base, nowMs: 5_000, retryNotBeforeMs: 5_000 })).toBe('send')
  })

  it('drops a message whose thread is gone, which no retry can fix', () => {
    expect(deliveryAction({ ...base, threadExists: false })).toBe('drop')
  })

  it('prefers dropping over sending when the thread is gone, whatever else is true', () => {
    expect(deliveryAction({ ...base, threadExists: false, connected: false, editing: true })).toBe('drop')
  })
})

describe('retryDelayMs', () => {
  it('backs off from one second and caps', () => {
    expect(retryDelayMs(1)).toBe(1_000)
    expect(retryDelayMs(2)).toBe(2_000)
    expect(retryDelayMs(3)).toBe(4_000)
    expect(retryDelayMs(99)).toBe(MAX_RETRY_DELAY_MS)
  })

  it('never returns a negative or zero delay for a first attempt', () => {
    expect(retryDelayMs(0)).toBeGreaterThan(0)
  })
})

describe('shouldRetry', () => {
  it('retries a transport failure, which says nothing about the message', () => {
    expect(shouldRetry(new Error('WebSocket closed'))).toBe(true)
    expect(shouldRetry(new Error('invoke timed out: provider:send-turn'))).toBe(true)
    expect(shouldRetry(new Error('transport queue full: provider:send-turn'))).toBe(true)
  })

  it('gives up when the backend understood and refused', () => {
    // Repeating a refusal burns the battery against a wall and hides the
    // reason from the user. Retrying everything forever is the more common
    // mistake and the harder one to notice.
    expect(shouldRetry(new Error('No session: thread-1'))).toBe(false)
    expect(shouldRetry(new Error('no handler: provider:send-turn'))).toBe(false)
  })
})

describe('deliveryFailureDisposition', () => {
  it('retries cleanup without reporting a delivered provider turn as rejected', () => {
    expect(deliveryFailureDisposition(true, new Error('database is read-only'))).toBe('cleanup-retry')
  })

  it('retains normal retry classification before provider acceptance', () => {
    expect(deliveryFailureDisposition(false, new Error('WebSocket closed'))).toBe('retry')
    expect(deliveryFailureDisposition(false, new Error('No session'))).toBe('reject')
  })
})

const acceptanceDisposition = (result: unknown) => decodeTurnAcceptance(result).disposition

describe('atomic acceptance results', () => {
  it('keeps pending and ambiguous acknowledgements in the outbox', () => {
    expect(acceptanceDisposition({ accepted: false, duplicate: true, state: 'pending' })).toBe('pending')
    expect(acceptanceDisposition({ accepted: false, duplicate: true, state: 'ambiguous' })).toBe('ambiguous')
    expect(acceptanceDisposition({ status: 'pending', accepted: false, state: 'pending' })).toBe('pending')
    expect(acceptanceDisposition({ status: 'ambiguous', accepted: false, state: 'ambiguous' })).toBe('ambiguous')
  })

  it('accepts completed results and old backends that returned no body', () => {
    expect(acceptanceDisposition({ accepted: true, duplicate: false, state: 'completed' })).toBe('accepted')
    expect(acceptanceDisposition({ accepted: true, duplicate: true, state: 'completed' })).toBe('accepted')
    expect(acceptanceDisposition({ status: 'accepted', accepted: true, state: 'completed' })).toBe('accepted')
    expect(acceptanceDisposition(undefined)).toBe('accepted')
  })

  it('preserves typed definite rejections and conflicts for editing', () => {
    expect(acceptanceDisposition({ status: 'rejected', retryable: false, reason: 'too large' })).toBe('rejected')
    expect(acceptanceDisposition({ status: 'conflict', reason: 'origin changed' })).toBe('conflict')
    expect(
      decodeTurnAcceptance({
        status: 'rejected',
        accepted: false,
        state: 'rejected',
        duplicate: false,
        retryable: true,
        reason: 'provider starting',
      }),
    ).toEqual({ disposition: 'rejected', retryable: true, reason: 'provider starting' })
    expect(
      decodeTurnAcceptance({
        status: 'conflict',
        accepted: false,
        state: 'conflict',
        duplicate: true,
        reason: 'origin changed',
      }),
    ).toEqual({ disposition: 'conflict', retryable: false, reason: 'origin changed' })
  })
})

describe('ambiguous resolution presentation', () => {
  it('removes only an abandoned optimistic bubble', () => {
    expect(resolvedAmbiguousBubbleAction('abandoned')).toBe('remove')
    expect(resolvedAmbiguousBubbleAction('completed')).toBe('keep')
  })
})

describe('stable retry payload', () => {
  const message: QueuedMessage = {
    connectionId: 'mac',
    threadId: 'thread',
    messageId: 'turn-1',
    text: 'continue',
    images: [{ url: 'data:image/png;base64,AAAA', mimeType: 'image/png' }],
    runtimeMode: 'sandbox',
    modePicked: true,
    createdAt: 1,
    attempts: 0,
  }

  it('freezes the first handoff-expanded provider payload', () => {
    const first = freezePreparedTurn(message, {
      pending: true,
      wireMessage: 'handoff history\n\ncontinue',
    })
    const retry = freezePreparedTurn(first, {
      pending: false,
      wireMessage: 'continue',
    })

    expect(retry.providerText).toBe('handoff history\n\ncontinue')
    expect(retry.pendingHandoff).toBe(true)
    expect(retry.images).toEqual(message.images)
  })

  it('restores the frozen payload after serialization', () => {
    const prepared = freezePreparedTurn(message, {
      pending: true,
      wireMessage: 'handoff history\n\ncontinue',
    })
    expect(parseQueuedMessage(JSON.parse(JSON.stringify(prepared)))).toEqual(prepared)
  })
})

describe('canonical acceptance reconciliation', () => {
  const queued = (messageId: string, threadId = 'thread'): QueuedMessage => ({
    connectionId: 'mac',
    threadId,
    messageId,
    text: messageId,
    createdAt: 1,
    attempts: 0,
  })

  it('removes only the queued record proven accepted by its origin', () => {
    const result = removeAcceptedOrigin(
      [queued('accepted'), queued('other'), { ...queued('accepted', 'other-thread') }],
      'mac',
      'thread',
      'accepted',
    )

    expect(result.accepted?.messageId).toBe('accepted')
    expect(result.remaining.map((message) => `${message.threadId}:${message.messageId}`)).toEqual([
      'thread:other',
      'other-thread:accepted',
    ])
  })

  it('does nothing for another client origin', () => {
    const messages = [queued('mine')]
    expect(removeAcceptedOrigin(messages, 'mac', 'thread', 'theirs')).toEqual({
      accepted: undefined,
      remaining: messages,
    })
  })
})

describe('outbox bubble restoration', () => {
  it('restores a durable intent when the debounced transcript cache missed it', () => {
    expect(queuedBubbleExists([], 'user-origin-1')).toBe(false)
  })

  it('does not duplicate an optimistic bubble or its canonical history row', () => {
    expect(queuedBubbleExists(['user-origin-1'], 'user-origin-1')).toBe(true)
    expect(queuedBubbleExists(['h-user-origin-1'], 'user-origin-1')).toBe(true)
  })
})

describe('deterministic rejection recovery', () => {
  const image = { url: 'data:image/png;base64,AAAA', mimeType: 'image/png' }
  const message: QueuedMessage = {
    connectionId: 'mac',
    threadId: 'thread',
    messageId: 'turn-1',
    text: 'inspect this',
    images: [image],
    runtimeMode: 'sandbox',
    modePicked: true,
    createdAt: 1,
    attempts: 0,
  }

  it('preserves the complete queued turn as a blocked editable record', () => {
    expect(markRejected(message, new Error('Images exceed the 3 MiB synchronization limit'))).toEqual({
      ...message,
      blockedReason: 'Images exceed the 3 MiB synchronization limit',
    })
  })

  it('restores the blocked reason with the turn after a process restart', () => {
    const blocked = markRejected(message, new Error('Unsupported image type'))
    expect(parseQueuedMessage(JSON.parse(JSON.stringify(blocked)))).toEqual(blocked)
  })

  it('does not let a blocked turn prevent a later valid turn from sending', () => {
    const blocked = markRejected(message, new Error('Unsupported image type'))
    const later = { ...message, messageId: 'turn-2', text: 'continue', images: undefined }
    expect(nextDeliverablePerThread([blocked, later])).toEqual([later])
  })

  it('distinguishes queued, ambiguous, and definitely failed records', () => {
    expect(outboxPresentation(message)).toEqual({ state: 'queued', label: 'Waiting to send' })
    expect(outboxPresentation({ ...message, deliveryState: 'ambiguous' })).toEqual({
      state: 'ambiguous',
      label: 'Delivery unconfirmed',
    })
    expect(outboxPresentation(markRejected(message, new Error('Unsupported image type')))).toEqual({
      state: 'failed',
      label: 'Not sent - Unsupported image type',
    })
  })

  it('recovers rejected text and image data URLs for editing', () => {
    const blocked = markRejected(message, new Error('Unsupported image type'))
    expect(recoverRejectedDraft(blocked)).toEqual({
      text: 'inspect this',
      images: [
        {
          id: 'recovered-turn-1-0',
          previewUri: image.url,
          url: image.url,
          mimeType: 'image/png',
        },
      ],
      files: [],
    })
    expect(recoverRejectedDraft(message)).toBeNull()
  })

  it('returns held messages after the draft, with their images', () => {
    const second = { ...message, messageId: 'turn-2', text: 'and this', images: undefined }
    expect(returnedDraft('typed since', [message, second])).toEqual({
      text: 'typed since\n\ninspect this\n\nand this',
      images: [{ id: 'recovered-turn-1-0', previewUri: image.url, url: image.url, mimeType: 'image/png' }],
      files: [],
    })
    expect(returnedDraft('', [second]).text).toBe('and this')
  })

  it('keeps rejected attachments durable while the composer edits a copy', () => {
    const blocked = markRejected(message, new Error('Unsupported image type'))
    const messages = [blocked]

    expect(selectRejectedForEdit(messages, blocked.messageId)).toEqual(blocked)
    expect(messages).toEqual([blocked])
    expect(messages[0].images).toEqual([image])
  })
})

describe('review pill on a queued message', () => {
  it('survives a restart, and a malformed one is dropped', () => {
    const message: QueuedMessage = {
      connectionId: 'c',
      threadId: 't',
      messageId: 'm1',
      text: 'fix it',
      createdAt: 1,
      attempts: 0,
      reviewPill: { id: 'review-1', label: '2 failed checks · #1482', content: 'Review context' },
    }
    expect(parseQueuedMessage(JSON.parse(JSON.stringify(message)))).toEqual(message)
    expect(parseQueuedMessage({ ...message, reviewPill: { id: 'x' } })?.reviewPill).toBeUndefined()
  })

  it('goes on the wire as a chip before the text, its content in the provider text', () => {
    const pill = { id: 'review-1', label: 'L', content: 'Review context' }
    expect(queuedTurnBody({ text: 'fix it', reviewPill: pill })).toEqual({
      providerText: 'Review context\n\nfix it',
      displayBody: '[[pill:review-1]] fix it',
      pillsMeta: { 'review-1': { label: 'L', kind: 'review' } },
    })
    expect(queuedTurnBody({ text: 'plain' })).toEqual({ providerText: 'plain', displayBody: 'plain' })
  })
})

describe('attachments on a queued message', () => {
  const file = { id: 'file-a', name: 'log.txt', path: '/data/attachments/u1/log.txt', label: 'log.txt (12 lines)' }
  const message: QueuedMessage = {
    connectionId: 'c',
    threadId: 't',
    messageId: 'm1',
    text: 'see the log',
    createdAt: 1,
    attempts: 0,
    attachments: [file],
  }

  it('survives a restart; malformed entries are dropped', () => {
    expect(parseQueuedMessage(JSON.parse(JSON.stringify(message)))).toEqual(message)
    const parsed = parseQueuedMessage({
      ...message,
      attachments: [file, { id: 'bad id!', name: 'x', path: '/x', label: 'x' }, { id: 'y' }, null],
    })
    expect(parsed?.attachments).toEqual([file])
    expect(parseQueuedMessage({ ...message, attachments: 'nope' })?.attachments).toBeUndefined()
  })

  it('puts the text first, then one path line and one file chip per file', () => {
    expect(queuedTurnBody(message)).toEqual({
      providerText: 'see the log\n\n[Attached file "log.txt" is saved at: "/data/attachments/u1/log.txt"]',
      displayBody: 'see the log\n\n[[pill:file-a]]',
      pillsMeta: { 'file-a': { label: 'log.txt (12 lines)', kind: 'file' } },
    })
  })

  it('puts a review pill first, then the text, then the files', () => {
    const pill = { id: 'review-1', label: 'L', content: 'Review context' }
    expect(queuedTurnBody({ ...message, reviewPill: pill })).toEqual({
      providerText:
        'Review context\n\nsee the log\n\n[Attached file "log.txt" is saved at: "/data/attachments/u1/log.txt"]',
      displayBody: '[[pill:review-1]] see the log\n\n[[pill:file-a]]',
      pillsMeta: {
        'review-1': { label: 'L', kind: 'review' },
        'file-a': { label: 'log.txt (12 lines)', kind: 'file' },
      },
    })
  })

  it('sends a file with no text', () => {
    expect(queuedTurnBody({ ...message, text: '' }).displayBody).toBe('[[pill:file-a]]')
  })

  it('gives the files back with a rejected or returned message', () => {
    const blocked = markRejected(message, new Error('refused'))
    expect(recoverRejectedDraft(blocked)?.files).toEqual([file])
    expect(returnedDraft('', [message]).files).toEqual([file])
  })
})
