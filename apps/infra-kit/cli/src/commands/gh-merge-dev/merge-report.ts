import type { WorktreeEntry } from 'src/integrations/git'
import { commandEcho } from 'src/lib/command-echo'
import { logger } from 'src/lib/logger'

import { SUCCESS_STATUSES, toResponse } from './merge-result'
import type { MergeDevResultEntry, ResultStatus, RunOutcome, SkippedEntry } from './merge-result'
import type { MergePlanEntry } from './merge-run'

/**
 * The exact command the operator can run to finish a branch by hand.
 *
 * It has to be worktree-aware, because the blanket `git switch <b> && …` form is
 * wrong advice in precisely the common case: on this team `worktrees-add` keeps a
 * worktree per release branch, so `git switch` fails with `already used by
 * worktree at …` — the very failure this whole change removed from the command.
 * Printing it back to the operator would hand them the broken workflow we just
 * fixed.
 */
const reproduceCommand = (branch: string, worktrees: WorktreeEntry[], integrationRef: string): string => {
  const held = worktrees.find((entry) => {
    return entry.branch === branch
  })

  return held ? `git -C ${held.path} merge ${integrationRef}` : `git switch ${branch} && git merge ${integrationRef}`
}

/** What to do about a branch that did not merge: the hand-off's worktree, or the manual recipe. */
const nextStepLine = (
  entry: MergeDevResultEntry,
  args: Pick<ReportArgs, 'worktrees' | 'integrationRef' | 'originMoved'>,
): string => {
  const { worktrees, integrationRef, originMoved } = args

  if (entry.resolution) {
    return `# ${entry.branch} — ${entry.status}, left to resolve in ${entry.resolution.worktreePath} (then --continue)\n`
  }

  if (entry.status === 'held') return `# ${entry.branch} — held: ${entry.reason}\n`

  const move = originMoved?.get(entry.branch)

  if (move) {
    const rerun = move.deleted ? '' : `infra-kit release merge-dev --versions ${entry.branch}\n`

    return `# ${entry.branch} — ${move.reason}\n${rerun}`
  }

  return `# ${entry.branch} — ${entry.status}\n${reproduceCommand(entry.branch, worktrees, integrationRef)}\n`
}

/** What the push step found out about a branch that never reached the push, if it did not. */
const droppedStatus = (outcome: RunOutcome, branch: string): ResultStatus | undefined => {
  if (outcome.heldMeanwhile?.has(branch)) return 'held'

  // Verification refusal outranks the push outcome: the branch never reached
  // the push, so reporting it as `push-aborted` would name the wrong cause.
  // Keyed on membership, not on the reason: an empty reason is falsy and would
  // report a refused branch as `merged`.
  if (outcome.verifyFailed?.has(branch)) return 'verify-failed'
  if (outcome.originMoved?.has(branch)) return 'origin-moved'

  // A branch someone else merged while we planned was never in the push: it is up to date on
  // origin, by their merge and not ours — neither `merged` nor `push-aborted`.
  return outcome.droppedUpToDate?.includes(branch) ? 'up-to-date' : undefined
}

/** A verify failure whose hand-off also failed must name both causes. */
const joinReasons = (verifyReason: string | undefined, handOffReason: string | undefined): string | undefined => {
  if (verifyReason !== undefined && handOffReason) return `${verifyReason}\nhand-off: ${handOffReason}`

  return verifyReason ?? handOffReason
}

