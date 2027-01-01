import { textContent } from 'src/types'

import type { MergePlanEntry, MergeStatus, OriginMove } from './merge-run'
import type { HandOffOutcome, Resolution, ResolutionResultEntry, ResolutionResultStatus } from './resolution'

export type ResultStatus = MergeStatus | ResolutionResultStatus | 'origin-moved'

export interface MergeDevResultEntry extends Pick<ResolutionResultEntry, 'blocked' | 'outsideConflict' | 'flagged'> {
  branch: string
  status: ResultStatus
  mergeSha?: string
  conflictPaths?: string[]
  pushed: boolean
  reason?: string
  resolution?: Resolution
}

export type SkipReason = 'hotfix (targets main)' | 'title/base mismatch' | 'open PRs to both dev and main' | 'held'

/** A discovered release PR that is not a merge-dev candidate, and why. */
export interface SkippedEntry {
  branch: string
  reason: SkipReason
  /** For `held`: the human's own words. */
  detail?: string
}

export interface MergeDevResult {
  successfulMerges: number
  failedMerges: number
  failedBranches: string[]
  totalBranches: number
  dryRun: boolean
  atomicPush: { attempted: boolean; aborted: boolean; abortedBy?: string }
  results: MergeDevResultEntry[]
  skipped: SkippedEntry[]
}

export const emptyResult = (dryRun: boolean, skipped: SkippedEntry[]): MergeDevResult => {
  return {
    successfulMerges: 0,
    failedMerges: 0,
    failedBranches: [],
    totalBranches: 0,
    dryRun,
    atomicPush: { attempted: false, aborted: false },
    results: [],
    skipped,
  }
}

export const toResponse = (structuredContent: MergeDevResult) => {
  return {
    content: textContent(JSON.stringify(structuredContent, null, 2)),
    structuredContent,
  }
}

/** Statuses that represent the branch reaching its desired end state. */
export const SUCCESS_STATUSES = new Set<ResultStatus>(['up-to-date', 'fast-forward', 'merged'])

export interface RunOutcome {
  entries: MergePlanEntry[]
  selected: string[]
  pushed: boolean
  pushAborted: boolean
  abortedBy?: string
  /** Branches a teammate merged while we planned: dropped from the push, already up to date on origin. */
  droppedUpToDate?: string[]
  /** branch → how origin left the commit it was merged from: dropped from the push, to be merged again. */
  originMoved?: Map<string, OriginMove>
  /** branch → the human's reason, for a hold stored while this run worked. */
  heldMeanwhile?: Map<string, string>
  /**
   * The branches whose merge origin carries after this run, including any it turned out to carry although
   * the push reported failure. Absent when no push was attempted.
   */
  landedBranches?: string[]
  /** branch → why verification refused it, when --verify ran. */
  verifyFailed?: Map<string, string>
  /** branch → the `--keep-conflicts` hand-off, for each conflicted branch. */
  handOffs?: Map<string, HandOffOutcome>
  declined: boolean
}
