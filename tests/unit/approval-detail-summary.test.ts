import { describe, expect, it } from 'vitest'
import { extractSummary } from '../../src/renderer/components/chat/ApprovalCard'

describe('approval detail summary', () => {
  it('shows an object value as JSON, never [object Object]', () => {
    const detail = JSON.stringify({ tool: { toolCallId: 'call-9', title: 'gh api' } }, null, 2)
    expect(extractSummary(detail)).toBe('tool: {"toolCallId":"call-9","title":"gh api"}')
  })

  it('bounds a long object value', () => {
    const detail = JSON.stringify({ tool: { text: 'x'.repeat(500) } })
    const summary = extractSummary(detail)
    expect(summary).not.toContain('[object Object]')
    expect(summary.length).toBeLessThanOrEqual(120)
  })

  it('still prefers the command', () => {
    expect(extractSummary(JSON.stringify({ command: 'ls -la' }))).toBe('ls -la')
  })
})
