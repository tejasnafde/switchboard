/** Account logins running in a terminal. App-level, so one goes on when Settings closes or the chat changes. */
import { create } from 'zustand'

/** `finished` is true when the login succeeded. */
type OnDone = (finished: boolean) => void

export interface SignInJob {
  /** The login command, one per account: a second Sign in shows the one already running. */
  command: string
  name: string
  minimized: boolean
  /** Everyone who asked for this login, by caller (a chat, the account's row): each hears how it ended. */
  waiting: Record<string, OnDone>
}

/** `signedIn` names the account of a minimized login that just worked. */
export const useSignInStore = create<{ jobs: SignInJob[]; signedIn: string | null }>(() => ({
  jobs: [],
  signedIn: null,
}))

export function minimizeSignIn(command: string, minimized: boolean): void {
  useSignInStore.setState(({ jobs }) => ({
    jobs: jobs.map((job) => (job.command === command ? { ...job, minimized } : job)),
  }))
}

export function startSignIn(login: { command: string; name: string; caller: string; onDone: OnDone }): void {
  const { command, name, caller, onDone } = login
  useSignInStore.setState(({ jobs }) => {
    const running = jobs.find((job) => job.command === command)
    const job = { command, name, minimized: false, waiting: { ...running?.waiting, [caller]: onDone } }
    return { jobs: running ? jobs.map((j) => (j === running ? job : j)) : [...jobs, job] }
  })
}

/** Ends a login and its terminal, and tells everyone who waits for it, once. */
export function endSignIn(command: string, finished: boolean): void {
  const { jobs } = useSignInStore.getState()
  const job = jobs.find((j) => j.command === command)
  if (!job) return
  useSignInStore.setState({
    jobs: jobs.filter((j) => j !== job),
    ...(finished && job.minimized ? { signedIn: job.name } : {}),
  })
  for (const onDone of Object.values(job.waiting)) onDone(finished)
}
