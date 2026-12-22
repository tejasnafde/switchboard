/**
 * The last plan a usage reading named for an account: stored on its row, sent
 * with the account list, kept across edits that leave the credentials alone
 * and dropped when they change.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMigratedDb } from './helpers/test-db'

vi.mock('../../src/main/runtime', () => ({
  isElectron: false,
  userDataDir: () => '/tmp/switchboard-vitest',
  appRootDir: () => '/tmp/switchboard-vitest',
  getSafeStorage: () => null,
}))

const { listProviderInstances, recordInstancePlan, upsertProviderInstance } =
  await import('../../src/main/db/provider-instances')

const planOf = (id: string) => listProviderInstances().find((i) => i.id === id)?.lastPlan

beforeEach(() => {
  createMigratedDb()
})

describe('last known plan', () => {
  it('starts empty and keeps what a reading named', () => {
    expect(planOf('claude-code-default')).toBeNull()
    expect(recordInstancePlan('claude-code-default', 'max')).toBe(true)
    expect(planOf('claude-code-default')).toBe('max')
    expect(recordInstancePlan('claude-code-default', 'max')).toBe(false)
    expect(recordInstancePlan('claude-code-default', '  ')).toBe(false)
    expect(planOf('claude-code-default')).toBe('max')
  })

  it('does not count a reading as an edit', () => {
    const before = listProviderInstances().find((i) => i.id === 'codex-default')!.updatedAt
    recordInstancePlan('codex-default', 'pro')
    expect(listProviderInstances().find((i) => i.id === 'codex-default')!.updatedAt).toBe(before)
  })

  it('survives a rename and is dropped when the credentials change', () => {
    upsertProviderInstance({
      agentType: 'claude-code',
      displayName: 'Work',
      authMode: 'oauth_dir',
      oauthDir: '/tmp/sb-plan-a',
    })
    const id = listProviderInstances().find((i) => i.displayName === 'Work')!.id
    recordInstancePlan(id, 'team')

    upsertProviderInstance({ id, agentType: 'claude-code', displayName: 'Work renamed' })
    expect(planOf(id)).toBe('team')

    upsertProviderInstance({ id, agentType: 'claude-code', displayName: 'Work renamed', oauthDir: '/tmp/sb-plan-b' })
    expect(planOf(id)).toBeNull()
  })
})
