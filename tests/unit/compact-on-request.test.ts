import { describe, expect, it } from 'vitest'
import { userTurnDelivery } from '../../src/shared/turn-delivery'
import { SLASH_COMMANDS, supportsCompact } from '../../src/renderer/components/chat/slash-commands'
import { allCommands, compacts } from '../../apps/mobile/src/lib/slash'

const skill = (name: string) => ({ name, source: 'opencode' as const })

describe('userTurnDelivery', () => {
  it('leaves an idle send and an explicit queue alone', () => {
    expect(userTurnDelivery(undefined, false, true, true)).toBeUndefined()
    expect(userTurnDelivery('queue', true, false, false)).toBe('queue')
  })

  it('queues a steer while the turn compacts', () => {
    expect(userTurnDelivery('steer', true, true, false)).toBe('queue')
    expect(userTurnDelivery(undefined, true, true, false)).toBe('queue')
  })

  it('queues a /compact sent mid-turn, and steers ordinary text when not compacting', () => {
    expect(userTurnDelivery('steer', true, false, true)).toBe('queue')
    expect(userTurnDelivery('steer', true, false, false)).toBe('steer')
  })
})

describe('/compact command', () => {
  it('is a built-in that runs the compact action', () => {
    const cmd = SLASH_COMMANDS.find((c) => c.name === 'compact')
    let ran = 0
    cmd?.run?.({ compact: () => ran++ } as never)
    expect(ran).toBe(1)
  })

  it('is offered for Claude and Codex, and for other agents only when they list it', () => {
    expect(supportsCompact('claude-code', [])).toBe(true)
    expect(supportsCompact('codex', [])).toBe(true)
    expect(supportsCompact('opencode', [])).toBe(false)
    expect(supportsCompact('opencode', [skill('compact')])).toBe(true)
    expect(supportsCompact('gemini', [skill('review')])).toBe(false)
  })

  it('the phone menu adds it only where the agent compacts, once', () => {
    expect(compacts('claude', [])).toBe(true)
    expect(compacts('gemini', [])).toBe(false)
    expect(compacts('opencode', [skill('/compact')])).toBe(true)
    expect(allCommands([]).some((c) => c.name === 'compact')).toBe(false)
    const withIt = allCommands([skill('compact')], true)
    expect(withIt.filter((c) => c.name === 'compact')).toEqual([
      expect.objectContaining({ action: { kind: 'compact' } }),
    ])
  })
})
