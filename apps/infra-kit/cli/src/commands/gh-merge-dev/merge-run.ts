import { $ } from 'zx'

import {
  assertPristineWorktree,
  hasAncestorCommit,
  hasMergeInProgress,
  resetScratchWorktree,
  revParseVerify,
} from 'src/integrations/git'
import { OperationError } from 'src/lib/errors/operation-error'

import { failureText, outputTail } from './failure-text'
import { reportProgress } from './progress'

/**
 * Terminal state of one release branch in a merge-dev run.
 *
 * `up-to-date` and `fast-forward` are successes, not degenerate cases: an
 * already-merged branch is exactly what a re-run should report, and that is what
 * makes the whole command idempotent.
 */
export type MergeStatus =
  'up-to-date' | 'fast-forward' | 'merged' | 'conflict' | 'hook-failed' | 'error' | 'not-attempted'

export interface MergePlanEntry {
  branch: string
  status: MergeStatus
  /** `origin/<branch>` when the merge was made; absent when the branch did not resolve. */
  baseSha?: string
  /** The merge commit to push. Absent for every non-success status. */
  mergeSha?: string
  /** Conflicted paths, for the report — never a diff, just names. */
  conflictPaths?: string[]
  /** git's own words, trimmed. The report quotes rather than paraphrases. */
  reason?: string
  /** Wall-clock for this branch, so a slow one is visible in the transcript. */
  durationMs?: number
}

/**
 * The message `git switch <branch> && git merge <integrationRef>` would write, so a merge made here
 * reads the same as one the operator makes by hand.
 *
 * @example
 * mergeMessage('origin/dev', 'release/v1.2.0') // => "Merge remote-tracking branch 'origin/dev' into release/v1.2.0"
 */
export const mergeMessage = (integrationRef: string, branch: string): string => {
  return `Merge remote-tracking branch '${integrationRef}' into ${branch}`
}

const VERIFY_OUTPUT_CAP = 2048

/**
 * Never empty: a verification failure is reported by the presence of its reason in the report,
 * so an empty one would read as a pass.
 */
// stdout is kept beside stderr because turbo and tsc print a failing check there and can leave
// stderr empty. Tails, because the error is at the end of a long run's output.
export const verifyFailureReason = (error: unknown): string => {
  const { stderr, stdout, exitCode } = error as { stderr?: string; stdout?: string; exitCode?: number | null }

  const output = [stderr, stdout]
    .map((stream) => {
      return outputTail(stream, VERIFY_OUTPUT_CAP)
    })
    .filter((stream) => {
      return stream.length > 0
    })
    .join('\n')

  return output || `the verify command exited with code ${exitCode ?? 'unknown'} and printed nothing`
}

/**
 * Conflicted paths, by name only. `--diff-filter=U` is the authoritative list;
 * parsing merge output would be a second, weaker source of the same truth.
 */
const conflictedPaths = async (cwd: string): Promise<string[]> => {
  try {
    const result = await $({ cwd, quiet: true })`git diff --name-only --diff-filter=U`

    return result.stdout
      .split('\n')
      .map((line) => {
        return line.trim()
      })
      .filter((line) => {
        return line.length > 0
      })
  } catch {
    return []
  }
}

/** git's own `CONFLICT (…)` lines, which name the kind of each conflict; it prints them on stdout. */
// A translated git has no such line, and then the paths are named in the same form.
const conflictReason = (error: unknown, paths: string[]): string => {
  const { stdout } = error as { stdout?: string }

  const reported = (stdout ?? '').split('\n').filter((line) => {
    return line.startsWith('CONFLICT (')
  })

  const named = paths.map((file) => {
    return `CONFLICT (unmerged): ${file}`
  })

  return (reported.length > 0 ? reported : named).join('\n')
}

/**
 * Classify a failed `git merge` as `conflict`, `hook-failed` or `error`.
 *
 * Both discriminators are structural, never textual: unmerged paths mean `conflict`, and
 * `MERGE_HEAD` with zero unmerged paths means the merge resolved and was then refused at commit
 * time. git's stderr is carried as `reason` — reported to the operator, never branched on.
 */
