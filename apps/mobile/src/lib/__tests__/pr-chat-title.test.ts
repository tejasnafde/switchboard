/**
 * A "Work on PR" chat is named before its first turn. The backend's own
 * auto-title cuts to 50 characters and strips code spans, and it only names a
 * chat still called "New conversation", so naming it first keeps the pull
 * request's title whole.
 */
import { startWorkOnPrChat } from '../pr-chat'

const mockRename = jest.fn(async () => undefined)
const mockLink = jest.fn(async () => ({ ok: true as const }))
const mockEnqueue = jest.fn(async (_queued: { titleCandidate?: string }) => undefined)
const mockRenameFails = jest.fn(async () => {
  throw new Error('backend refused')
})

jest.mock('../../stores/connections', () => ({
  getClient: () => ({ renameConversation: mockRename, linkPullRequest: mockLink }),
}))
jest.mock('../../stores/outbox', () => ({ enqueue: (queued: { titleCandidate?: string }) => mockEnqueue(queued) }))

const PR = {
  ref: { host: 'github' as const, owner: 'acme', name: 'app', number: 612 },
  title: 'Fix `parseRef` when the head is detached and the branch name is long',
  state: 'open',
  author: 'dev',
  url: 'https://example.invalid/612',
  branch: 'fix/parse-ref',
  baseBranch: 'main',
  updatedAt: 1,
  checkList: [],
  comments: [],
}

beforeEach(() => {
  mockRename.mockClear()
  mockLink.mockClear()
  mockEnqueue.mockClear()
})

test('names the chat with the whole pull request title, before the first turn', async () => {
  await startWorkOnPrChat({
    connectionId: 'mac',
    threadId: 't1',
    pr: PR as never,
    place: 'checkout',
    text: 'Review this',
  })
  expect(mockRename).toHaveBeenCalledWith('t1', PR.title)
  expect(mockRename.mock.invocationCallOrder[0]).toBeLessThan(mockEnqueue.mock.invocationCallOrder[0])
  // The turn still carries the title: a rename that failed leaves the backend
  // to name the chat, cut, rather than leaving it "New conversation".
  expect(mockEnqueue).toHaveBeenCalledWith(expect.objectContaining({ titleCandidate: PR.title }))
})

test('leaves the backend to name the chat when the rename fails', async () => {
  mockRename.mockImplementationOnce(mockRenameFails)
  await startWorkOnPrChat({
    connectionId: 'mac',
    threadId: 't1',
    pr: PR as never,
    place: 'checkout',
    text: 'Review this',
  })
  expect(mockEnqueue).toHaveBeenCalledWith(expect.objectContaining({ titleCandidate: PR.title }))
})
