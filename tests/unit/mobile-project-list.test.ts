/**
 * Projects-screen search helpers.
 */
import { describe, it, expect } from 'vitest'
import { matchesQuery, savedProjectsStatus } from '../../apps/mobile/src/lib/project-list'
import { initialsFromEmail } from '../../apps/mobile/src/lib/account'

describe('matchesQuery', () => {
  const project = { name: 'Switchboard', path: '/Users/t/Desktop/projects/switchboard' }

  it('matches everything on an empty or whitespace query', () => {
    expect(matchesQuery(project, '')).toBe(true)
    expect(matchesQuery(project, '   ')).toBe(true)
  })

  it('matches the name case-insensitively', () => {
    expect(matchesQuery(project, 'switch')).toBe(true)
    expect(matchesQuery(project, 'BOARD')).toBe(true)
  })

  it('matches on the path, so two checkouts of one repo are separable', () => {
    expect(matchesQuery(project, 'desktop/projects')).toBe(true)
    expect(matchesQuery({ name: 'app', path: '/work/copy-two/app' }, 'copy-two')).toBe(true)
  })

  it('rejects a non-match', () => {
    expect(matchesQuery(project, 'kanban')).toBe(false)
  })

  it('ignores surrounding whitespace in the query', () => {
    expect(matchesQuery(project, '  switch  ')).toBe(true)
  })
})

describe('initialsFromEmail', () => {
  it('takes initials from a dotted local part', () => {
    expect(initialsFromEmail('dev.user@example.com')).toBe('TN')
    expect(initialsFromEmail('ada_lovelace@x.dev')).toBe('AL')
    expect(initialsFromEmail('grace-hopper@navy.mil')).toBe('GH')
  })

  it('uses the first two letters of a single-word local part', () => {
    expect(initialsFromEmail('tejas@example.com')).toBe('TE')
  })

  it('ignores a plus-address suffix as a separate word only when it has content', () => {
    expect(initialsFromEmail('tejas+switchboard@x.io')).toBe('TS')
  })

  it('returns a neutral dash rather than wrong initials', () => {
    expect(initialsFromEmail(null)).toBe('-')
    expect(initialsFromEmail(undefined)).toBe('-')
    expect(initialsFromEmail('')).toBe('-')
    expect(initialsFromEmail('...@x.io')).toBe('-')
  })

  it('handles a one-letter local part without padding it', () => {
    expect(initialsFromEmail('t@x.io')).toBe('T')
  })
})

describe('savedProjectsStatus', () => {
  it('says nothing over a live list', () => {
    expect(savedProjectsStatus(true, null)).toBeNull()
  })

  it('shows the saved list with progress while the machine has not answered', () => {
    expect(savedProjectsStatus(false, null)).toEqual({
      label: 'Showing saved projects',
      loading: true,
      canRetry: false,
    })
  })

  it('names the failure and offers Retry when the machine cannot answer', () => {
    for (const live of [false, true]) {
      expect(savedProjectsStatus(live, 'Backend not connected yet.')).toEqual({
        label: 'Showing saved projects',
        detail: 'Backend not connected yet.',
        loading: false,
        canRetry: true,
      })
    }
  })
})
