import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { visibleUserMessageText } from '../../src/shared/provider-events'
import { JsonlParser, normalizeCodexEvent } from '../../src/main/agent/jsonl-parser'
import { mergeConversationMessages } from '../../src/main/agent/dedupe-messages'
import { splitSyntheticUserText } from '../../src/shared/synthetic-message'
import type { ChatMessage } from '../../src/shared/types'

describe('JsonlParser', () => {
  it('filters a recognized synthetic user context bundle without hiding genuine mentions', () => {
    const synthetic = JSON.stringify({
      type: 'user',
      message: { role: 'user', content: '<environment_context>\n<cwd>/repo</cwd>\n</environment_context>' },
    })
    const genuine = JSON.stringify({
      type: 'user',
      message: { role: 'user', content: 'Explain <environment_context> to me' },
    })
    const messages: Array<{ content: string }> = []
    const parser = new JsonlParser((message) => messages.push(message))
    parser.feed(`${synthetic}\n${genuine}\n`)
    expect(messages.map((message) => message.content)).toEqual(['Explain <environment_context> to me'])
  })
  it('drops isMeta user entries and keeps task notifications for the row renderer', () => {
    const meta = JSON.stringify({
      type: 'user',
      isMeta: true,
      message: { role: 'user', content: [{ type: 'text', text: 'Continue from where you left off.' }] },
    })
    const notification =
      '<task-notification>\n<status>failed</status>\n<summary>Background command "x" failed with exit code 1</summary>\n</task-notification>'
    const task = JSON.stringify({ type: 'user', message: { role: 'user', content: notification } })
    const messages: Array<{ content: string }> = []
    const parser = new JsonlParser((message) => messages.push(message))
    parser.feed(`${meta}\n${task}\n`)
    expect(messages.map((message) => message.content)).toEqual([notification])
  })

  it('merges a /compact record with the send Switchboard stored and folds its summary into one row', () => {
    const at = '2026-10-01T10:00:00.000Z'
    const record =
      '<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>'
    const lines = [
      { type: 'user', uuid: 'u1', timestamp: at, message: { role: 'user', content: record } },
      {
        type: 'user',
        uuid: 'u2',
        timestamp: at,
        isMeta: true,
        message: { role: 'user', content: '<local-command-caveat>Fake caveat.</local-command-caveat>' },
      },
      {
        type: 'user',
        uuid: 'u3',
        timestamp: at,
        isCompactSummary: true,
        isVisibleInTranscriptOnly: true,
        message: { role: 'user', content: 'Fake summary of earlier work.' },
      },
    ]
    const disk: ChatMessage[] = []
    const parser = new JsonlParser((message) => disk.push(message))
    parser.feed(lines.map((line) => JSON.stringify(line)).join('\n') + '\n')
    expect(disk[0].content).toBe(record)
    expect(splitSyntheticUserText(disk[1].content)?.parts).toEqual([
      { kind: 'compacted', summary: 'Fake summary of earlier work.' },
    ])

    const stored: ChatMessage = { id: 'sqlite-1', role: 'user', content: '/compact', timestamp: Date.parse(at) - 500 }
    const merged = mergeConversationMessages(disk, [stored])
    expect(merged.map((m) => m.id)).toEqual(['u1', 'u3'])
  })

  it('merges a command record that carries its output with the send Switchboard stored', () => {
    const at = '2026-10-01T10:00:00.000Z'
    const record =
      '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>fake-model</command-args>\n<local-command-stdout>Set model to fake-model</local-command-stdout>'
    const disk: ChatMessage[] = []
    new JsonlParser((m) => disk.push(m)).feed(
      JSON.stringify({ type: 'user', uuid: 'u1', timestamp: at, message: { role: 'user', content: record } }) + '\n',
    )
    const stored: ChatMessage = {
      id: 'sqlite-1',
      role: 'user',
      content: '/model fake-model',
      timestamp: Date.parse(at) - 500,
    }
    const merged = mergeConversationMessages(disk, [stored])
    expect(merged.map((m) => m.id)).toEqual(['u1'])
    expect(splitSyntheticUserText(merged[0].content)).toEqual({
      parts: [{ kind: 'command-output', text: 'Set model to fake-model', isError: false }],
      userText: '/model fake-model',
    })
  })

  it('keeps pasted command tags followed by prose as the user typed them, and merges with its echo', () => {
    const at = '2026-10-01T10:00:00.000Z'
    const text =
      '<command-name>/compact</command-name><command-message>compact</command-message><command-args></command-args>\nwhat does that do?'
    const disk: ChatMessage[] = []
    new JsonlParser((m) => disk.push(m)).feed(
      JSON.stringify({ type: 'user', uuid: 'u1', timestamp: at, message: { role: 'user', content: text } }) + '\n',
    )
    expect(disk.map((m) => m.content)).toEqual([text])
    const stored: ChatMessage = { id: 'sqlite-1', role: 'user', content: text, timestamp: Date.parse(at) - 500 }
    expect(mergeConversationMessages(disk, [stored]).map((m) => m.id)).toEqual(['u1'])
  })

  it('keeps a typed message that only mentions a command tag', () => {
    const text = 'why does <command-name>/compact</command-name> show up?'
    const messages: ChatMessage[] = []
    new JsonlParser((m) => messages.push(m)).feed(
      JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n',
    )
    expect(messages.map((m) => m.content)).toEqual([text])
  })

  it('strips Codex image wrapper blocks from user text', () => {
    const message = normalizeCodexEvent({
      type: 'response_item',
      timestamp: '2026-09-01T00:00:00Z',
      payload: {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'see screenshot' },
          { type: 'input_text', text: '<image>' },
          { type: 'input_image', image_url: 'data:image/png;base64,AAA=' },
          { type: 'input_text', text: '</image>' },
        ],
      },
    })
    expect(message?.content).toBe('see screenshot')
    expect(message?.images).toHaveLength(1)
  })

  it('keeps a literal image tag that has no image next to it', () => {
    const message = normalizeCodexEvent({
      type: 'response_item',
      timestamp: '2026-09-01T00:00:00Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<image>' }] },
    })
    expect(message?.content).toBe('<image>')
  })

  it('parses a complete assistant message', () => {
    const messages: unknown[] = []
    const parser = new JsonlParser((msg) => messages.push(msg))

    parser.feed(
      JSON.stringify({
        type: 'assistant',
        id: 'msg_1',
        message: {
          content: [{ type: 'text', text: 'Hello, world!' }],
        },
      }) + '\n',
    )

    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({
      id: 'msg_1',
      role: 'assistant',
      content: 'Hello, world!',
    })
  })

  it('parses a user message', () => {
    const messages: unknown[] = []
    const parser = new JsonlParser((msg) => messages.push(msg))

    parser.feed(
      JSON.stringify({
        type: 'user',
        message: { content: 'How do I fix this?' },
      }) + '\n',
    )

    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({
      role: 'user',
      content: 'How do I fix this?',
    })
  })

  it('skips the CLI synthetic API-error assistant message (rate limit bubble)', () => {
    const messages: unknown[] = []
    const parser = new JsonlParser((msg) => messages.push(msg))

    parser.feed(
      JSON.stringify({
        type: 'assistant',
        isApiErrorMessage: true,
        message: {
          model: '<synthetic>',
          content: [{ type: 'text', text: "You've hit your session limit · resets 5:10am (Asia/Calcutta)" }],
        },
      }) + '\n',
    )

    // The persisted system error card already covers this; rendering the
    // synthetic bubble too duplicated the error in chat.
    expect(messages).toHaveLength(0)
  })

  it('extracts tool calls from assistant messages', () => {
    const messages: any[] = []
    const parser = new JsonlParser((msg) => messages.push(msg))

    parser.feed(
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'Let me read that file.' },
            {
              type: 'tool_use',
              id: 'tool_1',
              name: 'Read',
              input: { file_path: '/src/index.ts' },
            },
          ],
        },
      }) + '\n',
    )

    expect(messages).toHaveLength(1)
    expect(messages[0].content).toBe('Let me read that file.')
    expect(messages[0].toolCalls).toHaveLength(1)
    expect(messages[0].toolCalls[0]).toMatchObject({
      id: 'tool_1',
      name: 'Read',
    })
  })

  it('handles partial lines across chunks', () => {
    const messages: unknown[] = []
    const parser = new JsonlParser((msg) => messages.push(msg))

    const full = JSON.stringify({ type: 'assistant', message: { content: 'partial' } })
    const half = Math.floor(full.length / 2)

    parser.feed(full.slice(0, half))
    expect(messages).toHaveLength(0)

    parser.feed(full.slice(half) + '\n')
    expect(messages).toHaveLength(1)
  })

  it('handles multiple messages in one chunk', () => {
    const messages: unknown[] = []
    const parser = new JsonlParser((msg) => messages.push(msg))

    const line1 = JSON.stringify({ type: 'user', message: { content: 'first' } })
    const line2 = JSON.stringify({ type: 'user', message: { content: 'second' } })

    parser.feed(line1 + '\n' + line2 + '\n')
    expect(messages).toHaveLength(2)
  })

  it('skips non-JSON lines gracefully', () => {
    const messages: unknown[] = []
    const parser = new JsonlParser((msg) => messages.push(msg))

    parser.feed('not json at all\n')
    parser.feed('{ invalid json\n')
    expect(messages).toHaveLength(0)
  })

  it('skips unknown event types', () => {
    const messages: unknown[] = []
    const parser = new JsonlParser((msg) => messages.push(msg))

    parser.feed(JSON.stringify({ type: 'unknown_event', data: {} }) + '\n')
    expect(messages).toHaveLength(0)
  })

  it('flushes buffered partial line', () => {
    const messages: unknown[] = []
    const parser = new JsonlParser((msg) => messages.push(msg))

    // Feed without trailing newline
    parser.feed(JSON.stringify({ type: 'result', result: 'done' }))
    expect(messages).toHaveLength(0)

    parser.flush()
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({
      role: 'assistant',
      content: 'done',
    })
  })

  it('handles string content format', () => {
    const messages: any[] = []
    const parser = new JsonlParser((msg) => messages.push(msg))

    parser.feed(
      JSON.stringify({
        type: 'assistant',
        message: { content: 'plain string content' },
      }) + '\n',
    )

    expect(messages[0].content).toBe('plain string content')
  })

  // ── Real Claude Code JSONL format tests ──────────────────────────

  it('parses real Claude Code user message format', () => {
    const messages: any[] = []
    const parser = new JsonlParser((msg) => messages.push(msg))

    // This is the actual format from ~/.claude/projects/*/session.jsonl
    parser.feed(
      JSON.stringify({
        parentUuid: null,
        isSidechain: false,
        promptId: 'cb2b7d28-0161-48ef-bcd1-1e4900f4f68d',
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'explain this code' }],
        },
        uuid: '321ddcbf-dd99-485b-ade5-985619970183',
        timestamp: '2026-04-11T18:38:58.516Z',
        sessionId: '017eb80a-4f68-4132-affe-4629d124725b',
      }) + '\n',
    )

    expect(messages).toHaveLength(1)
    expect(messages[0].role).toBe('user')
    expect(messages[0].content).toBe('explain this code')
  })

  it('parses real Claude Code assistant message with text content', () => {
    const messages: any[] = []
    const parser = new JsonlParser((msg) => messages.push(msg))

    parser.feed(
      JSON.stringify({
        parentUuid: '321ddcbf-dd99-485b-ade5-985619970183',
        isSidechain: false,
        type: 'assistant',
        message: {
          model: 'claude-opus-4-6',
          id: 'msg_01ABC',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'Here is the explanation.' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 100, output_tokens: 50 },
        },
        uuid: '3edbb8e2-7c6d-4872-b0a6-0a668112fce2',
        timestamp: '2026-04-11T18:39:02.568Z',
      }) + '\n',
    )

    expect(messages).toHaveLength(1)
    expect(messages[0].role).toBe('assistant')
    expect(messages[0].content).toBe('Here is the explanation.')
  })

  it('parses real Claude Code assistant message with tool_use', () => {
    const messages: any[] = []
    const parser = new JsonlParser((msg) => messages.push(msg))

    parser.feed(
      JSON.stringify({
        type: 'assistant',
        message: {
          model: 'claude-opus-4-6',
          id: 'msg_01XYZ',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_01T1', name: 'Bash', input: { command: 'ls -la' } }],
        },
        uuid: 'abc-123',
        timestamp: '2026-04-11T18:39:05.000Z',
      }) + '\n',
    )

    expect(messages).toHaveLength(1)
    expect(messages[0].toolCalls).toHaveLength(1)
    expect(messages[0].toolCalls[0].name).toBe('Bash')
  })

  it('skips non-message event types from real JSONL', () => {
    const messages: any[] = []
    const parser = new JsonlParser((msg) => messages.push(msg))

    // These types appear in real JSONL but are not messages
    const nonMessageEvents = [
      { type: 'queue-operation', operation: 'enqueue', timestamp: '2026-04-11T18:38:58.390Z' },
      { type: 'file-history-snapshot', messageId: 'abc', snapshot: {} },
      { type: 'ai-title', sessionId: 'abc', aiTitle: 'Some title' },
      { type: 'tool_result', messageId: 'abc' },
      { type: 'system', sessionId: 'abc' },
    ]

    for (const event of nonMessageEvents) {
      parser.feed(JSON.stringify(event) + '\n')
    }

    expect(messages).toHaveLength(0)
  })

  it('parses a full real session with mixed event types', () => {
    const messages: any[] = []
    const parser = new JsonlParser((msg) => messages.push(msg))

    const lines = [
      { type: 'queue-operation', operation: 'enqueue' },
      { type: 'queue-operation', operation: 'dequeue' },
      {
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: 'hello' }] },
        uuid: 'u1',
        timestamp: '2026-04-11T18:38:58.516Z',
      },
      { type: 'file-history-snapshot', messageId: 'u1', snapshot: {} },
      { type: 'ai-title', sessionId: 'abc', aiTitle: 'Greeting' },
      {
        type: 'assistant',
        message: { id: 'msg_01', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Hi there!' }] },
        uuid: 'a1',
      },
      { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'thanks' }] }, uuid: 'u2' },
      {
        type: 'assistant',
        message: {
          id: 'msg_02',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'You are welcome.' }],
        },
        uuid: 'a2',
      },
    ]

    const raw = lines.map((l) => JSON.stringify(l)).join('\n') + '\n'
    parser.feed(raw)

    expect(messages).toHaveLength(4)
    expect(messages[0].role).toBe('user')
    expect(messages[0].content).toBe('hello')
    expect(messages[1].role).toBe('assistant')
    expect(messages[1].content).toBe('Hi there!')
    expect(messages[2].role).toBe('user')
    expect(messages[2].content).toBe('thanks')
    expect(messages[3].role).toBe('assistant')
    expect(messages[3].content).toBe('You are welcome.')
  })

  it('skips user messages that only contain tool_result blocks', () => {
    const messages: any[] = []
    const parser = new JsonlParser((msg) => messages.push(msg))

    // This is how Claude Code sends tool results - as user messages with tool_result content
    parser.feed(
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_01ABC', content: 'file contents here...' }],
        },
        uuid: 'tool-result-1',
      }) + '\n',
    )

    // Should be skipped - not a real user message
    expect(messages).toHaveLength(0)
  })

  it('keeps user messages that have text content alongside tool_result', () => {
    const messages: any[] = []
    const parser = new JsonlParser((msg) => messages.push(msg))

    parser.feed(
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: 'Here is the output:' },
            { type: 'tool_result', tool_use_id: 'toolu_01ABC', content: 'some result' },
          ],
        },
      }) + '\n',
    )

    expect(messages).toHaveLength(1)
    expect(messages[0].content).toBe('Here is the output:')
  })

  it('reads a thinking-only assistant message as a thinking row, not a reply', () => {
    const messages: any[] = []
    const parser = new JsonlParser((msg) => messages.push(msg))

    parser.feed(
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg_01',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'thinking', thinking: 'Let me think...' }],
        },
      }) + '\n',
    )

    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({ content: 'Let me think...', reasoning: {} })
  })

  it('extracts thinking blocks from assistant messages', () => {
    const messages: any[] = []
    const parser = new JsonlParser((msg) => messages.push(msg))

    parser.feed(
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg_01',
          type: 'message',
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Let me think about this...' },
            { type: 'text', text: 'Here is my answer.' },
          ],
        },
      }) + '\n',
    )

    expect(messages).toHaveLength(1)
    // Text content should only include text blocks, not thinking
    expect(messages[0].content).toBe('Here is my answer.')
  })
})

