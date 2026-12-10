/**
 * Dialog for explicitly linking two folders on different machines into one
 * anchored project (shadcn Dialog + Combobox + Checkbox + Button).
 */
import { useMemo, useState } from 'react'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog'
import { Button } from '../ui/button'
import { Combobox } from '../ui/combobox'
import { Checkbox } from '../ui/checkbox'
import { useProjectLinksStore } from '../../stores/project-links-store'

export interface LinkableFolderOption {
  machineId: string
  machineLabel: string
  projectPath: string
  name: string
  isGit: boolean
}

export function LinkFolderDialog({
  source,
  candidates,
  onClose,
  onLinked,
}: {
  source: LinkableFolderOption
  candidates: readonly LinkableFolderOption[]
  onClose: () => void
  onLinked?: () => void
}) {
  const linkFolders = useProjectLinksStore((s) => s.linkFolders)
  const options = useMemo(
    () =>
      candidates
        .filter((c) => c.machineId !== source.machineId || c.projectPath !== source.projectPath)
        .map((c) => ({
          value: `${c.machineId}\0${c.projectPath}`,
          label: `${c.name} (${c.machineLabel})`,
          description: c.projectPath,
        })),
    [candidates, source.machineId, source.projectPath],
  )
  const [selected, setSelected] = useState(options[0]?.value ?? '')
  const [writeFile, setWriteFile] = useState(false)
  const [saving, setSaving] = useState(false)
  const canWriteLocalFile = source.machineId === 'local' && !source.isGit

  const handleLink = async () => {
    if (!selected) return
    const sep = selected.indexOf('\0')
    if (sep < 0) return
    const targetMachineId = selected.slice(0, sep)
    const targetPath = selected.slice(sep + 1)
    setSaving(true)
    try {
      const anchorId = await linkFolders(
        [
          { machineId: source.machineId, projectPath: source.projectPath },
          { machineId: targetMachineId, projectPath: targetPath },
        ],
        { writeAnchorFile: canWriteLocalFile && writeFile },
      )
      if (anchorId) {
        onLinked?.()
        onClose()
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        overlayClassName="z-[1000]"
        className="left-1/2 top-1/2 z-[1001] w-[420px] max-w-[calc(100vw-32px)] -translate-x-1/2 -translate-y-1/2 rounded-[10px] border border-[var(--border)] bg-[var(--bg-surface)] p-4 text-[var(--text-primary)] shadow-lg"
      >
        <DialogTitle className="text-[14px] font-semibold leading-5">Link folder to project</DialogTitle>
        <DialogDescription className="mt-1 text-[12px] leading-[1.45] text-[var(--text-secondary)]">
          Group <span className="font-medium text-[var(--text-primary)]">{source.name}</span> ({source.machineLabel})
          with another machine&apos;s folder under one sidebar project. Chats stay on their owning machine.
        </DialogDescription>

        <div className="mt-3">
          {options.length === 0 ? (
            <div className="rounded-[6px] border border-[var(--border)] bg-[var(--bg-secondary)] px-3 py-2 text-[12px] text-[var(--text-muted)]">
              No other folders available to link yet. Connect another machine first.
            </div>
          ) : (
            <Combobox
              aria-label="Target folder"
              value={selected}
              onValueChange={setSelected}
              options={options}
              className="w-full"
            />
          )}
        </div>

        {canWriteLocalFile && options.length > 0 && (
          <label className="mt-3 flex cursor-pointer items-start gap-2 text-[12px] text-[var(--text-secondary)]">
            <Checkbox checked={writeFile} onCheckedChange={(v) => setWriteFile(v === true)} className="mt-0.5" />
            <span>
              Write a <code className="[font-family:var(--font-mono)] text-[11px]">.switchboard-project</code> UUID file
              in this folder so cloud-synced copies auto-link.
            </span>
          </label>
        )}

        <div className="mt-4 flex justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" disabled={!selected || saving} onClick={() => void handleLink()}>
            {saving ? 'Linking…' : 'Link folders'}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