// Why not the exit code, and why not a `/hook/i` match on the message:
//
// A failing `commit-msg` / `pre-merge-commit` hook fails the merge without producing unmerged
// paths, so the exit code cannot separate the two — and keeping them apart matters in practice,
// because the scratch worktree starts cold and a hook shelling into `node_modules` can fail here
// where the operator's own merge succeeds. That is a false failure produced *by* the fidelity of
// using real `git merge`; filing it as `conflict` sends the operator hunting for a conflict that
// does not exist.
//
// Measured: when a `commit-msg` hook rejects the merge, git exits 1 and writes the hook's own
// stderr followed by `Not committing merge; use 'git commit' to complete the merge.` — the word
// "hook" appears nowhere in git's own output. Matching on the text therefore only works when the
// hook happens to mention itself, and a hook that says "policy violation" would land in `error`.
// `reason` still carries that stderr because it holds the hook's actual complaint, which is the
// only thing that tells the operator what to fix.
const classifyMergeFailure = async (
  cwd: string,
  error: unknown,
): Promise<{ status: MergeStatus; conflictPaths?: string[]; reason: string }> => {
  const reason = failureText(error)
  const paths = await conflictedPaths(cwd)

  if (paths.length > 0) return { status: 'conflict', conflictPaths: paths, reason: conflictReason(error, paths) }

  // Merged cleanly, then refused at commit time — a hook. The scratch worktree
  // starts cold, so a hook shelling into `node_modules` fails here where the
  // operator's own merge succeeds; naming it precisely is what stops them
  // hunting for a conflict that does not exist.
  if (await hasMergeInProgress(cwd)) return { status: 'hook-failed', reason }

  return { status: 'error', reason }
}

export interface PlanMergeRunArgs {
  /** Main repo root — where refs are resolved. */
  cwd: string
  /** Scratch detached worktree; merges happen here and nowhere else. */
  worktreePath: string
  branches: string[]
  /** `origin/<integration branch>` of the repo's git flow — `origin/dev`, or `origin/main`. */
  integrationRef: string
  /** The commit of `integrationRef` to merge; read from the ref when absent. */
  devSha?: string | null
}

/**
 * Merge `integrationRef` (`origin/dev`, or `origin/main` in the main git flow) into each branch inside the scratch worktree, collecting a
 * sha per success — and pushing nothing.
 *
 * Producing the plan and performing the merge are the SAME operation on purpose.
 * Any design where one engine predicts and another applies can ship a preflight
 * that disagrees with the artifact; here the thing shown to the operator is
 * literally the thing that will be pushed.
 *
 * Per-branch failures are values, never throws: one branch's conflict must not
 * change another branch's result. The `finally` around each iteration is what
 * makes that true — without it a conflicted merge left in place makes the *next*
 * `checkout --detach` fail with `error: you need to resolve your current index
 * first`, and branches k+1…N report an error that branch k caused.
 */
export const planMergeRun = async (args: PlanMergeRunArgs): Promise<MergePlanEntry[]> => {
  const { cwd, worktreePath, branches, integrationRef } = args
  const entries: MergePlanEntry[] = []

  const devSha = args.devSha ?? (await revParseVerify(cwd, integrationRef))

  if (!devSha) {
    return branches.map((branch) => {
      return { branch, status: 'error' as const, reason: `${integrationRef} does not resolve` }
    })
  }

  for (const branch of branches) {
    const startedAt = Date.now()
    const entry = await planOne({ cwd, worktreePath, branch, devSha, integrationRef })

    entries.push({ ...entry, durationMs: Date.now() - startedAt })
  }

  return entries
}

