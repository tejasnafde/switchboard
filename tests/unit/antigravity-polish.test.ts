import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import type { SessionConfigOption } from '@agentclientprotocol/sdk'

vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))

const { effortControlFor } = await import('../../src/shared/effort')
const { acpEffortLevels, withEffortLevels } = await import('../../src/main/provider/adapters/acp/acp-catalog')
const { parseAntigravityUsage, fetchAntigravityUsage, _resetAntigravityUsageForTests } =
  await import('../../src/main/provider/usage/antigravity-usage')
const { agyVersionProblem } = await import('../../src/main/provider/adapters/acp/agents')

const thoughtLevel = (values: string[]): SessionConfigOption =>
  ({
    id: 'thought_level',
    name: 'Thinking',
    category: 'thought_level',
    type: 'select',
    currentValue: values[values.length - 1],
    options: values.map((value) => ({ value, name: value })),
  }) as SessionConfigOption

describe('Antigravity effort levels before a model is picked', () => {
  it('reads the thought_level option, and none for a model without it', () => {
    expect(acpEffortLevels([thoughtLevel(['low', 'medium', 'high', 'xhigh'])], 'thought_level')).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
    ])
    expect(acpEffortLevels([], 'thought_level')).toEqual([])
  })

  it('walks every model of the catalog for its levels', async () => {
    const levels: Record<string, string[] | null> = {
      'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
      'gemini-pro-orchestrator': null,
      'claude-opus-5-5': ['low', 'medium', 'high'],
    }
    const models = Object.keys(levels).map((id) => ({ id, label: id, tier: 'max' as const }))
    const rows = await withEffortLevels(models, 'thought_level', async (id) => {
      if (id === 'broken') throw new Error('refused')
      return levels[id] ? [thoughtLevel(levels[id]!)] : []
    })
    expect(rows.map((r) => r.effortLevels)).toEqual([['low', 'medium', 'high', 'xhigh'], [], ['low', 'medium', 'high']])
  })

  it('a model that refuses the switch keeps no levels rather than failing the catalog', async () => {
    const rows = await withEffortLevels([{ id: 'broken', label: 'b', tier: 'max' }], 'thought_level', async () => {
      throw new Error('refused')
    })
    expect(rows).toEqual([{ id: 'broken', label: 'b', tier: 'max' }])
  })

  const models = [
    {
      id: 'gemini-4-neon',
      label: 'Neon',
      tier: 'max' as const,
      effortLevels: ['low', 'medium', 'high', 'xhigh'] as const,
    },
    { id: 'claude-opus-5-5', label: 'Opus', tier: 'max' as const, effortLevels: ['low', 'medium', 'high'] as const },
    { id: 'gemini-pro-orchestrator', label: 'Orch', tier: 'max' as const, effortLevels: [] as const },
  ].map((m) => ({ ...m, effortLevels: [...m.effortLevels] }))

  it('offers the picked model levels from the catalog while the live variants are for another model', () => {
    const control = effortControlFor({
      agentType: 'antigravity',
      model: 'claude-opus-5-5',
      models,
      variants: { available: ['low', 'medium', 'high', 'xhigh'], current: 'xhigh', modelId: 'gemini-4-neon' },
    })
    expect(control?.choices.map((c) => c.value)).toEqual(['low', 'medium', 'high'])
    expect(control?.value).toBe('')
  })

  it('reads the level from a picked model/variant id, and none for a model without levels', () => {
    expect(
      effortControlFor({
        agentType: 'antigravity',
        model: 'claude-opus-5-5/low',
        models,
        variants: { available: [], current: '' },
      })?.value,
    ).toBe('low')
    expect(
      effortControlFor({
        agentType: 'antigravity',
        model: 'gemini-pro-orchestrator',
        models,
        variants: { available: [], current: '' },
      }),
    ).toBeNull()
  })

  it('keeps the live variants when the catalog says nothing about the model', () => {
    const control = effortControlFor({
      agentType: 'antigravity',
      model: 'unknown-model',
      models,
      variants: { available: ['low', 'high'], current: 'high', modelId: 'unknown-model' },
    })
    expect(control?.choices.map((c) => c.value)).toEqual(['low', 'high'])
    expect(control?.value).toBe('high')
  })
})

describe('Antigravity usage rows', () => {
  it('lists Gemini first, then the others, and 5-hour before weekly in each group', () => {
    const bucket = (id: string, window: string) => ({ id, window, remaining_fraction: 0.5, reset_time: '' })
    const out = JSON.stringify({
      status: 'SUCCESS',
      command: {
        data: {
          groups: [
            { name: 'Claude and GPT models', buckets: [bucket('3p-weekly', 'weekly'), bucket('3p-5h', '5h')] },
            { name: 'Gemini Models', buckets: [bucket('gemini-weekly', 'weekly'), bucket('gemini-5h', '5h')] },
          ],
        },
      },
    })
    expect(parseAntigravityUsage(out)?.map((w) => w.id)).toEqual(['gemini-5h', 'gemini-weekly', '3p-5h', '3p-weekly'])
  })
})

describe('Antigravity usage refresh', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sb-agy-usage-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const counter = join(dir, 'count')
  writeFileSync(counter, '')
  // A Node fake behind the launcher each platform runs: a .cmd shim on Windows (through crossLaunch), sh elsewhere.
  const script = join(dir, 'agy.js')
  writeFileSync(
    script,
    `require('fs').appendFileSync(${JSON.stringify(counter)}, 'x\\n')\n` +
      `console.log(JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [] } } }))\n`,
  )
  const bin = join(dir, process.platform === 'win32' ? 'agy.cmd' : 'agy')
  writeFileSync(
    bin,
    process.platform === 'win32'
      ? `@"${process.execPath}" "${script}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
  )
  chmodSync(bin, 0o755)
  const runs = () => readFileSync(counter, 'utf8').split('\n').filter(Boolean).length

  it('a forced read skips the 5-minute cache, an ordinary one does not', async () => {
    _resetAntigravityUsageForTests()
    await fetchAntigravityUsage('a', bin, {})
    await fetchAntigravityUsage('a', bin, {})
    expect(runs()).toBe(1)
    await fetchAntigravityUsage('a', bin, {}, { force: true })
    expect(runs()).toBe(2)
  })
})

describe('Antigravity version gate', () => {
  it('refuses agy below 1.5 and names the update command', () => {
    const problem = agyVersionProblem('1.4.9\n')
    expect(problem).toContain('1.5')
    expect(problem).toContain('brew upgrade --cask antigravity-cli')
    expect(agyVersionProblem('0.9.0')).not.toBeNull()
  })

  it('lets 1.5 and later through, and output it cannot read', () => {
    expect(agyVersionProblem('1.5.0')).toBeNull()
    expect(agyVersionProblem('1.5.23\n')).toBeNull()
    expect(agyVersionProblem('2.0.1')).toBeNull()
    expect(agyVersionProblem('unknown')).toBeNull()
  })
})
