import { describe, it, expect } from 'vitest'
import { reviewsMachineNote } from '../../src/renderer/components/reviews/review-states'

describe('reviewsMachineNote', () => {
  it('stays away with no remote connected', () => {
    expect(reviewsMachineNote([])).toBeNull()
  })
  it('names the connected remotes whose accounts Reviews does not read', () => {
    expect(reviewsMachineNote(['vm-1'])).toContain('only on vm-1 shows')
    expect(reviewsMachineNote(['vm-1', 'vm-2', 'vm-3'])).toContain('only on vm-1, vm-2 and vm-3 shows')
  })
})
