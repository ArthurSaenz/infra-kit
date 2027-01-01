import fs from 'node:fs/promises'

import { runGit } from 'src/integrations/git'
import type { ResolutionRecord } from 'src/lib/merge-dev-records'
import { recordPath } from 'src/lib/merge-dev-records'

import { LOCKFILE } from '../lockfile-merge'
import { matchesCheckConfig } from './edit-scope'
import type { Resolution, ResolutionRunOutcome, ResolutionState } from './types'

export const idleOutcome = (): ResolutionRunOutcome => {
  return { results: [], atomicPush: { attempted: false, aborted: false }, declined: false }
}

export const touchesLockfileOnly = (conflictPaths: string[] | undefined): boolean => {
  return conflictPaths?.length === 1 && conflictPaths[0] === LOCKFILE
}

/** git merged it with no conflict, and it was handed off because verify failed. */
const wasCleanMerge = (record: ResolutionRecord): boolean => {
  return record.conflictPaths.length === 0
}

/** The index a resolver's conflict markers are looked for against. */
// A clean merge's own content may carry a `=======` line, so only the resolver's lines count there.
// For a conflict, AUTO_MERGE holds git's own markers: against it, leftover ones would be invisible.
export const markerBase = (record: ResolutionRecord): string => {
  return wasCleanMerge(record) ? record.autoMergeTree : 'HEAD'
}

/** `statePath` is the record's file: a conflict's scope can be hundreds of paths, so it is read there. */
export const toResolution = (record: ResolutionRecord, state: ResolutionState, statePath: string): Resolution => {
  return {
    worktreePath: record.worktreePath,
    baseSha: record.baseSha,
    devSha: record.devSha,
    conflictPaths: record.conflictPaths,
    ...(record.editablePaths ? { editableCount: record.editablePaths.length } : {}),
    // Listed for a clean merge only: a skill older than `statePath` reads the scope of one here.
    ...(record.editablePaths && wasCleanMerge(record) ? { editablePaths: record.editablePaths } : {}),
    statePath,
    lockfileOnly: record.lockfileOnly,
    rererePreResolved: record.rererePreResolved,
    state,
  }
}

/** The paths a resolver may edit. */
// Filtered here too: a `verify-failed` record of 0.70.x lists check configuration as editable.
export const scopeOf = (record: ResolutionRecord): string[] => {
  const { editablePaths, conflictPaths } = record

  if (!editablePaths) return conflictPaths

  return editablePaths.filter((file) => {
    return conflictPaths.includes(file) || !matchesCheckConfig(file)
  })
}

/** The lockfile the index carries is the CLI's own rebuild, not git's merge of it. */
export const lockfileRebuilt = (record: ResolutionRecord): boolean => {
  return record.conflictPaths.includes(LOCKFILE) || record.lockfileBlob !== undefined
}

export const outOfScopeDetail = (record: ResolutionRecord): string => {
  return record.editablePaths ? 'only the editable paths may change' : 'only the conflicted paths may change'
}

/** Remove the worktree, its registration and its state file. Never throws. */
export const discardResolution = async (cwd: string, branch: string, worktreePath: string): Promise<void> => {
  await runGit(cwd, ['worktree', 'remove', '--force', worktreePath]).catch(() => {
    return fs.rm(worktreePath, { recursive: true, force: true })
  })

  await fs.rm(await recordPath(cwd, branch), { force: true }).catch(() => {
    return undefined
  })

  await runGit(cwd, ['worktree', 'prune']).catch(() => {
    return undefined
  })
}
