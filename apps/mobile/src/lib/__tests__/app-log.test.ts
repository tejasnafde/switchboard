import { appLogText, clearAppLog, recordLogLine, redactLogText } from '../app-log'

describe('app log', () => {
  beforeEach(() => clearAppLog())

  it('keeps connection scopes and drops chat scopes', () => {
    recordLogLine('warn', ['[SB:store:connections]', 'socket closed', { code: 1006 }], 0)
    recordLogLine('info', ['[SB:screen:thread]', 'message text'], 0)
    recordLogLine('info', ['no prefix'], 0)
    expect(appLogText()).toBe('1970-01-01T00:00:00.000Z warn store:connections socket closed {"code":1006}')
  })

  it('masks query strings, token values and long key-like runs', () => {
    expect(redactLogText('wss://demo-vm-1:7400/ws?token=abc')).toBe('wss://demo-vm-1:7400/ws?…')
    expect(redactLogText('token: abc123')).toBe('token: …')
    expect(redactLogText(`key ${'a'.repeat(40)} end`)).toBe('key … end')
  })

  it('says so when nothing was kept', () => {
    expect(appLogText()).toBe('No connection events yet.')
  })
})
