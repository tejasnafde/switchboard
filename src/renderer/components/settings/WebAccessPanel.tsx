/**
 * Settings > Labs panel for configuring browser-facing Web Access over
 * Tailscale HTTPS (shown while `labs.web_client` is on).
 */
import { useCallback, useEffect, useState } from 'react'
import type { TailscaleHttpsStatus, WebAccessStatus, WebEnrollStartResult } from '@shared/web-auth'
import { Switch } from '../ui/switch'
import { createRendererLogger } from '../../logger'

const log = createRendererLogger('settings:web-access')

export function WebAccessPanel() {
  const [status, setStatus] = useState<WebAccessStatus | null>(null)
  const [tsStatus, setTsStatus] = useState<TailscaleHttpsStatus | null>(null)
  const [enroll, setEnroll] = useState<WebEnrollStartResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      const [next, ts] = await Promise.all([window.api.webAccess.status(), window.api.webAccess.tailscaleStatus()])
      setStatus(next)
      setTsStatus(ts)
    } catch (err) {
      log.warn('failed to read web access status', err)
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  useEffect(() => {
    void refresh()
    return window.api.webAccess.onPendingChanged(() => {
      void refresh()
    })
  }, [refresh])

  const runAction = async (fn: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try {
      await fn()
      await refresh()
    } catch (err) {
      log.warn('web access action failed', err)
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  if (!status) return null

  return (
    <section className="mb-[18px]">
      <h3 className="mb-2 text-[11px] font-[500] leading-4 text-[var(--text-muted)]">Web Access (Tailscale HTTPS)</h3>
      <div className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--bg-surface)]">
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-4 px-[14px] py-3">
          <div>
            <div className="text-[13px] font-[500] leading-[18px]">Accept browser connections</div>
            <div className="mt-0.5 text-[12px] leading-[1.45] text-[var(--text-secondary)]">
              {status.listening && status.port
                ? `Listening on 127.0.0.1:${status.port} (Origin: ${status.allowedOrigins.join(', ')})`
                : `Stopped (${status.reason ?? 'off'}). Binds 127.0.0.1 only for Tailscale HTTPS.`}
            </div>
          </div>
          <Switch
            checked={status.enabled}
            disabled={busy}
            aria-label="Accept browser connections"
            onCheckedChange={(next) =>
              void runAction(async () => {
                await window.api.webAccess.setEnabled(next)
              })
            }
          />
        </div>

        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-4 border-t border-[var(--border)] px-[14px] py-3">
          <div>
            <div className="text-[13px] font-[500] leading-[18px]">Require first-time approval for each browser</div>
            <div className="mt-0.5 text-[12px] leading-[1.45] text-[var(--text-secondary)]">
              On by default. Each new browser key fingerprint must be approved on this machine before connecting.
            </div>
          </div>
          <Switch
            checked={status.requireBrowserApproval}
            disabled={busy}
            aria-label="Require first-time approval for each browser"
            onCheckedChange={(next) =>
              void runAction(async () => {
                await window.api.webAccess.setRequireApproval(next)
              })
            }
          />
        </div>

        <div className="border-t border-[var(--border)] px-[14px] py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-[13px] font-[500] leading-[18px]">Tailscale HTTPS</div>
              <div className="mt-0.5 text-[12px] text-[var(--text-secondary)]">
                {tsStatus?.httpsUrl
                  ? tsStatus.serveConfigured
                    ? `Serving on ${tsStatus.httpsUrl}`
                    : `Detected ${tsStatus.httpsUrl} (tailscale serve not configured yet)`
                  : (tsStatus?.error ?? 'Checking Tailscale status...')}
              </div>
            </div>
            <button
              type="button"
              disabled={busy || !tsStatus?.running}
              onClick={() =>
                void runAction(async () => {
                  await window.api.webAccess.tailscaleServe()
                })
              }
              className="rounded-[6px] border border-[var(--border)] bg-[var(--bg-secondary)] px-3 py-1.5 text-[12px] font-[500] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
            >
              Configure tailscale serve
            </button>
          </div>
        </div>

        <div className="border-t border-[var(--border)] px-[14px] py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-[13px] font-[500] leading-[18px]">Broker link ({status.brokerOrigin})</div>
              <div className="mt-0.5 text-[12px] text-[var(--text-secondary)]">
                {status.enrolled
                  ? `Enrolled as ${status.machineLabel}. Only machine metadata and Tailscale HTTPS URL are sent.`
                  : 'Not enrolled with the Switchboard broker yet.'}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void runAction(async () => {
                    const res = await window.api.webAccess.enrollStart()
                    setEnroll(res)
                  })
                }
                className="rounded-[6px] bg-[var(--color-primary-fill)] px-3 py-1.5 text-[12px] font-[500] text-white disabled:opacity-50"
              >
                {status.enrolled ? 'Get link code' : 'Link machine'}
              </button>
              {status.enrolled && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void runAction(async () => {
                      await window.api.webAccess.unlink()
                      setEnroll(null)
                    })
                  }
                  className="rounded-[6px] border border-[var(--border)] bg-[var(--bg-secondary)] px-3 py-1.5 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                >
                  Unlink
                </button>
              )}
            </div>
          </div>

          {enroll && (
            <div className="mt-2.5 rounded-[8px] border border-[var(--border)] bg-[var(--bg-secondary)] px-3 py-2 text-[12px]">
              <div className="font-[500] text-[var(--text-primary)]">
                Enter this 5-minute code in the web app at {enroll.brokerOrigin}:
              </div>
              <div className="mt-1 font-mono text-[15px] tracking-wider text-[var(--text-primary)]">{enroll.code}</div>
              <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                Machine key fingerprint: {enroll.fingerprint}
              </div>
            </div>
          )}
        </div>

        {status.pendingApprovals.length > 0 && (
          <div className="border-t border-[var(--border)] px-[14px] py-3">
            <div className="mb-2 text-[12px] font-[500] text-[var(--text-primary)]">
              Pending browser approvals ({status.pendingApprovals.length})
            </div>
            <div className="flex flex-col gap-2">
              {status.pendingApprovals.map((item) => (
                <div
                  key={item.browserKeyId}
                  className="flex items-center justify-between gap-3 rounded-[8px] border border-[var(--border)] bg-[var(--bg-secondary)] px-3 py-2"
                >
                  <div className="min-w-0">
                    <div className="font-mono text-[12.5px] font-[600] tracking-wide text-[var(--text-primary)]">
                      {item.fingerprint}
                    </div>
                    <div className="truncate text-[11px] text-[var(--text-muted)]">Reported name: {item.label}</div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void runAction(async () => {
                          await window.api.webAccess.approveBrowser(item.browserKeyId)
                        })
                      }
                      className="rounded-[6px] bg-[var(--color-primary-fill)] px-2.5 py-1 text-[11.5px] font-[500] text-white"
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void runAction(async () => {
                          await window.api.webAccess.denyBrowser(item.browserKeyId)
                        })
                      }
                      className="rounded-[6px] bg-[var(--color-destructive-fill)] px-2.5 py-1 text-[11.5px] font-[500] text-white"
                    >
                      Deny
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {error && (
          <div className="border-t border-[var(--border)] px-[14px] py-2 text-[12px] text-[var(--error)]">{error}</div>
        )}
      </div>
    </section>
  )
}
