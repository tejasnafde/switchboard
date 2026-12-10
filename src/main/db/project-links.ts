/**
 * Stored cross-machine folder links, Keep separate overrides, and dismissed
 * same-name link suggestions.
 *
 * Schema:
 *   project_links(
 *     machine_id TEXT NOT NULL,
 *     project_path TEXT NOT NULL,
 *     anchor_id TEXT NOT NULL,
 *     link_kind TEXT NOT NULL, -- 'manual' | 'separate' | 'dismissed'
 *     updated_at INTEGER NOT NULL,
 *     PRIMARY KEY (machine_id, project_path)
 *   )
 */
import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { ProjectLinkKind, ProjectLinkRecord } from '@shared/project-anchor'
import { getDb } from './database'

export function ensureProjectLinksSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_links (
      machine_id   TEXT NOT NULL,
      project_path TEXT NOT NULL,
      anchor_id    TEXT NOT NULL,
      link_kind    TEXT NOT NULL,
      updated_at   INTEGER NOT NULL,
      PRIMARY KEY (machine_id, project_path)
    );
    CREATE INDEX IF NOT EXISTS idx_project_links_anchor ON project_links(anchor_id);
  `)
}

interface ProjectLinkRow {
  machine_id: string
  project_path: string
  anchor_id: string
  link_kind: string
  updated_at: number
}

function isLinkKind(value: string): value is ProjectLinkKind {
  return value === 'manual' || value === 'separate' || value === 'dismissed'
}

export function listProjectLinks(): ProjectLinkRecord[] {
  const rows = getDb()
    .prepare(
      'SELECT machine_id, project_path, anchor_id, link_kind, updated_at FROM project_links ORDER BY updated_at DESC, machine_id ASC, project_path ASC',
    )
    .all() as ProjectLinkRow[]
  return rows
    .filter((r) => isLinkKind(r.link_kind))
    .map((r) => ({
      machineId: r.machine_id,
      projectPath: r.project_path,
      anchorId: r.anchor_id,
      linkKind: r.link_kind as ProjectLinkKind,
      updatedAt: r.updated_at,
    }))
}

export interface ProjectFolderRef {
  machineId: string
  projectPath: string
}

/**
 * Link two or more folders under one manual `anchorId`. If one of the folders
 * already has a manual `anchorId` and none was supplied, reuse it so linking a
 * third folder joins the existing group.
 */
export function linkProjectFolders(folders: readonly ProjectFolderRef[], anchorId?: string, now = Date.now()): string {
  if (folders.length === 0) throw new Error('At least one folder is required to link.')
  const db = getDb()
  return db.transaction(() => {
    let resolvedAnchor = anchorId?.trim() || ''
    if (!resolvedAnchor) {
      const lookup = db.prepare(
        "SELECT anchor_id FROM project_links WHERE machine_id = ? AND project_path = ? AND link_kind = 'manual'",
      )
      for (const f of folders) {
        const row = lookup.get(f.machineId, f.projectPath) as { anchor_id: string } | undefined
        if (row?.anchor_id) {
          resolvedAnchor = row.anchor_id
          break
        }
      }
    }
    if (!resolvedAnchor) resolvedAnchor = randomUUID()
    const upsert = db.prepare(
      `INSERT INTO project_links (machine_id, project_path, anchor_id, link_kind, updated_at)
       VALUES (?, ?, ?, 'manual', ?)
       ON CONFLICT(machine_id, project_path) DO UPDATE SET
         anchor_id = excluded.anchor_id,
         link_kind = 'manual',
         updated_at = excluded.updated_at`,
    )
    for (const f of folders) {
      upsert.run(f.machineId, f.projectPath, resolvedAnchor, now)
    }
    return resolvedAnchor
  })()
}

/**
 * Remove a folder's link row. If it belonged to a manual group that now has
 * only one remaining member, clean up that lone manual row too.
 */
export function unlinkProjectFolder(machineId: string, projectPath: string): void {
  const db = getDb()
  db.transaction(() => {
    const existing = db
      .prepare('SELECT anchor_id, link_kind FROM project_links WHERE machine_id = ? AND project_path = ?')
      .get(machineId, projectPath) as { anchor_id: string; link_kind: string } | undefined
    db.prepare('DELETE FROM project_links WHERE machine_id = ? AND project_path = ?').run(machineId, projectPath)
    if (existing?.link_kind === 'manual' && existing.anchor_id) {
      const remaining = db
        .prepare("SELECT COUNT(*) AS n FROM project_links WHERE anchor_id = ? AND link_kind = 'manual'")
        .get(existing.anchor_id) as { n: number }
      if (remaining.n <= 1) {
        db.prepare("DELETE FROM project_links WHERE anchor_id = ? AND link_kind = 'manual'").run(existing.anchor_id)
      }
    }
  })()
}

/**
 * Set or clear a grouping override for one folder. `'separate'` keeps an
 * auto-grouped git repo or `.switchboard-project` folder ungrouped; `null`
 * removes any override row.
 */
export function setProjectGroupingOverride(
  machineId: string,
  projectPath: string,
  override: 'separate' | null,
  now = Date.now(),
): void {
  const db = getDb()
  db.transaction(() => {
    // Always unlink first so replacing a manual link dissolves any orphan single-member partner.
    unlinkProjectFolder(machineId, projectPath)
    if (override === null) return
    db.prepare(
      `INSERT INTO project_links (machine_id, project_path, anchor_id, link_kind, updated_at)
       VALUES (?, ?, '', 'separate', ?)
       ON CONFLICT(machine_id, project_path) DO UPDATE SET
         anchor_id = '',
         link_kind = 'separate',
         updated_at = excluded.updated_at`,
    ).run(machineId, projectPath, now)
  })()
}

/** Suppress same-name non-git link suggestions for the listed folders, skipping existing manual links. */
export function dismissProjectLinkSuggestion(
  folders: readonly ProjectFolderRef[],
  folderName: string,
  now = Date.now(),
): void {
  const db = getDb()
  const existingKind = db.prepare('SELECT link_kind FROM project_links WHERE machine_id = ? AND project_path = ?')
  const upsert = db.prepare(
    `INSERT INTO project_links (machine_id, project_path, anchor_id, link_kind, updated_at)
     VALUES (?, ?, ?, 'dismissed', ?)
     ON CONFLICT(machine_id, project_path) DO UPDATE SET
       anchor_id = excluded.anchor_id,
       link_kind = 'dismissed',
       updated_at = excluded.updated_at`,
  )
  db.transaction(() => {
    for (const f of folders) {
      const existing = existingKind.get(f.machineId, f.projectPath) as { link_kind: string } | undefined
      if (existing?.link_kind === 'manual') continue
      upsert.run(f.machineId, f.projectPath, folderName.trim().toLowerCase(), now)
    }
  })()
}

/** Clean up stored project links when a remote machine is deleted. */
export function deleteProjectLinksForMachine(machineId: string): void {
  const db = getDb()
  const rows = db.prepare('SELECT project_path FROM project_links WHERE machine_id = ?').all(machineId) as Array<{
    project_path: string
  }>
  for (const r of rows) {
    unlinkProjectFolder(machineId, r.project_path)
  }
}
