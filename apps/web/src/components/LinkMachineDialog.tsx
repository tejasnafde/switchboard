import { useState } from 'react'
import { useWebStore } from '../lib/fleet'

export function LinkMachineDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const linkMachineByCode = useWebStore((s) => s.linkMachineByCode)
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (!open) return null

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="w-full max-w-[380px] rounded-[12px] border border-[var(--border)] bg-[var(--bg-surface)] p-5 shadow-xl">
        <h2 className="text-[15px] font-[600] text-[var(--text-primary)]">Link a machine</h2>
        <p className="mt-1.5 text-[12.5px] leading-[1.45] text-[var(--text-secondary)]">
          On your Mac or headless server, open Settings &gt; Labs &gt; Web Access and click Link machine, then enter the
          5-minute code below.
        </p>

        <form
          onSubmit={async (e) => {
            e.preventDefault()
            if (!code.trim()) return
            setBusy(true)
            setError(null)
            try {
              await linkMachineByCode(code)
              setCode('')
              onClose()
            } catch (err) {
              setError(err instanceof Error ? err.message : String(err))
            } finally {
              setBusy(false)
            }
          }}
          className="mt-4"
        >
          <input
            type="text"
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase())}
            placeholder="ABCD-1234"
            className="w-full rounded-[6px] border border-[var(--border)] bg-[var(--bg-primary)] px-3 py-2 font-mono text-[14px] tracking-wider text-[var(--text-primary)] outline-none focus:border-[var(--border-focus)]"
          />
          {error && <div className="mt-2 text-[12px] text-[var(--error)]">{error}</div>}
          <div className="mt-4 flex justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-[6px] border border-[var(--border)] px-3 py-1.5 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={busy || !code.trim()}
              className="rounded-[6px] bg-[var(--color-primary-fill)] px-3.5 py-1.5 text-[12px] font-[500] text-white disabled:opacity-50"
            >
              {busy ? 'Linking...' : 'Confirm code'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
