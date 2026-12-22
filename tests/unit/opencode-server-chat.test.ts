import { afterEach, describe, expect, it, vi } from 'vitest'
import { OpencodeChat, STOP_DEADLINE_MS } from '../../src/main/provider/adapters/opencode/server/chat'
import { OpencodeServerAdapter } from '../../src/main/provider/adapters/opencode/server/adapter'
import type { RuntimeEvent, SessionStartOpts } from '../../src/main/provider/types'
import { fakeOpencodeServer, SESSION, type FakeOpencodeServer } from './helpers/fake-opencode-server'

vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))

const chats: OpencodeChat[] = []
afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(chats.splice(0).map((chat) => chat.close()))
})

async function setup(
  opts: Partial<SessionStartOpts> = {},
  resumeId: string | null = null,
  prepare?: (s: FakeOpencodeServer) => void,
) {
  const servers: FakeOpencodeServer[] = []
  const events: RuntimeEvent[] = []
  const chat = new OpencodeChat(
    { threadId: 't', provider: 'opencode', cwd: '/p', model: 'acme/big/high', ...opts },
    resumeId,
    (event) => events.push(event),
    {
      start: async () => {
        const fake = await fakeOpencodeServer()
        prepare?.(fake)
        servers.push(fake)
        return fake.server
      },
      signInCommand: () => 'SIGN-IN',
      onFirstPrompt: vi.fn(async () => {}),
    },
  )
  chats.push(chat)
  await chat.start()
  const of = (type: RuntimeEvent['type']) => events.filter((event) => event.type === type)
  const until = (type: RuntimeEvent['type'], count = 1) =>
    vi.waitFor(() => expect(of(type).length).toBeGreaterThanOrEqual(count), { timeout: 5000 })
  const prompts = () => servers.flatMap((s) => s.calls.filter((c) => c.path.endsWith('/prompt')).map((c) => c.body))
  return { chat, servers, events, of, until, prompts }
}

function beginTurn(fake: FakeOpencodeServer) {
  fake.push('session.execution.started')
  fake.push('session.inbox.delivered', { inboxID: 'msg_1' })
}

