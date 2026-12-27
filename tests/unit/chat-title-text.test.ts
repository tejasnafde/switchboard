import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { ChatTitleText } from '../../src/renderer/components/chat/ChatTitleText'

it('shines only while the title is being written', () => {
  const html = (pending?: boolean) =>
    renderToStaticMarkup(createElement(ChatTitleText, { title: 'Fix login', pending }))
  expect(html()).toBe('Fix login')
  expect(html(false)).toBe('Fix login')
  expect(html(true)).toMatch(/class="sb-work-shine".*aria-busy="true".*>Fix login</)
})
