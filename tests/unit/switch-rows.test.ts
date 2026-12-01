/**
 * The switch-row fold. The same fixture runs against Android's port
 * (SwitchRowsFixturesTest.kt), so the desktop and both phones agree.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve, dirname } from 'node:path'
import {
  applySwitchRows,
  planSwitchRows,
  resolveAccountName,
  switchHintText,
  SWITCH_ROW_PREFIX,
  UNKNOWN_ACCOUNT,
  type SwitchEntry,
  type SwitchRowPlan,
} from '../../src/shared/switch-rows'
import { systemRowView } from '../../src/shared/system-markers'

const here = dirname(fileURLToPath(import.meta.url))
const cases: Array<{
  id: string
  currentAgent: string | null
  accounts: Record<string, string>
  entries: SwitchEntry[]
  expected: SwitchRowPlan
}> = JSON.parse(readFileSync(resolve(here, '../fixtures/switch-row-cases.json'), 'utf8'))

describe('planSwitchRows', () => {
  it.each(cases.map((c) => [c.id, c] as const))('%s', (_id, c) => {
    const plan = planSwitchRows(c.entries, { currentAgent: c.currentAgent, resolveAccount: (n) => c.accounts[n] })
    expect(plan).toEqual(c.expected)
  })
})

describe('applySwitchRows', () => {
  it('replaces the fold with one display row and drops the other markers', () => {
    const c = cases.find((x) => x.id === 'agent-switch-reload-order')!
    const shown = applySwitchRows(
      c.entries,
      (e) => e,
      (e, content) => ({ ...e, content }),
    )
    const rows = shown.filter((e) => e.role === 'system')
    expect(rows).toHaveLength(1)
    expect(rows[0].content.startsWith(SWITCH_ROW_PREFIX)).toBe(true)
    expect(systemRowView(rows[0].content)).toEqual({
      kind: 'notice',
      title: '⇄ Switched to Claude Code · Tejas (from Codex) · earlier chat sent as context',
      body: '',
    })
  })

  it('returns the same array when nothing folds', () => {
    const items = [{ role: 'user', content: 'hi' }]
    expect(
      applySwitchRows(
        items,
        (e) => e,
        (e) => e,
      ),
    ).toBe(items)
  })
})

describe('resolveAccountName', () => {
  it('resolves a stored instance id to its display name', () => {
    expect(resolveAccountName('claude-tejas', (id) => (id === 'claude-tejas' ? 'Tejas' : undefined))).toBe('Tejas')
  })

  it('keeps a stored display name nothing resolves', () => {
    expect(resolveAccountName('Work', () => undefined)).toBe('Work')
  })

  it('never shows a placeholder name', () => {
    for (const name of ['previous instance', 'its account', ' ']) {
      expect(resolveAccountName(name, () => 'X')).toBe(UNKNOWN_ACCOUNT)
    }
  })
})

describe('switchHintText', () => {
  it('names the replay only when the agent changed', () => {
    expect(switchHintText('Claude Code', 'Tejas', true)).toBe(
      '⇄ Next message goes to Claude Code · Tejas, with this chat as context',
    )
    expect(switchHintText('Claude Code', 'Tejas', false)).toBe('⇄ Next message goes to Claude Code · Tejas')
    expect(switchHintText('Codex', null, false)).toBe('⇄ Next message goes to Codex')
  })
})
