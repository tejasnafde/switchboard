import { pairingOutcome, UNREACHABLE_AFTER_DIALS } from '../pairing-outcome'

describe('pairingOutcome', () => {
  it('counts an issued device session as paired', () => {
    expect(pairingOutcome({ kind: 'session-issued' })).toBe('paired')
  })

  it('counts a refused code (4001) as rejected', () => {
    expect(pairingOutcome({ kind: 'closed', blocked: true, authRejected: true })).toBe('rejected')
  })

  it('counts any other blocked close as failed', () => {
    expect(pairingOutcome({ kind: 'closed', blocked: true, authRejected: false })).toBe('failed')
  })

  it('ignores a deliberate close', () => {
    expect(pairingOutcome({ kind: 'closed', blocked: false, authRejected: false })).toBeNull()
  })

  it('counts a transport refused before dialling as failed', () => {
    expect(pairingOutcome({ kind: 'refused' })).toBe('failed')
  })

  it('waits for several failed dials in a row before calling it unreachable', () => {
    expect(pairingOutcome({ kind: 'reconnecting', redialCount: UNREACHABLE_AFTER_DIALS - 1 })).toBeNull()
    expect(pairingOutcome({ kind: 'reconnecting', redialCount: UNREACHABLE_AFTER_DIALS })).toBe('unreachable')
  })
})
