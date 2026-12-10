import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import Database from 'better-sqlite3'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  closeDb,
  getDb,
  addProject,
  createConversation,
  recordThreadSession,
  resolveRootThreadId,
  getConversationRuntimeMode,
  setConversationRuntimeMode,
} from '../../src/main/db/database'
import {
  listProjectLinks,
  linkProjectFolders,
  unlinkProjectFolder,
  setProjectGroupingOverride,
  dismissProjectLinkSuggestion,
} from '../../src/main/db/project-links'
import { createMachine, deleteMachine, listMachines, updateMachine } from '../../src/main/db/machines'
import { readProjectIdentity, writeProjectAnchorFile } from '../../src/main/projects/project-identity'

describe('project_links and machines migration', () => {
  let dataDir: string
  let prevDataDir: string | undefined

  beforeEach(() => {
    closeDb()
    dataDir = mkdtempSync(join(tmpdir(), 'sb-project-links-db-'))
    prevDataDir = process.env.SWITCHBOARD_DATA_DIR
    process.env.SWITCHBOARD_DATA_DIR = dataDir
  })

  afterEach(() => {
    closeDb()
    if (prevDataDir === undefined) delete process.env.SWITCHBOARD_DATA_DIR
    else process.env.SWITCHBOARD_DATA_DIR = prevDataDir
    rmSync(dataDir, { recursive: true, force: true })
  })

  it('migrates an existing database preserving projects, conversations, and resolveRootThreadId', () => {
    // Seed a pre-migration database file on disk without project_links or machines always_on columns
    const dbDir = join(dataDir, 'data')
    mkdirSync(dbDir, { recursive: true })
    const legacy = new Database(join(dbDir, 'switchboard.db'))
    legacy.exec(`
      CREATE TABLE projects (
        path TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        added_at INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE conversations (
        id TEXT PRIMARY KEY,
        project_path TEXT NOT NULL,
        agent_type TEXT NOT NULL DEFAULT 'claude-code',
        session_id TEXT,
        title TEXT NOT NULL DEFAULT 'New conversation',
        created_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE machines (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        ssh_alias TEXT,
        ssh_host TEXT NOT NULL,
        ssh_user TEXT,
        ssh_port INTEGER NOT NULL DEFAULT 22,
        remote_user TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO projects (path, name) VALUES ('/work/alpha', 'alpha');
      INSERT INTO conversations (id, project_path, title) VALUES ('agent_1', '/work/alpha', 'Original');
      INSERT INTO machines (id, name, ssh_host) VALUES ('m1', 'Box', 'box.local');
    `)
    legacy.close()

    // Opening via getDb() runs full migration
    const db = getDb()

    // Existing data intact
    const project = db.prepare('SELECT path, name FROM projects WHERE path = ?').get('/work/alpha') as {
      path: string
      name: string
    }
    expect(project).toEqual({ path: '/work/alpha', name: 'alpha' })
    expect(listProjectLinks()).toEqual([])

    // resolveRootThreadId + rotated per-conversation setting unaffected
    recordThreadSession('uuid-rotated-1', 'agent_1')
    expect(resolveRootThreadId('uuid-rotated-1')).toBe('agent_1')
    setConversationRuntimeMode('uuid-rotated-1', 'plan')
    expect(getConversationRuntimeMode('agent_1')).toBe('plan')
    expect(getConversationRuntimeMode('uuid-rotated-1')).toBe('plan')

    // Legacy machine row gets null/auto defaults and can be updated with alwaysOn override + reported state
    const machines = listMachines()
    expect(machines).toHaveLength(1)
    expect(machines[0]!.alwaysOnOverride).toBeNull()
    expect(machines[0]!.reportedAlwaysOn).toBeNull()

    const updated = updateMachine('m1', { alwaysOnOverride: 'may-sleep', reportedAlwaysOn: false }, 500)
    expect(updated?.alwaysOnOverride).toBe('may-sleep')
    expect(updated?.reportedAlwaysOn).toBe(false)
  })

  it('stores, updates, and removes manual links, separate overrides, and dismissed suggestions', () => {
    getDb()
    addProject('/Users/alice/notes', 'notes')
    createConversation('c1', '/Users/alice/notes', 'claude-code')
    createMachine({ id: 'vm-1', name: 'VM', sshHost: 'vm.local' }, 100)

    const anchorId = linkProjectFolders(
      [
        { machineId: 'local', projectPath: '/Users/alice/notes' },
        { machineId: 'vm-1', projectPath: '/home/ubuntu/notes' },
      ],
      undefined,
      1000,
    )
    expect(anchorId).toBeTruthy()
    expect(listProjectLinks()).toEqual([
      {
        machineId: 'local',
        projectPath: '/Users/alice/notes',
        anchorId,
        linkKind: 'manual',
        updatedAt: 1000,
      },
      {
        machineId: 'vm-1',
        projectPath: '/home/ubuntu/notes',
        anchorId,
        linkKind: 'manual',
        updatedAt: 1000,
      },
    ])

    // Unlinking one side cleans up the lone remaining manual link
    unlinkProjectFolder('vm-1', '/home/ubuntu/notes')
    expect(listProjectLinks()).toEqual([])

    // Keep separate override
    setProjectGroupingOverride('vm-1', '/home/ubuntu/repo', 'separate', 2000)
    expect(listProjectLinks()).toEqual([
      {
        machineId: 'vm-1',
        projectPath: '/home/ubuntu/repo',
        anchorId: '',
        linkKind: 'separate',
        updatedAt: 2000,
      },
    ])
    setProjectGroupingOverride('vm-1', '/home/ubuntu/repo', null, 2100)
    expect(listProjectLinks()).toEqual([])

    // Dismiss suggestion
    dismissProjectLinkSuggestion([{ machineId: 'vm-1', projectPath: '/home/ubuntu/notes' }], 'notes', 3000)
    expect(listProjectLinks()).toEqual([
      {
        machineId: 'vm-1',
        projectPath: '/home/ubuntu/notes',
        anchorId: 'notes',
        linkKind: 'dismissed',
        updatedAt: 3000,
      },
    ])

    // Deleting the machine cleans up its project links
    deleteMachine('vm-1')
    expect(listProjectLinks()).toEqual([])
  })

  it('setProjectGroupingOverride dissolves orphan manual partner and dismissSuggestion preserves manual links', () => {
    getDb()
    const anchorId = linkProjectFolders(
      [
        { machineId: 'local', projectPath: '/Users/alice/notes' },
        { machineId: 'vm-1', projectPath: '/home/ubuntu/notes' },
      ],
      '11111111-2222-4333-8444-555555555555',
      1000,
    )
    expect(listProjectLinks()).toHaveLength(2)

    // Setting Keep separate on one member must not leave an orphan manual row on the other
    setProjectGroupingOverride('vm-1', '/home/ubuntu/notes', 'separate', 1100)
    expect(listProjectLinks()).toEqual([
      {
        machineId: 'vm-1',
        projectPath: '/home/ubuntu/notes',
        anchorId: '',
        linkKind: 'separate',
        updatedAt: 1100,
      },
    ])

    // Re-link both, then dismissSuggestion must skip existing manual rows (never leaving an orphan)
    linkProjectFolders(
      [
        { machineId: 'local', projectPath: '/Users/alice/notes' },
        { machineId: 'vm-1', projectPath: '/home/ubuntu/notes' },
      ],
      anchorId,
      1200,
    )
    dismissProjectLinkSuggestion([{ machineId: 'vm-1', projectPath: '/home/ubuntu/notes' }], 'notes', 1300)
    expect(listProjectLinks().filter((l) => l.linkKind === 'manual')).toHaveLength(2)
  })
})

