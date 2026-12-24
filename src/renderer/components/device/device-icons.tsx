/** Line icons of the Device tab (14 px unless given, currentColor), the same set style as `context/panel-icons.tsx`. */
import type { ReactNode } from 'react'

function icon(shape: ReactNode) {
  return function DeviceIcon({ size = 14, className }: { size?: number; className?: string }) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.8}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden
        className={className}
      >
        {shape}
      </svg>
    )
  }
}

export const BackIcon = icon(<path d="M15 5l-7 7 7 7" />)
export const HomeIcon = icon(<circle cx="12" cy="12" r="7" />)
export const RecentsIcon = icon(<rect x="5.5" y="5.5" width="13" height="13" rx="2.5" />)
export const RotateIcon = icon(<path d="M4 12a8 8 0 1 0 2.6-5.9M4 4v4.5h4.5" />)
export const CameraIcon = icon(
  <>
    <path d="M4 8h3l1.5-2h7L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z" />
    <circle cx="12" cy="13.5" r="3.2" />
  </>,
)
export const PointIcon = icon(
  <>
    <circle cx="12" cy="12" r="6.5" />
    <path d="M12 2.5v4M12 17.5v4M2.5 12h4M17.5 12h4" />
  </>,
)
export const MoreIcon = icon(
  <g fill="currentColor" stroke="none">
    <circle cx="5" cy="12" r="1.9" />
    <circle cx="12" cy="12" r="1.9" />
    <circle cx="19" cy="12" r="1.9" />
  </g>,
)
export const PhoneIcon = icon(
  <>
    <rect x="7" y="3" width="10" height="18" rx="2.2" />
    <path d="M11 17.5h2" />
  </>,
)
export const StopIcon = icon(<rect x="6" y="6" width="12" height="12" rx="2" />)
export const WarnIcon = icon(<path d="M12 4l9 16H3zM12 10v4.5M12 17.2v.1" />)
export const CheckIcon = icon(<path d="M5 12.5l4.5 4.5L19 7.5" />)
export const AlertIcon = icon(
  <>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 7.5v5.5M12 16v.1" />
  </>,
)
export const RefreshIcon = icon(<path d="M20 12a8 8 0 1 1-2.6-5.9M20 4v4.5h-4.5" />)
export const InfoIcon = icon(
  <>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 11v5.5M12 7.8v.1" />
  </>,
)
export const WifiIcon = icon(
  <path d="M3 9.5a13 13 0 0 1 18 0M6.3 13a8.3 8.3 0 0 1 11.4 0M9.6 16.4a3.6 3.6 0 0 1 4.8 0M12 19.6v.1" />,
)
export const UsbIcon = icon(
  <>
    <path d="M12 3v14M9.5 5.5L12 3l2.5 2.5M7 9v3l5 3M17 8v3l-5 3" />
    <circle cx="12" cy="19" r="2" />
  </>,
)

/** The 24 px button around one of these icons. */
export const deviceIconButton =
  'inline-flex size-[24px] shrink-0 cursor-pointer items-center justify-center rounded-[5px] border-0 bg-transparent p-0 text-[var(--text-secondary)] outline-none hover:bg-[var(--bg-tertiary)] hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent aria-pressed:bg-[var(--accent-subtle)] aria-pressed:text-[var(--accent)]'
