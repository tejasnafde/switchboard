import { useCallback, useRef, useState } from 'react'
import { createRendererLogger } from '../../logger'

const log = createRendererLogger('chat:at-files')

/** The `@` file list. Each `load` shows the last list of the folder at once and reads it again, so new files appear. */
export function useAtFiles(repoRoot: string | null | undefined) {
  const [files, setFiles] = useState<string[]>([])
  const [loading, setLoading] = useState(false)
  const shown = useRef<{ repoRoot: string; loaded: boolean } | null>(null)
  const latest = useRef(0)

  const load = useCallback(async () => {
    if (!repoRoot) return
    const request = ++latest.current
    if (shown.current?.repoRoot !== repoRoot) {
      shown.current = { repoRoot, loaded: false }
      setFiles([])
    }
    setLoading(!shown.current.loaded)
    try {
      const res = await window.api.files.listAll(repoRoot)
      if (request !== latest.current) return
      if (!res.ok) {
        log.warn('could not list files', { repoRoot, error: res.error })
        return
      }
      shown.current = { repoRoot, loaded: true }
      setFiles(res.files)
    } catch (err) {
      log.warn('could not list files', { repoRoot, err })
    } finally {
      if (request === latest.current) setLoading(false)
    }
  }, [repoRoot])

  return { files, loading, load }
}