describe('project-identity on disk', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sb-project-id-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('reads opt-in .switchboard-project UUID in non-git folder and ignores invalid files', async () => {
    const nonGit = await readProjectIdentity(dir)
    expect(nonGit).toEqual({ canonicalKey: null, originKey: null, anchorId: null, isGit: false })

    const written = await writeProjectAnchorFile(dir)
    expect(written).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)

    const withFile = await readProjectIdentity(dir)
    expect(withFile).toEqual({ canonicalKey: null, originKey: null, anchorId: written, isGit: false })

    // Invalid content is ignored safely
    writeFileSync(join(dir, '.switchboard-project'), '/Users/alice/secret-path', 'utf8')
    const invalid = await readProjectIdentity(dir)
    expect(invalid.anchorId).toBeNull()
  })

  it('refuses to overwrite a different existing UUID and refuses symlinked .switchboard-project', async () => {
    const first = '11111111-2222-4333-8444-555555555555'
    const second = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    expect(await writeProjectAnchorFile(dir, first)).toBe(first)
    // Calling again with the same ID or no ID preserves the existing UUID
    expect(await writeProjectAnchorFile(dir, first)).toBe(first)
    expect(await writeProjectAnchorFile(dir)).toBe(first)
    // Calling with a different UUID refuses to overwrite
    await expect(writeProjectAnchorFile(dir, second)).rejects.toThrow(/different/i)
    expect(readFileSync(join(dir, '.switchboard-project'), 'utf8').trim()).toBe(first)

    // Symlinked .switchboard-project pointing outside the folder must be refused
    const outside = mkdtempSync(join(tmpdir(), 'sb-outside-'))
    const targetFile = join(outside, 'victim.txt')
    writeFileSync(targetFile, 'untouched', 'utf8')
    const symlinkDir = mkdtempSync(join(tmpdir(), 'sb-symlink-proj-'))
    symlinkSync(targetFile, join(symlinkDir, '.switchboard-project'))
    try {
      await expect(writeProjectAnchorFile(symlinkDir, second)).rejects.toThrow(/symlink|regular file/i)
      expect(readFileSync(targetFile, 'utf8')).toBe('untouched')
    } finally {
      rmSync(outside, { recursive: true, force: true })
      rmSync(symlinkDir, { recursive: true, force: true })
    }
  })
})