describe('an OpenCode 2.x chat', () => {
  it('creates a session where every tool is denied, on the picked model', async () => {
    const { servers, of } = await setup()
    const created = servers[0].calls.find((c) => c.method === 'POST' && c.path === '/api/session')
    expect(created?.body).toEqual({
      location: { directory: '/p' },
      permissions: [{ action: '*', resource: '*', effect: 'deny' }],
      model: { providerID: 'acme', id: 'big', variant: 'high' },
    })
    expect(of('session')).toEqual([{ type: 'session', threadId: 't', sessionId: SESSION }])
    expect(of('model.variants')).toEqual([
      expect.objectContaining({ modelId: 'acme/big', availableVariants: ['high'], currentVariant: 'high' }),
    ])
  })

  it('denies every tool again on resume, and drops messages the last server never read', async () => {
    const { chat, servers, of } = await setup({}, SESSION, (fake) => fake.inbox.push({ id: 'msg_old' }))
    expect(chat.resumed).toBe(true)
    expect(of('session')).toEqual([])
    const calls = servers[0].calls.map((c) => `${c.method} ${c.path}`)
    expect(calls).toContain('DELETE /api/session/ses_1/inbox/msg_old')
    expect(servers[0].calls.find((c) => c.method === 'PATCH')?.body).toEqual({
      permissions: [{ action: '*', resource: '*', effect: 'deny' }],
    })
  })

  it('starts a new session with the visible conversation when the old one is gone', async () => {
    const { chat, servers, of, prompts } = await setup({ portableHistory: async () => 'EARLIER' }, SESSION, (fake) =>
      fake.faults.set('GET /api/session/ses_1', 404),
    )
    expect(of('error')).toHaveLength(1)
    await chat.send({ message: 'hi' }, undefined)
    expect(JSON.stringify(prompts()[0])).toContain('EARLIER')
    expect(servers).toHaveLength(1)
  })

  it('ends a turn once, with its text and tokens', async () => {
    const { chat, servers, of, until } = await setup()
    await chat.send({ message: 'hi' }, undefined)
    const [fake] = servers
    // The end of an earlier run, before OpenCode read this message.
    fake.push('session.execution.succeeded')
    beginTurn(fake)
    fake.push('session.step.started', { model: { providerID: 'acme', id: 'big' } })
    fake.push('session.text.delta', { assistantMessageID: 'm', ordinal: 0, delta: 'yo' }, { live: true })
    fake.push('session.text.ended', { assistantMessageID: 'm', ordinal: 0, text: 'yo' })
    fake.push('session.step.ended', {
      tokens: { input: 7, output: 2, reasoning: 1, cache: { read: 3, write: 0 } },
      cost: 0.5,
    })
    fake.push('session.execution.succeeded')
    await until('turn.completed')
    expect(of('content')).toEqual([expect.objectContaining({ text: 'yo', append: true })])
    expect(of('turn.completed')).toEqual([
      expect.objectContaining({
        inputTokens: 10,
        outputTokens: 3,
        turnUsage: expect.objectContaining({ costUsd: 0.5, model: 'acme/big' }),
      }),
    ])
    expect(of('context_window')).toEqual([expect.objectContaining({ usedTokens: 13, maxTokens: 1000 })])
    expect(chat.session.status).toBe('idle')
  })

  it('catches up after the stream drops', async () => {
    const { chat, servers, of, until } = await setup()
    await chat.send({ message: 'hi' }, undefined)
    const [fake] = servers
    beginTurn(fake)
    fake.push('session.text.delta', { assistantMessageID: 'm', ordinal: 0, delta: 'a' }, { live: true })
    await until('content')
    fake.dropStreams()
    fake.push('session.text.ended', { assistantMessageID: 'm', ordinal: 0, text: 'abc' }, { silent: true })
    fake.push('session.execution.succeeded', {}, { silent: true })
    await until('turn.completed')
    expect(of('content').at(-1)).toMatchObject({ text: 'abc' })
    expect(of('turn.completed')).toHaveLength(1)
  })

  it('holds queued messages and starts them together', async () => {
    const { chat, servers, of, until, prompts } = await setup()
    await chat.send({ message: 'one' }, undefined)
    await chat.send({ message: 'two', id: 'q2' }, 'queue')
    await chat.send({ message: 'three', id: 'q3' }, 'queue')
    beginTurn(servers[0])
    servers[0].push('session.execution.succeeded')
    await until('turn.dequeued', 2)
    expect(of('turn.dequeued')).toMatchObject([
      { messageId: 'q2', reason: 'started' },
      { messageId: 'q3', reason: 'promoted' },
    ])
    expect(prompts()).toHaveLength(2)
    expect(JSON.stringify(prompts()[1])).toContain('three')
  })

  it('stops a turn and holds the queue', async () => {
    const { chat, servers, of, until } = await setup()
    await chat.send({ message: 'one' }, undefined)
    await chat.send({ message: 'two', id: 'q2' }, 'queue')
    beginTurn(servers[0])
    await chat.interrupt()
    servers[0].push('session.execution.interrupted', { reason: 'user' })
    await until('turn.completed')
    expect(of('turn.queue-held')).toMatchObject([{ held: true }])
    expect(of('turn.dequeued')).toEqual([])
    expect(of('error')).toEqual([])
    expect(await chat.resumeQueue()).toBe(true)
    await until('turn.dequeued')
  })

  it('kills a server that ignores Stop, and resumes the session on a new one', async () => {
    const { chat, servers, of, until, prompts } = await setup()
    await chat.send({ message: 'one' }, undefined)
    beginTurn(servers[0])
    servers[0].faults.set('POST /api/session/ses_1/interrupt', 'hang')
    const before = Date.now()
    await chat.interrupt()
    await until('turn.completed')
    expect(Date.now() - before).toBeLessThan(STOP_DEADLINE_MS + 1500)
    expect(servers[0].child.signals).toContain('SIGTERM')
    expect(of('error')).toEqual([])
    await chat.send({ message: 'two' }, undefined)
    expect(servers).toHaveLength(2)
    expect(servers[1].calls.some((c) => c.method === 'GET' && c.path === '/api/session/ses_1')).toBe(true)
    expect(prompts()).toHaveLength(2)
  })

  it('ends the turn when the server dies, and starts again on the next message', async () => {
    const { chat, servers, of, until } = await setup()
    await chat.send({ message: 'one' }, undefined)
    beginTurn(servers[0])
    servers[0].crash()
    await until('turn.completed')
    expect(of('error')).toHaveLength(1)
    expect(chat.session.status).toBe('error')
    await chat.send({ message: 'two' }, undefined)
    expect(servers).toHaveLength(2)
    expect(chat.session.status).toBe('running')
  })

  it('ends a turn that waits for a far retry as a usage limit', async () => {
    const { chat, servers, of, until } = await setup()
    await chat.send({ message: 'one' }, undefined)
    beginTurn(servers[0])
    const at = Date.now() + 900_000
    servers[0].push('session.retry.scheduled', { attempt: 1, at: Date.now() + 5000, error: { message: 'soon' } })
    servers[0].push('session.retry.scheduled', { attempt: 2, at, error: { message: 'Rate limited' } })
    await vi.waitFor(() => expect(servers[0].calls.some((c) => c.path.endsWith('/interrupt'))).toBe(true))
    servers[0].push('session.execution.interrupted', { reason: 'user' })
    await until('turn.completed')
    expect(of('error')).toMatchObject([{ message: 'Rate limited', usageLimitRow: { agent: 'OpenCode', resetAt: at } }])
    expect(of('turn.completed')).toMatchObject([{ limit: { limitClass: 'usage_limit', resetAt: at } }])
  })

  it('keeps a message a signed-out account refused, and sends it from a new server', async () => {
    const { chat, servers, of, until, prompts } = await setup()
    await chat.send({ message: 'one' }, undefined)
    beginTurn(servers[0])
    servers[0].push('session.execution.failed', { error: { type: 'provider.auth', message: 'No key.' } })
    await until('turn.completed')
    expect(of('error')).toMatchObject([
      { signedOut: true, message: expect.stringMatching(/^No key\. OpenCode 2 chats .*own sign-in.*`SIGN-IN`/) },
    ])
    await chat.send({ message: 'two' }, undefined)
    expect(servers).toHaveLength(2)
    expect(JSON.stringify(prompts()[1])).toMatch(/one.*two/)
  })

  it('says how to sign in when OpenCode does not list the model, as without a sign-in for its provider', async () => {
    const { chat, servers, of, until } = await setup()
    const failed = { error: { type: 'provider.no-route', message: 'Model unavailable: acme/big' } }
    await chat.send({ message: 'one' }, undefined)
    beginTurn(servers[0])
    servers[0].push('session.execution.failed', failed)
    await until('turn.completed')
    // The model is there, so this is some other failure.
    expect(of('error')).toEqual([expect.not.objectContaining({ signedOut: true })])
    await chat.setModel('other/big')
    await chat.send({ message: 'two' }, undefined)
    beginTurn(servers[0])
    servers[0].push('session.execution.failed', failed)
    await until('turn.completed', 2)
    expect(of('error').at(-1)).toMatchObject({
      signedOut: true,
      message: expect.stringMatching(/^Model unavailable: acme\/big\. .*`SIGN-IN`/),
    })
  })

  it('refuses a message OpenCode did not take', async () => {
    const { chat, servers, of } = await setup()
    servers[0].faults.set('POST /api/session/ses_1/prompt', 400)
    await expect(chat.send({ message: 'one' }, undefined)).rejects.toMatchObject({ name: 'TurnNotAcceptedError' })
    expect(of('turn.completed')).toEqual([])
    expect(chat.session.status).toBe('idle')
  })

  it('sends the images of a message', async () => {
    const { chat, prompts } = await setup()
    await chat.send({ message: 'look', images: [{ url: 'data:image/png;base64,AA==' }] }, undefined)
    expect(prompts()).toEqual([{ text: 'look', files: [{ uri: 'data:image/png;base64,AA==', name: 'image-1' }] }])
  })

  it('counts a turn OpenCode starts by itself', async () => {
    const { servers, of, until } = await setup()
    servers[0].push('session.execution.started')
    await until('status', 3)
    expect(of('status').at(-1)).toMatchObject({ status: 'running', newTurn: true })
    servers[0].push('session.execution.succeeded')
    await until('turn.completed')
  })
})

