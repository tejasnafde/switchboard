import React from 'react'
import { act } from 'react-test-renderer'
import type { LimitOutlook } from '@shared/limit-resume'
import type { RuntimeEvent } from '@shared/provider-events'
import type { SwitchboardClient } from '../../lib/api'
import { renderComponent } from '../../test/render'
import { LimitOutlookLine } from '../LimitOutlookLine'

const RESET = new Date(2026, 11, 15, 6, 52).getTime()

function fakeClient(initial: LimitOutlook | null) {
  let outlook = initial
  const handlers = new Set<(event: RuntimeEvent) => void>()
  const client = {
    limitResumeOutlook: jest.fn(async () => outlook),
    limitResumeCancel: jest.fn(async () => {}),
    onEvent: (handler: (event: RuntimeEvent) => void) => {
      handlers.add(handler)
      return () => handlers.delete(handler)
    },
  }
  const emit = (next: LimitOutlook | null) => {
    outlook = next
    for (const handler of handlers) handler({ type: 'limit-resume.changed', threadId: 't1', state: { kind: 'none' } })
  }
  return { client, emit, asClient: client as unknown as SwitchboardClient }
}

const flush = () => act(async () => {})

it('says when the chat resumes, with Cancel', async () => {
  const { asClient, client } = fakeClient({ kind: 'resumes', at: RESET })
  const root = renderComponent(<LimitOutlookLine client={asClient} threadId="t1" />)
  await flush()
  expect(root.texts().join(' ')).toMatch(/Resumes by itself at 6:52/)
  await act(async () => root.byLabel('Cancel auto-resume').props.onPress())
  expect(client.limitResumeCancel).toHaveBeenCalledWith('t1')
})

it('follows the scheduler live: refused, then resumed', async () => {
  const { asClient, emit } = fakeClient({ kind: 'refused', reason: 'no_reset_time' })
  const root = renderComponent(<LimitOutlookLine client={asClient} threadId="t1" />)
  await flush()
  expect(root.texts()).toContain('Will not resume by itself: no reset time was found in the limit message.')
  expect(root.allByLabel('Cancel auto-resume')).toHaveLength(0)
  emit({ kind: 'resumed', at: RESET })
  await flush()
  expect(root.texts().join(' ')).toMatch(/Resumed at 6:52/)
})

it('renders nothing for a chat the scheduler knows nothing about', async () => {
  const { asClient } = fakeClient(null)
  const root = renderComponent(<LimitOutlookLine client={asClient} threadId="t1" />)
  await flush()
  expect(root.texts()).toEqual([])
})
