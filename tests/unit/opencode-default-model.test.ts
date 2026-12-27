/**
 * The model a new OpenCode chat starts on when the user picked none, or when
 * the saved default is gone from the live list: none, so OpenCode uses its
 * own default. No shipped model id ever stands in.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMigratedDb } from './helpers/test-db'

vi.mock('../../src/main/db/provider-instances', () => ({ getProviderInstanceFull: () => null }))

import { setSetting } from '../../src/main/db/database'
import { sessionDefaultsFor } from '../../src/main/provider/session-defaults'
import { defaultModelFor, type ModelOption } from '../../src/shared/models'

const live = (...ids: string[]) => ids.map((id): ModelOption => ({ id, label: id, tier: 'balanced' }))
const modelOf = (list: ModelOption[] | undefined, requested?: string) =>
  sessionDefaultsFor('t-new', 'opencode', { model: requested }, '/repo', () => list).model

beforeEach(() => createMigratedDb())

describe('default OpenCode model', () => {
  it('is unset while the user picked none, with and without a live list', () => {
    expect(defaultModelFor('opencode')).toBe('')
    expect(modelOf(undefined)).toBeUndefined()
    expect(modelOf(live('opencode/one'))).toBeUndefined()
  })

  it('is the saved pick while the live list has it, a variant of it included', () => {
    setSetting('chat.defaultModel.opencode', 'opencode/one')
    expect(modelOf(live('opencode/one', 'opencode/two'))).toBe('opencode/one')
    setSetting('chat.defaultModel.opencode', 'opencode/one/high')
    expect(modelOf(live('opencode/one', 'opencode/two'))).toBe('opencode/one/high')
  })

  it('is unset once the live list no longer has the saved pick', () => {
    setSetting('chat.defaultModel.opencode', 'nvidia-nim/z-ai/glm-5.1')
    expect(modelOf(live('opencode/one'))).toBeUndefined()
  })

  it('stays the saved pick when there is no live list to check it against', () => {
    setSetting('chat.defaultModel.opencode', 'opencode/one')
    expect(modelOf(undefined)).toBe('opencode/one')
    expect(modelOf([])).toBe('opencode/one')
  })

  it('never replaces a model the chat asked for', () => {
    expect(modelOf(live('opencode/one'), 'custom/mine')).toBe('custom/mine')
  })
})