describe('Stop while a server starts for the message', () => {
  const dead = async (opts: Partial<SessionStartOpts> = {}, prepare?: (s: FakeOpencodeServer) => void) => {
    const all = await setup(opts, SESSION, prepare)
    all.servers[0].crash()
    await vi.waitFor(async () => expect(await all.chat.idleHolds()).toContain('no_process'))
    return all
  }

  it('sends nothing, and the next message goes out alone', async () => {
    const { chat, prompts, of, servers } = await dead()
    const sent = chat.send({ message: 'one' }, undefined)
    const refused = expect(sent).rejects.toThrow('Stopped.')
    await chat.interrupt()
    await refused
    expect(prompts()).toEqual([])
    expect(chat.session.status).toBe('idle')
    expect(of('turn.completed')).toEqual([])
    await chat.send({ message: 'two' }, undefined)
    expect(prompts()).toMatchObject([{ text: 'two' }])
    // The server that came up meanwhile is used.
    expect(servers).toHaveLength(2)
  })

  it.each([
    ['the user stopped it', 'Stopped.'],
    ['the server does not start', 'no session'],
  ])('holds what was queued behind it when %s, and Resume sends that', async (_name, reason) => {
    const stop = reason === 'Stopped.'
    let broken = false
    const { chat, prompts, of } = await dead({}, (fake) => broken && fake.faults.set('GET /api/model', 500))
    broken = !stop
    const refused = expect(chat.send({ message: 'one' }, undefined)).rejects.toThrow()
    if (stop) await chat.interrupt()
    await chat.send({ id: 'q1', message: 'two' }, 'queue')
    await refused
    broken = false
    expect(of('turn.queue-held')).toEqual([
      { type: 'turn.queue-held', threadId: 't', held: true, reason: stop ? reason : expect.any(String) },
    ])
    expect(await chat.resumeQueue()).toBe(true)
    await vi.waitFor(() => expect(prompts()).toMatchObject([{ text: 'two' }]))
  })

  it('reports a queued message that cannot start once', async () => {
    const { chat, servers, of, until } = await setup()
    await chat.send({ message: 'one' }, undefined)
    beginTurn(servers[0])
    await chat.send({ id: 'q1', message: '/review' }, 'queue')
    await chat.send({ id: 'q2', message: 'three' }, 'queue')
    servers[0].faults.set('POST /api/session/ses_1/command', 500)
    servers[0].push('session.execution.succeeded')
    await until('turn.queue-held')
    expect(of('turn.queue-held')).toHaveLength(1)
    expect(of('error')).toHaveLength(1)
  })

  it('also while it reads the visible conversation, which the next message still carries', async () => {
    let read = (_text: string) => {}
    const portableHistory = vi.fn(() => new Promise<string>((done) => (read = done)))
    const { chat, prompts } = await setup({ portableHistory }, SESSION, (fake) =>
      fake.faults.set('GET /api/session/ses_1', 404),
    )
    const refused = expect(chat.send({ message: 'one' }, undefined)).rejects.toThrow('Stopped.')
    await vi.waitFor(() => expect(portableHistory).toHaveBeenCalled())
    await chat.interrupt()
    read('EARLIER')
    await refused
    expect(prompts()).toEqual([])
    portableHistory.mockResolvedValue('EARLIER')
    await chat.send({ message: 'two' }, undefined)
    expect(JSON.stringify(prompts())).toContain('EARLIER')
  })
})

