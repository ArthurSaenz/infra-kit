import { z } from 'zod'
import { $ } from 'zx'

import { getReleasePRsWithInfo } from 'src/integrations/gh'
import type { ReleasePRInfo } from 'src/integrations/gh'
import { commandEcho, confirmOrExit } from 'src/lib/command-echo'
import { matchesCommandDeclined } from 'src/lib/errors/command-declined-error'
import { OperationError } from 'src/lib/errors/operation-error'
import { resolveIntegrationBranch } from 'src/lib/git-flow'
import { assertRepoWithOrigin } from 'src/lib/git-guard'
import {
  getMainRepoRoot,
  listWorktrees,
  lsRemoteHead,
  pushAtomic,
  revParseVerify,
  withScratchWorktree,
} from 'src/lib/git-utils'
import type { WorktreeEntry } from 'src/lib/git-utils'
import { logger } from 'src/lib/logger'
import { pickReleaseBranches } from 'src/lib/prompts/release-picker'
import { formatBranchName, formatJiraName, parseBranchName, parseReleaseRef } from 'src/lib/release-id'
import { formatBranchPickerItems } from 'src/lib/release-utils'
import { defineMcpTool, textContent } from 'src/types'
import type { RequiredConfirmedOptionArg } from 'src/types'

import { DEFAULT_VERIFY_COMMAND, planMergeRun, pushableRefs, reclassify, verifyMerges } from './merge-run'
import type { MergePlanEntry, MergeStatus } from './merge-run'
import { abortResolutions, continueResolutions, handOffBranches, parseTrees, touchesLockfileOnly } from './resolution'
import type { Blocked, HandOffOutcome, Resolution, ResolutionResultStatus, ResolutionRunOutcome } from './resolution'
import { registerRunCleanup } from './run-cleanup'

interface GhMergeDevArgs extends RequiredConfirmedOptionArg {
  all?: boolean
  /**
   * Comma string (the flag) or array (a direct call) of release selectors. Each entry may be a
   * version label (`1.2.5`) or a raw branch name (`release/v1.2.5`).
   */
  versions?: string | string[]
  /** Compute and print the plan, push nothing. */
  dryRun?: boolean
  /**
   * Verify each merge before pushing it. `true` runs the default install tier;
   * a string runs that command verbatim in the scratch worktree.
   */
  verify?: boolean | string
  /** On the `--yes` run, leave each conflicted branch mid-merge in its own worktree for resolution. */
  keepConflicts?: boolean
  /** Check, commit and push the selected resolutions left by `keepConflicts`. */
  continue?: boolean
  /** Discard the selected resolutions left by `keepConflicts`. */
  abort?: boolean
  /**
   * Under `continue` with `--yes`: `branch=treeSha`, one or a comma list — the trees the human
   * approved. A `--continue` preview's `rerun` carries it; a branch whose tree differs is not committed.
   */
  tree?: string | string[]
}

type ResultStatus = MergeStatus | ResolutionResultStatus

interface MergeDevResultEntry {
  branch: string
  status: ResultStatus
  mergeSha?: string
  conflictPaths?: string[]
  pushed: boolean
  reason?: string
  resolution?: Resolution
  blocked?: Blocked
}

type SkipReason = 'hotfix (targets main)' | 'title/base mismatch' | 'open PRs to both dev and main'

/** A discovered release PR that is not a merge-dev candidate, and why. */
interface SkippedEntry {
  branch: string
  reason: SkipReason
}

interface MergeDevResult {
  successfulMerges: number
  failedMerges: number
  failedBranches: string[]
  totalBranches: number
  dryRun: boolean
  atomicPush: { attempted: boolean; aborted: boolean; abortedBy?: string }
  results: MergeDevResultEntry[]
  skipped: SkippedEntry[]
}

