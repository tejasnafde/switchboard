import React from 'react'
import { act } from 'react-test-renderer'
import { renderComponent } from '../../test/render'
import { PromptSuggestionChip } from '../PromptSuggestionChip'

describe('PromptSuggestionChip', () => {
  it('names the suggestion for a screen reader and keeps it to one line', () => {
    const v = renderComponent(<PromptSuggestionChip text="run the tests" onTake={() => {}} />)
    const chip = v.byLabel('Suggested prompt: run the tests')
    expect(chip.props.accessibilityRole).toBe('button')
    expect(v.texts()).toContain('run the tests')
    expect(v.root.findByProps({ children: 'run the tests' }).props.numberOfLines).toBe(1)
  })

  it('a tap takes the suggestion', () => {
    const onTake = jest.fn()
    const v = renderComponent(<PromptSuggestionChip text="run the tests" onTake={onTake} />)
    act(() => v.byLabel('Suggested prompt: run the tests').props.onPress())
    expect(onTake).toHaveBeenCalledTimes(1)
  })
})
