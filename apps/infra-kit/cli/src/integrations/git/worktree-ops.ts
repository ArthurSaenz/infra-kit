import { $ } from 'zx'

/** The porcelain status lines of the worktree at `worktreePath`; empty means clean. */
export const readWorktreeStatus = async (worktreePath: string): Promise<string[]> => {
  const result = await $`git -C ${worktreePath} status --porcelain`

  return result.stdout.split('\n').filter((line) => {
    return line.trim().length > 0
  })
}

/** Unregisters and deletes a worktree. Git refuses when it holds uncommitted work. */
export const removeWorktree = async (worktreePath: string): Promise<void> => {
  await $`git worktree remove ${worktreePath}`
}

/** Drops the records of worktrees whose directory is gone. */
export const pruneWorktrees = async (): Promise<void> => {
  await $`git worktree prune`
}
