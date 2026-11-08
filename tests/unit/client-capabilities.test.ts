/**
 * The client capability contract: which runtime events need one, how a client's
 * advertised list is read off the wire, and that a `hello` carrying a malformed
 * list is still a usable resume request.
 */
import { describe, it, expect } from 'vitest'
import {
  CLIENT_CAPABILITIES,
  CLIENT_CAPABILITIES_MAX,
  clientAllowsEvent,
  decodeClientCapabilities,
  eventCapability,
} from '../../src/shared/client-capabilities'
import { encodeFrame, decodeFrame } from '../../src/shared/ws-protocol'
import { ProviderChannels } from '../../src/shared/ipc-channels'

describe('eventCapability', () => {
  it('gates hub.children-changed', () => {
    expect(eventCapability(ProviderChannels.EVENT, [{ type: 'hub.children-changed', threadId: 'a' }])).toBe(
      'hub_children_events_v1',
    )
  })

  it('leaves every other runtime event open', () => {
    expect(eventCapability(ProviderChannels.EVENT, [{ type: 'content', threadId: 'a' }])).toBeUndefined()
    expect(eventCapability(ProviderChannels.EVENT, [{ type: 'turn.completed' }])).toBeUndefined()
  })

  it('leaves other channels open, whatever they carry', () => {
    expect(eventCapability('app:conversations-changed', [{ type: 'hub.children-changed' }])).toBeUndefined()
  })

  it('reads a frame with no usable payload as open', () => {
    expect(eventCapability(ProviderChannels.EVENT, [])).toBeUndefined()
    expect(eventCapability(ProviderChannels.EVENT, [null])).toBeUndefined()
    expect(eventCapability(ProviderChannels.EVENT, ['hub.children-changed'])).toBeUndefined()
    expect(eventCapability(ProviderChannels.EVENT, [{ type: 7 }])).toBeUndefined()
  })
})

describe('clientAllowsEvent', () => {
  it('passes an ungated event to a client that advertised nothing', () => {
    expect(clientAllowsEvent([], undefined)).toBe(true)
  })

  it('holds a gated event from a client that did not name it', () => {
    expect(clientAllowsEvent([], 'hub_children_events_v1')).toBe(false)
    expect(clientAllowsEvent(['something_else_v1'], 'hub_children_events_v1')).toBe(false)
  })

  it('passes a gated event to a client that named it', () => {
    expect(clientAllowsEvent(['hub_children_events_v1'], 'hub_children_events_v1')).toBe(true)
  })
})

describe('decodeClientCapabilities', () => {
  it('reads a list of names', () => {
    expect(decodeClientCapabilities(['a', 'b'])).toEqual(['a', 'b'])
  })

  it('reads anything that is not a list of names as none', () => {
    expect(decodeClientCapabilities(undefined)).toBeUndefined()
    expect(decodeClientCapabilities('hub_children_events_v1')).toBeUndefined()
    expect(decodeClientCapabilities([])).toBeUndefined()
    expect(decodeClientCapabilities([1, true, null])).toBeUndefined()
  })

  it('keeps the names out of a mixed list, deduplicated and bounded', () => {
    expect(decodeClientCapabilities(['a', 2, 'a', 'b'])).toEqual(['a', 'b'])
    const many = Array.from({ length: CLIENT_CAPABILITIES_MAX + 10 }, (_, i) => `cap_${i}`)
    expect(decodeClientCapabilities(many)).toHaveLength(CLIENT_CAPABILITIES_MAX)
  })
})

describe('the hello frame', () => {
  it('carries what this build advertises, round trip', () => {
    const frame = decodeFrame(
      encodeFrame({ k: 'hello', since: 12, epoch: 'e1', capabilities: [...CLIENT_CAPABILITIES] }),
    )
    expect(frame).toEqual({ k: 'hello', since: 12, epoch: 'e1', capabilities: [...CLIENT_CAPABILITIES] })
  })

  it('stays a usable resume request when the list is malformed', () => {
    const frame = decodeFrame(JSON.stringify({ k: 'hello', since: 12, epoch: 'e1', capabilities: 'nope' }))
    expect(frame).toEqual({ k: 'hello', since: 12, epoch: 'e1', capabilities: undefined })
  })

  it('reads an older client, which sends none', () => {
    expect(decodeFrame(JSON.stringify({ k: 'hello', since: 3 }))).toEqual({
      k: 'hello',
      since: 3,
      epoch: undefined,
      capabilities: undefined,
    })
  })
})
