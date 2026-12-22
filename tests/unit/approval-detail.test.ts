import { describe, expect, it } from 'vitest'
import { approvalDetail } from '../../src/main/provider/approval-detail'

describe('approvalDetail', () => {
  it('keeps a long command whole, so its end is on the card', () => {
    const command = `${'echo ok && '.repeat(200)}rm -rf src`
    expect(JSON.parse(approvalDetail({ command }))).toEqual({ command })
  })

  it('says how much it left out of a very long input', () => {
    expect(approvalDetail('x'.repeat(4_007))).toMatch(/\n\[7 more characters are not shown here\]$/)
  })
})
