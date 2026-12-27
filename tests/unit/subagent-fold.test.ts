import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { SubagentTreeNode } from '../../src/shared/subagent-tree'
import { SubagentRows, taskFoldText } from '../../src/renderer/components/hub/SubagentRows'

const node = (id: string, over: Partial<SubagentTreeNode> = {}): SubagentTreeNode => ({
  id,
  kind: 'claude_task',
  title: `Title ${id}`,
  label: 'Shell',
  status: 'done',
  startedAt: 0,
  endedAt: 1000,
  chat: null,
  children: [],
  ...over,
})

it('tasks start folded, and started chats stay in view', () => {
  const nodes = [node('a'), node('b', { status: 'running', endedAt: null }), node('c', { kind: 'started_chat' })]
  const html = renderToStaticMarkup(createElement(SubagentRows, { nodes, chatId: 'chat' }))
  expect(html).toContain('aria-expanded="false"')
  expect(html).toContain('2 tasks · 1 running')
  expect(html).not.toContain('Title a')
  expect(html).toContain('Title c')
})

it('the closed line names what still matters', () => {
  expect(taskFoldText([node('a')])).toBe('1 task')
  expect(taskFoldText([node('a', { status: 'failed' }), node('b', { status: 'waiting' }), node('c')])).toBe(
    '3 tasks · 1 waiting · 1 failed',
  )
})
