/**
 * Settings > Integrations > Source control: the accounts Reviews reads
 * pull requests with. Bitbucket takes an Atlassian email + API token, which
 * the backend encrypts with the OS keychain and never sends back (this card
 * only ever sees "configured" and the email). GitHub goes through the gh CLI
 * where the backend runs, so its card only shows the gh login.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { SourceControlStatus } from '@shared/pull-requests'
import { confirm } from '../ui/confirm'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { PanelCard, PanelHeading, PanelRow } from './PanelRow'
import { cn } from '../../lib/utils'
import { createRendererLogger } from '../../logger'

const log = createRendererLogger('settings:source-control')

type Note = { ok: boolean; message: string } | null

/** The Bitbucket token's scopes in plain words, behind the row's info button. */
const BITBUCKET_SCOPES_INFO = [
  'The token needs to read your user, repositories and pull requests, and to write pull requests.',
  'Optional: read workspace members, to suggest reviewers.',
]

export function SourceControlPanel() {
  const [status, setStatus] = useState<SourceControlStatus | null>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const reload = useCallback(() => {
    window.api.sourceControl
      .status()
      .then((next) => {
        if (mounted.current) setStatus(next)
      })
      .catch((err: unknown) => log.warn('reading source control status failed', err))
  }, [])
  useEffect(reload, [reload])

  return (
    <section className="mb-[18px]" aria-busy={status === null}>
      <PanelHeading title="Source control" hint="Used by Reviews" />
      <PanelCard>
        <GithubRow status={status} />
        <BitbucketRow status={status} onChanged={reload} />
      </PanelCard>
    </section>
  )
}

function StatusText({ ok, children }: { ok: boolean; children: React.ReactNode }) {
  return (
    <span className={cn('text-[12px]', ok ? 'text-[var(--text-success)]' : 'text-[var(--text-muted)]')}>
      {children}
    </span>
  )
}

function NoteLine({ note, busy }: { note: Note; busy: string | null }) {
  if (!busy && !note) return null
  return (
    <div
      role="status"
      className={cn(
        'mt-1 text-[12px] break-words whitespace-pre-line',
        !busy && note && !note.ok ? 'text-[var(--text-error)]' : 'text-[var(--text-muted)]',
      )}
    >
      {busy ?? note?.message}
    </div>
  )
}

function BitbucketRow({ status, onChanged }: { status: SourceControlStatus | null; onChanged: () => void }) {
  const [email, setEmail] = useState('')
  const [token, setToken] = useState('')
  const [editing, setEditing] = useState(false)
  const [note, setNote] = useState<Note>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const bb = status?.bitbucket
  const configured = bb?.state === 'configured'
  const showForm = bb?.state === 'unconfigured' || editing

  async function run(label: string, task: () => Promise<void>) {
    setBusy(label)
    setNote(null)
    try {
      await task()
    } catch (err) {
      log.warn(`${label} failed`, err)
      setNote({ ok: false, message: 'That did not work; see the log.' })
    } finally {
      setBusy(null)
    }
  }

  const save = () =>
    run('Saving...', async () => {
      const result = await window.api.sourceControl.setBitbucket({ email, apiToken: token })
      if (!result.ok) {
        setNote({ ok: false, message: result.message ?? 'Saving failed.' })
        return
      }
      setToken('')
      setEditing(false)
      onChanged()
      setNote(await window.api.sourceControl.test('bitbucket'))
    })

  const test = () =>
    run('Testing...', async () => {
      const typed = showForm && email && token ? { email, apiToken: token } : undefined
      setNote(await window.api.sourceControl.test('bitbucket', typed))
    })

  const remove = async () => {
    if (
      !(await confirm({
        title: 'Remove the Bitbucket account?',
        body: 'Reviews stops reading Bitbucket pull requests until you add it again.',
        confirmLabel: 'Remove',
        destructive: true,
      }))
    )
      return
    await run('Removing...', async () => {
      await window.api.sourceControl.removeBitbucket()
      onChanged()
    })
  }

  const help =
    bb?.state === 'needs_desktop'
      ? 'Bitbucket needs the desktop app in this release.'
      : 'An Atlassian API token that can read and write pull requests. Stored encrypted here.'

  const form = showForm && (
    <form
      className="mt-2.5 grid max-w-[460px] grid-cols-[80px_1fr] items-center gap-x-3 gap-y-2"
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      <label htmlFor="bb-email" className="text-[12px] text-[var(--text-secondary)]">
        Email
      </label>
      <Input
        id="bb-email"
        type="email"
        autoComplete="off"
        className="h-7 text-[12.5px]"
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        placeholder="dev@example.com"
      />
      <label htmlFor="bb-token" className="text-[12px] text-[var(--text-secondary)]">
        API token
      </label>
      <Input
        id="bb-token"
        type="password"
        autoComplete="off"
        className="h-7 text-[12.5px]"
        value={token}
        onChange={(e) => setToken(e.target.value)}
      />
      <span />
      <div className="flex gap-1.5">
        <Button type="submit" size="sm" disabled={!!busy || !email || !token}>
          Save
        </Button>
        {editing && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setEditing(false)
              setToken('')
            }}
          >
            Cancel
          </Button>
        )}
      </div>
    </form>
  )

  return (
    <PanelRow
      label="Bitbucket"
      help={help}
      info={BITBUCKET_SCOPES_INFO}
      below={
        <>
          {form}
          <NoteLine note={note} busy={busy} />
        </>
      }
    >
      {bb === undefined && <StatusText ok={false}>Checking...</StatusText>}
      {configured && <StatusText ok>{bb.email}</StatusText>}
      {bb && bb.state !== 'needs_desktop' && (
        <>
          <Button
            variant="outline"
            size="sm"
            disabled={!!busy || (!configured && !(email && token))}
            onClick={() => void test()}
          >
            Test
          </Button>
          {configured && !editing && (
            <Button
              variant="outline"
              size="sm"
              disabled={!!busy}
              onClick={() => {
                setEditing(true)
                setEmail(bb.email)
              }}
            >
              Replace token
            </Button>
          )}
          {configured && (
            <Button variant="ghost" size="sm" disabled={!!busy} onClick={() => void remove()}>
              Remove
            </Button>
          )}
        </>
      )}
    </PanelRow>
  )
}

function GithubRow({ status }: { status: SourceControlStatus | null }) {
  const [note, setNote] = useState<Note>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const gh = status?.github
  const help =
    gh === undefined
      ? 'Checking...'
      : gh.state === 'signed_in'
        ? `Signed in as ${gh.login} through the GitHub CLI.`
        : gh.state === 'signed_out'
          ? 'The GitHub CLI is signed out. Run gh auth login in a terminal.'
          : gh.state === 'gh_missing'
            ? 'Needs the GitHub CLI (gh) installed.'
            : gh.message

  const test = async () => {
    setBusy('Checking...')
    setNote(null)
    try {
      setNote(await window.api.sourceControl.test('github'))
    } catch (err) {
      log.warn('testing gh failed', err)
      setNote({ ok: false, message: 'That did not work; see the log.' })
    } finally {
      setBusy(null)
    }
  }

  return (
    <PanelRow label="GitHub" help={help} below={<NoteLine note={note} busy={busy} />}>
      {gh?.state === 'signed_in' && <StatusText ok>Connected</StatusText>}
      <Button variant="outline" size="sm" disabled={!!busy} onClick={() => void test()}>
        Check again
      </Button>
    </PanelRow>
  )
}
