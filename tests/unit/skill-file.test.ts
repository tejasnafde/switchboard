import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))

import { readSkillFile, skillBody } from '../../src/main/provider/skill-file'
import { detectSkillTrigger } from '../../src/renderer/components/chat/at-mention'
import { resolvePickerKeydown } from '../../src/renderer/components/chat/picker-keydown'

const dirs: string[] = []
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'sb-skill-file-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function skill(root: string, name: string, text: string): string {
  mkdirSync(join(root, name), { recursive: true })
  const file = join(root, name, 'SKILL.md')
  writeFileSync(file, text)
  return file
}

describe('readSkillFile', () => {
  it('reads a user skill and a project skill', async () => {
    const home = tmp()
    const cwd = tmp()
    skill(join(home, '.claude', 'skills'), 'tidy', 'user')
    skill(join(cwd, '.claude', 'skills'), 'proj', 'project')
    const opts = { cwd, home, env: {} }
    expect(await readSkillFile('tidy', opts)).toBe('user')
    expect(await readSkillFile('proj', opts)).toBe('project')
  })

  it('refuses names that could walk out of a skill folder', async () => {
    const home = tmp()
    writeFileSync(join(home, 'SKILL.md'), 'secret')
    for (const name of ['..', '../x', 'a/b', '.hidden', '']) {
      await expect(readSkillFile(name, { home, env: {} })).rejects.toThrow(/not a skill name/)
    }
  })

  it("reads a skill from the chat account's own config folder, still contained", async () => {
    const home = tmp()
    const account = tmp()
    const outside = tmp()
    skill(join(account, 'skills'), 'work-only', 'account skill')
    await expect(readSkillFile('work-only', { home, env: {} })).rejects.toThrow(/No SKILL.md/)
    expect(await readSkillFile('work-only', { home, env: {}, accountHome: account })).toBe('account skill')
    writeFileSync(join(outside, 'secret.txt'), 'secret')
    mkdirSync(join(account, 'skills', 'evil'), { recursive: true })
    symlinkSync(join(outside, 'secret.txt'), join(account, 'skills', 'evil', 'SKILL.md'))
    await expect(readSkillFile('evil', { home, env: {}, accountHome: account })).rejects.toThrow(/No SKILL.md/)
  })

  it('refuses a symlink that leaves the skill folder', async () => {
    const home = tmp()
    const outside = tmp()
    writeFileSync(join(outside, 'secret.txt'), 'secret')
    const root = join(home, '.claude', 'skills')
    mkdirSync(join(root, 'evil'), { recursive: true })
    symlinkSync(join(outside, 'secret.txt'), join(root, 'evil', 'SKILL.md'))
    symlinkSync(outside, join(root, 'evil-dir'))
    writeFileSync(join(outside, 'SKILL.md'), 'secret')
    await expect(readSkillFile('evil', { home, env: {} })).rejects.toThrow(/No SKILL.md/)
    await expect(readSkillFile('evil-dir', { home, env: {} })).rejects.toThrow(/No SKILL.md/)
  })

  it('follows a symlinked skill root, since the check runs on real paths', async () => {
    const home = tmp()
    const real = tmp()
    skill(real, 'linked', 'ok')
    mkdirSync(join(home, '.claude'), { recursive: true })
    symlinkSync(real, join(home, '.claude', 'skills'))
    expect(await readSkillFile('linked', { home, env: {} })).toBe('ok')
  })

  it('reads a Codex skill from the path skills/list reported, and nothing else by it', async () => {
    const home = tmp()
    const plugin = tmp()
    const file = skill(plugin, 'codexy', 'codex body')
    expect(await readSkillFile('codexy', { home, env: {}, reportedPath: file })).toBe('codex body')
    await expect(
      readSkillFile('codexy', { home, env: {}, reportedPath: join(plugin, 'codexy', 'other.md') }),
    ).rejects.toThrow(/No SKILL.md/)
  })
})

describe('skillBody', () => {
  it('drops front matter and trims', () => {
    expect(skillBody('---\nname: x\ndescription: y\n---\n\nDo the thing.\n')).toBe('Do the thing.')
    expect(skillBody('No front matter.\n')).toBe('No front matter.')
    expect(skillBody('\uFEFF---\r\nname: x\r\n---\r\nBody')).toBe('Body')
  })
})

describe('detectSkillTrigger', () => {
  it('fires on : at a word boundary with a skill-name query', () => {
    expect(detectSkillTrigger(':tid', 4)).toEqual({ query: 'tid', rangeStart: 0, rangeEnd: 4 })
    expect(detectSkillTrigger('run :my-skill', 13)).toEqual({ query: 'my-skill', rangeStart: 4, rangeEnd: 13 })
    expect(detectSkillTrigger('x :', 3)).toEqual({ query: '', rangeStart: 2, rangeEnd: 3 })
  })
  it('ignores times, urls, emoticons and paths', () => {
    expect(detectSkillTrigger('at 10:30', 8)).toBeNull()
    expect(detectSkillTrigger('https://x', 9)).toBeNull()
    expect(detectSkillTrigger('ok :)', 5)).toBeNull()
    expect(detectSkillTrigger(':a/b', 4)).toBeNull()
  })
  it('the picker claims keys only while it has matches', () => {
    const base = { sendToMatches: null, atMatches: null, slashMatches: null }
    expect(resolvePickerKeydown({ key: 'Enter', altKey: false }, { ...base, skillMatches: 2 })).toEqual({
      menu: 'skill',
      op: 'pick',
      stopPropagation: true,
    })
    expect(resolvePickerKeydown({ key: 'Enter', altKey: false }, { ...base, skillMatches: 0 })).toBeNull()
  })
})
