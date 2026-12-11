import cases from '../../../../../tests/fixtures/chat-move-cases.json'
import { moveBanner, parseMoveField, phoneMoveVisibility, type PhoneMoveMachine } from '../chat-move'

/** Each install id of a fixture case is one phone connection, `c-<installId>`. */
function machinesOf(c: (typeof cases.visibility)[number]): PhoneMoveMachine[] {
  const installIds = new Set([...c.rows.map((r) => r.installId), ...c.connected])
  return [...installIds].map((installId) => ({
    connectionId: `c-${installId}`,
    installId,
    connected: c.connected.includes(installId),
    rows: c.rows
      .filter((r) => r.installId === installId)
      .map((r) => ({ id: r.id, updatedAt: r.updatedAt, move: r.move })),
  }))
}

const keys = (pairs: string[][]) => pairs.map(([installId, id]) => `c-${installId}:${id}`).sort()

describe('iOS chat-move shared fixture: visibility', () => {
  for (const c of cases.visibility) {
    it(c.name, () => {
      const { hidden, diverged } = phoneMoveVisibility(machinesOf(c))
      expect([...hidden].sort()).toEqual(keys(c.hidden))
      expect([...diverged].sort()).toEqual(keys(c.diverged))
    })
  }

  it('never matches a connection whose install id is unknown', () => {
    const c = cases.visibility[0]
    const machines = machinesOf(c).map((m) => (m.installId === 'laptop-b' ? { ...m, installId: null } : m))
    expect([...phoneMoveVisibility(machines).hidden]).toEqual([])
  })
})

describe('parseMoveField', () => {
  it('reads a well formed field', () => {
    expect(
      parseMoveField({
        state: 'departed',
        movedTo: { installId: 'laptop-b', conversationId: 'agent_9', label: 'Studio' },
        movedFrom: null,
      }),
    ).toEqual({ state: 'departed', movedTo: { installId: 'laptop-b', conversationId: 'agent_9', label: 'Studio' } })
  })

  it.each([
    ['null', null],
    ['a string', 'departed'],
    ['an array', ['departed']],
    ['an unknown state only', { state: 'gone' }],
    ['a movedTo without install id', { movedTo: { conversationId: 'agent_9' } }],
    ['a movedFrom without movedAt', { movedFrom: { installId: 'a', conversationId: 'b' } }],
  ])('reads %s as absent', (_name, raw) => {
    expect(parseMoveField(raw)).toBeUndefined()
  })

  it('keeps the valid parts and drops the malformed ones', () => {
    expect(parseMoveField({ state: 'departing', movedTo: { installId: 7 } })).toEqual({ state: 'departing' })
  })
})

describe('moveBanner', () => {
  const holders = [{ connectionId: 'c-b', installId: 'laptop-b' }]

  it('is null for a chat that did not leave', () => {
    expect(moveBanner(undefined, holders)).toBeNull()
    expect(moveBanner({ state: 'pending' }, holders)).toBeNull()
  })

  it('names the target and opens it on the connection that holds it', () => {
    expect(
      moveBanner(
        { state: 'departed', movedTo: { installId: 'laptop-b', conversationId: 'agent_9', label: 'Studio' } },
        holders,
      ),
    ).toEqual({ text: 'Moved to Studio', open: { connectionId: 'c-b', conversationId: 'agent_9' } })
  })

  it('offers no action when no connection holds the target or the chat id is unknown', () => {
    expect(moveBanner({ state: 'departed', movedTo: { installId: 'laptop-z', conversationId: 'x' } }, holders)).toEqual(
      { text: 'Moved to another machine', open: null },
    )
    expect(
      moveBanner({ state: 'departed', movedTo: { installId: 'laptop-b', conversationId: null } }, holders)?.open,
    ).toBeNull()
  })

  it('says it is moving while it departs', () => {
    expect(moveBanner({ state: 'departing' }, holders)).toEqual({ text: 'Moving to another machine', open: null })
  })
})
