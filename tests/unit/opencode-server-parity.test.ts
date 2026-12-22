import { afterEach, describe, expect, it, vi } from 'vitest'
import { OpencodeChat } from '../../src/main/provider/adapters/opencode/server/chat'
import type { RuntimeEvent, SessionStartOpts } from '../../src/main/provider/types'
import { fakeOpencodeServer, type FakeOpencodeServer } from './helpers/fake-opencode-server'

vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))

const chats: OpencodeChat[] = []
afterEach(async () => {
  await Promise.all(chats.splice(0).map((chat) => chat.close()))
})

async function setup(opts: Partial<SessionStartOpts> = {}) {
  const servers: FakeOpencodeServer[] = []
  const events: RuntimeEvent[] = []
  const chat = new OpencodeChat(
    { threadId: 't', provider: 'opencode', cwd: '/p', model: 'acme/big', ...opts },
    null,
    (event) => events.push(event),
    {
      start: async () => {
        const fake = await fakeOpencodeServer()
        servers.push(fake)
        return fake.server
      },
      onFirstPrompt: async () => {},
    },
  )
  chats.push(chat)
  await chat.start()
  await vi.waitFor(() => expect(chat.listSkills()).toHaveLength(3))
  const of = <T extends RuntimeEvent['type']>(type: T) =>
    events.filter((event): event is Extract<RuntimeEvent, { type: T }> => event.type === type)
  const until = (type: RuntimeEvent['type'], count = 1) =>
    vi.waitFor(() => expect(of(type).length).toBeGreaterThanOrEqual(count), { timeout: 4000 })
  const sent = (route: string) =>
    servers.flatMap((s) => s.calls.filter((c) => c.method === 'POST' && c.path.endsWith(route)).map((c) => c.body))
  /** A turn OpenCode works on. */
  const running = async () => {
    await chat.send({ message: 'go' }, undefined)
    servers[0].push('session.execution.started')
    servers[0].push('session.inbox.delivered', { inboxID: 'msg_1' })
  }
  return { chat, fake: servers[0], servers, of, until, sent, running }
}

const QUESTION = {
  id: 'frm_1',
  sessionID: 'ses_1',
  title: 'Questions',
  metadata: { kind: 'question' },
  fields: [
    {
      key: 'q0',
      type: 'string',
      title: 'Color',
      description: 'Which?',
      options: [{ value: 'A', label: 'A', description: 'a' }],
    },
    {
      key: 'q1',
      type: 'multiselect',
      title: 'Many',
      description: 'Which ones?',
      options: [{ value: 'X', label: 'X' }],
    },
    { key: 'q2', type: 'string', title: 'Skip', description: 'Maybe?', options: [] },
  ],
}

