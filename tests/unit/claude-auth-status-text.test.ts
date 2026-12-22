import { describe, expect, it } from 'vitest'
import { formatClaudeAuthStatus, loginTerminalCommand } from '../../src/shared/provider-auth-format'

describe('Claude sign-in status text', () => {
  it('says signed out with the folder and the last expiry, never the raw JSON', () => {
    const answer = { loggedIn: false, authMethod: 'none', configDirectory: '/home/dev/.claude-acme' }
    const { ok, message } = formatClaudeAuthStatus(JSON.stringify(answer, null, 2), '/home/dev/.claude-acme')
    expect(ok).toBe(false)
    expect(message).toBe(
      'Not signed in to Claude Code | Folder: /home/dev/.claude-acme | Run: CLAUDE_CONFIG_DIR="/home/dev/.claude-acme" claude auth login',
    )
    const expired = formatClaudeAuthStatus(JSON.stringify({ ...answer, loginExpiresAt: '2026-12-03T12:00:00Z' }))
    expect(expired.message).toContain('Last sign-in expired 3 Dec 2026')
  })

  it('names the account and how long the sign-in lasts', () => {
    const answer = { loggedIn: true, email: 'dev@example.com', loginExpiresAt: '2027-01-12T12:00:00Z' }
    expect(formatClaudeAuthStatus(JSON.stringify(answer))).toEqual({
      ok: true,
      message: 'Account: dev@example.com | Signed in until 12 Jan 2027',
    })
  })
})

describe('login command for a Switchboard terminal', () => {
  it('exits the shell only after a login that worked', () => {
    expect(loginTerminalCommand('claude-code', '~/.claude-acme')).toBe(
      'CLAUDE_CONFIG_DIR="$HOME/.claude-acme" claude auth login && exit',
    )
    expect(loginTerminalCommand('codex', '~/.codex-acme', 'powershell')).toContain(
      'codex login; if ($LASTEXITCODE -eq 0) { exit }',
    )
    expect(loginTerminalCommand('opencode', '~/.x')).toBe('')
  })
})
