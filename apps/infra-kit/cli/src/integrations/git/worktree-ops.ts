import { $ } from 'zx'

/**
 * The porcelain status lines of the worktree at `worktreePath`; empty means clean. Git's own error text
 * reaches the terminal unless `quiet` is set.
 */
export const readWorktreeStatus = async (worktreePath: string, { quiet = false } = {}): Promise<string[]> => {
  const shell = quiet ? $({ quiet: true }) : $
  const result = await shell`git -C ${worktreePath} status --porcelain`

  return result.stdout.split('\n').filter((line) => {
    return line.trim().length > 0
  })
}

/** Checks an existing local branch out at `worktreePath`. */
export const addWorktree = async (worktreePath: string, branch: string): Promise<void> => {
  await $`git worktree add ${worktreePath} ${branch}`
}

/** Creates a local branch that tracks origin's copy, and checks it out at `worktreePath`. */
export const addTrackingWorktree = async (worktreePath: string, branch: string): Promise<void> => {
  await $`git worktree add --track -b ${branch} ${worktreePath} origin/${branch}`
}

/** Creates the folder the worktrees go into. */
export const createWorktreesRoot = async (directory: string): Promise<void> => {
  await $`mkdir -p ${directory}`
}

/** Unregisters and deletes a worktree. Git refuses when it holds uncommitted work. */
export const removeWorktree = async (worktreePath: string): Promise<void> => {
  await $`git worktree remove ${worktreePath}`
}

/** Drops the records of worktrees whose directory is gone. */
export const pruneWorktrees = async (): Promise<void> => {
  await $`git worktree prune`
}