/**
 * Historical-image regression tests (A4).
 *
 * Shipped bug (2026-04-20): images attached in Switchboard were saved to DB
 * and showed correctly in-session, but disappeared on app relaunch because
 * the JSONL parser dropped `image` content blocks when extracting text-only
 * content. Now user messages reconstruct MessageImage[] from Claude's
 * image blocks.
 */
describe('JsonlParser - image extraction', () => {
  it('extracts base64 images from a user message content array', () => {
    const messages: any[] = []
    const parser = new JsonlParser((msg) => messages.push(msg))

    parser.feed(
      JSON.stringify({
        type: 'user',
        id: 'user_1',
        message: {
          content: [
            { type: 'text', text: 'check this' },
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: 'iVBORw...' },
            },
          ],
        },
      }) + '\n',
    )

    expect(messages).toHaveLength(1)
    expect(messages[0].content).toBe('check this')
    expect(messages[0].images).toHaveLength(1)
    expect(messages[0].images[0].url).toBe('data:image/png;base64,iVBORw...')
    expect(messages[0].images[0].mimeType).toBe('image/png')
  })

  it('keeps image-only user messages (no text)', () => {
    const messages: any[] = []
    const parser = new JsonlParser((msg) => messages.push(msg))

    parser.feed(
      JSON.stringify({
        type: 'user',
        message: {
          content: [
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/jpeg', data: 'XXX' },
            },
          ],
        },
      }) + '\n',
    )

    expect(messages).toHaveLength(1)
    expect(messages[0].images).toHaveLength(1)
    expect(messages[0].images[0].mimeType).toBe('image/jpeg')
  })

  it('handles URL-sourced images', () => {
    const messages: any[] = []
    const parser = new JsonlParser((msg) => messages.push(msg))

    parser.feed(
      JSON.stringify({
        type: 'user',
        message: {
          content: [
            {
              type: 'image',
              source: { type: 'url', url: 'https://example.com/pic.png' },
            },
          ],
        },
      }) + '\n',
    )

    expect(messages).toHaveLength(1)
    expect(messages[0].images?.[0].url).toBe('https://example.com/pic.png')
  })

  it('still drops tool-result-only user messages', () => {
    const messages: any[] = []
    const parser = new JsonlParser((msg) => messages.push(msg))

    parser.feed(
      JSON.stringify({
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 't1', content: 'result' }],
        },
      }) + '\n',
    )

    expect(messages).toHaveLength(0)
  })
})

