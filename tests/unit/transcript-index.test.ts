/** A history window read through the transcript byte-offset index equals one cut from a full parse. */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  appendFileSync,
  copyFileSync,
  mkdtempSync,
  renameSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChatLoadTiming } from '../../src/shared/perf-chat'
import type { ChatMessage } from '../../src/shared/types'

vi.mock('../../src/main/perf', () => ({ perfSpan: () => ({ end: () => {} }) }))
const { clearJsonlCache, loadJsonlCached } = await import('../../src/main/agent/jsonl-cache')
const { clearTranscriptIndexMemory, handOverTranscriptIndex, openIndexedCopies, StaleTranscriptIndexError } =
  await import('../../src/main/agent/transcript-index')
const { JsonlParser } = await import('../../src/main/agent/jsonl-parser')
const { mergeHistoryWindow } = await import('../../src/main/conversations/history-window')

const dir = mkdtempSync(join(tmpdir(), 'sb-transcript-index-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const timing = (): ChatLoadTiming => ({
  readMs: 0,
  parseMs: 0,
  diskMs: 0,
  dbMs: 0,
  mergeMs: 0,
  enrichMs: 0,
  diskBytes: 0,
  diskLines: 0,
  cacheHits: 0,
  prefixSkips: 0,
  hashMs: 0,
  indexHits: 0,
})

const noRows = {
  newestTimestamps: () => [],
  userTimestampsBefore: () => [],
  userTimestampsAfter: () => [],
  read: () => [],
  timestampOf: () => undefined,
  hasRowBefore: () => false,
  count: () => 0,
}

const T0 = Date.UTC(2026, 0, 1)
const iso = (at: number) => new Date(T0 + at * 1000).toISOString()

/** A turn: prompt, a Bash call with a big result, an error, and a reply. Turn 3 starts a subagent answered at the end. */
function turnLines(turn: number, last: number): string[] {
  const at = turn * 100
  const lines = [
    { type: 'user', uuid: `u${turn}`, timestamp: iso(at), message: { role: 'user', content: `prompt ${turn}` } },
    {
      type: 'assistant',
      uuid: `c${turn}`,
      timestamp: iso(at + 1),
      message: { content: [{ type: 'tool_use', id: `t${turn}`, name: 'Bash', input: { command: 'ls' } }] },
    },
    {
      type: 'user',
      uuid: `r${turn}`,
      timestamp: iso(at + 2),
      message: {
        content: [
          { type: 'tool_result', tool_use_id: `t${turn}`, content: 'x'.repeat(4000), is_error: turn % 4 === 0 },
        ],
      },
    },
    {
      type: 'assistant',
      uuid: `a${turn}`,
      timestamp: iso(at + 3),
      message: { content: [{ type: 'text', text: `reply ${turn}` }] },
    },
  ]
  if (turn === 3) {
    lines.push({
      type: 'assistant',
      uuid: 'agent-call',
      timestamp: iso(at + 4),
      message: { content: [{ type: 'tool_use', id: 'agent-1', name: 'Agent', input: { prompt: 'go' } }] },
    })
  }
  if (turn === last) {
    lines.push({
      type: 'user',
      uuid: 'agent-result',
      timestamp: iso(at + 5),
      message: {
        content: [{ type: 'tool_result', tool_use_id: 'agent-1', content: [{ type: 'text', text: 'report' }] }],
      },
    })
  }
  return lines.map((line) => JSON.stringify(line))
}

function transcript(name: string, turns: number): string {
  const path = join(dir, `${name}.jsonl`)
  const lines: string[] = []
  for (let turn = 0; turn < turns; turn++) lines.push(...turnLines(turn, turns - 1))
  writeFileSync(path, lines.join('\n') + '\n')
  return path
}

async function full(path: string): Promise<ChatMessage[]> {
  clearJsonlCache()
  return (await loadJsonlCached(path, 'claude-code'))!
}

async function indexed(paths: string[], t = timing()) {
  const copies = await openIndexedCopies(paths, 'claude-code', t)
  expect(copies).not.toBeNull()
  const transcripts = copies!
  expect(transcripts).toHaveLength(1)
  return { metas: transcripts[0].messages, materialize: transcripts[0].materialize }
}