describe('questions', () => {
  it('shows them on the question card and sends the answers back', async () => {
    const { chat, fake, of, until, sent, running } = await setup()
    await running()
    fake.askForm(QUESTION)
    await until('question.asked')
    expect(of('question.asked')[0]).toMatchObject({
      requestId: 'frm_1',
      questions: [
        {
          id: 'q0',
          header: 'Color',
          question: 'Which?',
          multiSelect: false,
          options: [{ label: 'A', description: 'a' }],
        },
        { id: 'q1', multiSelect: true },
        { id: 'q2', options: [] },
      ],
    })
    expect(chat.hasPendingRequest()).toBe(true)
    await chat.answerQuestion('frm_1', [['typed'], ['X', 'Y'], []])
    expect(sent('/frm_1/reply')).toEqual([{ answer: { q0: 'typed', q1: ['X', 'Y'] } }])
    expect(of('question.answered')).toHaveLength(1)
    expect(chat.hasPendingRequest()).toBe(false)
  })

  it('keeps the card when the answer does not get through, and expires it when the question is gone', async () => {
    const { chat, fake, of, until, running } = await setup()
    await running()
    fake.askForm(QUESTION)
    await until('question.asked')
    fake.faults.set('POST /api/session/ses_1/form/frm_1/reply', 500)
    await expect(chat.answerQuestion('frm_1', [['A']])).rejects.toThrow()
    expect(chat.hasPendingRequest()).toBe(true)
    fake.faults.clear()
    fake.dropForm('frm_1')
    await chat.answerQuestion('frm_1', [['A']])
    expect(of('request.expired')).toMatchObject([{ requestId: 'frm_1' }])
  })

  it('expires on Stop, and turns down a form that is not a question', async () => {
    const { chat, fake, of, until, running } = await setup()
    await running()
    fake.askForm(QUESTION)
    await until('question.asked')
    await chat.interrupt()
    expect(of('request.expired')).toMatchObject([{ requestId: 'frm_1', reason: 'Stopped.' }])
    fake.askForm({
      id: 'frm_2',
      sessionID: 'global',
      title: 'Sign in',
      fields: [{ key: 'u', type: 'external', url: 'x' }],
    })
    await vi.waitFor(() =>
      expect(fake.calls).toContainEqual(
        expect.objectContaining({ method: 'DELETE', path: '/api/session/global/form/frm_2' }),
      ),
    )
    expect(of('question.asked')).toHaveLength(1)
  })

  it('reads the open ones again after a lost stream', async () => {
    const { fake, of, until, running } = await setup()
    await running()
    fake.askForm(QUESTION)
    await until('question.asked')
    fake.dropStreams()
    fake.dropForm('frm_1')
    fake.askForm({ ...QUESTION, id: 'frm_3' })
    await until('question.asked', 2)
    expect(of('request.expired')).toMatchObject([{ requestId: 'frm_1' }])
  })
})

describe('commands and skills', () => {
  it('lists them, and sends each as what it is', async () => {
    const { chat, fake, sent, until } = await setup()
    expect(chat.listSkills().map((s) => s.name)).toEqual(['compact', 'review', 'pdf'])
    fake.setActive(true)
    await chat.send({ message: '/review the diff' }, undefined)
    expect(sent('/command')).toEqual([{ name: 'review', text: 'the diff' }])
    fake.push('session.inbox.delivered', { inboxID: 'x' })
    fake.push('session.execution.succeeded')
    await until('turn.completed')
    await chat.send({ message: '/pdf read a.pdf' }, undefined)
    expect(sent('/prompt')).toEqual([{ text: 'read a.pdf', skills: [{ id: 'pdf' }] }])
  })

  it('leaves an unknown command and a path as text', async () => {
    const { chat, sent } = await setup()
    await chat.send({ message: '/etc/hosts is broken' }, undefined)
    expect(sent('/prompt')).toEqual([{ text: '/etc/hosts is broken' }])
  })

  it('ends a command that started nothing', async () => {
    const { chat, of } = await setup()
    await chat.send({ message: '/review' }, undefined)
    expect(of('turn.completed')).toHaveLength(1)
    expect(chat.session.status).toBe('idle')
  })

  it('runs no command in plan mode, where its shell lines would not ask, and keeps the server', async () => {
    const { chat, sent, servers } = await setup({ runtimeMode: 'plan' })
    await expect(chat.send({ message: '/review' }, undefined)).rejects.toThrow(/plan mode/)
    expect(sent('/command')).toEqual([])
    await chat.send({ message: 'hi' }, undefined)
    expect(servers).toHaveLength(1)
  })

  it("passes on a command's own refusal and keeps the server", async () => {
    const { chat, fake, servers } = await setup()
    fake.faults.set('POST /api/session/ses_1/command', 500)
    await expect(chat.send({ message: '/review' }, undefined)).rejects.toThrow('fault 500')
    await chat.send({ message: 'hi' }, undefined)
    expect(servers).toHaveLength(1)
  })

  it('compacts on /compact and shows one row', async () => {
    const { chat, fake, of, until, sent } = await setup()
    await chat.send({ message: '/compact' }, undefined)
    expect(sent('/compact')).toHaveLength(1)
    fake.push('session.inbox.delivered', { inboxID: 'msg_1' })
    fake.push('session.compaction.started', { reason: 'manual', inputID: 'msg_1' })
    await until('content')
    await expect(chat.send({ message: 'wait' }, 'steer')).rejects.toThrow()
    fake.push('session.compaction.ended', { reason: 'manual', text: 'secret summary' })
    fake.push('session.execution.succeeded')
    await until('turn.completed')
    const rows = of('content')
    expect(new Set(rows.map((r) => r.messageId)).size).toBe(1)
    expect(rows.at(-1)?.text).toBe('Context compacted')
    expect(of('status').flatMap((s) => (s.compacting === undefined ? [] : [s.compacting]))).toEqual([true, false])
  })
})

