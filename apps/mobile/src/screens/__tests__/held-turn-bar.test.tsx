/**
 * The foot of a user bubble the backend holds: the chip, and the two actions
 * with the names a screen reader announces. The rules live in lib/heldTurns.
 */
import React from 'react'
import { act } from 'react-test-renderer'
import { HeldTurnBar } from '../ThreadFeedItems'
import { heldTurnActions } from '../../lib/held-turns'
import { renderComponent } from '../../test/render'

describe('HeldTurnBar', () => {
  it('shows the Queued chip with Send now and Cancel', () => {
    const v = renderComponent(
      <HeldTurnBar actions={heldTurnActions('claude')} onPromote={() => {}} onCancel={() => {}} />,
    )
    expect(v.texts().join(' ')).toContain('Queued')
    expect(v.texts().join(' ')).toContain('Runs after this turn')
    expect(v.iconNames()).toEqual(expect.arrayContaining(['time-outline', 'arrow-up', 'close']))
    expect(v.root.findByProps({ testID: 'held-send-now' }).props.accessibilityLabel).toBe('Send now')
    expect(v.root.findByProps({ testID: 'held-cancel' }).props.accessibilityLabel).toBe('Cancel')
  })

  it('disables Send now on OpenCode and says why', () => {
    const onPromote = jest.fn()
    const v = renderComponent(
      <HeldTurnBar actions={heldTurnActions('opencode')} onPromote={onPromote} onCancel={() => {}} />,
    )
    expect(v.root.findByProps({ testID: 'held-send-now' }).props.disabled).toBe(true)
    expect(v.texts().join(' ')).toMatch(/OpenCode cannot take a message mid-turn/)
  })

  it('enables Send now on Antigravity 1.5+ and disables it when sessionCanSteer is absent or false', () => {
    const agy15 = renderComponent(
      <HeldTurnBar
        actions={heldTurnActions('antigravity', undefined, true)}
        onPromote={() => {}}
        onCancel={() => {}}
      />,
    )
    expect(agy15.root.findByProps({ testID: 'held-send-now' }).props.disabled).toBeFalsy()
    const agyUnknown = renderComponent(
      <HeldTurnBar actions={heldTurnActions('antigravity')} onPromote={() => {}} onCancel={() => {}} />,
    )
    expect(agyUnknown.root.findByProps({ testID: 'held-send-now' }).props.disabled).toBe(true)
    const agyOld = renderComponent(
      <HeldTurnBar
        actions={heldTurnActions('antigravity', undefined, false)}
        onPromote={() => {}}
        onCancel={() => {}}
      />,
    )
    expect(agyOld.root.findByProps({ testID: 'held-send-now' }).props.disabled).toBe(true)
    expect(agyOld.texts().join(' ')).toMatch(/Antigravity cannot take a message mid-turn/)
  })

  it('calls Cancel when tapped', () => {
    const onCancel = jest.fn()
    const v = renderComponent(
      <HeldTurnBar actions={heldTurnActions('codex')} onPromote={() => {}} onCancel={onCancel} />,
    )
    act(() => {
      v.root.findByProps({ testID: 'held-cancel' }).props.onPress()
    })
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('a held queue shows Resume instead of Send now', () => {
    const onResume = jest.fn()
    const turn = { threadId: 't', messageId: 'm', text: 'x', queuedAt: 1, held: true }
    const v = renderComponent(
      <HeldTurnBar
        actions={heldTurnActions('claude', turn)}
        onPromote={() => {}}
        onResume={onResume}
        onCancel={() => {}}
      />,
    )
    expect(v.texts().join(' ')).toContain('Held')
    expect(v.root.findAllByProps({ testID: 'held-send-now' })).toHaveLength(0)
    act(() => {
      v.root.findByProps({ testID: 'held-resume' }).props.onPress()
    })
    expect(onResume).toHaveBeenCalledTimes(1)
  })

  it('a message that could not start says why and offers only Cancel', () => {
    const turn = { threadId: 't', messageId: 'm', text: 'x', queuedAt: 1, failed: 'Usage limit reached' }
    const v = renderComponent(
      <HeldTurnBar actions={heldTurnActions('claude', turn)} onPromote={() => {}} onCancel={() => {}} />,
    )
    const text = v.texts().join(' ')
    expect(text).toContain('Not sent')
    expect(text).toContain('Usage limit reached')
    expect(v.root.findAllByProps({ testID: 'held-send-now' })).toHaveLength(0)
    expect(v.root.findAllByProps({ testID: 'held-resume' })).toHaveLength(0)
    expect(v.root.findByProps({ testID: 'held-cancel' })).toBeTruthy()
  })

  it('shows a refused action on the row, in place of the hint', () => {
    const v = renderComponent(
      <HeldTurnBar
        actions={heldTurnActions('claude')}
        error="This message already started."
        onPromote={() => {}}
        onCancel={() => {}}
      />,
    )
    const text = v.texts().join(' ')
    expect(text).toContain('This message already started.')
    expect(text).not.toContain('Runs after this turn')
  })
})