/**
 * Codex source regression tests.
 *
 * Shipped bug (2026-04-20): imported Codex sessions had titles but zero
 * messages because JsonlParser only recognized Claude's `assistant`/`user`
 * event types. Codex uses `response_item` with `payload.{type,role,content}`.
 * The source param on the parser now routes to a Codex-specific normalizer.
 */
describe('JsonlParser - Codex source', () => {
  it('parses a Codex assistant response_item', () => {
    const messages: any[] = []
    const parser = new JsonlParser((msg) => messages.push(msg), 'codex')

    parser.feed(
      JSON.stringify({
        timestamp: '2026-02-03T08:04:55.675Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Got it - here is my plan.' }],
        },
      }) + '\n',
    )

    expect(messages).toHaveLength(1)
    expect(messages[0].role).toBe('assistant')
    expect(messages[0].content).toBe('Got it - here is my plan.')
    // ISO timestamp should be parsed
    expect(messages[0].timestamp).toBe(Date.parse('2026-02-03T08:04:55.675Z'))
  })

  it('parses a Codex user response_item with input_text', () => {
    const messages: any[] = []
    const parser = new JsonlParser((msg) => messages.push(msg), 'codex')

    parser.feed(
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Help me refactor this.' }],
        },
      }) + '\n',
    )

    expect(messages).toHaveLength(1)
    expect(messages[0].role).toBe('user')
    expect(messages[0].content).toBe('Help me refactor this.')
  })

  it('reconstructs an image-only Codex user response_item', () => {
    const messages: any[] = []
    const parser = new JsonlParser((msg) => messages.push(msg), 'codex')

    parser.feed(
      JSON.stringify({
        timestamp: '2026-08-13T12:00:00.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_image',
              image_url: 'data:image/png;base64,iVBORw0KGgo=',
              detail: 'auto',
            },
          ],
        },
      }) + '\n',
    )

    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({
      role: 'user',
      content: '',
      images: [
        {
          url: 'data:image/png;base64,iVBORw0KGgo=',
          mimeType: 'image/png',
        },
      ],
    })
  })

  it('keeps a Codex image attached to synthetic context while hiding pure synthetic context', () => {
    const messages: any[] = []
    const parser = new JsonlParser((msg) => messages.push(msg), 'codex')
    const synthetic = '<environment_context>\n<cwd>/repo</cwd>\n</environment_context>'

    parser.feed(
      [
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: synthetic },
              { type: 'input_image', image_url: 'https://example.com/screenshot.png' },
            ],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: synthetic }],
          },
        }),
      ].join('\n') + '\n',
    )

    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({
      content: synthetic,
      images: [{ url: 'https://example.com/screenshot.png' }],
    })
  })

  it('skips developer-role messages (system prompt / AGENTS.md context)', () => {
    const messages: any[] = []
    const parser = new JsonlParser((msg) => messages.push(msg), 'codex')

    parser.feed(
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: '<permissions>...</permissions>' }],
        },
      }) + '\n',
    )

    expect(messages).toHaveLength(0)
  })

  it('skips non-response_item events (session_meta, turn_context, event_msg)', () => {
    const messages: any[] = []
    const parser = new JsonlParser((msg) => messages.push(msg), 'codex')

    parser.feed(
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'abc' } }),
        JSON.stringify({ type: 'turn_context', payload: {} }),
        JSON.stringify({ type: 'event_msg', payload: { kind: 'task_started' } }),
      ].join('\n') + '\n',
    )

    expect(messages).toHaveLength(0)
  })

  it('joins multiple text blocks in a single message', () => {
    const messages: any[] = []
    const parser = new JsonlParser((msg) => messages.push(msg), 'codex')

    parser.feed(
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [
            { type: 'output_text', text: 'Part 1' },
            { type: 'output_text', text: 'Part 2' },
          ],
        },
      }) + '\n',
    )

    expect(messages).toHaveLength(1)
    expect(messages[0].content).toBe('Part 1\nPart 2')
  })

  it('round-trips a realistic Codex session (metadata + user + assistant + metadata)', () => {
    const messages: any[] = []
    const parser = new JsonlParser((msg) => messages.push(msg), 'codex')

    parser.feed(
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 's' } }),
        JSON.stringify({ type: 'turn_context', payload: {} }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'developer',
            content: [{ type: 'input_text', text: 'IGNORE ME' }],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'hi' }],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'hello' }],
          },
        }),
        JSON.stringify({ type: 'event_msg', payload: { kind: 'turn_completed' } }),
      ].join('\n') + '\n',
    )

    expect(messages).toHaveLength(2)
    expect(messages[0]).toMatchObject({ role: 'user', content: 'hi' })
    expect(messages[1]).toMatchObject({ role: 'assistant', content: 'hello' })
  })

  it('ignores empty-content response_items', () => {
    const messages: any[] = []
    const parser = new JsonlParser((msg) => messages.push(msg), 'codex')
    parser.feed(
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [] },
      }) + '\n',
    )
    expect(messages).toHaveLength(0)
  })

  it('produces the same message id when the same rollout is parsed again', () => {
    const event = {
      timestamp: '2026-08-12T18:40:34.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'launch the fleet' }],
      },
    }
    const parse = () => {
      const messages: any[] = []
      const parser = new JsonlParser((message) => messages.push(message), 'codex')
      parser.feed(`${JSON.stringify(event)}\n`)
      return messages[0]
    }

    expect(parse().id).toBe(parse().id)
  })
})

