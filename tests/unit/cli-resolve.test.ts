import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { chooseCli, cliVersion, isSwitchboardServerCopy, parseCliVersion } from '../../src/main/provider/cli-resolve'
import { claudeMcpDelivery, claudeSettingsDelivery } from '../../src/main/provider/adapters/claude-adapter'
import { installedText, notInstalledText } from '../../src/shared/agent-cli'

function choose(installed: Record<string, string | null>, candidates: string[], opts: { skip?: string } = {}) {
  return chooseCli('claude', {
    candidates,
    isExecutable: (p) => p in installed,
    versionOf: (p) => installed[p] ?? null,
    skip: opts.skip ? (p) => p.includes(opts.skip!) : undefined,
  })
}

describe('chooseCli', () => {
  const NVM = '/home/u/.nvm/versions/node/v22/bin/claude'
  const BREW = '/opt/homebrew/bin/claude'
  const LOCAL = '/home/u/.local/bin/claude'

  it('runs the newest install wherever it sits in search order', () => {
    const installed = { [BREW]: '2.1.300', [NVM]: '2.1.351', [LOCAL]: '2.1.326' }
    expect(choose(installed, [BREW, LOCAL, NVM])).toEqual({ path: NVM, version: '2.1.351' })
  })

  it('keeps search order on a tie or when versions are unreadable', () => {
    expect(choose({ [BREW]: '2.1.0', [LOCAL]: '2.1.0' }, [LOCAL, BREW])?.path).toBe(LOCAL)
    expect(choose({ [BREW]: null, [LOCAL]: null }, [LOCAL, BREW])?.path).toBe(LOCAL)
  })

  it('never runs a copy an older Switchboard left on a remote, and null means not installed', () => {
    const server =
      '/home/u/.switchboard-server/releases/0.12.0/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude'
    expect(choose({ [server]: '9.9.9', [BREW]: '2.1.0' }, [server, BREW], { skip: '.switchboard-server' })?.path).toBe(
      BREW,
    )
    expect(choose({ [server]: '9.9.9' }, [server], { skip: '.switchboard-server' })).toBeNull()
    expect(choose({}, [BREW])).toBeNull()
  })

  it('tells a server copy apart on both separators', () => {
    expect(isSwitchboardServerCopy('/home/u/.switchboard-server/current/node_modules/.bin/codex')).toBe(true)
    expect(isSwitchboardServerCopy('C:\\Users\\u\\.switchboard-server\\current\\codex.exe')).toBe(true)
    expect(isSwitchboardServerCopy('/home/u/.local/share/claude/versions/2.1.351')).toBe(false)
  })
})

describe('CLI versions', () => {
  it('reads the first x.y.z of each agent', () => {
    expect(parseCliVersion('2.1.351 (Claude Code)\n')).toBe('2.1.351')
    expect(parseCliVersion('codex-cli 0.153.2')).toBe('0.153.2')
    expect(parseCliVersion('no version')).toBeNull()
  })

  it('sends MCP servers on argv only to a Claude Code before 2.1.326', () => {
    expect(claudeMcpDelivery('2.1.300')).toBe('argv')
    expect(claudeMcpDelivery('2.1.326')).toBeUndefined()
    expect(claudeMcpDelivery(null)).toBeUndefined()
  })

  it('sends inline settings in initialize from Claude Code 2.1.327, else on argv', () => {
    expect(claudeSettingsDelivery('2.1.326')).toBe('argv')
    expect(claudeSettingsDelivery('2.1.351')).toBe('initialize')
    expect(claudeSettingsDelivery(null)).toBe('argv')
  })
})

describe('agent CLI text', () => {
  it('names the machine and the official install command', () => {
    expect(notInstalledText('codex', 'build-vm')).toBe(
      'Codex is not installed on build-vm. Install it with: npm install -g @openai/codex',
    )
    expect(installedText('claude-code', { installed: true, version: '2.1.351', path: '/usr/local/bin/claude' })).toBe(
      'Claude Code 2.1.351 at /usr/local/bin/claude',
    )
  })
})

describe('cliVersion', () => {
  it.skipIf(process.platform === 'win32')('reads a script whose interpreter is only in its own folder', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-cli-version-'))
    try {
      writeFileSync(join(dir, 'sb-fake-node'), '#!/bin/sh\necho "codex-cli 0.178.0"\n', { mode: 0o755 })
      writeFileSync(join(dir, 'codex'), '#!/usr/bin/env sb-fake-node\n', { mode: 0o755 })
      expect(cliVersion(join(dir, 'codex'))).toBe('0.178.0')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