/** Every page of the history, newest first, with `limit` messages each. */
function pages(disk: Parameters<typeof mergeHistoryWindow>[0], limit: number) {
  const out: ChatMessage[][] = []
  let beforeId: string | undefined
  for (;;) {
    const page = mergeHistoryWindow(disk, noRows, { limit, beforeId })
    out.push(page.messages)
    if (!page.nextBeforeId) return out
    beforeId = page.nextBeforeId
  }
}

beforeEach(async () => {
  await clearTranscriptIndexMemory()
  clearJsonlCache()
})

describe('transcript index', () => {
  it('pages a window exactly as a full parse does, results after the slice included', async () => {
    const path = transcript('parity', 40)
    const expected = pages(await full(path), 7)
    expect(pages(await indexed([path]), 7)).toEqual(expected)
    // The subagent call (turn 3) got its report from the last line of the file.
    const agent = expected.flat().find((message) => message.id === 'agent-call')
    expect(agent?.toolCalls?.[0].output).toBe('report')
    expect(expected.flat().find((message) => message.id === 'c4')?.toolCalls?.[0].isError).toBe(true)
  })

  it('reads only the window after a restart, not the whole file', async () => {
    const path = transcript('restart', 200)
    await indexed([path])
    await clearTranscriptIndexMemory()
    const t = timing()
    const disk = await indexed([path], t)
    expect(t.indexHits).toBe(1)
    mergeHistoryWindow(disk, noRows, { limit: 20 })
    expect(t.diskBytes).toBeLessThan(statSync(path).size / 4)
  })

  it('parses only appended bytes, and a later result still marks an indexed call', async () => {
    const path = transcript('append', 10)
    await indexed([path])
    const pending = {
      type: 'assistant',
      uuid: 'late-call',
      timestamp: iso(5000),
      message: { content: [{ type: 'tool_use', id: 'late', name: 'Task', input: {} }] },
    }
    appendFileSync(path, JSON.stringify(pending) + '\n')
    await indexed([path])
    await clearTranscriptIndexMemory()
    const tail = JSON.stringify({
      type: 'user',
      uuid: 'late-result',
      timestamp: iso(5001),
      message: { content: [{ type: 'tool_result', tool_use_id: 'late', content: 'done', is_error: true }] },
    })
    appendFileSync(path, tail + '\n')
    const t = timing()
    const disk = await indexed([path], t)
    expect(t.diskBytes).toBe(Buffer.byteLength(tail) + 1)
    expect(pages(disk, 7)).toEqual(pages(await full(path), 7))
    const late = disk.materialize([disk.metas.findIndex((message) => message.id === 'late-call')])[0]
    expect(late.toolCalls?.[0]).toMatchObject({ isError: true, output: 'done' })
  })

  it('opens a transcript that grows during both reads, and indexes the new bytes on the next open', async () => {
    const path = transcript('growing', 10)
    const original = JsonlParser.prototype.line
    let turn = 10
    // Each read appends a turn when it reaches the last reply.
    const parse = vi.spyOn(JsonlParser.prototype, 'line').mockImplementation(function (
      this: InstanceType<typeof JsonlParser>,
      text: string,
    ) {
      original.call(this, text)
      if (text.includes(`"uuid":"a${turn - 1}"`)) appendFileSync(path, turnLines(turn++, 0).join('\n') + '\n')
    })
    try {
      const disk = await indexed([path])
      expect(disk.metas.some((message) => message.id === 'a9')).toBe(true)
    } finally {
      parse.mockRestore()
    }
    expect(turn).toBe(12)
    expect(pages(await indexed([path]), 7)).toEqual(pages(await full(path), 7))
  })

  it('parses a last line with no line break on each open, and indexes it once complete', async () => {
    const path = transcript('partial', 5)
    const line = JSON.stringify({
      type: 'assistant',
      uuid: 'partial-line',
      timestamp: iso(900),
      message: { content: [{ type: 'text', text: 'almost' }] },
    })
    appendFileSync(path, line)
    let disk = await indexed([path])
    expect(disk.metas.at(-1)?.id).toBe('partial-line')
    expect(disk.materialize([disk.metas.length - 1])[0].content).toBe('almost')
    appendFileSync(path, '\n')
    await clearTranscriptIndexMemory()
    const t = timing()
    disk = await indexed([path], t)
    // The completed line is read once more, now as a whole line.
    expect(t.diskBytes).toBe(Buffer.byteLength(line) + 1)
    expect(pages(disk, 4)).toEqual(pages(await full(path), 4))
  })

  it('indexes again from byte 0 when the bytes before the indexed end change', async () => {
    const path = transcript('rewrite', 10)
    await indexed([path])
    const text = readFileSync(path, 'utf8')
    writeFileSync(path, text.replace('reply 9', 'reply X'))
    const t = timing()
    const disk = await indexed([path], t)
    expect(t.indexHits).toBe(0)
    expect(t.diskBytes).toBe(statSync(path).size)
    expect(pages(disk, 7)).toEqual(pages(await full(path), 7))
  })

  it('throws StaleTranscriptIndexError when a slice no longer matches the index', async () => {
    const path = transcript('stale', 60)
    const disk = await indexed([path])
    // Same size, same inode, and the last 64 KiB untouched: only a slice can see it.
    const text = readFileSync(path, 'utf8')
    writeFileSync(path, text.replace('"uuid":"u1"', '"uuid":"v1"'))
    expect(() => disk.materialize([disk.metas.findIndex((message) => message.id === 'u1')])).toThrow(
      StaleTranscriptIndexError,
    )
  })

  it('proves a profile copy a prefix once, and keeps the proof across a restart', async () => {
    const head = transcript('head', 12)
    const copy = join(dir, 'copy.jsonl')
    const text = readFileSync(head, 'utf8')
    writeFileSync(copy, text.slice(0, text.indexOf('\n', text.length / 2) + 1))
    let t = timing()
    await indexed([head, copy], t)
    expect(t.prefixSkips).toBe(1)
    await clearTranscriptIndexMemory()
    t = timing()
    await indexed([head, copy], t)
    expect(t.prefixSkips).toBe(1)
    expect(t.diskBytes).toBe(0)
    expect(t.hashMs).toBe(0)
    // A changed copy is proven again.
    utimesSync(copy, new Date(T0), new Date(T0))
    t = timing()
    await indexed([head, copy], t)
    expect(t.hashMs).toBeGreaterThan(0)
  })

  it('indexes a copy that is not a prefix on its own', async () => {
    const head = transcript('head2', 12)
    const other = join(dir, 'other.jsonl')
    writeFileSync(other, readFileSync(transcript('tmp', 3), 'utf8').replace('prompt 0', 'prompt Z'))
    const copies = await openIndexedCopies([head, other], 'claude-code', timing())
    expect(copies).toHaveLength(2)
    expect(copies![1].materialize([0])[0].content).toBe('prompt Z')
  })

  it('treats a file removed after the open as stale', async () => {
    const path = transcript('removed', 5)
    const disk = await indexed([path])
    rmSync(path)
    expect(() => disk.materialize([0])).toThrow(StaleTranscriptIndexError)
  })

  it('applies a result in a last line with no line break, as a full parse does', async () => {
    const path = transcript('tail-result', 5)
    appendFileSync(
      path,
      JSON.stringify({
        type: 'assistant',
        uuid: 'tail-call',
        timestamp: iso(900),
        message: { content: [{ type: 'tool_use', id: 'tc', name: 'Bash', input: {} }] },
      }) + '\n',
    )
    await indexed([path])
    appendFileSync(
      path,
      JSON.stringify({
        type: 'user',
        uuid: 'tail-result-line',
        timestamp: iso(901),
        message: { content: [{ type: 'tool_result', tool_use_id: 'tc', content: 'no', is_error: true }] },
      }),
    )
    const disk = await indexed([path])
    const call = disk.materialize([disk.metas.findIndex((message) => message.id === 'tail-call')])[0]
    expect(call.toolCalls?.[0].isError).toBe(true)
    expect(pages(disk, 4)).toEqual(pages(await full(path), 4))
  })
})

