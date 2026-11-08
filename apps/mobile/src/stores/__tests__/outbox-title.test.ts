/**
 * The phone never writes a chat title. The backend names a new chat inside the
 * transaction that accepts its first turn; a rename this phone sent after that
 * send was queued would otherwise overwrite a rename made on another client.
 */
import { drain, enqueue, useOutboxStore } from '../outbox'
import type { QueuedMessage } from '../../lib/outbox-model'

jest.mock('expo-network', () => ({}))
jest.mock('../../lib/push', () => ({ obtainPushToken: jest.fn() }))
jest.mock('../../lib/outbox-storage', () => ({
  loadQueued: jest.fn(async () => []),
  saveQueued: jest.fn(async () => undefined),
  removeQueued: jest.fn(async () => undefined),
  deleteQueued: jest.fn(async () => undefined),
}))

const mockSubmitTurn = jest.fn(async (_turn: { autoTitleText?: string }) => ({
  accepted: true,
  duplicate: false,
  state: 'completed',
}))
const mockRename = jest.fn(async () => undefined)
jest.mock('../connections', () => ({
  getClient: () => ({
    transport: { isConnected: () => true },
    supportsCapability: () => true,
    getPendingHandoff: async () => ({ from: null }),
    submitTurn: mockSubmitTurn,
    renameConversation: mockRename,
  }),
}))

function message(id: string, titleCandidate?: string): QueuedMessage {
  return { connectionId: 'mac', threadId: 't1', messageId: id, text: id, createdAt: 1, attempts: 0, titleCandidate }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0))
}

beforeEach(() => {
  mockSubmitTurn.mockClear()
  mockRename.mockClear()
  useOutboxStore.setState({ messages: [], editingId: null })
})

test('an accepted first turn sends its title as autoTitleText and renames nothing', async () => {
  await enqueue(message('a', 'Fix the sync jitter'))
  await drain()
  await settle()
  expect(mockSubmitTurn).toHaveBeenCalledTimes(1)
  expect(mockSubmitTurn).toHaveBeenCalledWith(expect.objectContaining({ autoTitleText: 'Fix the sync jitter' }))
  expect(mockRename).not.toHaveBeenCalled()
  expect(useOutboxStore.getState().messages).toHaveLength(0)
})
