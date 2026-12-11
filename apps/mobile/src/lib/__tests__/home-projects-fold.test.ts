import { foldedSectionLabel, homeMachineList } from '../home-projects-fold'

describe('Home projects fold', () => {
  it('shows the count only while folded', () => {
    expect(foldedSectionLabel('PROJECTS', false, 12)).toBe('PROJECTS')
    expect(foldedSectionLabel('PROJECTS', true, 12)).toBe('PROJECTS 12')
    expect(foldedSectionLabel('MACHINES', true, null)).toBe('MACHINES')
  })

  it('folds the machine list when it is the section', () => {
    expect(homeMachineList(false, false, false)).toEqual({ foldHeader: true, rows: 'all' })
    expect(homeMachineList(false, false, true)).toEqual({ foldHeader: true, rows: 'security' })
  })

  it('hides the anchored footer machines while folded, even when they were open', () => {
    expect(homeMachineList(true, true, false)).toEqual({ foldHeader: false, rows: 'all' })
    expect(homeMachineList(true, true, true)).toEqual({ foldHeader: false, rows: 'security' })
    expect(homeMachineList(true, false, false)).toEqual({ foldHeader: false, rows: 'security' })
  })
})
