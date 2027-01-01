import type { FlaggedPath, OutsideEdit } from './edit-scope'

export type ResolutionState = 'needs-agent' | 'lockfile-only' | 'verify-failed' | 'exists'

export interface Resolution {
  worktreePath: string
  baseSha: string
  devSha: string
  conflictPaths: string[]
  /** How many paths may be edited; the list is `editablePaths` in the file at `statePath`. */
  editableCount?: number
  /** The same list, on a clean merge that failed verify. */
  editablePaths?: string[]
  /** The hand-off's state file. */
  statePath: string
  lockfileOnly: boolean
  rererePreResolved: string[]
  state: ResolutionState
}

export type HandOffKind = 'conflict' | 'verify-failed'

export type BlockedCode =
  | 'unmerged-paths'
  | 'markers-remaining'
  | 'out-of-scope-edit'
  | 'verify-failed'
  | 'verify-mutated-tree'
  | 'parents-mismatch'
  | 'git-too-old'
  | 'tree-changed'

export interface Blocked {
  code: BlockedCode
  paths?: string[]
  detail: string
}

export interface ContinuePlanRow {
  branch: string
  worktreePath: string
  baseSha: string
  devSha: string
  conflictPaths: string[]
  lockfileMerged: boolean
  committed?: boolean
  mergeSha?: string
  treeSha?: string
  diffStat?: string
  resolutionDiff?: string
  resolutionDiffTruncated?: boolean
  /** The rebuilt lockfile against dev's and the base branch's, when the lockfile conflicted. */
  lockfileDiffStat?: { vsDev: string; vsBase: string }
  rerereFiles: string[]
  /** Every edit git did not ask for; absent until the resolution is ready. */
  outsideConflict?: OutsideEdit[]
  /** The edits a human should look at first. */
  flagged?: FlaggedPath[]
  verify?: VerifyResult
  blocked?: Blocked
}

export interface VerifyResult {
  command: string
  ok: boolean
  reason?: string
  /** The same tree already passed this command at an earlier `--continue`, so it was not re-run. */
  reused?: boolean
}

export type ResolutionResultStatus =
  | 'merged'
  | 'up-to-date'
  | 'push-aborted'
  | 'verify-failed'
  | 'hook-failed'
  | 'tree-changed'
  | 'blocked'
  | 'held'
  | 'aborted'

export interface ResolutionResultEntry {
  branch: string
  status: ResolutionResultStatus
  mergeSha?: string
  conflictPaths?: string[]
  pushed: boolean
  reason?: string
  outsideConflict?: OutsideEdit[]
  flagged?: FlaggedPath[]
  blocked?: Blocked
}

export interface ResolutionRunOutcome {
  results: ResolutionResultEntry[]
  atomicPush: { attempted: boolean; aborted: boolean; abortedBy?: string }
  declined: boolean
}