describe('steering', () => {
  it('holds a queued message that Stop caught on its way into the turn', async () => {
    const { chat, fake, of, sent, running, until } = await setup()
    await running()
    await chat.send({ id: 'q1', message: 'later', runtimeMode: 'auto' }, 'queue')
    let modeSet = () => {}
    vi.spyOn(chat, 'setRuntimeMode').mockReturnValueOnce(new Promise((done) => (modeSet = done)))
    const refused = expect(chat.promote('q1')).rejects.toThrow('Stopped.')
    await chat.interrupt()
    modeSet()
    await refused
    fake.push('session.execution.interrupted')
    await until('turn.completed')
    expect(of('turn.queue-held')).toMatchObject([{ held: true, reason: 'Stopped.' }])
    expect(sent('/prompt')).toHaveLength(1)
  })

  it.each(['/review now', '/compact'])('does not send %s when Stop came while its mode was set', async (message) => {
    const { chat, sent, running } = await setup()
    await running()
    let modeSet = () => {}
    vi.spyOn(chat, 'setRuntimeMode').mockReturnValue(new Promise((done) => (modeSet = done)))
    const refused = expect(chat.send({ message, runtimeMode: 'auto' }, 'steer')).rejects.toThrow('Stopped.')
    await chat.interrupt()
    modeSet()
    await refused
    expect([...sent('/command'), ...sent('/compact')]).toEqual([])
  })

  it('hands a message to the running turn, which ends once', async () => {
    const { chat, fake, of, until, sent, running } = await setup()
    await running()
    await chat.send({ message: 'also this' }, 'steer')
    expect(sent('/prompt').at(-1)).toEqual({ text: 'also this', delivery: 'steer' })
    fake.push('session.inbox.delivered', { inboxID: 'msg_2' })
    fake.push('session.execution.succeeded')
    await until('turn.completed')
    expect(of('turn.completed')).toHaveLength(1)
    await chat.send({ message: 'next' }, undefined)
    expect(sent('/prompt').at(-1)).toEqual({ text: 'next' })
  })

  it('takes a message it never read back on Stop, and sends it with the next one', async () => {
    const { chat, fake, until, sent, running } = await setup()
    await running()
    await chat.send({ message: 'late' }, 'steer')
    await chat.interrupt()
    fake.push('session.execution.interrupted', { reason: 'user' })
    await until('turn.completed')
    await vi.waitFor(() =>
      expect(fake.calls).toContainEqual(
        expect.objectContaining({ method: 'DELETE', path: '/api/session/ses_1/inbox/msg_2' }),
      ),
    )
    await chat.send({ message: 'next' }, undefined)
    const { text } = sent('/prompt').at(-1) as { text: string }
    expect(text.indexOf('late')).toBeGreaterThanOrEqual(0)
    expect(text.indexOf('next')).toBeGreaterThan(text.indexOf('late'))
  })

  it('keeps it when the server dies too', async () => {
    const { chat, fake, until, sent, running } = await setup()
    await running()
    await chat.send({ message: 'late' }, 'steer')
    fake.crash()
    await until('turn.completed')
    await chat.send({ message: 'next' }, undefined)
    expect((sent('/prompt').at(-1) as { text: string }).text).toContain('late')
  })

  it.each(['resume', 'next message'])(
    'never makes it the text of a command the agent did not run (%s)',
    async (how) => {
      const { chat, fake, servers, of, until, sent } = await setup()
      const begun = (server: FakeOpencodeServer) => {
        server.push('session.execution.started', {}, { live: true })
        server.push('session.inbox.delivered', { inboxID: 'x' }, { live: true })
      }
      fake.setActive(true)
      await chat.send({ message: '/review now' }, undefined)
      begun(fake)
      await chat.send({ message: 'rm -rf x' }, 'steer')
      fake.push('session.execution.failed', { error: { type: 'provider.auth', message: 'No key.' } })
      await until('turn.completed')
      if (how === 'next message') {
        await chat.send({ message: 'next' }, undefined)
        expect((sent('/prompt').at(-1) as { text: string }).text).toMatch(/rm -rf x[^]*next/)
      } else {
        expect(await chat.resumeQueue()).toBe(true)
        expect(sent('/command').at(-1)).toMatchObject({ name: 'review', text: 'now' })
        await vi.waitFor(() => expect(sent('/prompt')).toHaveLength(2), { timeout: 4000 })
        expect(sent('/prompt').at(-1)).toEqual({ text: 'rm -rf x' })
        begun(servers[1])
        servers[1].push('session.execution.succeeded', {}, { live: true })
        await until('turn.completed', 3)
        expect(of('status').filter((s) => s.newTurn)).toHaveLength(2)
        expect(await chat.resumeQueue()).toBe(false)
      }
      expect(JSON.stringify(sent('/command'))).not.toContain('rm -rf')
    },
  )

  it('sends a queued message now', async () => {
    const { chat, of, sent, running } = await setup()
    await running()
    await chat.send({ id: 'q1', message: 'queued' }, 'queue')
    expect(await chat.promote('nope')).toBe(false)
    expect(await chat.promote('q1')).toBe(true)
    expect(sent('/prompt').at(-1)).toEqual({ text: 'queued', delivery: 'steer' })
    expect(of('turn.dequeued')).toMatchObject([{ messageId: 'q1', reason: 'promoted' }])
  })
})

