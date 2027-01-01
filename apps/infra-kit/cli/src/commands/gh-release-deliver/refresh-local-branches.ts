import { $ } from 'zx'

import { fetchOriginBranches, hasAncestorCommit, revParseVerify } from 'src/integrations/git'
import { formatZxError } from 'src/lib/errors/format-zx-error'
import { logger } from 'src/lib/logger'

export interface LocalRefreshOutcome {
  branch: string
  result: 'updated' | 'current' | 'missing' | 'skipped'
  reason?: string
}

const skipped = (branch: string, reason: string, warning: string, error?: unknown): LocalRefreshOutcome => {
  if (error === undefined) logger.warn(warning)
  else logger.warn({ err: formatZxError(error) }, warning)

  return { branch, result: 'skipped', reason }
}

/** `null` on a detached HEAD, so no branch name can match it. */
const checkedOutBranch = async (cwd: string): Promise<string | null> => {
  const result = await $({ cwd, quiet: true, nothrow: true })`git symbolic-ref --quiet --short HEAD`

  return result.exitCode === 0 ? result.stdout.trim() : null
}

/** A merge, not a ref update: the branch is checked out here, so its working tree must move with it. */
const fastForwardCheckedOut = async (cwd: string, branch: string): Promise<LocalRefreshOutcome> => {
  const upstream = `origin/${branch}`
  const result = await $({ cwd, quiet: true, nothrow: true })`git merge --ff-only -q ${upstream}`

  if (result.exitCode === 0) return { branch, result: 'updated' }

  return skipped(
    branch,
    'fast-forward of the checked-out branch failed',
    `Local '${branch}' was not updated: git could not fast-forward it here (local changes in the way?). Run 'git pull --ff-only' on '${branch}' when ready.`,
    result,
  )
}

/** Git itself refuses a non-fast-forward and a branch checked out in another worktree. */
const fastForwardElsewhere = async (cwd: string, branch: string): Promise<LocalRefreshOutcome> => {
  const refspec = `${branch}:${branch}`
  const result = await $({ cwd, quiet: true, nothrow: true })`git fetch -q origin ${refspec}`

  if (result.exitCode === 0) return { branch, result: 'updated' }

  const worktree = /checked out at '([^']+)'/.exec(result.stderr)?.[1]

  if (worktree) {
    return skipped(
      branch,
      `checked out in another worktree (${worktree})`,
      `Local '${branch}' was not updated: it is checked out in another worktree (${worktree}). Run 'git pull --ff-only' there when ready.`,
    )
  }

  return skipped(
    branch,
    'git refused to fast-forward it',
    `Local '${branch}' was not updated: git refused to fast-forward it. Run 'git pull --ff-only' on '${branch}' when ready.`,
    result,
  )
}

const refreshBranch = async (cwd: string, branch: string): Promise<LocalRefreshOutcome> => {
  const localSha = await revParseVerify(cwd, `refs/heads/${branch}`)

  if (localSha === null) return { branch, result: 'missing' }

  await fetchOriginBranches(cwd, [branch])

  const originSha = await revParseVerify(cwd, `origin/${branch}`)

  if (originSha === null) {
    return skipped(
      branch,
      `origin/${branch} not found`,
      `Local '${branch}' was not updated: origin/${branch} not found.`,
    )
  }

  if (localSha === originSha) return { branch, result: 'current' }

  if (!(await hasAncestorCommit(cwd, localSha, originSha))) {
    return skipped(
      branch,
      `has commits that are not on origin/${branch}`,
      `Local '${branch}' was not updated: it has commits that are not on origin/${branch}. Update it yourself when ready.`,
    )
  }

  return (await checkedOutBranch(cwd)) === branch
    ? fastForwardCheckedOut(cwd, branch)
    : fastForwardElsewhere(cwd, branch)
}

const refreshOne = async (cwd: string, branch: string): Promise<LocalRefreshOutcome> => {
  try {
    const outcome = await refreshBranch(cwd, branch)

    if (outcome.result === 'updated') logger.info(`✓ Local '${branch}' updated to origin/${branch}`)

    return outcome
  } catch (error) {
    // The release is already on production: a stale local branch is cosmetic and must never fail the delivery.
    return skipped(
      branch,
      'unexpected error',
      `Local '${branch}' was not updated: an unexpected error occurred.`,
      error,
    )
  }
}

/**
 * After a successful delivery, fast-forward the operator's local branches to origin when that is
 * safe, and leave them as is otherwise. Never pushes, resets or switches branches.
 */
export const refreshLocalBranches = async (cwd: string, branches: string[]): Promise<LocalRefreshOutcome[]> => {
  const outcomes: LocalRefreshOutcome[] = []

  // Sequential: each step fetches into the same repository.
  for (const branch of branches) {
    outcomes.push(await refreshOne(cwd, branch))
  }

  return outcomes
}