/** The selected branches' final statuses: what the plan said, corrected by verification and by the push. */
export const toResultEntries = (outcome: RunOutcome): MergeDevResultEntry[] => {
  const { entries, selected, pushed, pushAborted, verifyFailed, handOffs, originMoved, heldMeanwhile, landedBranches } =
    outcome

  // What origin carries, when the push step ran: it knows which refs were in the refspec set (a
  // branch a teammate merged meanwhile was dropped from it) and, after an aborted push, which ones
  // landed anyway. The derivation below is the fallback for outcomes that never reached the push.
  const pushedBranches = new Set(
    landedBranches ??
      (pushed
        ? entries
            .filter((entry) => {
              // Having a merge sha is not the same as having been pushed: a branch
              // verification refused was dropped from the refspec set before the
              // push was assembled, so reporting it as pushed would be a lie about
              // an irreversible operation.
              return selected.includes(entry.branch) && entry.mergeSha && !verifyFailed?.has(entry.branch)
            })
            .map((entry) => {
              return entry.branch
            })
        : []),
  )

  return entries
    .filter((entry) => {
      return selected.includes(entry.branch)
    })
    .map((entry) => {
      const wasPushable = Boolean(entry.mergeSha)
      const verifyReason = verifyFailed?.get(entry.branch)

      const pushOutcome: ResultStatus = pushAborted && wasPushable ? 'push-aborted' : entry.status
      const status: ResultStatus = droppedStatus(outcome, entry.branch) ?? pushOutcome
      const handOff = handOffs?.get(entry.branch)

      return {
        branch: entry.branch,
        status,
        mergeSha: entry.mergeSha,
        conflictPaths: entry.conflictPaths,
        pushed: pushedBranches.has(entry.branch),
        reason:
          heldMeanwhile?.get(entry.branch) ??
          joinReasons(verifyReason, handOff?.reason) ??
          originMoved?.get(entry.branch)?.reason ??
          entry.reason,
        ...(handOff?.resolution ? { resolution: handOff.resolution } : {}),
      }
    })
}

// One structured line per branch, so a transcript can be read back mechanically
// rather than scraped from the human summary that follows.
const logResultEntries = (results: MergeDevResultEntry[], entries: MergePlanEntry[]): void => {
  for (const entry of results) {
    const planned = entries.find((candidate) => {
      return candidate.branch === entry.branch
    })

    logger.info({
      branch: entry.branch,
      status: entry.status,
      mergeSha: entry.mergeSha,
      conflictCount: entry.conflictPaths?.length ?? 0,
      durationMs: planned?.durationMs,
      pushed: entry.pushed,
      msg: 'merge-dev branch result',
    })
  }
}

interface ReportArgs extends RunOutcome {
  dryRun: boolean
  worktrees: WorktreeEntry[]
  skipped: SkippedEntry[]
  integrationRef: string
}

/** Turn the run's outcome into the printed report and the structured result. */
export const report = (args: ReportArgs) => {
  const { entries, pushAborted, abortedBy, declined, dryRun, skipped } = args

  const results = toResultEntries(args)

  const failed = results.filter((entry) => {
    return !SUCCESS_STATUSES.has(entry.status)
  })

  logResultEntries(results, entries)

  if (declined || dryRun) {
    logger.info(declined ? '\nOperation cancelled — nothing was pushed.\n' : '\n🔍 Dry run — nothing was pushed.\n')
  } else if (failed.length > 0) {
    logger.info(`\n⚠️  ${failed.length} branch(es) did not merge.\n`)
    for (const entry of failed) {
      logger.info(nextStepLine(entry, args))
    }
  } else {
    logger.info('✅ All merges completed successfully!\n')
  }

  commandEcho.print()

  // A dry run must not claim merges: `--json` is wired globally, so scripts read
  // this payload, not only agents.
  const reportable = dryRun || declined

  return toResponse({
    successfulMerges: reportable
      ? 0
      : results.filter((entry) => {
          return SUCCESS_STATUSES.has(entry.status)
        }).length,
    failedMerges: reportable ? 0 : failed.length,
    failedBranches: reportable
      ? []
      : failed.map((entry) => {
          return entry.branch
        }),
    totalBranches: results.length,
    dryRun,
    atomicPush: { attempted: !dryRun && !declined, aborted: pushAborted, abortedBy },
    results: results.map((entry) => {
      return reportable ? { ...entry, pushed: false } : entry
    }),
    skipped,
  })
}
