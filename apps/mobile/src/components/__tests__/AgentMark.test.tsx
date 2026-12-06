import React from 'react'
import { AgentMark } from '../AgentMark'
import { renderComponent } from '../../test/render'

it('draws the agent mark and names the agent', () => {
  const view = renderComponent(<AgentMark agent="opencode" />)
  expect(view.byLabel('OpenCode')).toBeTruthy()
  expect(view.countHostType('RNSVGPath')).toBe(1)
})

it('draws no logo for Claude Code or Codex, so the row keeps their names', () => {
  for (const agent of ['claude', 'claude-code', 'codex']) {
    const view = renderComponent(<AgentMark agent={agent} />)
    expect(view.allByLabel(/./)).toEqual([])
  }
})

it('draws nothing for an agent with no published mark', () => {
  const view = renderComponent(<AgentMark agent="acp-command" />)
  expect(view.allByLabel(/./)).toEqual([])
})
