import { projectPageRows, type PhoneMoveMachine } from '../chat-move'

const departed = (installId: string, conversationId: string) => ({
  state: 'departed',
  movedTo: { installId, conversationId, label: 'Server' },
})
const arrived = (installId: string, conversationId: string, movedAt: number) => ({
  movedFrom: { installId, conversationId, movedAt },
})

const page = (rows: { id: string; updated_at: number; move?: unknown }[]) => rows

function machines(holder: Partial<PhoneMoveMachine>, pageCache: PhoneMoveMachine['rows'] = []): PhoneMoveMachine[] {
  return [
    { connectionId: 'mac', installId: 'install-mac', connected: true, rows: pageCache },
    { connectionId: 'server', installId: 'install-server', connected: true, rows: [], ...holder },
  ]
}

const ids = (page: { rows: { id: string }[] }) => page.rows.map((r) => r.id)

describe('projectPageRows', () => {
  it('hides a departed row when the holder is connected and lists the live copy', () => {
    const rows = page([
      { id: 'x', updated_at: 1_000, move: departed('install-server', 'y') },
      { id: 'other', updated_at: 900 },
    ])
    const holder = { rows: [{ id: 'y', updatedAt: 2_000, move: arrived('install-mac', 'x', 1_000) }] }
    expect(ids(projectPageRows('mac', rows, machines(holder)))).toEqual(['other'])
  })

  it('keeps a departed row, with its banner, when the holder is not connected', () => {
    const rows = page([{ id: 'x', updated_at: 1_000, move: departed('install-server', 'y') }])
    expect(ids(projectPageRows('mac', rows, machines({ connected: false })))).toEqual(['x'])
  })

  it('keeps both copies of a diverged pair', () => {
    const rows = page([{ id: 'x', updated_at: 60_000 }])
    const holder = { rows: [{ id: 'y', updatedAt: 70_000, move: arrived('install-mac', 'x', 1_000) }] }
    const result = projectPageRows('mac', rows, machines(holder))
    expect(ids(result)).toEqual(['x'])
    expect([...result.diverged]).toContain('mac:x')
  })

  it('reads this page rows over the cached copy of the same chat', () => {
    const rows = page([{ id: 'x', updated_at: 1_000, move: departed('install-server', 'y') }])
    const staleCache = [{ id: 'x', updatedAt: 1_000 }]
    expect(ids(projectPageRows('mac', rows, machines({}, staleCache)))).toEqual([])
  })

  it('never matches a connection with no install id', () => {
    const rows = page([{ id: 'x', updated_at: 1_000, move: departed('install-server', 'y') }])
    const holder = {
      installId: undefined,
      rows: [{ id: 'y', updatedAt: 2_000, move: arrived('install-mac', 'x', 1_000) }],
    }
    expect(ids(projectPageRows('mac', rows, machines(holder)))).toEqual(['x'])
  })
})
