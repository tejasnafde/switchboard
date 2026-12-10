import { describe, expect, it } from 'vitest'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { remoteCredentialFor, type RemoteOwnAccount } from '../../src/main/provider/remote-gate'

const own = (over: Partial<RemoteOwnAccount> = {}): RemoteOwnAccount => ({
  agentType: 'claude-code',
  enabled: true,
  authMode: 'oauth_dir',
  envKeyCount: 0,
  effectiveOauthDir: '/home/dev/.claude-vm-work',
  ...over,
})

describe('remoteCredentialFor', () => {
  it("runs one of this machine's own accounts with its own credential home", () => {
    expect(remoteCredentialFor('claude-code', undefined, own())).toEqual({
      kind: 'own',
      loginCheckDir: '/home/dev/.claude-vm-work',
    })
  })

  it('checks the default home for an own row with no dir and no env (a seeded default)', () => {
    expect(remoteCredentialFor('claude-code', undefined, own({ authMode: 'env', effectiveOauthDir: null }))).toEqual({
      kind: 'own',
      loginCheckDir: join(homedir(), '.claude'),
    })
  })

  it('skips the login check for an own row that carries env credentials', () => {
    expect(
      remoteCredentialFor('codex', undefined, own({ agentType: 'codex', authMode: 'env', envKeyCount: 1 })),
    ).toEqual({ kind: 'own', loginCheckDir: null })
  })

  it('keeps the forwarded config-dir name of an older chat', () => {
    expect(remoteCredentialFor('claude-code', '.claude-work', own())).toEqual({
      kind: 'config-dir',
      dir: join(homedir(), '.claude-work'),
    })
  })

  it('keeps the per-device default for an id this machine does not know, or a disabled or other-agent row', () => {
    const dflt = { kind: 'config-dir', dir: join(homedir(), '.claude') }
    expect(remoteCredentialFor('claude-code', undefined, null)).toEqual(dflt)
    expect(remoteCredentialFor('claude-code', undefined, own({ enabled: false }))).toEqual(dflt)
    expect(remoteCredentialFor('claude-code', undefined, own({ agentType: 'codex' }))).toEqual(dflt)
  })
})