const planOne = async (args: {
  cwd: string
  worktreePath: string
  branch: string
  devSha: string
  integrationRef: string
}): Promise<MergePlanEntry> => {
  const { cwd, worktreePath, branch, devSha, integrationRef } = args
  const remoteRef = `origin/${branch}`
  const baseSha = await revParseVerify(cwd, remoteRef)

  // Must precede is-ancestor: `merge-base --is-ancestor` exits 128 on an unknown
  // ref, which would abort the whole run rather than failing this one branch.
  if (!baseSha) {
    return { branch, status: 'error', reason: `${remoteRef} does not exist on origin` }
  }

  if (await hasAncestorCommit(cwd, devSha, baseSha)) {
    return { branch, status: 'up-to-date', baseSha }
  }

  try {
    await assertPristineWorktree(worktreePath)

    await $({ cwd: worktreePath, quiet: true })`git checkout --detach ${baseSha}`

    // `-m` rather than bare `--no-edit`: a merge on a detached HEAD writes
    // "… into HEAD", which would differ from the operator's own
    // `git switch <B> && git merge origin/dev` — and reproducibility by a command
    // they already know is the reason this engine was chosen.
    const message = mergeMessage(integrationRef, branch)

    // The sha, not the ref: another run's fetch can move `origin/dev` between two branches of this one.
    await $({ cwd: worktreePath, quiet: true })`git merge ${devSha} --no-edit -m ${message}`

    const mergeSha = (await $({ cwd: worktreePath, quiet: true })`git rev-parse HEAD`).stdout.trim()

    // A branch strictly behind dev fast-forwards: no merge commit is created, and
    // HEAD lands exactly on dev. Reported distinctly because the operator sees a
    // different history shape, not because it is handled differently.
    return { branch, status: mergeSha === devSha ? 'fast-forward' : 'merged', baseSha, mergeSha }
  } catch (error) {
    return { branch, baseSha, ...(await classifyMergeFailure(worktreePath, error)) }
  } finally {
    await resetScratchWorktree(worktreePath)
  }
}

export interface PushableRef {
  branch: string
  sha: string
  /** Where `origin/<branch>` must still be for the push to be the one that was planned. */
  baseSha: string
}

/** The branches a plan would actually push, in plan order. */
export const pushableRefs = (entries: MergePlanEntry[]): PushableRef[] => {
  return entries.flatMap(({ branch, mergeSha, baseSha }) => {
    return mergeSha && baseSha ? [{ branch, sha: mergeSha, baseSha }] : []
  })
}

/** Bare `--verify`: the cheap tier, and the one an operator will actually leave on. */
export const DEFAULT_VERIFY_COMMAND = 'pnpm install --frozen-lockfile'

export interface VerifyOutcome {
  /** Refs that passed and may still be pushed, in plan order. */
  kept: PushableRef[]
  /** branch → the verification failure, for the report. */
  failed: Map<string, string>
}

/**
 * Check out each collected merge and run the verification command against it,
 * dropping any branch that fails.
 *
 * **Pre-push, always**, and the command comes from the caller rather than from repo config.
 */
// Pre-push is not an ordering preference: a failed verification must never lead to rolling back a
// PUSHED merge, because rewinding a shared ref is the one thing this command refuses to do.
// Verifying first makes the question moot rather than answered.
//
// Why the default tier is `pnpm install --frozen-lockfile` rather than a test suite: the
// characteristic breakage of a `dev` → release merge in a pnpm monorepo is `pnpm-lock.yaml` —
// both sides touched it, the text merge is clean, and the result is semantically broken. No merge
// engine reports anything, because it is not a conflict. That check is fast and cannot flake on
// timing, which is what makes it a tier an operator leaves switched on.
//
// Caller-supplied, not config-read: this CLI's config file is a strict schema, so a new key could
// not be adopted by consumer repos without a schema change and a published release. Configuring
// at the call site also keeps the plan's rule — never invoke a repo's root `qa` by name — a
// matter of what the operator types.
export const verifyMerges = async (args: {
  worktreePath: string
  refs: PushableRef[]
  command: string
}): Promise<VerifyOutcome> => {
  const { worktreePath, refs, command } = args
  const kept: PushableRef[] = []
  const failed = new Map<string, string>()

  for (const [index, ref] of refs.entries()) {
    const startedAt = Date.now()

    try {
      await assertPristineWorktree(worktreePath)
      await $({ cwd: worktreePath, quiet: true })`git checkout --detach ${ref.sha}`
      // A `qa`-style tier reaches `ik audit`, i.e. the migrating config read; a rewrite it makes in
      // the scratch checkout is discarded by the reset below, so the branch itself is never touched.
      await $({ cwd: worktreePath, quiet: true })`sh -c ${command}`

      kept.push(ref)
    } catch (error) {
      failed.set(ref.branch, verifyFailureReason(error))
    } finally {
      await resetScratchWorktree(worktreePath)
    }

    reportProgress({
      index: index + 1,
      total: refs.length,
      branch: ref.branch,
      outcome: failed.has(ref.branch) ? 'failed' : 'passed',
      durationMs: Date.now() - startedAt,
    })
  }

  return { kept, failed }
}

