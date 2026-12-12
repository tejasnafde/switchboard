import { describe, expect, it } from 'vitest'
import cases from '../fixtures/chat-move-cases.json'
import {
  clampMoveMode,
  isMoveId,
  isMoveReadOnly,
  moveSendTarget,
  isSafeRelativePath,
  moveAccountNeedsPicker,
  moveIdentityKey,
  moveModelFallback,
  moveRowKey,
  movedRowVisibility,
  readMoveMaxMode,
  resolveMoveAccount,
  type MoveAccount,
  type MoveListRow,
} from '../../src/shared/chat-move'
import type { RuntimeMode } from '../../src/shared/provider-events'

describe('resolveMoveAccount (fixture)', () => {
  for (const c of cases.accounts) {
    it(c.name, () => {
      expect(resolveMoveAccount(c.source, c.targets as MoveAccount[], c.remembered)).toEqual(c.expected)
    })
  }

  it('asks with a picker unless the identity matched', () => {
    expect(moveAccountNeedsPicker({ kind: 'matched', instanceId: 'a' })).toBe(false)
    expect(moveAccountNeedsPicker({ kind: 'default', instanceId: 'a' })).toBe(true)
    expect(moveAccountNeedsPicker({ kind: 'remembered', instanceId: 'a' })).toBe(true)
  })

  it('normalises the provider-reported identity', () => {
    expect(moveIdentityKey('  Dev@Example.com ')).toBe('dev@example.com')
    expect(moveIdentityKey('')).toBeNull()
    expect(moveIdentityKey(null)).toBeNull()
  })
})

describe('clampMoveMode (fixture)', () => {
  for (const c of cases.modes) {
    it(`${c.source} under ${c.targetMax} is ${c.expected}`, () => {
      expect(clampMoveMode(c.source, c.targetMax as RuntimeMode)).toBe(c.expected)
    })
  }

  it('reads an unknown stored cap as the default, never wider', () => {
    expect(readMoveMaxMode('full-access')).toBe('full-access')
    expect(readMoveMaxMode('anything')).toBe('auto')
    expect(readMoveMaxMode(null)).toBe('auto')
  })
})

describe('moveModelFallback', () => {
  it('keeps a model the target lists and notes one it does not', () => {
    expect(moveModelFallback('opus', ['opus', 'sonnet'])).toEqual({ model: 'opus', note: null })
    const missing = moveModelFallback('gpt-x', ['opus'])
    expect(missing.model).toBeNull()
    expect(missing.note).toContain('gpt-x')
    expect(moveModelFallback(null, ['opus'])).toEqual({ model: null, note: null })
  })
})

describe('movedRowVisibility (fixture)', () => {
  for (const c of cases.visibility) {
    it(c.name, () => {
      const { hidden, diverged } = movedRowVisibility(c.rows as MoveListRow[], new Set(c.connected))
      expect([...hidden].sort()).toEqual(c.hidden.map(([m, id]) => moveRowKey(m, id)).sort())
      expect([...diverged].sort()).toEqual(c.diverged.map(([m, id]) => moveRowKey(m, id)).sort())
    })
  }
})

describe('payload checks', () => {
  it('accepts only client move ids of a fixed shape', () => {
    expect(isMoveId('mv_abcdef12')).toBe(true)
    expect(isMoveId('mv_../../x')).toBe(false)
    expect(isMoveId('agent_1')).toBe(false)
  })

  it('refuses traversal, absolute paths and .git', () => {
    expect(isSafeRelativePath('src/a.ts')).toBe(true)
    expect(isSafeRelativePath('../a')).toBe(false)
    expect(isSafeRelativePath('/etc/passwd')).toBe(false)
    expect(isSafeRelativePath('C:/x')).toBe(false)
    expect(isSafeRelativePath('a/.git/config')).toBe(false)
    expect(isSafeRelativePath('a//b')).toBe(false)
  })
})

describe('a departed chat keeps its composer', () => {
  it('is read-only only while it is moving', () => {
    expect(isMoveReadOnly({ state: 'departing' })).toBe(true)
    expect(isMoveReadOnly({ state: 'departed', movedTo: { installId: 'b', conversationId: 'c' } })).toBe(false)
    expect(isMoveReadOnly(null)).toBe(false)
  })

  it('sends go to the copy on the machine that holds the chat now', () => {
    expect(moveSendTarget({ state: 'departed', movedTo: { installId: 'b', conversationId: 'c9' } })).toEqual({
      installId: 'b',
      conversationId: 'c9',
    })
    expect(moveSendTarget({ state: 'departed', movedTo: { installId: 'b', conversationId: null } })).toBeNull()
    expect(moveSendTarget({ state: 'departing' })).toBeNull()
  })
})
