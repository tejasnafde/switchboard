/**
 * What `out/server/index.cjs` runs: one database command (`storage-reclaim/cli.ts`)
 * on the stopped server's data, or the server itself.
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { userDataDir } from '../main/runtime'
import { databaseCommand, runDatabaseCommand } from '../main/storage-reclaim/cli'
import { nodePidFileIo, pidFileOwner } from './pidfile'

/** The pid in the server's pidfile while that process is alive. */
function liveServerPid(): number | null {
  const home = process.env.SWITCHBOARD_SERVER_DIR || join(homedir(), '.switchboard-server')
  const pid = pidFileOwner(nodePidFileIo, join(home, 'server.pid'))
  if (pid === null) return null
  try {
    process.kill(pid, 0)
    return pid
  } catch (err) {
    // EPERM: alive, under another user.
    return (err as NodeJS.ErrnoException).code === 'EPERM' ? pid : null
  }
}

const command = databaseCommand(process.argv.slice(2))
if (command) {
  const print = (line: string) => void process.stdout.write(`${line}\n`)
  runDatabaseCommand(command, join(userDataDir(), 'data', 'switchboard.db'), liveServerPid(), print).then(
    (code) => process.exit(code),
    (err) => {
      print(`Failed: ${String(err)}`)
      process.exit(1)
    },
  )
} else {
  void import('./index')
}
