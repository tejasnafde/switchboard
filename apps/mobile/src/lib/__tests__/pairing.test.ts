import { parsePairingUrl } from '../pairing'

const FP = 'ab'.repeat(32)

describe('parsePairingUrl', () => {
  it("reads a remote machine's QR: pinned address, one-time code and the machine's name", () => {
    expect(parsePairingUrl(`ws://100.101.102.103:8768?pair=c0de&name=Build%20box&fp=${FP}`)).toEqual({
      url: `ws://100.101.102.103:8768?fp=${FP}`,
      pairing: 'c0de',
      token: undefined,
      name: 'Build box',
    })
  })

  it('leaves the name out when the QR has none or it is blank', () => {
    expect(parsePairingUrl(`ws://192.168.1.8:8765?pair=c0de&fp=${FP}`)).not.toHaveProperty('name')
    expect(parsePairingUrl(`ws://host:8768?pair=c0de&name=%20%0A&fp=${FP}`)).not.toHaveProperty('name')
  })
})
