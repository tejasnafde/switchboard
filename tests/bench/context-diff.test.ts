// Diff tab counts while a reply streams (run on demand, not part of npm test):
//   npx vitest run --config vitest.bench.config.ts tests/bench/context-diff.test.ts --maxWorkers=1
// Each update passes a new messages array whose file diffs are the same objects, as the agent store does.
import { describe, it } from 'vitest'
import type { ChatMessage } from '@shared/types'
import { chatFileDiffRows } from '../../src/renderer/services/context-diff'

const SAMPLES = 15
const MIN_SAMPLE_MS = 5

function diffMessage(id: number, lines: number): ChatMessage {
  const old = Array.from({ length: lines }, (_, i) => `  const value_${(i * 7 + id) % 97} = compute(${i}, ${id})`)
  const next = old.slice()
  next.splice(lines >> 1, 5, 'changed a', 'changed b')
  return {
    id: `diff-${id}`,
    role: 'assistant',
    content: '',
    timestamp: id,
    fileDiff: {
      fileEditId: `turn:${id}`,
      repoRoot: '/repo',
      relPath: `src/file-${id}.ts`,
      changeKind: 'modify',
      oldContent: old.join('\n'),
      newContent: next.join('\n'),
      status: 'pending',
    },
  }
}

const history = (files: number, lines: number): ChatMessage[] =>
  Array.from({ length: files }, (_, f) => [
    diffMessage(f, lines),
    { id: `text-${f}`, role: 'assistant', content: 'text', timestamp: f } as ChatMessage,
  ]).flat()

const live = (n: number): ChatMessage => ({ id: 'live', role: 'assistant', content: 'x'.repeat(n), timestamp: n })

interface Cost {
  cpu: number
  elapsed: number
}

/** Cost of one update; a cheap update repeats until the sample is long enough to time. */
function sample(update: () => void, minMs: number): Cost {
  const cpu = process.cpuUsage()
  const start = performance.now()
  let runs = 0
  do {
    update()
    runs++
  } while (performance.now() - start < minMs)
  const elapsed = performance.now() - start
  const used = process.cpuUsage(cpu)
  return { cpu: (used.user + used.system) / 1000 / runs, elapsed: elapsed / runs }
}

function median(costs: Cost[]): string {
  const mid = (key: keyof Cost) => costs.map((c) => c[key]).sort((a, b) => a - b)[costs.length >> 1]
  return `cpu ${mid('cpu').toFixed(4)} ms, elapsed ${mid('elapsed').toFixed(4)} ms`
}

describe('Diff tab counts bench', () => {
  it('runs', () => {
    const out: string[] = []
    for (let i = 0; i < 3; i++) chatFileDiffRows(history(5, 300))

    for (const [files, lines] of [
      [5, 300],
      [30, 300],
      [100, 300],
      [100, 2000],
    ]) {
      const label = `${files} diffs x ${lines} lines`
      const first: Cost[] = []
      let messages: ChatMessage[] = []
      for (let i = 0; i < 3; i++) {
        messages = history(files, lines)
        first.push(sample(() => chatFileDiffRows([...messages, live(0)]), 0))
      }
      const updates: Cost[] = []
      for (let i = 1; i <= SAMPLES; i++)
        updates.push(sample(() => chatFileDiffRows([...messages, live(i)]), MIN_SAMPLE_MS))
      out.push(`${label}, first call (n=3): ${median(first)}`)
      out.push(`${label}, streaming update (n=${SAMPLES}): ${median(updates)}`)
    }

    let messages = history(30, 300)
    chatFileDiffRows(messages)
    const arrivals = Array.from({ length: SAMPLES }, (_, i) => diffMessage(1000 + i, 300))
    const updates = arrivals.map((arrival) => {
      messages = [...messages, arrival]
      return sample(() => chatFileDiffRows(messages), 0)
    })
    out.push(`30 diffs x 300 lines, one new diff per update (n=${SAMPLES}): ${median(updates)}`)

    process.stdout.write(`\n${out.join('\n')}\n`)
  })
})
