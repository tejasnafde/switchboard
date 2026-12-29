import React from 'react'
import { act } from 'react-test-renderer'
import { renderComponent } from '../../test/render'
import { getClient } from '../../stores/connections'
import { HoldPartContext } from '../HoldBlock'
import { Markdown } from '../Markdown'

jest.mock('../../stores/connections', () => ({ getClient: jest.fn() }))

const URL = 'data:image/png;base64,iVBORw0KGgo='
const THREAD = { connectionId: 'mac', threadId: 't1' }

function client(capable: boolean, answer: unknown) {
  const fake = { supportsCapability: () => capable, loadReplyImage: jest.fn(async () => answer) }
  jest.mocked(getClient).mockReturnValue(fake as never)
  return fake
}

const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 0))))

it('shows the picture and hands it over on a hold', async () => {
  const fake = client(true, { version: '1', url: URL })
  const hold = jest.fn()
  const v = renderComponent(
    <HoldPartContext.Provider value={hold}>
      <Markdown text={'Here:\n\n![Login page](/tmp/login.png)'} thread={THREAD} />
    </HoldPartContext.Provider>,
  )
  expect(v.texts().join('')).toContain('Loading Login page...')
  await settle()
  expect(fake.loadReplyImage).toHaveBeenCalledWith('t1', '/tmp/login.png', undefined)
  expect(v.byLabel('Login page')).toBeTruthy()
  const block = v.root.findAll((n) => n.props.testID === 'hold-block' && typeof n.props.onLongPress === 'function')[0]
  act(() => block.props.onLongPress())
  expect(hold).toHaveBeenCalledWith({ name: 'Login page', imageUrl: URL }, expect.any(Function))
})

it('says when the file is gone', async () => {
  client(true, { problem: 'missing' })
  const v = renderComponent(<Markdown text="![Old page](/tmp/old.png)" thread={THREAD} />)
  await settle()
  expect(v.texts().join('')).toBe('Old page is not on the computer any more')
})

it('tries again on a tap after a lost call', async () => {
  const fake = client(true, { version: '1', url: URL })
  fake.loadReplyImage.mockRejectedValueOnce(new Error('offline'))
  const v = renderComponent(<Markdown text="![Chart](/tmp/chart.png)" thread={THREAD} />)
  await settle()
  expect(v.texts().join('')).toBe('Chart did not load. Tap to try again.')
  act(() => v.root.findAll((n) => typeof n.props.onPress === 'function')[0].props.onPress())
  await settle()
  expect(v.byLabel('Chart')).toBeTruthy()
})

it('stays a link on a computer that cannot send pictures', async () => {
  const fake = client(false, null)
  const v = renderComponent(<Markdown text="![Login page](/tmp/login.png)" thread={THREAD} />)
  await settle()
  expect(v.texts()).toEqual(['Login page'])
  expect(fake.loadReplyImage).not.toHaveBeenCalled()
})
