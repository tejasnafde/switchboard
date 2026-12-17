/**
 * Claude Code deletes a session JSONL after `cleanupPeriodDays`, so a chat
 * older than that has a committed session id and no transcript. The chat must
 * still continue: rebuilt from Switchboard's history and resumed on the same
 * id, or carried into a new session as context. Either way the user is told,
 * once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeEvent } from '../../src/main/provider/types'
import { resolvedCredentialHome } from '../../src/main/provider/credential-home'

const EXPIRED = '11111111-2222-4333-8444-555555555555'
const segmentLookups: string[] = []
const SIBLING = '22222222-2222-4333-8444-555555555555'
/** `<dir>:<session id>` pairs that hold a transcript copy. */
const copies = new Set<string>()
const family: string[] = []
const disabledDirs: string[] = []

type Pushed = { message: { content: unknown } }
const reads: Pushed[] = []
const resumeIds: Array<string | undefined> = []

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: vi.fn((args: { prompt: AsyncIterable<Pushed>; options: { resume?: string } }) => {
    resumeIds.push(args.options.resume)
    return {
      async *[Symbol.asyncIterator]() {
        const it = args.prompt[Symbol.asyncIterator]()
        for (;;) {
          const next = await it.next()
          if (next.done) return
          reads.push(next.value)
          yield { type: 'result', session_id: EXPIRED }
        }
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
      getContextUsage: vi.fn(async () => ({})),
      close: vi.fn(),
    }
  }),
}))

vi.mock('../../src/main/provider/managed-bin', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/provider/managed-bin')>()
  return {
    ...actual, // An installed claude that is never run (the SDK query is mocked); null would mean not installed.
    createExecutableCache: () => {
      const bin = { path: '/nonexistent/claude', identity: 'test' }
      return { refresh: () => bin, current: () => bin }
    },
  }
})

vi.mock('../../src/main/db/database', () => ({
  recordThreadSession: vi.fn(),
  listSessionIdsForThread: () => family,
  resolveResumeSegment: (_id: string, provider: string) => {
    segmentLookups.push(provider)
    // An id this chat holds for another agent must never get a Claude
    // transcript written under it, so only the claude-code segment answers.
    return provider === 'claude-code' ? { provider_session_id: EXPIRED } : null
  },
  resolveRootThreadId: (id: string) => id,
}))

// No account dirs beyond the mocked candidates, and no DB to read them from.
vi.mock('../../src/main/db/provider-instances', () => ({
  listOauthDirsForAgent: (_agent: string, opts?: { includeDisabled?: boolean }) =>
    opts?.includeDisabled ? disabledDirs : [],
}))

// No transcript anywhere: exactly what an expired session leaves behind.
vi.mock('../../src/main/provider/claude-session-migrate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/provider/claude-session-migrate')>()
  return {
    ...actual,
    listClaudeSessionCopies: (dir: string, id: string) =>
      copies.has(`${dir}:${id}`) ? [{ path: `${dir}/${id}.jsonl`, mtimeMs: 0, size: 1 }] : [],
    claudeCandidateDirs: () => ['/tmp/does-not-exist'],
    ensureClaudeSessionResumable: () => ({ ok: true, copied: false }),
  }
})

async function startAndSend(opts: {
  rebuildTranscript?: (sessionId: string) => Promise<boolean>
  portableHistory?: () => Promise<string | null>
}): Promise<{ events: RuntimeEvent[] }> {
  const { ClaudeAdapter } = await import('../../src/main/provider/adapters/claude-adapter')
  const adapter = new ClaudeAdapter()
  const events: RuntimeEvent[] = []
  await adapter.startSession(
    { threadId: 't1', provider: 'claude', cwd: '/tmp/rebuilt-project', runtimeMode: 'sandbox', ...opts },
    (event) => events.push(event),
  )
  await adapter.sendTurn('t1', 'carry on', 'sandbox')
  await vi.waitFor(() => expect(reads.length).toBeGreaterThan(0))
  return { events }
}

function noticeTexts(events: RuntimeEvent[]): string[] {
  return events
    .filter((event): event is Extract<RuntimeEvent, { type: 'content' }> => event.type === 'content')
    .map((event) => event.text)
    .filter((text) => text.includes('transcript had expired'))
}

