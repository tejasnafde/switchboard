/** The one centred view of the Device tab: a tile, a title, a line, what to press. */
import type { ReactNode } from 'react'
import { Spinner } from '../ui/spinner'

export function DeviceStatusView({
  icon,
  title,
  info,
  children,
  testId,
}: {
  icon: ReactNode
  title: string
  /** An `InfoNote` after the title. */
  info?: ReactNode
  children?: ReactNode
  testId?: string
}) {
  return (
    <div data-testid={testId} className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto p-[16px]">
      <div className="my-auto flex w-full max-w-[340px] flex-col items-center gap-[10px] text-center">
        <div className="flex size-[44px] items-center justify-center rounded-[10px] border border-[var(--border)] bg-[var(--bg-secondary)] text-[var(--text-muted)]">
          {icon}
        </div>
        <div className="flex items-center gap-[2px]">
          <h3 className="m-0 text-[13px] font-[600] text-[var(--text-primary)]">{title}</h3>
          {info}
        </div>
        {children}
      </div>
    </div>
  )
}

export function StatusText({ children }: { children: ReactNode }) {
  return <p className="m-0 text-[12px] leading-[1.45] text-[var(--text-secondary)]">{children}</p>
}

export function MutedText({ children }: { children: ReactNode }) {
  return <p className="m-0 text-[11.5px] leading-[1.45] text-[var(--text-muted)]">{children}</p>
}

export function WaitingLine({ children }: { children: ReactNode }) {
  return (
    <div role="status" className="flex items-center gap-[8px] text-[12px] text-[var(--text-secondary)]">
      <Spinner size={12} />
      <span>{children}</span>
    </div>
  )
}

export const textButton =
  'cursor-pointer rounded-[4px] border-0 bg-transparent p-0 text-[12px] text-[var(--accent)] outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring'
