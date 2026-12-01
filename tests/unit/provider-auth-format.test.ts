import { describe, expect, it } from 'vitest'
import {
  formatClaudeAuthStatus,
  joinShellCommands,
  loginShellFor,
  oauthCreateDirCommand,
  oauthLoginCommand,
  suggestedOauthDir,
} from '../../src/shared/provider-auth-format'

describe('provider auth formatting', () => {
  it('formats Claude auth status JSON into a compact status string', () => {
    const status = formatClaudeAuthStatus(
      JSON.stringify({
        loggedIn: true,
        authMethod: 'claude.ai',
        apiProvider: 'firstParty',
        email: 'dev@example.com',
        orgName: "dev@example.com's Organization",
        subscriptionType: 'max',
      }),
    )

    expect(status).toEqual({
      ok: true,
      message:
        "Account: dev@example.com | Org: dev@example.com's Organization | Plan: max | Auth: claude.ai / firstParty",
    })
  })

  it('returns the exact login command when Claude JSON says the dir is not logged in', () => {
    const status = formatClaudeAuthStatus('{"loggedIn":false}', '~/.claude-tejas')

    expect(status).toEqual({
      ok: false,
      message: 'Not logged in. Run: CLAUDE_CONFIG_DIR="$HOME/.claude-tejas" claude auth login',
    })
  })

  it('builds suggested OAuth dirs and copyable commands', () => {
    expect(suggestedOauthDir('claude-code', 'Tejas Work')).toBe('~/.claude-tejas-work')
    expect(suggestedOauthDir('codex', 'Tech Team')).toBe('~/.codex-tech-team')
    expect(oauthCreateDirCommand('~/.claude-tejas')).toBe('mkdir -p "$HOME/.claude-tejas"')
    expect(oauthLoginCommand('codex', '~/.codex-tech-team')).toBe('CODEX_HOME="$HOME/.codex-tech-team" codex login')
  })
})

describe('login commands per shell', () => {
  it('writes PowerShell with $env: and single quotes', () => {
    expect(oauthLoginCommand('codex', 'C:\\Users\\Ann Lee\\.codex-work', 'powershell')).toBe(
      "$env:CODEX_HOME='C:\\Users\\Ann Lee\\.codex-work'; codex login; Remove-Item Env:CODEX_HOME",
    )
    expect(oauthLoginCommand('claude-code', "C:\\it's", 'powershell')).toBe(
      "$env:CLAUDE_CONFIG_DIR='C:\\it''s'; claude auth login; Remove-Item Env:CLAUDE_CONFIG_DIR",
    )
  })

  it('expands ~ to $HOME in PowerShell', () => {
    expect(oauthLoginCommand('codex', '~/.codex-work', 'powershell')).toBe(
      '$env:CODEX_HOME="$HOME\\.codex-work"; codex login; Remove-Item Env:CODEX_HOME',
    )
    expect(oauthLoginCommand('codex', '~/my $dir', 'powershell')).toBe(
      "$env:CODEX_HOME=(Join-Path $HOME 'my $dir'); codex login; Remove-Item Env:CODEX_HOME",
    )
  })

  it('writes cmd with set "VAR=..." and %USERPROFILE%', () => {
    expect(oauthLoginCommand('codex', 'C:\\Program Files\\codex', 'cmd')).toBe(
      'set "CODEX_HOME=C:\\Program Files\\codex" && codex login & set "CODEX_HOME="',
    )
    expect(oauthLoginCommand('claude-code', '~/.claude-work', 'cmd')).toBe(
      'set "CLAUDE_CONFIG_DIR=%USERPROFILE%\\.claude-work" && claude auth login & set "CLAUDE_CONFIG_DIR="',
    )
  })

  it('treats ~\\ as the home folder, as oauth-path does', () => {
    expect(oauthLoginCommand('claude-code', '~\\.claude-work', 'powershell')).toBe(
      '$env:CLAUDE_CONFIG_DIR="$HOME\\.claude-work"; claude auth login; Remove-Item Env:CLAUDE_CONFIG_DIR',
    )
    expect(oauthCreateDirCommand('~\\.claude-work', 'cmd')).toBe(
      'if not exist "%USERPROFILE%\\.claude-work" mkdir "%USERPROFILE%\\.claude-work"',
    )
  })

  it('creates the folder in each shell and joins commands', () => {
    expect(oauthCreateDirCommand('~/.codex-work', 'powershell')).toBe(
      'New-Item -ItemType Directory -Force "$HOME\\.codex-work" | Out-Null',
    )
    expect(oauthCreateDirCommand('C:\\a b', 'cmd')).toBe('if not exist "C:\\a b" mkdir "C:\\a b"')
    expect(joinShellCommands(['a', 'b'], 'powershell')).toBe('a; b')
    expect(joinShellCommands(['a', 'b'], 'cmd')).toBe('a && b')
  })

  it('picks PowerShell on Windows and POSIX elsewhere', () => {
    expect(loginShellFor('windows')).toBe('powershell')
    expect(loginShellFor('mac')).toBe('posix')
    expect(loginShellFor('linux')).toBe('posix')
  })
})