function sentText(message: Pushed): string {
  const content = message.message.content
  if (typeof content === 'string') return content
  const block = (content as Array<Record<string, unknown>>).find((b) => b.type === 'text')
  return (block?.text as string) ?? ''
}

beforeEach(() => {
  reads.length = 0
  resumeIds.length = 0
  segmentLookups.length = 0
  copies.clear()
  family.length = 0
  disabledDirs.length = 0
})

afterEach(() => {
  vi.resetModules()
})

describe('an expired Claude transcript', () => {
  it('resumes the same session id once the transcript is rebuilt', async () => {
    const rebuildTranscript = vi.fn(async () => true)
    const { events } = await startAndSend({ rebuildTranscript, portableHistory: async () => 'Conversation so far:' })
    // The dir is the credential home the query will run under, which the
    // adapter resolves: the registry's `resolvedOauthDir` alone misses an
    // env-mode account whose CLAUDE_CONFIG_DIR lives in its own overlay.
    expect(rebuildTranscript).toHaveBeenCalledWith(EXPIRED, resolvedCredentialHome('claude-code', null, undefined))
    expect(resumeIds).toEqual([EXPIRED])
    expect(sentText(reads[0])).toBe('carry on')
    expect(noticeTexts(events)).toEqual([
      "(The agent's own transcript had expired; Switchboard rebuilt it from its history.)",
    ])
    expect(segmentLookups).toContain('claude-code')
    expect(segmentLookups.every((provider) => provider === 'claude-code')).toBe(true)
  })

  it('falls back to a new session carrying the visible conversation', async () => {
    const { events } = await startAndSend({
      rebuildTranscript: async () => false,
      portableHistory: async () =>
        'Conversation so far:\nuser: hello\n\nRespond to the latest user message, using the conversation above as context.',
    })
    expect(resumeIds).toEqual([undefined])
    expect(sentText(reads[0])).toContain('Conversation so far:')
    expect(sentText(reads[0])).toContain('carry on')
    expect(noticeTexts(events)).toEqual([
      "(The agent's own transcript had expired; this chat continues in a new session with its history as context.)",
    ])
  })

  it('says it once, not on every turn', async () => {
    const { ClaudeAdapter } = await import('../../src/main/provider/adapters/claude-adapter')
    const adapter = new ClaudeAdapter()
    const events: RuntimeEvent[] = []
    await adapter.startSession(
      {
        threadId: 't2',
        provider: 'claude',
        cwd: '/tmp/rebuilt-project',
        runtimeMode: 'sandbox',
        rebuildTranscript: async () => true,
      },
      (event) => events.push(event),
    )
    await adapter.sendTurn('t2', 'first', 'sandbox')
    await vi.waitFor(() => expect(reads.length).toBeGreaterThan(0))
    await adapter.sendTurn('t2', 'second', 'sandbox')
    await vi.waitFor(() => expect(reads.length).toBeGreaterThan(1))
    expect(noticeTexts(events)).toHaveLength(1)
  })

  it('falls back to a new session when a rebuild throws', async () => {
    const { events } = await startAndSend({
      rebuildTranscript: async () => {
        throw new Error('history unreadable')
      },
      portableHistory: async () => null,
    })
    expect(resumeIds).toEqual([undefined])
    expect(noticeTexts(events)).toHaveLength(1)
  })

  it('rebuilds the committed session rather than resume an older sibling', async () => {
    family.push(SIBLING)
    copies.add(`/tmp/does-not-exist:${SIBLING}`)
    const rebuildTranscript = vi.fn(async () => true)
    await startAndSend({ rebuildTranscript })
    expect(rebuildTranscript).toHaveBeenCalledTimes(1)
    expect(resumeIds).toEqual([EXPIRED])
  })

  it('carries the visible conversation when the transcript sits under a disabled account', async () => {
    disabledDirs.push('/tmp/disabled-account')
    copies.add(`/tmp/disabled-account:${EXPIRED}`)
    const rebuildTranscript = vi.fn(async () => true)
    const { events } = await startAndSend({ rebuildTranscript, portableHistory: async () => 'Conversation so far:' })
    expect(rebuildTranscript).not.toHaveBeenCalled()
    expect(resumeIds).toEqual([undefined])
    expect(sentText(reads[0])).toContain('Conversation so far:')
    expect(noticeTexts(events)).toEqual([])
  })
})