describe('transcript index handover to a copy', () => {
  const nextLine = JSON.stringify({
    type: 'user',
    uuid: 'after-switch',
    timestamp: iso(9000),
    message: { role: 'user', content: 'after the switch' },
  })

  /** An indexed source and a byte copy of it, as an account switch makes. */
  async function switched(name: string, turns = 40) {
    const source = transcript(`${name}-source`, turns)
    await indexed([source])
    const copy = join(dir, `${name}-copy.jsonl`)
    copyFileSync(source, copy)
    return { source, copy }
  }

  it('opens the copy from the handed-over index: only new bytes read, the source proven without hashing', async () => {
    const { source, copy } = await switched('hit')
    expect(await handOverTranscriptIndex(source, copy)).toBe(true)
    appendFileSync(copy, nextLine + '\n')
    await clearTranscriptIndexMemory()
    const t = timing()
    const disk = await indexed([copy, source], t)
    expect(t.indexHits).toBe(1)
    expect(t.prefixSkips).toBe(1)
    expect(t.hashMs).toBe(0)
    expect(t.diskBytes).toBe(Buffer.byteLength(nextLine) + 1)
    expect(disk.metas.at(-1)?.id).toBe('after-switch')
    expect(pages(disk, 7)).toEqual(pages(await full(copy), 7))
  })

  it('hands nothing over when the copy does not match the guard before the indexed end', async () => {
    const { source, copy } = await switched('guard')
    // Same size, changed inside the last 64 KiB.
    writeFileSync(copy, readFileSync(copy, 'utf8').replace('reply 39', 'reply Z9'))
    expect(await handOverTranscriptIndex(source, copy)).toBe(false)
    const t = timing()
    const disk = await indexed([copy], t)
    expect(t.indexHits).toBe(0)
    expect(t.diskBytes).toBe(statSync(copy).size)
    expect(pages(disk, 7)).toEqual(pages(await full(copy), 7))
  })

  it('hands nothing over when the source has no index or changed since it was indexed', async () => {
    const plain = transcript('unindexed', 5)
    const plainCopy = join(dir, 'unindexed-copy.jsonl')
    copyFileSync(plain, plainCopy)
    expect(await handOverTranscriptIndex(plain, plainCopy)).toBe(false)

    const { source, copy } = await switched('source-moved')
    // The source path now holds another file (new inode).
    const other = join(dir, 'source-moved-other.jsonl')
    copyFileSync(source, other)
    renameSync(other, source)
    expect(await handOverTranscriptIndex(source, copy)).toBe(false)
  })

  it('indexes the copy again from byte 0 when it is truncated after the handover', async () => {
    const { source, copy } = await switched('truncated')
    expect(await handOverTranscriptIndex(source, copy)).toBe(true)
    const text = readFileSync(copy, 'utf8')
    writeFileSync(copy, text.slice(0, text.indexOf('\n', text.length / 2) + 1))
    await clearTranscriptIndexMemory()
    const t = timing()
    const disk = await indexed([copy], t)
    expect(t.indexHits).toBe(0)
    expect(t.diskBytes).toBe(statSync(copy).size)
    expect(pages(disk, 7)).toEqual(pages(await full(copy), 7))
  })

  it('indexes the copy again from byte 0 when it is replaced after the handover', async () => {
    const { source, copy } = await switched('replaced')
    expect(await handOverTranscriptIndex(source, copy)).toBe(true)
    // Same bytes, new inode: only the append rule's inode check can tell.
    const fresh = join(dir, 'replaced-fresh.jsonl')
    copyFileSync(copy, fresh)
    renameSync(fresh, copy)
    const t = timing()
    const disk = await indexed([copy], t)
    expect(t.indexHits).toBe(0)
    expect(t.diskBytes).toBe(statSync(copy).size)
    expect(pages(disk, 7)).toEqual(pages(await full(copy), 7))
  })

  it('still throws StaleTranscriptIndexError when the copy differs before the guard', async () => {
    const { source, copy } = await switched('stale-copy', 60)
    expect(await handOverTranscriptIndex(source, copy)).toBe(true)
    const disk = await indexed([copy])
    writeFileSync(copy, readFileSync(copy, 'utf8').replace('"uuid":"u1"', '"uuid":"v1"'))
    expect(() => disk.materialize([disk.metas.findIndex((message) => message.id === 'u1')])).toThrow(
      StaleTranscriptIndexError,
    )
  })

  it('keeps a valid index the copy already has', async () => {
    const { source, copy } = await switched('own-index')
    await indexed([copy])
    expect(await handOverTranscriptIndex(source, copy)).toBe(false)
  })

  describe('when the source has lines its index does not hold', () => {
    const line = (id: string, content: unknown, type = 'user') =>
      JSON.stringify({ type, uuid: id, timestamp: iso(8000), message: { role: type, content } }) + '\n'
    // The indexed part ends with an open call; its error arrives in the tail.
    const call = line('open-call', [{ type: 'tool_use', id: 'open', name: 'Bash', input: {} }], 'assistant')
    const result = line('open-result', [{ type: 'tool_result', tool_use_id: 'open', content: 'no', is_error: true }])
    const tail = result + line('tail-1', 'x'.repeat(100_000)) + line('tail-2', 'second')

    async function switchedWithTail(name: string, unindexed = tail) {
      const source = transcript(`${name}-source`, 40)
      appendFileSync(source, call)
      await indexed([source])
      appendFileSync(source, unindexed)
      const copy = join(dir, `${name}-copy.jsonl`)
      copyFileSync(source, copy)
      return { source, copy }
    }

    async function expectFullParse(disk: Awaited<ReturnType<typeof indexed>>, copy: string) {
      const expected = await full(copy)
      expect(disk.materialize(disk.metas.map((_, at) => at))).toEqual(expected)
      expect(pages(disk, 7)).toEqual(pages(expected, 7))
    }

    it('hands the tail over too, so the first open reads and hashes nothing', async () => {
      const { source, copy } = await switchedWithTail('tail')
      expect(await handOverTranscriptIndex(source, copy)).toBe(true)
      await clearTranscriptIndexMemory()
      const t = timing()
      const disk = await indexed([copy, source], t)
      expect(t).toMatchObject({ indexHits: 1, prefixSkips: 1, hashMs: 0, diskBytes: 0 })
      await expectFullParse(disk, copy)
    })

    it('stops at the end of the copy when the source grew after it', async () => {
      const { source, copy } = await switchedWithTail('source-grew')
      appendFileSync(source, nextLine + '\n')
      expect(await handOverTranscriptIndex(source, copy)).toBe(true)
      const t = timing()
      const disk = await indexed([copy], t)
      expect(t).toMatchObject({ indexHits: 1, diskBytes: 0 })
      await expectFullParse(disk, copy)
      const both = await indexed([source, copy])
      expect(both.metas.at(-1)?.id).toBe('after-switch')
      await expectFullParse(both, source)
    })

    it('leaves a last line with no line break to the open', async () => {
      const { source, copy } = await switchedWithTail('partial', tail + nextLine)
      expect(await handOverTranscriptIndex(source, copy)).toBe(true)
      const t = timing()
      const disk = await indexed([copy, source], t)
      expect(t.diskBytes).toBe(Buffer.byteLength(nextLine))
      await expectFullParse(disk, copy)
      appendFileSync(copy, '\n' + line('later', 'more'))
      await expectFullParse(await indexed([copy, source]), copy)
    })

    it('takes only the lines of the source when the copy already grew', async () => {
      const { source, copy } = await switchedWithTail('copy-grew')
      appendFileSync(copy, nextLine + '\n')
      expect(await handOverTranscriptIndex(source, copy)).toBe(true)
      const t = timing()
      const disk = await indexed([copy, source], t)
      expect(t).toMatchObject({ prefixSkips: 1, hashMs: 0, diskBytes: Buffer.byteLength(nextLine) + 1 })
      await expectFullParse(disk, copy)
    })

    it('hands over only the indexed part when the tails differ', async () => {
      const { source, copy } = await switchedWithTail('tail-differs')
      writeFileSync(copy, readFileSync(copy, 'utf8').replace('"second"', '"secund"'))
      expect(await handOverTranscriptIndex(source, copy)).toBe(true)
      const t = timing()
      const copies = await openIndexedCopies([copy, source], 'claude-code', t)
      // The source is not a prefix of the copy, so it is read on its own.
      expect(copies).toHaveLength(2)
      expect(t.prefixSkips).toBe(0)
      await expectFullParse(await indexed([copy]), copy)
    })

    it('hands nothing over when the copy differs before the indexed end', async () => {
      const { source, copy } = await switchedWithTail('indexed-differs')
      writeFileSync(copy, readFileSync(copy, 'utf8').replace('reply 39', 'reply Z9'))
      expect(await handOverTranscriptIndex(source, copy)).toBe(false)
      await expectFullParse(await indexed([copy]), copy)
    })
  })
})