export interface ReclassifyResult {
  /** Still genuinely needing a push, in plan order. */
  kept: PushableRef[]
  /** Branches someone else merged while we were planning. */
  nowUpToDate: string[]
  /** branch → how `origin/<branch>` left its `baseSha`. */
  moved: Map<string, OriginMove>
}

export interface OriginMove {
  reason: string
  /** Gone from origin, so there is nothing left to merge again. */
  deleted: boolean
}

/** Why a ref may not be pushed any more, or `null` while `origin/<branch>` is still at its `baseSha`. */
// A plain advance would make the push non-fast-forward, and `--atomic` would abort every other branch
// with it. A rewind is the opposite danger: the push WOULD fast-forward, and bring back the commits a
// teammate dropped.
const describeMove = async (cwd: string, ref: PushableRef, remote: string | null): Promise<OriginMove | null> => {
  if (remote === ref.baseSha) return null
  if (!remote) return { reason: `origin/${ref.branch} was deleted since the merge at ${ref.baseSha}`, deleted: true }

  const rewound = await hasAncestorCommit(cwd, remote, ref.baseSha)

  return {
    reason: `origin/${ref.branch} ${rewound ? 'was rewound' : 'moved'} to ${remote} since the merge at ${ref.baseSha}`,
    deleted: false,
  }
}

/**
 * Re-check the plan against origin immediately before pushing, dropping branches
 * that no longer need it or that left the commit they were merged from.
 *
 * Mandatory rather than defensive. Cheap by construction — one fetch plus a few ref reads per
 * branch, no checkout — so it is safe to run twice when a long `--verify` pass sits between the
 * plan and the push.
 *
 * `devRef` is the integration ref (`origin/dev`, or `origin/main`) for a plain run; a resolved hand-off passes the dev sha it recorded,
 * because that — not wherever dev has moved since — is what its merge commit carries.
 */
// Two independent reasons it is mandatory:
//
// 1. Two operators planning against the same `origin/dev` produce the same tree but different
//    shas (the committer timestamp differs), so the second push is rejected on a branch that is
//    in fact correctly merged. Reporting that as a failure on a daily command manufactures
//    recurring false alarms.
// 2. Under `--atomic` it is worse than a false alarm: one teammate's hand-merge would abort the
//    push for *every* branch in the run. `--atomic` without this step is a downgrade, not an
//    upgrade.
export const reclassify = async (cwd: string, refs: PushableRef[], devRef: string): Promise<ReclassifyResult> => {
  await fetchOrigin(cwd)

  return classifyRefs(cwd, refs, devRef)
}

export const fetchOrigin = async (cwd: string): Promise<void> => {
  try {
    await $({ cwd, quiet: true })`git fetch origin --prune`
  } catch (error) {
    throw new OperationError(error, {
      operation: 'ask origin where the release branches are, right before the push',
      remediation: 'nothing was pushed: check network access, then run the same command again',
    })
  }
}

/** {@link reclassify} without the fetch, for a caller whose refs carry different dev commits. */
export const classifyRefs = async (cwd: string, refs: PushableRef[], devRef: string): Promise<ReclassifyResult> => {
  const kept: PushableRef[] = []
  const nowUpToDate: string[] = []
  const moved = new Map<string, OriginMove>()

  for (const ref of refs) {
    // Resolved first: `is-ancestor` on a deleted branch is a fatal, and would end the run for every other one.
    const remote = await revParseVerify(cwd, `origin/${ref.branch}`)

    if (remote && (await hasAncestorCommit(cwd, devRef, remote))) {
      nowUpToDate.push(ref.branch)
      continue
    }

    const move = await describeMove(cwd, ref, remote)

    if (move) {
      moved.set(ref.branch, move)
    } else {
      kept.push(ref)
    }
  }

  return { kept, nowUpToDate, moved }
}
