// @vitest-environment jsdom
/** The desktop card of `add_project` shows the whole folder and name with nothing to open first. */
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it } from 'vitest'
import { ApprovalCard } from '../../src/renderer/components/chat/ApprovalCard'
import { ADD_PROJECT_CARD_TOOL, addProjectDetail } from '../../src/shared/agent-add-project'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it('shows a long path whole, and offers no lasting approval', () => {
  const path = `/Users/dev/${'nested-folder/'.repeat(30)}app`
  const el = document.createElement('div')
  const root = createRoot(el)
  act(() =>
    root.render(
      createElement(ApprovalCard, {
        onDecide: () => {},
        message: {
          id: 'approval_sbmcp_1',
          role: 'assistant',
          content: '',
          timestamp: 0,
          approval: { toolName: ADD_PROJECT_CARD_TOOL, detail: addProjectDetail(path, 'app'), status: 'pending' },
        },
      }),
    ),
  )
  expect(el.querySelector('details')).toBeNull()
  expect(el.textContent).toContain(`Folder: ${path}\nName: app`)
  expect(el.textContent).toContain('Approve once')
  expect(el.textContent).not.toMatch(/always/i)
  act(() => root.unmount())
})