const emptyResult = (dryRun: boolean, skipped: SkippedEntry[]): MergeDevResult => {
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

/**
 * Why a discovered PR is excluded from the merge, or `null` when it is a candidate.
 *
 * Most specific first: discovery keeps the `main` record for a dual-base head, so such a row
 * also reads as a hotfix, and a retitled hotfix also reads as a hotfix — naming the generic
 * reason would hide the anomaly the operator actually needs to fix.
 */
const skipReason = (pr: ReleasePRInfo): SkipReason | null => {
  if (pr.dualBase) return 'open PRs to both dev and main'
  if (pr.titleMismatch) return 'title/base mismatch'
  if (pr.type === 'hotfix') return 'hotfix (targets main)'

  return null
}

/** `hotfix (targets main) ×2, title/base mismatch ×1` — for the one-line no-candidates report. */
const summariseSkipped = (skipped: SkippedEntry[]): string => {
  const counts = new Map<SkipReason, number>()

  for (const entry of skipped) {
    counts.set(entry.reason, (counts.get(entry.reason) ?? 0) + 1)
  }

  return [...counts]
    .map(([reason, count]) => {
      return `${reason} ×${count}`
    })
    .join(', ')
}

const toResponse = (structuredContent: MergeDevResult) => {
  return {
    content: textContent(JSON.stringify(structuredContent, null, 2)),
    structuredContent,
  }
}

/** Statuses that represent the branch reaching its desired end state. */
const SUCCESS_STATUSES = new Set<ResultStatus>(['up-to-date', 'fast-forward', 'merged'])

/**
 * Resolve `--versions` selectors against the open **regular** release branches.
 *
 * Selects from `available` — the already-filtered candidate list — rather than parsing tokens
 * in isolation, and never round-trips through `releaseBranchLabels`. A selector that names a
 * discovered-but-skipped branch fails with that row's reason, so the operator learns why it is
 * out instead of being told it does not exist.
 */
// Both properties above have already been shipped as bugs elsewhere in this CLI:
//
// 1. `worktrees-add` skips the PR lookup entirely when `versions` is given — correct there,
//    because it *wants* hotfix worktrees. Copying that shape here would bypass the candidate
//    filter, and since a hotfix PR carries an ordinary `release/v…` head ref (only its
//    `baseRefName` of `main` marks it), `--versions 1.2.5` would happily merge `dev` into a
//    branch that targets `main`.
// 2. `releaseBranchLabels`'s `flatMap` drops any branch that fails `parseBranchName`, so routing
//    selectors through it is a silent selector loss.
const resolveRequestedBranches = (
  versions: string | string[],
  available: string[],
  skipped: SkippedEntry[],
): string[] => {
  const tokens = (Array.isArray(versions) ? versions : versions.split(','))
    .map((token) => {
      return token.trim()
    })
    .filter((token) => {
      return token.length > 0
    })

  const availableSet = new Set(available)

  const skippedReasons = new Map(
    skipped.map((entry) => {
      return [entry.branch, entry.reason] as const
    }),
  )

  const selected = new Set<string>()

  for (const token of tokens) {
    let branch: string

    try {
      branch = formatBranchName(parseReleaseRef(token))
    } catch (error) {
      throw new OperationError(error, {
        operation: `resolve release selector "${token}"`,
        remediation: `pass one of: ${available.join(', ')}`,
      })
    }

    if (!availableSet.has(branch)) {
      const reason = skippedReasons.get(branch)

      throw new OperationError(undefined, {
        operation: `select release branch for "${token}"`,
        stderrExcerpt: reason ? `${branch} is skipped: ${reason}` : `${branch} is not an open regular release branch`,
        remediation: `pass one of: ${available.join(', ')}`,
      })
    }

    selected.add(branch)
  }

  // Preserve the caller-independent order the PR listing already locked in, so
  // two operators naming the same set get the same plan.
  return available.filter((branch) => {
    return selected.has(branch)
  })
}

const PLAN_LABELS: Record<MergeStatus, string> = {
  'up-to-date': 'already up to date',
  'fast-forward': 'fast-forward',
  merged: 'clean merge',
  conflict: 'CONFLICT',
  'hook-failed': 'HOOK FAILED',
  error: 'ERROR',
  'not-attempted': 'not attempted',
}

const describeEntry = (entry: MergePlanEntry): string => {
  const label = PLAN_LABELS[entry.status]

  if (entry.status === 'conflict') {
    const count = entry.conflictPaths?.length ?? 0

    return `${label}: ${count} file(s)`
  }

  return entry.reason ? `${label}: ${entry.reason}` : label
}

/**
 * Print the plan before the operator is asked to confirm it.
 *
 * This is the whole point of computing the merges first: the thing shown here is
 * literally the thing that will be pushed, because the plan and the apply are the
 * same operation rather than a prediction and an application that can disagree.
 */
const renderPlan = (entries: MergePlanEntry[], skipped: SkippedEntry[]): void => {
  logger.info('\n📋 Merge plan:')

  for (const entry of entries) {
    logger.info(`  ${entry.branch} — ${describeEntry(entry)}`)
  }

  for (const entry of skipped) {
    logger.info(`  ${entry.branch} — skipped: ${entry.reason}`)
  }
}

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

interface RunOutcome {
  entries: MergePlanEntry[]
  selected: string[]
  pushed: boolean
  pushAborted: boolean
  abortedBy?: string
  /** Branches origin turned out to already carry despite the push reporting failure. */
  observedLanded?: string[]
  /** Branches a teammate merged while we planned: dropped from the push, already up to date on origin. */
  droppedUpToDate?: string[]
  /** The branches whose merge origin carries after this run. Absent when no push was attempted. */
  landedBranches?: string[]
  /** branch → why verification refused it, when --verify ran. */
  verifyFailed?: Map<string, string>
  /** branch → the `--keep-conflicts` hand-off, for each conflicted branch. */
  handOffs?: Map<string, HandOffOutcome>
  declined: boolean
}

/** Interactive selection, rendered with each branch's plan status inline. */
const selectBranches = async (args: {
  entries: MergePlanEntry[]
  toPlan: string[]
  all?: boolean
  explicit: boolean
}): Promise<string[]> => {
  const { entries, toPlan, all, explicit } = args

  if (explicit || all) return toPlan

  commandEcho.setInteractive()

  // The picker runs AFTER the plan so the operator chooses with each branch's
  // conflict status visible. Choosing first and learning second defeats the
  // preflight the whole design exists to provide.
  //
  // Keyed by `formatJiraName`, NOT by branch name: `formatBranchPickerItems`
  // looks descriptions up by the Jira version name (`v1.2.3`), because its
  // original caller passed a Jira map. A branch-keyed map silently misses every
  // entry and renders no status at all — which is precisely the no-op this
  // feature exists to avoid.
  const descriptions = new Map(
    entries.flatMap((entry) => {
      const id = parseBranchName(entry.branch)

      return id ? [[formatJiraName(id), describeEntry(entry)] as const] : []
    }),
  )

  return pickReleaseBranches(formatBranchPickerItems({ branches: toPlan, descriptions }), { required: true })
}

/** Reclassify, optionally verify, reclassify again, and perform the single atomic push. */
const applyPush = async (args: {
  cwd: string
  worktreePath: string
  entries: MergePlanEntry[]
  selected: string[]
  verify?: string
  /**
   * The dev sha the plan merged. NOT the moving `origin/<integration>`: `reclassify` fetches, and once
   * dev has advanced, a branch a teammate hand-merged at the planned sha no longer contains the new
   * tip — it would be kept, its push rejected, and `--atomic` would abort every branch with it.
   */
  plannedDevRef: string
}): Promise<
  Pick<
    RunOutcome,
    'pushed' | 'pushAborted' | 'abortedBy' | 'observedLanded' | 'verifyFailed' | 'droppedUpToDate' | 'landedBranches'
  >
> => {
  const { cwd, worktreePath, entries, selected, verify, plannedDevRef } = args

  const chosen = entries.filter((entry) => {
    return selected.includes(entry.branch)
  })

  const droppedUpToDate: string[] = []

  const announceDropped = (branches: string[]): void => {
    droppedUpToDate.push(...branches)

    for (const branch of branches) {
      logger.info(`ℹ️ ${branch} was merged by someone else while we planned — dropping it from the push`)
    }
  }

  const first = await reclassify(cwd, pushableRefs(chosen), plannedDevRef)

  announceDropped(first.nowUpToDate)

  let kept = first.kept
  let verifyFailed = new Map<string, string>()

  if (verify && kept.length > 0) {
    logger.info(`\n🔎 Verifying ${kept.length} merge(s) with: ${verify}`)

    const outcome = await verifyMerges({ worktreePath, refs: kept, command: verify })

    verifyFailed = outcome.failed

    for (const [branch, reason] of outcome.failed) {
      logger.info(`✗ ${branch} failed verification — not pushing it. ${reason.split('\n')[0] ?? ''}`)
    }

    // Reclassify AGAIN. The verification pass is the only step here that can take
    // minutes, and a teammate merging during it makes the first reclassification
    // stale — under `--atomic` a single stale ref aborts the push for EVERY
    // branch, which is the exact failure reclassification exists to prevent.
    const second = await reclassify(cwd, outcome.kept, plannedDevRef)

    announceDropped(second.nowUpToDate)
    kept = second.kept
  }

  if (kept.length === 0) {
    return { pushed: false, pushAborted: false, verifyFailed, droppedUpToDate, landedBranches: [] }
  }

  // Printed BEFORE the push so the transcript names what was in flight: an atomic
  // push that lands server-side but whose response is lost would otherwise leave
  // origin advanced while the report says "aborted".
  logger.info(
    `\n⬆️  Pushing atomically: ${kept
      .map((ref) => {
        return ref.branch
      })
      .join(', ')}`,
  )

  const result = await pushAtomic(cwd, kept)

  if (result.pushed) {
    return {
      pushed: true,
      pushAborted: false,
      verifyFailed,
      droppedUpToDate,
      landedBranches: kept.map((ref) => {
        return ref.branch
      }),
    }
  }

  // `--atomic` is all-or-nothing for REFS, not for our knowledge of them. A push
  // that lands server-side but whose response is lost — a dropped connection, or
  // a kill between the push returning and this line — leaves origin fully
  // advanced while we are about to report "aborted". And `--atomic` makes that
  // wrong report MORE credible, because the operator has been told all-or-nothing
  // and reads "aborted" as "nothing happened". So never infer: go and look.
  const observed = await Promise.all(
    kept.map(async (ref) => {
      return { branch: ref.branch, landed: (await lsRemoteHead(cwd, ref.branch)) === ref.sha }
    }),
  )

  const landed = observed.filter((entry) => {
    return entry.landed
  })

  if (landed.length > 0) {
    logger.warn(
      `⚠️  The push reported failure, but origin already carries ${landed
        .map((entry) => {
          return entry.branch
        })
        .join(', ')} — re-run to reconcile.`,
    )
  }

  return {
    pushed: false,
    pushAborted: true,
    verifyFailed,
    abortedBy: result.stderr?.split('\n')[0],
    observedLanded: landed.map((entry) => {
      return entry.branch
    }),
    droppedUpToDate,
    landedBranches: landed.map((entry) => {
      return entry.branch
    }),
  }
}

/** The three resolution modes exclude each other, and `--dry-run` belongs to the plain run only. */
const assertModes = (args: GhMergeDevArgs): void => {
  const modes = (['keepConflicts', 'continue', 'abort'] as const).filter((mode) => {
    return args[mode]
  })

  const flags: Record<(typeof modes)[number], string> = {
    keepConflicts: '--keep-conflicts',
    continue: '--continue',
    abort: '--abort',
  }

  if (modes.length > 1 || (modes.length === 1 && args.dryRun)) {
    const named = [
      ...modes.map((mode) => {
        return flags[mode]
      }),
      ...(args.dryRun ? ['--dry-run'] : []),
    ]

    throw new OperationError(undefined, {
      operation: 'choose the merge-dev mode',
      stderrExcerpt: `${named.join(' and ')} cannot be combined`,
      remediation: 'pass at most one of --keep-conflicts, --continue, --abort; --dry-run only on a plain run',
    })
  }

  if (args.tree !== undefined && !args.continue) {
    throw new OperationError(undefined, {
      operation: 'choose the merge-dev mode',
      stderrExcerpt: '--tree belongs to --continue',
      remediation: 'run the rerun a --continue preview printed, unchanged',
    })
  }
}

/** A `--continue`/`--abort` outcome in the same result shape as a plain run. */
const resolutionResponse = (outcome: ResolutionRunOutcome) => {
  const { results, atomicPush, declined } = outcome

  for (const entry of results) {
    const firstLine = entry.reason?.split('\n')[0]

    logger.info(firstLine ? `  ${entry.branch} — ${entry.status}: ${firstLine}` : `  ${entry.branch} — ${entry.status}`)
  }

  const counted = declined
    ? []
    : results.filter((entry) => {
        return entry.status !== 'aborted'
      })

  const failed = counted.filter((entry) => {
    return !SUCCESS_STATUSES.has(entry.status)
  })

  return toResponse({
    successfulMerges: counted.length - failed.length,
    failedMerges: failed.length,
    failedBranches: failed.map((entry) => {
      return entry.branch
    }),
    totalBranches: results.length,
    dryRun: false,
    atomicPush,
    results,
    skipped: [],
  })
}

const runResolutionMode = async (args: GhMergeDevArgs) => {
  const { all, versions, verify, confirmedCommand } = args
  const cwd = await getMainRepoRoot()

  if (args.abort) return resolutionResponse(await abortResolutions({ cwd, versions, all, confirmedCommand }))

  // Under `--continue` the mandatory install check always runs; `--verify <cmd>` adds to it.
  const extraVerify = typeof verify === 'string' && verify.length > 0 ? verify : undefined

  return resolutionResponse(
    await continueResolutions({
      cwd,
      versions,
      all,
      verify: extraVerify,
      trees: parseTrees(args.tree),
      confirmedCommand,
    }),
  )
}

export const ghMergeDev = async (args: GhMergeDevArgs) => {
  const { all, versions, dryRun = false, verify, keepConflicts = false, confirmedCommand } = args

  assertModes(args)

  // `true` (bare `--verify`) selects the cheap default tier; a string is the
  // operator's own command. Configuring at the call site rather than in repo
  // config is deliberate — this CLI's config file is a strict schema, so a new
  // key could not reach consumer repos without a schema change and a release.
  const verifyCommand = verify === true ? DEFAULT_VERIFY_COMMAND : verify || undefined

  // Deliberately NOT `assertManagementContext`: this command never touches an
  // existing checkout, so requiring a clean tree and refusing to run from a
  // linked worktree would only refuse work that is about to succeed.
  await assertRepoWithOrigin({ operation: 'merge dev into release branches' })

  if (args.continue || args.abort) return runResolutionMode(args)

  // Per-row exclusion, never a run-level throw: one retitled or dual-base PR must not block
  // merging dev into every other release.
  const candidates: string[] = []
  const skipped: SkippedEntry[] = []

  for (const pr of await getReleasePRsWithInfo()) {
    const reason = skipReason(pr)

    if (reason) {
      skipped.push({ branch: pr.branch, reason })
    } else {
      candidates.push(pr.branch)
    }
  }

  if (candidates.length === 0) {
    logger.info(
      skipped.length === 0
        ? 'ℹ️ No open release branches found'
        : `ℹ️ No open regular release branches — ${skipped.length} skipped (${summariseSkipped(skipped)})`,
    )

    commandEcho.print()

    return toResponse(emptyResult(dryRun, skipped))
  }

  const cwd = await getMainRepoRoot()

  try {
    await $({ cwd, quiet: true })`git fetch origin --prune`
  } catch (error) {
    throw new OperationError(error, {
      operation: 'fetch origin before planning the merges',
      remediation: 'check network access and that `origin` is reachable',
    })
  }

  const toPlan = versions === undefined ? candidates : resolveRequestedBranches(versions, candidates, skipped)

  // `origin/main` in the main git flow: there, merge-dev brings what other deliveries put on main
  // into the releases still open.
  const integrationRef = `origin/${await resolveIntegrationBranch()}`

  const outcome = await withScratchWorktree({ cwd, anchor: integrationRef }, async (worktree): Promise<RunOutcome> => {
    // The worktree exists from here until the push completes, which spans the
    // confirmation prompt. Registering its removal means a Ctrl-C in that window
    // still releases it — `finally` alone does not run when Node takes the
    // default action for SIGINT, and a leaked registration breaks every
    // subsequent run on this machine until someone runs `git worktree prune`.
    const unregister = registerRunCleanup(worktree.remove)

    try {
      return await planConfirmAndPush({
        cwd,
        worktree,
        toPlan,
        candidates,
        skipped,
        all,
        versions,
        dryRun,
        verify: verifyCommand,
        keepConflicts,
        confirmedCommand,
        integrationRef,
      })
    } finally {
      unregister()
    }
  })

  const { entries, selected, pushed, pushAborted, abortedBy, declined, verifyFailed, handOffs } = outcome
  const { droppedUpToDate, landedBranches } = outcome

  // One cheap porcelain read, so a failed branch's printed recipe names the
  // worktree it actually lives in rather than a  that would fail.
  const worktrees = await listWorktrees(cwd).catch(() => {
    return [] as WorktreeEntry[]
  })

  return report({
    entries,
    selected,
    pushed,
    pushAborted,
    abortedBy,
    declined,
    verifyFailed,
    handOffs,
    droppedUpToDate,
    landedBranches,
    dryRun,
    worktrees,
    skipped,
    integrationRef,
  })
}

const planConfirmAndPush = async (args: {
  cwd: string
  worktree: { path: string }
  toPlan: string[]
  candidates: string[]
  skipped: SkippedEntry[]
  all?: boolean
  versions?: string | string[]
  dryRun: boolean
  verify?: string
  keepConflicts: boolean
  confirmedCommand: boolean | undefined
  integrationRef: string
}): Promise<RunOutcome> => {
  const {
    cwd,
    worktree,
    toPlan,
    candidates,
    skipped,
    all,
    versions,
    dryRun,
    verify,
    keepConflicts,
    confirmedCommand,
    integrationRef,
  } = args

  // Read beside the plan, with no fetch between: the hand-off must reproduce the conflict the
  // operator approved, even if dev moves before it runs — and the pre-push re-check must ask about
  // the dev these merges CARRY, not wherever `origin/dev` has moved since (see `applyPush`).
  const plannedDevSha = await revParseVerify(cwd, integrationRef)
  const entries = await planMergeRun({ cwd, worktreePath: worktree.path, branches: toPlan, integrationRef })
  const idle = { entries, pushed: false, pushAborted: false, declined: false }

  renderPlan(entries, skipped)

  if (dryRun) return { ...idle, selected: toPlan }

  const selected = await selectBranches({ entries, toPlan, all, explicit: versions !== undefined })

  if (selected.length === candidates.length) {
    commandEcho.addOption('--all', true)
  } else {
    // Branch names, not `releaseBranchLabels` output: its `flatMap` drops any
    // branch that fails `parseBranchName`, so a label echo can print a NARROWER
    // selection than the one that just ran.
    commandEcho.addOption('--versions', selected)
  }

  const willPush = entries.filter((entry) => {
    return selected.includes(entry.branch) && entry.mergeSha
  }).length

  if (willPush > 0) {
    // Named before the operator commits, because it is the one consequence that
    // reaches beyond git: each push re-triggers CI on that branch's open PR, and
    // if the repo dismisses stale approvals on new commits, every one of those
    // PRs loses its approvals at once.
    logger.info(
      `\nℹ️  This will push ${willPush} branch(es), re-running CI on ${willPush} open PR(s).` +
        ' If the repo dismisses stale approvals on new commits, those PRs lose them.',
    )
  }

  try {
    await confirmOrExit(
      confirmedCommand,
      `Are you sure you want to merge ${integrationRef} into these branches: ${selected.join(', ')}?`,
      { plan: previewPlan(entries, selected, skipped) },
    )
  } catch (error) {
    if (!matchesCommandDeclined(error)) throw error

    return { ...idle, selected, declined: true }
  }

  if (!confirmedCommand) {
    commandEcho.addOption('--yes', true)
  }

  const pushOutcome = await applyPush({
    cwd,
    worktreePath: worktree.path,
    entries,
    selected,
    verify,
    plannedDevRef: plannedDevSha ?? integrationRef,
  })

  const branchesWhere = (predicate: (entry: MergePlanEntry) => boolean): string[] => {
    return entries
      .filter((entry) => {
        return selected.includes(entry.branch) && predicate(entry)
      })
      .map((entry) => {
        return entry.branch
      })
  }

  const conflicted = branchesWhere((entry) => {
    return entry.status === 'conflict'
  })

  // Only a real merge: a fast-forward that fails verify is dev itself failing, which no merge
  // commit can fix — and `git merge --no-commit` would fast-forward instead of stopping.
  const verifyRefused = branchesWhere((entry) => {
    return entry.status === 'merged' && (pushOutcome.verifyFailed?.has(entry.branch) ?? false)
  })

  const handOffs =
    keepConflicts && plannedDevSha && conflicted.length + verifyRefused.length > 0
      ? await handOffBranches({
          cwd,
          conflicted,
          verifyFailed: verifyRefused,
          devSha: plannedDevSha,
          integrationRef,
          verify,
        })
      : undefined

  return { entries, selected, declined: false, ...pushOutcome, handOffs }
}

/** The structured form of the confirm message, so an agent can show the human each branch's status. */
const previewPlan = (entries: MergePlanEntry[], selected: string[], skipped: SkippedEntry[]) => {
  return {
    entries: entries
      .filter((entry) => {
        return selected.includes(entry.branch)
      })
      .map((entry) => {
        return {
          branch: entry.branch,
          status: entry.status,
          ...(entry.conflictPaths ? { conflictPaths: entry.conflictPaths } : {}),
          ...(entry.status === 'conflict' ? { lockfileOnly: touchesLockfileOnly(entry.conflictPaths) } : {}),
          ...(entry.reason ? { reason: entry.reason } : {}),
        }
      }),
    skipped,
  }
}

/** What to do about a branch that did not merge: the hand-off's worktree, or the manual recipe. */
const nextStepLine = (entry: MergeDevResultEntry, worktrees: WorktreeEntry[], integrationRef: string): string => {
  if (entry.resolution) {
    return `# ${entry.branch} — ${entry.status}, left to resolve in ${entry.resolution.worktreePath} (then --continue)\n`
  }

  return `# ${entry.branch} — ${entry.status}\n${reproduceCommand(entry.branch, worktrees, integrationRef)}\n`
}

/** A verify failure whose hand-off also failed must name both causes. */
const joinReasons = (verifyReason: string | undefined, handOffReason: string | undefined): string | undefined => {
  if (verifyReason !== undefined && handOffReason) return `${verifyReason}\nhand-off: ${handOffReason}`

  return verifyReason ?? handOffReason
}

/** Turn the run's outcome into the printed report and the structured result. */
const report = (
  args: RunOutcome & { dryRun: boolean; worktrees: WorktreeEntry[]; skipped: SkippedEntry[]; integrationRef: string },
) => {
  const {
    entries,
    selected,
    pushed,
    pushAborted,
    abortedBy,
    declined,
    dryRun,
    worktrees,
    verifyFailed,
    handOffs,
    skipped,
    integrationRef,
    droppedUpToDate,
    landedBranches,
  } = args

  const dropped = new Set(droppedUpToDate)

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

  const results: MergeDevResultEntry[] = entries
    .filter((entry) => {
      return selected.includes(entry.branch)
    })
    .map((entry) => {
      const wasPushable = Boolean(entry.mergeSha)
      const failedVerify = verifyFailed?.has(entry.branch) ?? false
      const verifyReason = verifyFailed?.get(entry.branch)

      // Verification refusal outranks the push outcome: the branch never reached
      // the push, so reporting it as `push-aborted` would name the wrong cause.
      // Keyed on membership, not on the reason: an empty reason is falsy and would
      // report a refused branch as `merged`.
      const pushOutcome: ResultStatus = pushAborted && wasPushable ? 'push-aborted' : entry.status
      // A branch someone else merged while we planned was never in the push: it is up to date on
      // origin, by their merge and not ours — neither `merged` nor `push-aborted`.
      const landedOutcome: ResultStatus = dropped.has(entry.branch) ? 'up-to-date' : pushOutcome
      const status: ResultStatus = failedVerify ? 'verify-failed' : landedOutcome
      const handOff = handOffs?.get(entry.branch)

      return {
        branch: entry.branch,
        status,
        mergeSha: entry.mergeSha,
        conflictPaths: entry.conflictPaths,
        pushed: pushedBranches.has(entry.branch),
        reason: joinReasons(verifyReason, handOff?.reason) ?? entry.reason,
        ...(handOff?.resolution ? { resolution: handOff.resolution } : {}),
      }
    })

  const failed = results.filter((entry) => {
    return !SUCCESS_STATUSES.has(entry.status)
  })

  // One structured line per branch, so a transcript can be read back mechanically
  // rather than scraped from the human summary below.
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

  if (declined || dryRun) {
    logger.info(declined ? '\nOperation cancelled — nothing was pushed.\n' : '\n🔍 Dry run — nothing was pushed.\n')
  } else if (failed.length > 0) {
    logger.info(`\n⚠️  ${failed.length} branch(es) did not merge.\n`)
    for (const entry of failed) {
      logger.info(nextStepLine(entry, worktrees, integrationRef))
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

// MCP Tool Registration
export const ghMergeDevMcpTool = defineMcpTool({
  name: 'gh-merge-dev',
  description:
    'Merge origin/dev (origin/main in a repo with "gitFlow": "main") into open regular release branches and push them in one atomic push. A release PR is classified by its base branch, not its title: a PR to main is a hotfix and is skipped, as is any row whose title disagrees with its base or whose head has open PRs to both dev and main — every skipped row is reported in `skipped` with its reason. Merges happen in a disposable scratch worktree, so no existing checkout is touched and the branches may be checked out elsewhere. When invoked via MCP, pass all=true or an explicit versions list — the branch picker is unreachable without a TTY, and the confirmation prompt is auto-skipped for MCP calls, so the caller is responsible for gating. Irreversible once pushed.',
  requiresHumanConfirm: true,
  inputSchema: {
    all: z
      .boolean()
      .optional()
      .describe(
        'Target every open regular release branch. Must be true for MCP calls unless `versions` is supplied (the interactive picker is unavailable without a TTY).',
      ),
    versions: z
      .union([z.string(), z.array(z.string())])
      .optional()
      .describe(
        'Target a subset of the open regular release branches. Each entry may be a version label ("1.2.5") or a raw branch name ("release/v1.2.5"). A selector that is not an open regular release is an error; one that names a skipped row (hotfix, title/base mismatch, dual-base) quotes that reason. Takes precedence over `all`.',
      ),
    dryRun: z.boolean().optional().describe('Compute and print the merge plan without pushing anything.'),
    verify: z
      .union([z.boolean(), z.string()])
      .optional()
      .describe(
        'Check each merge before pushing it. `true` runs `pnpm install --frozen-lockfile` — which catches the characteristic dev→release failure, a pnpm-lock.yaml whose text merge is clean but whose result is broken. A string runs that command instead. A branch that fails verification is dropped from the push; nothing is ever rolled back, because verification runs pre-push. Under `continue`, a string runs after the mandatory `pnpm install --frozen-lockfile --ignore-scripts`.',
      ),
    keepConflicts: z
      .boolean()
      .optional()
      .describe(
        'On the confirmed run, after the clean branches are pushed, leave each conflicted branch — and each clean merge that failed `verify` — mid-merge in a detached worktree under `<root>-worktrees/merge-dev/` for resolution. Excludes `continue`, `abort` and `dryRun`.',
      ),
    continue: z
      .boolean()
      .optional()
      .describe(
        'Check the selected resolutions (only conflicted paths edited, no markers, install passes), preview them, and on confirmation commit exactly the previewed tree and push atomically. Excludes `keepConflicts`, `abort` and `dryRun`.',
      ),
    abort: z
      .boolean()
      .optional()
      .describe(
        'Discard the selected resolution worktrees and their state. Excludes `keepConflicts`, `continue` and `dryRun`.',
      ),
    tree: z
      .union([z.string(), z.array(z.string())])
      .optional()
      .describe(
        'With `continue` and confirmation: `<branch>=<treeSha>`, comma-separated or repeated — the trees the human approved in the `continue` preview. Pass the preview `rerun` unchanged; a branch whose resolved tree differs is reported `tree-changed` and not committed.',
      ),
    confirm: z
      .boolean()
      .optional()
      .describe('Set true to execute; omit for a dry-run gate that echoes the resolved action.'),
  },
  outputSchema: {
    successfulMerges: z.number().describe('Number of branches that reached their desired state'),
    failedMerges: z.number().describe('Number of branches that did not'),
    failedBranches: z.array(z.string()).describe('List of branches that did not merge'),
    totalBranches: z.number().describe('Total number of branches processed'),
    dryRun: z.boolean().describe('True when nothing was pushed because this was a plan-only run'),
    atomicPush: z
      .object({
        attempted: z.boolean(),
        aborted: z.boolean(),
        abortedBy: z.string().optional(),
      })
      .describe('Outcome of the single all-or-nothing push'),
    results: z
      .array(
        z.object({
          branch: z.string(),
          status: z.string(),
          mergeSha: z.string().optional(),
          conflictPaths: z.array(z.string()).optional(),
          pushed: z.boolean(),
          reason: z.string().optional(),
          resolution: z
            .object({
              worktreePath: z.string(),
              baseSha: z.string(),
              devSha: z.string(),
              conflictPaths: z.array(z.string()),
              editablePaths: z.array(z.string()).optional(),
              lockfileOnly: z.boolean(),
              rererePreResolved: z.array(z.string()),
              state: z.enum(['needs-agent', 'lockfile-only', 'verify-failed', 'exists']),
            })
            .optional()
            .describe(
              'The `keepConflicts` hand-off for a conflicted branch, or for a clean merge that failed verify (`verify-failed`: edit only `editablePaths`)',
            ),
          blocked: z
            .object({
              code: z.enum([
                'unmerged-paths',
                'markers-remaining',
                'out-of-scope-edit',
                'verify-failed',
                'verify-mutated-tree',
                'parents-mismatch',
                'git-too-old',
                'tree-changed',
              ]),
              paths: z.array(z.string()).optional(),
              detail: z.string(),
            })
            .optional()
            .describe('Why a `continue` run did not commit this resolution'),
        }),
      )
      .describe('Per-branch terminal state'),
    skipped: z
      .array(
        z.object({
          branch: z.string(),
          reason: z.enum(['hotfix (targets main)', 'title/base mismatch', 'open PRs to both dev and main']),
        }),
      )
      .describe(
        'Every discovered release PR that was not a merge candidate, with why. Empty only when nothing was discovered.',
      ),
  },
  handler: ghMergeDev,
})
