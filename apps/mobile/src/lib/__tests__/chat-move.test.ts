import cases from '../../../../../tests/fixtures/chat-move-cases.json'
import {
  isMoveReadOnly,
  moveBanner,
  parseMoveField,
  phoneMoveVisibility,
  phoneSendRoute,
  type PhoneMoveMachine,
} from '../chat-move'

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
    ).toEqual({
      text: 'Moved to Studio. Messages you send go there.',
      open: { connectionId: 'c-b', conversationId: 'agent_9' },
    })
  })

  it('offers no action when no connection holds the target or the chat id is unknown', () => {
    expect(moveBanner({ state: 'departed', movedTo: { installId: 'laptop-z', conversationId: 'x' } }, holders)).toEqual(
      { text: 'Moved to another machine. Messages you send go there.', open: null },
    )
    expect(
      moveBanner({ state: 'departed', movedTo: { installId: 'laptop-b', conversationId: null } }, holders)?.open,
    ).toBeNull()
  })

  it('says it is moving while it departs', () => {
    expect(moveBanner({ state: 'departing' }, holders)).toEqual({ text: 'Moving to another machine', open: null })
  })
})

describe('phoneSendRoute', () => {
  const departed = {
    state: 'departed' as const,
    movedTo: { installId: 'laptop-b', conversationId: 'agent_9', label: 'Studio' },
  }
  const b = { connectionId: 'c-b', installId: 'laptop-b', connected: true }

  it('sends here for a chat that did not leave', () => {
    expect(phoneSendRoute(undefined, [b])).toEqual({ kind: 'here' })
    expect(phoneSendRoute({ state: 'pending' }, [b])).toEqual({ kind: 'here' })
  })

  it('needs no route while the chat departs: the composer is hidden', () => {
    expect(isMoveReadOnly({ state: 'departing' })).toBe(true)
    expect(isMoveReadOnly(departed)).toBe(false)
    expect(phoneSendRoute({ state: 'departing' }, [b])).toEqual({ kind: 'here' })
  })

  it('sends here when the copy on the other machine is not known yet', () => {
    expect(
      phoneSendRoute({ state: 'departed', movedTo: { installId: 'laptop-b', conversationId: null } }, [b]),
    ).toEqual({ kind: 'here' })
  })

  it('sends a departed chat to the connection that holds it now', () => {
    expect(phoneSendRoute(departed, [{ connectionId: 'c-a', installId: 'laptop-a', connected: true }, b])).toEqual({
      kind: 'holder',
      connectionId: 'c-b',
      conversationId: 'agent_9',
    })
  })

  it('prefers a connected route when two connections reach the same machine', () => {
    const down = { connectionId: 'c-b1', installId: 'laptop-b', connected: false }
    expect(phoneSendRoute(departed, [down, { ...b, connectionId: 'c-b2' }])).toEqual({
      kind: 'holder',
      connectionId: 'c-b2',
      conversationId: 'agent_9',
    })
  })

  it('keeps the message when the holder is not connected', () => {
    expect(phoneSendRoute(departed, [{ ...b, connected: false }])).toEqual({
      kind: 'unreachable',
      label: 'Studio',
      notice: 'Studio is not reachable from this phone. Your message is kept.',
    })
  })

  it('keeps the message when no connection has the install id', () => {
    const unknown = { ...departed, movedTo: { installId: 'laptop-z', conversationId: 'x' } }
    expect(phoneSendRoute(unknown, [b, { connectionId: 'c-n', installId: null, connected: true }])).toEqual({
      kind: 'unreachable',
      label: 'The other machine',
      notice: 'The other machine is not reachable from this phone. Your message is kept.',
    })
  })
})
