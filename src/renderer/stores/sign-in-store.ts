/** Account logins running in a terminal. App-level, so one goes on when Settings closes or the chat changes. */
import { create } from 'zustand'

export interface SignInJob {
  /** The login command, one per account: a second Sign in shows the one already running. */
  command: string
  name: string
  minimized: boolean
  /** `finished` is true when the login command succeeded. */
  onDone: (finished: boolean) => void
}

export const useSignInStore = create<{ jobs: SignInJob[] }>(() => ({ jobs: [] }))

export function minimizeSignIn(command: string, minimized: boolean): void {
  useSignInStore.setState(({ jobs }) => ({
    jobs: jobs.map((job) => (job.command === command ? { ...job, minimized } : job)),
  }))
}

export function startSignIn(job: Omit<SignInJob, 'minimized'>): void {
  const { jobs } = useSignInStore.getState()
  if (jobs.some((j) => j.command === job.command)) minimizeSignIn(job.command, false)
  else useSignInStore.setState({ jobs: [...jobs, { ...job, minimized: false }] })
}

/** Takes the login off the screen and ends its terminal, without `onDone`. */
export function dropSignIn(command: string): void {
  useSignInStore.setState(({ jobs }) => ({ jobs: jobs.filter((job) => job.command !== command) }))
}
