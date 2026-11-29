import { describe, it, expect } from 'vitest'
import type { ChatMessage } from '../../src/shared/types'
import { switchHintState } from '../../src/renderer/components/chat/switch-hint'
import { foldSwitchRows, groupIntoTurns, hiddenMessageTargets } from '../../src/renderer/components/chat/MessageList'

const A = '[[sb:agent-switched]]'
const I = '[[sb:instance-rotated]]'
const H = '[[sb:context-handoff]]'
let n = 0
const msg = (role: ChatMessage['role'], content: string): ChatMessage => ({
  id: `m${n++}`,
  role,
  content,
  timestamp: n,
})
const instances = [
  { id: 'codex-work', agentType: 'codex' as const, displayName: 'Work' },
  { id: 'claude-tejas', agentType: 'claude-code' as const, displayName: 'Tejas' },
  { id: 'claude-home', agentType: 'claude-code' as const, displayName: 'Home' },
]

describe('switchHintState', () => {
  it('names the agent, the account and the replay after an agent switch', () => {
    const messages = [msg('user', 'hi'), msg('assistant', 'ok'), msg('system', `${A} Codex → Claude Code`)]
    expect(switchHintState(messages, 'claude-code', 'claude-tejas', instances)).toEqual({
      text: '⇄ Next message goes to Claude Code · Tejas, with this chat as context',
      undo: { agentType: 'codex', instanceId: null },
    })
  })

  it('has no replay text for an account switch, and Undo goes back to the account', () => {
    const messages = [msg('user', 'hi'), msg('assistant', 'ok'), msg('system', `${I} Home → claude-tejas`)]
    expect(switchHintState(messages, 'claude-code', 'claude-tejas', instances)).toEqual({
      text: '⇄ Next message goes to Claude Code · Tejas',
      undo: { agentType: null, instanceId: 'claude-home' },
    })
  })

  it('undoes an account switch made before the agent switch', () => {
    const messages = [msg('user', 'hi'), msg('system', `${I} Home → Tejas`), msg('system', `${A} Claude Code → Codex`)]
    expect(switchHintState(messages, 'codex', 'codex-work', instances)?.undo).toEqual({
      agentType: 'claude-code',
      instanceId: 'claude-home',
    })
  })

  it('leaves the account after an agent switch to the panel, which knows the earlier one', () => {
    const messages = [
      msg('user', 'hi'),
      msg('system', `${A} Codex → Claude Code`),
      msg('system', `${I} previous instance → Tejas`),
    ]
    expect(switchHintState(messages, 'claude-code', 'claude-tejas', instances)?.undo).toEqual({
      agentType: 'codex',
      instanceId: null,
    })
  })

  it('offers no Undo when the earlier account is not known', () => {
    const messages = [msg('user', 'hi'), msg('system', `${I} previous instance → Tejas`)]
    expect(switchHintState(messages, 'claude-code', 'claude-tejas', instances)?.undo).toBeNull()
  })

  it('is gone once a message was sent, and after a switch back', () => {
    const sent = [msg('user', 'hi'), msg('system', `${A} Codex → Claude Code`), msg('user', 'next')]
    expect(switchHintState(sent, 'claude-code', 'claude-tejas', instances)).toBeNull()
    const back = [
      msg('user', 'hi'),
      msg('system', `${A} Codex → Claude Code`),
      msg('system', `${A} Claude Code → Codex`),
    ]
    expect(switchHintState(back, 'codex', 'codex-work', instances)).toBeNull()
  })
})

describe('foldSwitchRows', () => {
  it('shows one row before the user message and keeps the turn grouping', () => {
    const messages = [
      msg('user', 'hi'),
      msg('assistant', 'ok'),
      msg('system', `${A} Codex → Claude Code`),
      msg('system', `${I} codex-work → claude-tejas`),
      msg('system', `${H} Codex → Claude Code`),
      msg('user', 'next'),
    ]
    const shown = foldSwitchRows(messages, 'Claude Code', instances)
    expect(shown.map((m) => m.role)).toEqual(['user', 'assistant', 'system', 'user'])
    expect(shown[2].id).toBe(messages[4].id)
    expect(shown[2].content).toBe(
      '[[sb:switch-row]] ⇄ Switched to Claude Code · Tejas (from Codex) · earlier chat sent as context',
    )
    expect(groupIntoTurns(shown)).toHaveLength(4)
    // The stored messages are not touched.
    expect(messages[2].content).toBe(`${A} Codex → Claude Code`)
  })
})

describe('hiddenMessageTargets', () => {
  it('sends a search hit on a hidden marker to the row or message shown after it', () => {
    const messages = [
      msg('user', 'hi'),
      msg('system', `${A} Codex → Claude Code`),
      msg('system', `${H} Codex → Claude Code`),
      msg('user', 'next'),
      msg('system', `${A} Claude Code → Codex`),
    ]
    const shown = foldSwitchRows(messages, 'Codex', instances)
    const targets = hiddenMessageTargets(messages, shown)
    expect(targets.get(messages[1].id)).toBe(messages[2].id)
    expect(targets.get(messages[4].id)).toBe(messages[3].id)
    expect(targets.has(messages[2].id)).toBe(false)
  })

  it('does not treat a task notification as a sent message', () => {
    const messages = [
      msg('user', 'hi'),
      msg('system', `${A} Codex → Claude Code`),
      msg('user', '<task-notification>\n<task-id>t1</task-id>\n<status>completed</status>\n</task-notification>'),
    ]
    expect(foldSwitchRows(messages, 'Claude Code', instances).filter((m) => m.role === 'system')).toEqual([])
    expect(switchHintState(messages, 'claude-code', 'claude-tejas', instances)).not.toBeNull()
  })
})
