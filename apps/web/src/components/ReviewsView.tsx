import { useWebStore } from '../lib/fleet'

export function ReviewsView() {
  const machines = useWebStore((s) => s.machines)
  const refreshReviews = useWebStore((s) => s.refreshReviews)

  const connected = Object.values(machines).filter((m) => m.status === 'connected')

  return (
    <div className="flex h-full flex-1 flex-col bg-[var(--bg-primary)]">
      <header className="flex items-center justify-between border-b border-[var(--border)] px-4 py-2.5">
        <div>
          <div className="text-[14px] font-[600] text-[var(--text-primary)]">Pull Requests</div>
          <div className="text-[11px] text-[var(--text-muted)]">
            Read-only by default. Grant pr-write on a machine under Settings &gt; Devices to enable replies.
          </div>
        </div>
        <button
          type="button"
          onClick={() => void refreshReviews()}
          className="rounded-[6px] border border-[var(--border)] px-3 py-1 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
        >
          Refresh
        </button>
      </header>

      <div className="flex-1 overflow-y-auto p-4">
        <div className="mx-auto flex max-w-[760px] flex-col gap-4">
          {connected.length === 0 && (
            <div className="rounded-[8px] border border-[var(--border)] bg-[var(--bg-surface)] p-4 text-[13px] text-[var(--text-secondary)]">
              Connect at least one machine to browse open pull requests.
            </div>
          )}
          {connected.map((m) => {
            const items = m.pullRequests?.prs ?? []
            const canWrite = m.scopes.includes('pr-write')
            return (
              <section
                key={m.meta.installId}
                className="rounded-[10px] border border-[var(--border)] bg-[var(--bg-surface)]"
              >
                <div className="flex items-center justify-between border-b border-[var(--border)] px-3.5 py-2">
                  <span className="text-[13px] font-[600] text-[var(--text-primary)]">{m.meta.label}</span>
                  <span className="text-[11px] text-[var(--text-muted)]">
                    {canWrite ? 'PR writes allowed' : 'Read-only'}
                  </span>
                </div>
                {items.length === 0 ? (
                  <div className="px-3.5 py-3 text-[12px] text-[var(--text-muted)]">No open pull requests.</div>
                ) : (
                  <div className="divide-y divide-[var(--border)]">
                    {items.map((pr) => (
                      <div key={`${pr.ref.owner}/${pr.ref.name}#${pr.ref.number}`} className="px-3.5 py-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <a
                            href={pr.url}
                            target="_blank"
                            rel="noreferrer"
                            className="text-[13px] font-[500] text-[var(--accent)] hover:underline"
                          >
                            {pr.title}
                          </a>
                          <span className="shrink-0 font-mono text-[11px] text-[var(--text-muted)]">
                            #{pr.ref.number}
                          </span>
                        </div>
                        <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                          {pr.ref.owner}/{pr.ref.name} · {pr.author.displayName || pr.author.login} · {pr.sourceBranch}{' '}
                          -&gt; {pr.targetBranch}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )
          })}
        </div>
      </div>
    </div>
  )
}
