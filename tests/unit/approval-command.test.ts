import { describe, expect, it } from 'vitest'
import { approvalCommand } from '../../src/renderer/components/chat/approval-command'

describe('approvalCommand', () => {
  it('returns the whole command, never cut', () => {
    const command = `git push origin ${'feature/'.repeat(30)}x --force-with-lease`
    expect(approvalCommand(JSON.stringify({ command, description: 'push' }, null, 2))).toBe(command)
  })

  it('joins an argv command', () => {
    expect(approvalCommand(JSON.stringify({ command: ['bash', '-lc', 'npm test'] }))).toBe('bash -lc npm test')
  })

  it('reads the command from JSON the adapter cut off', () => {
    const detail = '{\n  "command": "echo \\"hi\\" && ls",\n  "description": "Lis'
    expect(approvalCommand(detail)).toBe('echo "hi" && ls')
  })

  it('is null when there is no command', () => {
    expect(approvalCommand(JSON.stringify({ file_path: 'a.ts' }))).toBeNull()
    expect(approvalCommand('plain text')).toBeNull()
  })
})
