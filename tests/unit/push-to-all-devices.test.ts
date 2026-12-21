/**
 * `pushToAllDevices`: a push about the machine (the high-CPU alert) goes to
 * every registered phone, grouped by clientRef, with no chat to open, and
 * honours push off and the user being at the machine.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createMigratedDb } from './helpers/test-db'

const sendPush = vi.fn(async () => ({ deadTokens: [], pendingReceipts: [] }))
vi.mock('../../src/main/push/expo-push', () => ({ sendPush, fetchReceipts: vi.fn() }))

const { attachPushNotifier, pushToAllDevices, registerDevice } = await import('../../src/main/push/registry')
const { setSetting } = await import('../../src/main/db/database')
const { RuntimeEventBus } = await import('../../src/main/provider/event-bus')

const message = {
  title: 'High CPU on demo-vm-1',
  body: '92% for 5 minutes.',
  data: { threadId: '', kind: 'machine-cpu' as const },
}
let detach: () => void = () => {}

beforeEach(() => {
  createMigratedDb()
  sendPush.mockClear()
})
afterEach(() => detach())

it('is a no-op before the notifier is attached', () => {
  registerDevice('ExpoPushToken[a]', 'a', 'mac')
  pushToAllDevices(message)
  expect(sendPush).not.toHaveBeenCalled()
})

it('sends to every device, once per clientRef, with an empty threadId', () => {
  registerDevice('ExpoPushToken[a]', 'a', 'mac')
  registerDevice('ExpoPushToken[b]', 'b', 'mac')
  registerDevice('ExpoPushToken[c]', 'c', 'other')
  detach = attachPushNotifier(new RuntimeEventBus())
  pushToAllDevices(message)
  expect(sendPush).toHaveBeenCalledTimes(2)
  const calls = sendPush.mock.calls as unknown as Array<[string[], { data: Record<string, unknown> }]>
  expect(calls.map(([tokens]) => tokens.length).sort()).toEqual([1, 2])
  for (const [, sent] of calls) expect(sent.data).toMatchObject({ threadId: '', kind: 'machine-cpu' })
})

it('sends nothing with push off or while the user is at the machine', () => {
  registerDevice('ExpoPushToken[a]', 'a', 'mac')
  setSetting('pushEnabled', 'false')
  detach = attachPushNotifier(new RuntimeEventBus())
  pushToAllDevices(message)
  expect(sendPush).not.toHaveBeenCalled()
  detach()

  setSetting('pushEnabled', 'true')
  detach = attachPushNotifier(new RuntimeEventBus(), { idleMs: () => 0 })
  pushToAllDevices(message)
  expect(sendPush).not.toHaveBeenCalled()
})
