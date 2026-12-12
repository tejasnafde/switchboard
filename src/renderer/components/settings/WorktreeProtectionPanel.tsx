import { useEffect, useState } from 'react'
import type { WorktreeProtection } from '@shared/worktree-manager'
import { createRendererLogger } from '../../logger'
import { Switch } from '../ui/switch'

const log = createRendererLogger('settings:worktree-protection')

/**
 * Settings > Projects > Worktrees: one project's switch. A protected project's
 * worktrees are never offered for cleanup or counted as stale. Stored on the
 * backend that owns the worktrees, so a remote backend honours it too.
 */
export function WorktreeProtectionSwitch({ projectPath, projectName }: { projectPath: string; projectName: string }) {
  const [protection, setProtection] = useState<WorktreeProtection | null>(null)

  useEffect(() => {
    window.api.worktreeManager
      .getProtection()
      .then(setProtection)
      .catch((err: unknown) => log.warn('could not read worktree protection', err))
  }, [])

  const toggle = async (on: boolean) => {
    try {
      setProtection(
        await window.api.worktreeManager.setProtection({ target: 'project', path: projectPath, protected: on }),
      )
    } catch (err) {
      log.warn('could not change worktree protection', projectPath, err)
    }
  }

  return (
    <Switch
      checked={protection?.projects.includes(projectPath) ?? false}
      aria-label={`Protect worktrees of ${projectName}`}
      disabled={protection === null}
      onCheckedChange={(next) => void toggle(next)}
    />
  )
}
