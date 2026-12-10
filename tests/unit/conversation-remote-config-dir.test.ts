import { beforeEach, describe, expect, it } from 'vitest'
import { createMigratedDb } from './helpers/test-db'
import {
  addProject,
  createConversation,
  getConversationRemoteConfigDir,
  recordThreadSession,
  setConversationRemoteConfigDir,
} from '../../src/main/db/database'

beforeEach(() => {
  createMigratedDb()
  addProject('/repo', 'Repo')
  createConversation('agent_1', '/repo', 'claude-code', 'Remote chat')
})

describe('conversation remote config dir', () => {
  it('is null until a forwarded dir is stored', () => {
    expect(getConversationRemoteConfigDir('agent_1')).toBeNull()
  })

  it('stores and clears the forwarded dir name', () => {
    setConversationRemoteConfigDir('agent_1', '.claude-work')
    expect(getConversationRemoteConfigDir('agent_1')).toBe('.claude-work')
    setConversationRemoteConfigDir('agent_1', null)
    expect(getConversationRemoteConfigDir('agent_1')).toBeNull()
  })

  it('reads and writes through a rotated session id', () => {
    recordThreadSession('uuid-rotated', 'agent_1')
    setConversationRemoteConfigDir('uuid-rotated', '.claude-work')
    expect(getConversationRemoteConfigDir('agent_1')).toBe('.claude-work')
    expect(getConversationRemoteConfigDir('uuid-rotated')).toBe('.claude-work')
  })
})
