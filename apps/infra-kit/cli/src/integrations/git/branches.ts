import { $ } from 'zx'

/** Creates `branch` at `origin/<base>` without switching to it or tracking the base. */
export const createBranchFromOrigin = async (branch: string, base: string): Promise<void> => {
  await $({ quiet: true })`git branch --no-track ${branch} origin/${base}`
}

/** Creates `branch` at HEAD and switches to it. */
export const checkoutNewBranch = async (branch: string): Promise<void> => {
  await $({ quiet: true })`git checkout -b ${branch}`
}

interface SwitchBranchOptions {
  /** Required: one command relays git's own words to the terminal, the others do not. */
  quiet: boolean
}

export const switchBranch = async (branch: string, { quiet }: SwitchBranchOptions): Promise<void> => {
  await $({ quiet })`git switch ${branch}`
}

/** Git's reason when the switch was refused, or `null` when it went through. Never rejects. */
export const trySwitchBranch = async (branch: string): Promise<string | null> => {
  const switched = await $({ quiet: true, nothrow: true })`git switch ${branch}`

  return switched.exitCode === 0 ? null : switched.stderr.trim()
}

/** Whether the local branch was deleted. Git refuses to delete the current one. */
export const tryDeleteLocalBranch = async (branch: string): Promise<boolean> => {
  const deleted = await $({ quiet: true, nothrow: true })`git branch -D ${branch}`

  return deleted.exitCode === 0
}

/** Updates the current branch from origin, and refuses anything but a fast-forward. */
export const pullFastForward = async (branch: string): Promise<void> => {
  await $({ quiet: true })`git pull --ff-only origin ${branch}`
}

/** How far the local branch and its origin copy are apart, or `null` when git cannot tell. */
export const countDivergence = async (branch: string): Promise<{ ahead: string; behind: string } | null> => {
  const counts = await $({
    quiet: true,
    nothrow: true,
  })`git rev-list --left-right --count origin/${branch}...${branch}`

  if (counts.exitCode !== 0) return null

  const [behind = '?', ahead = '?'] = counts.stdout.trim().split(/\s+/)

  return { ahead, behind }
}

/** Publishes the branch and makes origin's copy its upstream. */
export const pushWithUpstream = async (branch: string): Promise<void> => {
  await $({ quiet: true })`git push -u origin ${branch}`
}

/** The same push, answering why it failed instead of rejecting; `null` when it went through. */
export const tryPushWithUpstream = async (branch: string): Promise<string | null> => {
  const pushed = await $({ nothrow: true, quiet: true })`git push -u origin ${branch}`

  if (pushed.exitCode === 0) return null

  return pushed.stderr.trim() || `git push exited ${pushed.exitCode}`
}

/** The full ref `branch` tracks. Rejects when it has no upstream, or one that no longer exists. */
export const readUpstreamRef = async (cwd: string, branch: string): Promise<string> => {
  const upstream = `${branch}@{upstream}`
  const result = await $({ cwd, quiet: true })`git rev-parse --symbolic-full-name ${upstream}`

  return result.stdout.trim()
}

/** How many commits each side has that the other lacks. Rejects when either ref is missing. */
export const readDivergence = async (cwd: string, branch: string): Promise<{ ahead: number; behind: number }> => {
  const range = `origin/${branch}...${branch}`
  const result = await $({ cwd, quiet: true })`git rev-list --left-right --count ${range}`
  // The left side is origin's, so git prints behind first.
  const [behind, ahead] = result.stdout.trim().split(/\s+/).map(Number)

  return { ahead: ahead ?? 0, behind: behind ?? 0 }
}

/** The checked-out branch of `cwd`, or `null` on a detached HEAD. */
export const readCheckedOutBranch = async (cwd: string): Promise<string | null> => {
  const result = await $({ cwd, quiet: true, nothrow: true })`git symbolic-ref --quiet --short HEAD`

  return result.exitCode === 0 ? result.stdout.trim() : null
}

/** What git answered when it refused; `error` is for a log. */
export interface FastForwardRefusal {
  stderr: string
  error: unknown
}

/** Moves the checked-out branch and its working tree to origin's copy; `null` when it went through. */
export const fastForwardCheckedOut = async (cwd: string, branch: string): Promise<FastForwardRefusal | null> => {
  const upstream = `origin/${branch}`
  const result = await $({ cwd, quiet: true, nothrow: true })`git merge --ff-only -q ${upstream}`

  return result.exitCode === 0 ? null : { stderr: result.stderr, error: result }
}

/** Moves a branch that is not checked out here; git refuses one that another worktree holds. */
export const fastForwardElsewhere = async (cwd: string, branch: string): Promise<FastForwardRefusal | null> => {
  const refspec = `${branch}:${branch}`
  const result = await $({ cwd, quiet: true, nothrow: true })`git fetch -q origin ${refspec}`

  return result.exitCode === 0 ? null : { stderr: result.stderr, error: result }
}