/**
 * Regression: ids were `msg_${Date.now()}_${++counter}`, so the same line read
 * from two profile dirs produced two ids and `load-by-id`'s dedupe never
 * collapsed anything. See CHANGELOG 2026-08-01 for the measurements.
 */
describe('JsonlParser: stable message ids', () => {
  const parse = (lines: object[]) => {
    const out: Array<{ id: string; content?: string; toolCalls?: unknown[] }> = []
    const parser = new JsonlParser((m) => out.push(m as never))
    for (const l of lines) parser.feed(JSON.stringify(l) + '\n')
    parser.flush()
    return out
  }

  const line = (uuid: string, text: string) => ({
    type: 'assistant',
    uuid,
    timestamp: '2026-07-31T10:00:00.000Z',
    message: { id: 'msg_shared_api_id', content: [{ type: 'text', text }] },
  })

  it('uses the line uuid as the id', () => {
    expect(parse([line('uuid-a', 'hi')])[0].id).toBe('uuid-a')
  })

  it('produces IDENTICAL ids across two independent parses of the same content', () => {
    // The actual defect. Two parses stood in for two profile dirs.
    const a = parse([line('uuid-a', 'hi'), line('uuid-b', 'there')])
    const b = parse([line('uuid-a', 'hi'), line('uuid-b', 'there')])
    expect(a.map((m) => m.id)).toEqual(b.map((m) => m.id))
  })

  it('collapses to one set when the same file is unioned from N profile dirs', () => {
    const copies = [1, 2, 3, 4].flatMap(() => parse([line('uuid-a', 'hi'), line('uuid-b', 'there')]))
    expect(copies).toHaveLength(8)
    const seen = new Set<string>()
    const deduped = copies.filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)))
    expect(deduped).toHaveLength(2)
  })

  it('keeps separate lines that share one message.id', () => {
    // Why the key is `uuid` and not `message.id`: one assistant message.id spans
    // a JSONL line per content block, measured up to 7 on a real file. Keying on
    // it would merge a turn's text, thinking and tool_use and drop content.
    const out = parse([line('uuid-a', 'part one'), line('uuid-b', 'part two')])
    expect(out).toHaveLength(2)
    expect(new Set(out.map((m) => m.id)).size).toBe(2)
    expect(out.map((m) => m.content)).toEqual(['part one', 'part two'])
  })

  it('keeps BOTH text and tool_use when they share one message.id', () => {
    // Review found the single-line version of this vacuous: with one input line
    // there is nothing to merge, so it passed against a message.id key too.
    // Two lines under one message.id is the shape that actually catches it.
    const out = parse([
      line('uuid-text', 'here is the plan'),
      {
        type: 'assistant',
        uuid: 'uuid-tool',
        timestamp: '2026-07-31T10:00:01.000Z',
        message: {
          id: 'msg_shared_api_id',
          content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file: 'a.ts' } }],
        },
      },
    ])
    expect(out).toHaveLength(2)
    expect(out.map((m) => m.id)).toEqual(['uuid-text', 'uuid-tool'])
    expect(out[0].content).toBe('here is the plan')
    expect(out[1].toolCalls).toHaveLength(1)
  })

  it('still parses a line with no uuid, falling back to a unique id', () => {
    const out = parse([
      { type: 'user', message: { content: [{ type: 'text', text: 'one' }] } },
      { type: 'user', message: { content: [{ type: 'text', text: 'two' }] } },
    ])
    expect(out).toHaveLength(2)
    expect(out[0].id).not.toBe(out[1].id)
  })

  it('prefers uuid over a top-level id when both are present', () => {
    const out = parse([
      { type: 'user', uuid: 'uuid-wins', id: 'legacy', message: { content: [{ type: 'text', text: 'x' }] } },
    ])
    expect(out[0].id).toBe('uuid-wins')
  })
})

describe('Codex rollout with injected context', () => {
  it('shows only what the user typed, never the AGENTS.md or environment blocks', () => {
    const rollout = readFileSync(join(__dirname, '../fixtures/codex/rollout-injected-context.jsonl'), 'utf8')
    const messages: ChatMessage[] = []
    const parser = new JsonlParser((m) => messages.push(m), 'codex')
    parser.feed(rollout)
    parser.flush()
    expect(messages.map((m) => [m.role, visibleUserMessageText(m.content) ?? m.content])).toEqual([
      ['user', 'log lunch: dal and rice'],
      ['assistant', 'Logged lunch: dal and rice.'],
      ['user', 'do u not see the history'],
    ])
  })
})
