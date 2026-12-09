import { describe, it, expect, vi } from 'vitest'
import { chooseClaudeBin } from '../../src/main/provider/adapters/claude-adapter'

describe('chooseClaudeBin', () => {
  it("runs the user's installed Claude Code and never looks for the bundled binary", () => {
    const bundled = vi.fn(() => '/app/claude-agent-sdk-darwin-arm64/claude')
    expect(chooseClaudeBin({ installed: '/opt/homebrew/bin/claude', bundled })).toBe('/opt/homebrew/bin/claude')
    expect(bundled).not.toHaveBeenCalled()
  })

  it('falls back to the bundled binary when none is installed', () => {
    const bundled = '/app/claude-agent-sdk-darwin-arm64/claude'
    expect(chooseClaudeBin({ installed: null, bundled: () => bundled })).toBe(bundled)
    expect(chooseClaudeBin({ installed: null, bundled: () => null })).toBeNull()
  })

  it('keeps the provisioned link on a remote machine (the managed dir counts as installed)', () => {
    expect(chooseClaudeBin({ installed: '/home/dev/.local/bin/claude', bundled: () => '/srv/sdk/claude' })).toBe(
      '/home/dev/.local/bin/claude',
    )
  })
})
