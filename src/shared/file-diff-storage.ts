/**
 * "Keep file diffs" (Settings > Storage): whether a changed-file card keeps
 * the two file versions it was built from.
 *
 * Both versions are what makes the card reviewable: the per-hunk view and
 * Reject are rebuilt from them, so a card without them can only name the file
 * and how many lines moved. They are also the largest thing a chat stores, so
 * the user can turn them off. This module is the one place that turns a full
 * card into a counted one, and the one place that reads a counted card back,
 * so the desktop, the backend and the phones share the rules.
 *
 * The counted shape keeps the fields every client already has: the contents
 * go empty and `noRevert` marks the card unrevertable, which every build
 * already understands. A reason the checkpoint found (`outside`, `binary`)
 * is kept; a card that had none gets `unknown`. `diffOmitted` is the new part, and a client that
 * does not know it still shows a harmless card it cannot revert.
 */
import { compactFileDiff, type CompactFileDiff } from './compact-file-diff'
import type { FileDiffNoRevertReason, FileDiffOmission, RuntimeFileEditedEvent } from './provider-events'
import type { FileDiffAttachment } from './types'

/** The settings key. Global, not per project: it is about this machine's disk. */
export const SETTING_KEEP_FILE_DIFFS = 'storage.keepFileDiffs'

/** Diffs are kept unless the user turns them off. */
export const KEEP_FILE_DIFFS_DEFAULT = true

/** What every client says where the diff would have been. */
export const FILE_DIFF_OMITTED_NOTICE = 'File diffs are off in Settings > Storage.'

/** The stored value of the setting, read the way every other boolean setting is. */
export function keepFileDiffsFromSetting(value: string | null | undefined): boolean {
  if (value === 'true') return true
  if (value === 'false') return false
  return KEEP_FILE_DIFFS_DEFAULT
}

/** Count what the two versions changed, before they are dropped. */
export function countFileDiffLines(oldContent: string, newContent: string): FileDiffOmission {
  const { addedLines, removedLines, countsExact } = compactFileDiff(oldContent, newContent)
  return { reason: 'setting', addedLines, removedLines, countsExact }
}

/**
 * The counted form of a changed-file card: paths, change kind and line counts,
 * no contents. Used for the stored row and for the live event alike, so a card
 * reads the same before and after a reload.
 */
export function omitFileDiffContent<T extends Pick<FileDiffAttachment, 'oldContent' | 'newContent' | 'noRevert'>>(
  diff: T,
): T & { diffOmitted: FileDiffOmission } {
  return {
    ...diff,
    oldContent: '',
    newContent: '',
    noRevert: diff.noRevert ?? 'unknown',
    diffOmitted: countFileDiffLines(diff.oldContent, diff.newContent),
  }
}

/**
 * The counted form of a live `file.edited` event. An event without `wroteIt`
 * (a notebook mirror edit) was attributed by the absence of `noRevert`; that
 * answer is written into `wroteIt` before `noRevert` is set.
 */
export function omitFileEditContent(ev: RuntimeFileEditedEvent): RuntimeFileEditedEvent {
  return { ...omitFileDiffContent(ev), wroteIt: ev.wroteIt ?? ev.noRevert === undefined }
}

/** The line that replaces the diff, for example "+12 -3, about". */
export function fileDiffOmittedCounts(omission: FileDiffOmission): string {
  const counts = `+${omission.addedLines} -${omission.removedLines}`
  return omission.countsExact ? counts : `about ${counts}`
}

/**
 * The read-only diff of a counted card: its counts, and no lines to show.
 * The phones build every changed-file row from a `CompactFileDiff`, so a
 * counted card goes through the same shape and their group totals stay right
 * while the row itself has nothing to expand.
 */
export function omittedCompactDiff(omission: FileDiffOmission): CompactFileDiff {
  return {
    lines: [],
    addedLines: omission.addedLines,
    removedLines: omission.removedLines,
    truncated: false,
    countsExact: omission.countsExact,
  }
}

/**
 * A counted card for a change this chat's edit tools did not make: no diff to
 * read, no Reject, nothing to do. The backend never stores or sends one, and
 * every client hides one an older build stored. A stored row has no `wroteIt`,
 * so `noRevert: 'outside'` stands for it there.
 */
export function isQuietFileDiff(diff: {
  diffOmitted?: FileDiffOmission
  noRevert?: FileDiffNoRevertReason
  wroteIt?: boolean
}): boolean {
  return !!diff.diffOmitted && (diff.wroteIt === false || diff.noRevert === 'outside')
}
