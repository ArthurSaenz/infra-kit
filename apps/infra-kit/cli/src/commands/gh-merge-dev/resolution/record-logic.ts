import fs from 'node:fs/promises'

import type { ResolutionRecord } from 'src/lib/merge-dev-records'
import { recordPath } from 'src/lib/merge-dev-records'

import { LOCKFILE } from '../lockfile-merge'
import { git } from './git-text'
import type { Resolution, ResolutionRunOutcome, ResolutionState } from './types'

export const idleOutcome = (): ResolutionRunOutcome => {
  return { results: [], atomicPush: { attempted: false, aborted: false }, declined: false }
}

export const touchesLockfileOnly = (conflictPaths: string[] | undefined): boolean => {
  return conflictPaths?.length === 1 && conflictPaths[0] === LOCKFILE
}

export const toResolution = (record: ResolutionRecord, state: ResolutionState): Resolution => {
  return {
    worktreePath: record.worktreePath,
    baseSha: record.baseSha,
    devSha: record.devSha,
    conflictPaths: record.conflictPaths,
    ...(record.editablePaths ? { editablePaths: record.editablePaths } : {}),
    lockfileOnly: record.lockfileOnly,
    rererePreResolved: record.rererePreResolved,
    state,
  }
}

export const scopeOf = (record: ResolutionRecord): string[] => {
  return record.editablePaths ?? record.conflictPaths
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
  await git(cwd, ['worktree', 'remove', '--force', worktreePath]).catch(() => {
    return fs.rm(worktreePath, { recursive: true, force: true })
  })

  await fs.rm(await recordPath(cwd, branch), { force: true }).catch(() => {
    return undefined
  })

  await git(cwd, ['worktree', 'prune']).catch(() => {
    return undefined
  })
}
