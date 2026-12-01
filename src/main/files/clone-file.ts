/**
 * Copies a file as a copy-on-write clone where the file system supports it
 * (APFS on macOS, btrfs or XFS on Linux), and as a full copy elsewhere. A clone shares the
 * source's blocks until either file is written, so a transcript copied into a
 * second profile costs almost no disk.
 *
 * libuv clones only on Linux: on macOS `COPYFILE_FICLONE` is a full copy and
 * `COPYFILE_FICLONE_FORCE` fails with ENOSYS. macOS therefore runs `cp -c`,
 * which calls clonefile(2), and falls back to `copyFile` when it fails.
 *
 * A clone has its own inode, so the inode checks of the transcript caches
 * still tell it from its source. On macOS it keeps the source's mtime.
 *
 * `dst` must be a new path that only the caller writes (a temp name): the
 * copy never replaces a file, and a failed clone removes what it left there.
 */
import { execFile, execFileSync } from 'node:child_process'
import { constants, copyFileSync, existsSync, rmSync } from 'node:fs'
import { copyFile, rm } from 'node:fs/promises'
import { createMainLogger } from '../logger'

const log = createMainLogger('files:clone')

const CLONE_COPY_FLAGS = constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE
const CP_ARGS = (src: string, dst: string) => ['-c', '-n', src, dst]

function useCp(dst: string): boolean {
  return process.platform === 'darwin' && !existsSync(dst)
}

export async function cloneFile(src: string, dst: string): Promise<void> {
  if (useCp(dst)) {
    try {
      await new Promise<void>((resolve, reject) =>
        execFile('/bin/cp', CP_ARGS(src, dst), (err) => (err ? reject(err) : resolve())),
      )
      return
    } catch (err) {
      log.warn(`clone failed, copying instead: ${src} → ${dst}`, err)
      await rm(dst, { force: true })
    }
  }
  await copyFile(src, dst, CLONE_COPY_FLAGS)
}

export function cloneFileSync(src: string, dst: string): void {
  if (useCp(dst)) {
    try {
      execFileSync('/bin/cp', CP_ARGS(src, dst), { stdio: 'pipe' })
      return
    } catch (err) {
      log.warn(`clone failed, copying instead: ${src} → ${dst}`, err)
      rmSync(dst, { force: true })
    }
  }
  copyFileSync(src, dst, CLONE_COPY_FLAGS)
}