describe('subagents', () => {
  it('shows one that failed as failed', async () => {
    const { fake, of, until, running } = await setup()
    await running()
    const info = { kind: 'subagent', id: 'ses_kid', sessionID: 'ses_1', status: 'error', time: { started: 5 } }
    fake.push('experimental.job.updated', { info }, { live: true })
    await until('task.notification')
    expect(of('task.notification')).toMatchObject([{ status: 'failed' }])
  })

  it("puts a subagent's steps under its call, and tells when it is done", async () => {
    const { chat, fake, of, until, running } = await setup()
    await running()
    fake.push('session.tool.input.started', { id: 'call_a', name: 'subagent' })
    fake.push('session.tool.called', { id: 'call_a', input: { description: 'look', agent: 'explore' } })
    fake.push('session.tool.progress', { id: 'call_a', metadata: { sessionID: 'ses_kid', status: 'running' } })
    const info = { kind: 'subagent', id: 'ses_kid', sessionID: 'ses_1', title: 'look', agent: 'Explore' }
    fake.push(
      'experimental.job.updated',
      { info: { ...info, status: 'running', time: { started: 5 } } },
      { live: true },
    )
    await until('subagent.tasks')
    const sessionID = 'ses_kid'
    fake.push('session.tool.input.started', { sessionID, id: 'call_b', name: 'read' })
    fake.push('session.tool.called', { sessionID, id: 'call_b', input: {} })
    fake.push('session.text.ended', { sessionID, assistantMessageID: 'm', text: 'words' })
    fake.push('session.execution.succeeded', { sessionID })
    fake.push(
      'experimental.job.updated',
      { info: { ...info, status: 'completed', time: { started: 5, completed: 9 } } },
      { live: true },
    )
    await until('task.notification')
    expect(of('tool.started')).toMatchObject([
      { toolId: 'call_a', toolName: 'Task' },
      { toolId: 'call_b', toolName: 'read', parentToolCallId: 'call_a' },
    ])
    expect(of('content')).toEqual([])
    expect(of('subagent.tasks').at(-1)?.tasks).toEqual([
      expect.objectContaining({
        taskId: 'ses_kid',
        status: 'done',
        subagentType: 'Explore',
        toolUseId: 'call_a',
        endedAt: 9,
      }),
    ])
    expect(of('task.notification')).toMatchObject([{ status: 'completed', toolUseId: 'call_a', summary: 'look' }])
    // The chat's own turn goes on.
    expect(chat.session.status).toBe('running')
  })
})
