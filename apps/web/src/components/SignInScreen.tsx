import { brokerLoginUrl } from '../lib/broker-client'
import { useWebStore } from '../lib/fleet'
import { webAnalytics } from '../lib/analytics'

export function SignInScreen() {
  const remember = useWebStore((s) => s.rememberBrowser)
  const setRemember = useWebStore((s) => s.setRememberBrowser)
  const error = useWebStore((s) => s.error)

  return (
    <div className="flex min-h-full items-center justify-center bg-[var(--bg-primary)] px-4 py-12">
      <div className="w-full max-w-[400px] rounded-[12px] border border-[var(--border)] bg-[var(--bg-surface)] p-6 shadow-lg">
        <div className="text-[11px] font-[600] uppercase tracking-wider text-[var(--text-muted)]">tn07</div>
        <h1 className="mt-1 text-[20px] font-[600] text-[var(--text-primary)]">Switchboard Web</h1>
        <p className="mt-2 text-[13px] leading-[1.5] text-[var(--text-secondary)]">
          Connect directly to your Switchboard machines over Tailscale HTTPS. Transcripts stay on your machines and
          never pass through the cloud.
        </p>

        <label className="mt-5 flex cursor-pointer items-start gap-2.5 rounded-[8px] border border-[var(--border)] bg-[var(--bg-secondary)] p-3 text-[12.5px]">
          <input
            type="checkbox"
            checked={remember}
            onChange={(e) => setRemember(e.target.checked)}
            className="mt-0.5 size-4 accent-[var(--color-primary-fill)]"
          />
          <span>
            <span className="block font-[500] text-[var(--text-primary)]">Remember this browser</span>
            <span className="mt-0.5 block text-[11.5px] text-[var(--text-secondary)]">
              Stores a non-extractable WebCrypto device key and a read-only offline cache in IndexedDB. Uncheck on a
              shared or public computer.
            </span>
          </span>
        </label>

        {error && (
          <div className="mt-3 rounded-[6px] border border-[var(--border)] bg-[var(--bg-secondary)] px-3 py-2 text-[12px] text-[var(--error)]">
            {error}
          </div>
        )}

        <a
          href={brokerLoginUrl()}
          onClick={() => webAnalytics.markSignInStarted()}
          className="mt-5 flex w-full items-center justify-center rounded-[8px] bg-[var(--color-primary-fill)] px-4 py-2.5 text-[13px] font-[500] text-white no-underline hover:bg-[var(--color-primary-fill-hover)]"
        >
          Sign in with Google
        </a>
      </div>
    </div>
  )
}