describe('what keeps an idle server running', () => {
  it('is nothing in an idle chat', async () => {
    const { chat } = await setup()
    expect(await chat.idleHolds()).toEqual([])
  })

  it('is a message on its way, a turn, a held message and a card', async () => {
    const { chat, servers, until } = await setup()
    const sent = chat.send({ message: 'one' }, undefined)
    expect(await chat.idleHolds()).toEqual(['turn'])
    await sent
    beginTurn(servers[0])
    await chat.send({ message: 'two', id: 'q' }, 'queue')
    expect(await chat.idleHolds()).toEqual(['turn', 'queued'])
    servers[0].ask({ action: 'docs_search' })
    await until('request.opened')
    expect(await chat.idleHolds()).toEqual(['turn', 'queued', 'card'])
  })

  it('is a message a signed-out account refused', async () => {
    const { chat, servers, until } = await setup()
    await chat.send({ message: 'hi' }, undefined)
    beginTurn(servers[0])
    servers[0].push('session.execution.failed', { error: { type: 'provider.auth', message: 'no key' } })
    await until('turn.completed')
    expect(await chat.idleHolds()).toEqual(['no_process', 'kept_message'])
  })

  it('is background work OpenCode still runs, or that it cannot list', async () => {
    const { chat, servers } = await setup()
    servers[0].jobs.push({ id: 'j1', kind: 'shell', status: 'completed' })
    expect(await chat.idleHolds()).toEqual([])
    servers[0].jobs.push({ id: 'j2', kind: 'shell', status: 'running' })
    expect(await chat.idleHolds()).toEqual(['background_command'])
    servers[0].faults.set('GET /api/experimental/job', 500)
    await expect(chat.idleHolds()).rejects.toThrow()
  })

  it('is not known for a chat that never started', async () => {
    expect(await new OpencodeServerAdapter().idleHolds('none')).toBeNull()
  })
})
