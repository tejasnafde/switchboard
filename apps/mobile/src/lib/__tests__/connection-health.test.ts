import { phoneConnectionHealth } from '../connection-health'

describe('phoneConnectionHealth', () => {
  const base = { rttMs: null, downSince: null, now: 100_000, machineName: 'vm-1' }

  it('stays quiet while connected', () => {
    const h = phoneConnectionHealth({ ...base, status: 'connected', rttMs: 40 })
    expect(h.level).toBe('healthy')
    expect(h.badge).toBeNull()
    expect(h.detail).toBe('Connected to vm-1, 40 ms round trip.')
  })

  it('shows Slow on a long round trip', () => {
    expect(phoneConnectionHealth({ ...base, status: 'connected', rttMs: 1200 }).badge).toBe('Slow')
  })

  it('keeps a short reconnect out of the band and shows it after the grace period', () => {
    expect(phoneConnectionHealth({ ...base, status: 'connecting', downSince: 97_000 }).band).toBe(false)
    expect(phoneConnectionHealth({ ...base, status: 'connecting', downSince: 80_000 }).band).toBe(true)
  })

  it('reads a dropped connection as offline with a retry', () => {
    const h = phoneConnectionHealth({ ...base, status: 'disconnected', downSince: 99_000 })
    expect(h.level).toBe('offline')
    expect(h.canRetry).toBe(true)
  })

  it('reads an unreachable laptop as Asleep instead of Offline', () => {
    const h = phoneConnectionHealth({
      ...base,
      machineName: 'MacBook',
      status: 'disconnected',
      downSince: 99_000,
      alwaysOn: false,
    })
    expect(h.level).toBe('asleep')
    expect(h.badge).toBe('Asleep')
    expect(h.detail).toBe('MacBook is asleep. Wake it to reply or start a chat.')
  })
})
