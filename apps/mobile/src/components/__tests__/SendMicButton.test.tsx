/**
 * The composer's primary button, rendered.
 *
 * `lib/composer.ts` already unit-tests the rules; nothing checked that the
 * component renders the state those rules produce. That gap is where a wrong
 * glyph or a missing label would live.
 */
import React from 'react'
import { PanResponder } from 'react-native'
import { act } from 'react-test-renderer'
import { SendMicButton } from '../SendMicButton'
import type { Dictation } from '../../hooks/useDictation'
import { renderComponent, type Node } from '../../test/render'

function dictation(over: Partial<Dictation> = {}): Dictation {
  return {
    available: true,
    listening: false,
    refining: false,
    start: jest.fn(async () => true),
    stop: jest.fn(),
    ...over,
  }
}

function view(props: Partial<React.ComponentProps<typeof SendMicButton>> = {}) {
  return renderComponent(
    <SendMicButton
      canSend={false}
      isRunning={false}
      dictation={props.dictation ?? dictation()}
      onSend={jest.fn()}
      onStopTurn={jest.fn()}
      {...props}
    />,
  )
}

describe('SendMicButton', () => {
  it('is a send arrow when there is something to send', () => {
    const v = view({ canSend: true })
    expect(v.byLabel('Send message')).toBeTruthy()
    expect(v.iconNames()).toContain('arrow-up')
  })

  it('is a mic on an empty idle composer', () => {
    const v = view()
    expect(v.byLabel(/hold to dictate/i)).toBeTruthy()
    expect(v.iconNames()).toContain('mic')
  })

  it('is a stop square when running with nothing to send', () => {
    const v = view({ isRunning: true })
    expect(v.byLabel('Stop the agent').props.testID).toBe('stop-button')
    expect(v.iconNames()).toContain('stop')
  })

  it('still offers send during a turn, because a follow-up is queued', () => {
    // Regression: Stop used to REPLACE Send, making a mid-turn follow-up
    // impossible to type at all.
    const v = view({ isRunning: true, canSend: true })
    expect(v.byLabel('Send message')).toBeTruthy()
    expect(v.iconNames()).toContain('arrow-up')
    expect(v.iconNames()).not.toContain('mic')
  })

  it('shows the hold hint while dictating, so the gesture is discoverable', () => {
    const v = view({ dictation: dictation({ listening: true }) })
    expect(v.texts().join(' ')).toMatch(/slide up to lock/i)
  })

  it('shows no hint when idle', () => {
    expect(view().texts().join(' ')).not.toMatch(/slide up/i)
  })

  it('renders exactly one primary button in every state', () => {
    // Two tappable circles in the composer would be ambiguous.
    for (const props of [{}, { canSend: true }, { isRunning: true }, { isRunning: true, canSend: true }]) {
      const v = view(props)
      const buttons = v.root.findAll((n: Node) => n.props?.accessibilityRole === 'button', { deep: false })
      expect(buttons).toHaveLength(1)
    }
  })
})

describe('letting go before dictation has started', () => {
  let gesture: Record<string, (event: unknown, drag: { dx: number; dy: number }) => void>
  let started: (ok: boolean) => void
  const at = (dx = 0, dy = 0) => [{}, { dx, dy }] as const

  beforeEach(() => {
    jest.useFakeTimers()
    jest.spyOn(PanResponder, 'create').mockImplementation((config) => {
      gesture = config as typeof gesture
      return { panHandlers: {} } as ReturnType<typeof PanResponder.create>
    })
  })
  afterEach(() => {
    jest.restoreAllMocks()
    jest.useRealTimers()
  })

  /** Hold past the threshold; `started` then answers the pending start. */
  function hold(isRunning = false) {
    const dict = dictation({ start: jest.fn(() => new Promise<boolean>((resolve) => (started = resolve))) })
    const onStopTurn = jest.fn()
    const v = view({ dictation: dict, isRunning, onStopTurn })
    act(() => {
      gesture.onPanResponderGrant(...at())
      jest.advanceTimersByTime(300)
    })
    expect(dict.start).toHaveBeenCalledTimes(1)
    return { dict, onStopTurn, v }
  }
  const answer = (ok: boolean) => act(async () => started(ok))

  it('stops the dictation as soon as it starts, and leaves a running turn alone', async () => {
    const { dict, onStopTurn } = hold(true)
    act(() => gesture.onPanResponderRelease(...at()))
    expect(dict.stop).not.toHaveBeenCalled()
    await answer(true)
    expect(dict.stop).toHaveBeenCalledTimes(1)
    expect(onStopTurn).not.toHaveBeenCalled()
  })

  it('stops it too when the system takes the touch, as the permission dialog does', async () => {
    const { dict } = hold()
    act(() => gesture.onPanResponderTerminate(...at()))
    await answer(true)
    expect(dict.stop).toHaveBeenCalledTimes(1)
  })

  it('keeps it running hands-free after a slide up', async () => {
    const { dict } = hold()
    act(() => gesture.onPanResponderRelease(...at(0, -200)))
    await answer(true)
    expect(dict.stop).not.toHaveBeenCalled()
    // Locked: a tap ends it.
    act(() => {
      gesture.onPanResponderGrant(...at())
      gesture.onPanResponderRelease(...at())
    })
    expect(dict.stop).toHaveBeenCalledTimes(1)
  })

  it('still dictates until the release when the finger stays down', async () => {
    const { dict } = hold()
    await answer(true)
    expect(dict.stop).not.toHaveBeenCalled()
    act(() => gesture.onPanResponderRelease(...at()))
    expect(dict.stop).toHaveBeenCalledTimes(1)
  })
})
