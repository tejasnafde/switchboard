import { describe, expect, it } from 'vitest'
import { archivedSubtitle, type ArchivedRow } from '../../src/renderer/components/settings/archived-list'

const NOW = Date.UTC(2026, 11, 12, 12)
const DAY = 24 * 60 * 60_000
const row = (ago: number, path = '/home/dev/acme-web'): ArchivedRow => ({
  id: 'c1',
  project_path: path,
  title: 'Fix flaky checkout test',
  updated_at: NOW - ago,
})

describe('archived chat subtitle', () => {
  it('names the project folder and how long ago', () => {
    expect(archivedSubtitle(row(2 * DAY), NOW)).toBe('acme-web · archived 2 days ago')
  })

  it('reads today, yesterday, weeks and months', () => {
    expect(archivedSubtitle(row(3_600_000), NOW)).toBe('acme-web · archived today')
    expect(archivedSubtitle(row(DAY), NOW)).toBe('acme-web · archived yesterday')
    expect(archivedSubtitle(row(21 * DAY), NOW)).toBe('acme-web · archived 3 weeks ago')
    expect(archivedSubtitle(row(1 * 7 * DAY), NOW)).toBe('acme-web · archived 1 week ago')
    expect(archivedSubtitle(row(90 * DAY), NOW)).toBe('acme-web · archived 3 months ago')
  })

  it('takes the last folder of a path with a trailing slash', () => {
    expect(archivedSubtitle(row(2 * DAY, '/home/dev/notes/'), NOW)).toBe('notes · archived 2 days ago')
  })
})
