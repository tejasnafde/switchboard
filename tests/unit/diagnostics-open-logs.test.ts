import { expect, it, vi } from 'vitest'
import { AppChannels } from '../../src/shared/ipc-channels'

const warn = vi.hoisted(() => vi.fn())
const error = 'Failed to open /Users/dev/private/logs'
vi.mock('electron', () => ({ app: {}, shell: { openPath: async () => error } }))
vi.mock('../../src/main/db/database', () => ({ getSetting: () => null }))
vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ warn }),
  getLogDir: () => '/Users/dev/private/logs',
}))

const { registerDiagnosticsHandlers } = await import('../../src/main/ipc/diagnostics')

it('returns why the logs folder did not open but logs only a code', async () => {
  const handlers = new Map<string, () => unknown>()
  const host = { handle: (channel: string, fn: () => unknown) => handlers.set(channel, fn) }
  registerDiagnosticsHandlers(host as never, { livePtys: () => 0, liveSessions: () => 0 })

  expect(await handlers.get(AppChannels.OPEN_LOGS_FOLDER)!()).toEqual({ ok: false, error })
  expect(warn).toHaveBeenCalledWith('open logs folder failed', { code: 'open-failed' })
  expect(JSON.stringify(warn.mock.calls)).not.toContain('/Users/dev')
})
