import fs from 'node:fs'
import path from 'node:path'

import { getMainRepoRoot } from 'src/integrations/git'
import { WORKTREES_DIR_SUFFIX, WORKTREE_SUBDIRS } from 'src/lib/constants'

import type { InitEntry } from '../init-report'

/**
 * Idempotently lay out `<mainRepoRoot>-worktrees/{release,feature,merge-dev}` so `worktrees add`,
 * `gh merge-dev`'s scratch checkout, and a fresh clone's first `worktrees sync` all find the
 * scaffold already there instead of racing their own `mkdir -p` against it.
 *
 * Keyed on the MAIN repo root, not `gitRoot` itself: `gitRoot` is `resolveGitRootForWrites`'s
 * worktree-local toplevel (see the comment on `resolveGitRoot` in `lib/git-root`), but the
 * `<repo>-worktrees` scaffold is shared by every worktree of a repo, so a run from inside a linked
 * worktree must still converge on the one directory beside the main checkout.
 *
 * `null` is silent, not skipped: `resolveGitRootForWrites` already printed the four-step skip that
 * covers this gate, so a second line here would only repeat it.
 *
 * @example
 * await syncWorktreeScaffold('/Users/me/projects/api')
 * // creates /Users/me/projects/api-worktrees/{release,feature,merge-dev}
 */
export const syncWorktreeScaffold = async (gitRoot: string | null): Promise<InitEntry[]> => {
  if (gitRoot === null) return []

  const mainRepoRoot = await getMainRepoRoot(gitRoot)
  const worktreeDir = `${mainRepoRoot}${WORKTREES_DIR_SUFFIX}`

  const created = Object.values(WORKTREE_SUBDIRS).filter((subdir) => {
    return !fs.existsSync(path.join(worktreeDir, subdir))
  })

  for (const subdir of Object.values(WORKTREE_SUBDIRS)) {
    fs.mkdirSync(path.join(worktreeDir, subdir), { recursive: true })
  }

  if (created.length === 0) {
    return [
      {
        step: 'worktrees',
        outcome: 'unchanged',
        message: `Worktree directories already present at ${worktreeDir}`,
        level: 'info',
      },
    ]
  }

  return [
    {
      step: 'worktrees',
      outcome: 'written',
      message: `Created worktree directories at ${worktreeDir} (${created.join(', ')})`,
      level: 'info',
    },
  ]
}
