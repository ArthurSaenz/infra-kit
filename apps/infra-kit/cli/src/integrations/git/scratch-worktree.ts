import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { $ } from 'zx'

import { WORKTREES_DIR_SUFFIX, WORKTREE_SUBDIRS } from 'src/lib/constants'
import { OperationError } from 'src/lib/errors/operation-error'

/**
 * A disposable detached worktree that `gh-merge-dev` merges inside of.
 *
 * The whole point is that no checkout anyone else owns is touched: the release
 * branches this command merges into are, on this team, almost always checked out
 * in linked worktrees already, so `git switch` — the old engine — fails on the
 * ordinary case rather than the exceptional one.
 */
export interface ScratchWorktree {
  /** Absolute path of the scratch checkout. */
  path: string
  /** Remove the worktree registration and its directory. Never throws. */
  remove: () => Promise<void>
}

/**
 * Where the scratch worktree lives: `<projectRoot>-worktrees/merge-dev/.scratch-<pid>`.
 *
 * Three properties are load-bearing: the path is outside every working tree, it is unique per run,
 * and no segment of it is `.git`.
 */
// 1. Outside every working tree. An untracked directory inside the main checkout would make
//    `hasCleanWorkingTree` false, and therefore `assertManagementContext` throw, for every OTHER
//    release and worktree command in this CLI — so a crashed `gh-merge-dev` would break
//    `worktrees add` and `release create` with a message naming neither of them.
// 2. Unique per run. A colliding path is a hard `fatal: … already exists`, and the per-terminal
//    `INFRA_KIT_SESSION` did collide: an agent starts two runs from one terminal. The pid also says
//    whether the run is still alive, which is how a killed run's checkout is found.
// 3. Not under `.git/`, where this used to live. `--verify` runs the repo's own suite here, and
//    Vite's default `server.fs.deny` includes `**/.git/**`: every browser-mode Vitest file failed
//    with `Access denied`, so every clean merge was reported `verify-failed`.
//
// `<projectRoot>-worktrees/` is safe for the same reason as `resolutionWorktreePath`: the worktree
// is DETACHED, so `getCurrentWorktrees` never hands it to `worktrees sync` or `remove --all`.
// The project root is derived from the common dir so a run from a linked worktree still lands
// beside the main checkout.
export const scratchWorktreePath = async (cwd?: string): Promise<string> => {
  const root = cwd ?? process.cwd()
  const commonDir = (await $({ cwd: root, quiet: true })`git rev-parse --git-common-dir`).stdout.trim()
  const projectRoot = path.dirname(path.resolve(root, commonDir))

  return path.join(`${projectRoot}${WORKTREES_DIR_SUFFIX}`, WORKTREE_SUBDIRS.mergeDev, `.scratch-${process.pid}`)
}

const processExists = (pid: number): boolean => {
  try {
    process.kill(pid, 0)

    return true
  } catch (error) {
    // EPERM is a live process of another user; only ESRCH means the pid is free.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/** Remove the scratch checkouts of runs that were killed. Never throws. */
// Our own pid counts as dead: this run has not created its checkout yet, so one under that name was
// left by an earlier process with the same pid. Any other name is not ours to judge.
const removeDeadScratches = async (cwd: string, scratchPath: string): Promise<void> => {
  const dir = path.dirname(scratchPath)

  const names = await fs.readdir(dir).catch(() => {
    return [] as string[]
  })

  for (const name of names) {
    const pid = Number(/^\.scratch-(\d{1,7})$/.exec(name)?.[1])

    if (!pid || (pid !== process.pid && processExists(pid))) continue

    const leftover = path.join(dir, name)

    await $({ cwd, quiet: true })`git worktree remove --force ${leftover}`.catch(() => {
      return undefined
    })
  }
}

/** `release/v1.2.3` → `release-v1-2-3`: one flat directory name per branch. */
export const branchSlug = (branch: string): string => {
  return branch.replace(/[^\w-]+/g, '-')
}

/**
 * Where `release merge-dev --keep-conflicts` leaves a branch mid-merge for someone to resolve:
 * `<projectRoot>-worktrees/merge-dev/<branch-slug>`.
 */
// This reverses the "avoid `<projectRoot>-worktrees/`" choice above, because the resolver must edit
// files here and `.git/**` is a protected path for agent edits. Both reasons for the original choice
// still hold: the path is outside every working tree, and the worktree is DETACHED, so
// `getCurrentWorktrees` (which keeps only entries with a branch) never hands it to `worktrees sync`
// or `worktrees remove --all`.
export const resolutionWorktreePath = (projectRoot: string, branch: string): string => {
  return path.join(`${projectRoot}${WORKTREES_DIR_SUFFIX}`, WORKTREE_SUBDIRS.mergeDev, branchSlug(branch))
}

/** Whether a merge is in progress in `cwd`. Never throws. */
export const hasMergeInProgress = async (cwd: string): Promise<boolean> => {
  try {
    await $({ cwd, quiet: true })`git rev-parse -q --verify MERGE_HEAD`

    return true
  } catch {
    return false
  }
}

/**
 * Whether a rebase, bisect or merge is in progress in `cwd`. Never throws.
 *
 * Each marker is resolved with `--git-path` because inside a linked worktree they live under
 * `.git/worktrees/<name>/`, not `<cwd>/.git/`, so a plain existence check would always say no.
 */
export const hasOperationInProgress = async (cwd: string): Promise<boolean> => {
  for (const marker of ['rebase-merge', 'rebase-apply', 'BISECT_LOG', 'MERGE_HEAD']) {
    try {
      const resolved = (await $({ cwd, quiet: true })`git rev-parse --git-path ${marker}`).stdout.trim()

      await fs.access(path.resolve(cwd, resolved))

      return true
    } catch {
      // Marker absent (or unresolvable): try the next one.
    }
  }

  return false
}

/**
 * Refuse to reuse a scratch worktree that is not pristine.
 *
 * This converts a cleanup miss into a fail-fast instead of a cascade. The
 * failure it guards against is measurable: after a conflicting merge is left
 * unaborted, the next `git checkout --detach` fails with `error: you need to
 * resolve your current index first`, so branch k's conflict would be reported as
 * an error on branches k+1…N — the same class of silently-wrong per-branch
 * result the new engine exists to eliminate.
 */
export const assertPristineWorktree = async (cwd: string): Promise<void> => {
  if (await hasMergeInProgress(cwd)) {
    throw new OperationError(undefined, {
      operation: 'reuse the scratch worktree',
      stderrExcerpt: 'a merge is still in progress in the scratch worktree',
      remediation: 'this is an infra-kit bug — the previous branch iteration did not clean up',
    })
  }

  const status = (await $({ cwd, quiet: true })`git status --porcelain`).stdout.trim()

  if (status.length > 0) {
    throw new OperationError(undefined, {
      operation: 'reuse the scratch worktree',
      stderrExcerpt: `scratch worktree is dirty: ${status.split('\n')[0]}`,
      remediation: 'this is an infra-kit bug — the previous branch iteration did not clean up',
    })
  }
}

/**
 * Return the scratch worktree to a pristine state between branch iterations.
 * Never throws: it runs in a `finally`, and a cleanup that can throw would
 * re-create the very defect (a rejection escaping a catch/finally and killing
 * the run) that this rewrite removes.
 *
 * Ignored files go too, except `node_modules`: an install by `--verify` on one
 * branch is reused by the next instead of being reinstalled from cold, which is a
 * deliberate trade — `pnpm install` reconciles it against the next lockfile.
 */
// Every other ignored path is build output (`dist/`, `*.tsbuildinfo`, `.turbo/`), and a leftover
// one is read as current: a dependency's stale `dist` from one release branch failed the next
// branch's `ts-check` with types only the first branch has, while the same tree verified fresh
// passed. Turbo's cache is no reason to keep them — in a linked worktree it shares the main
// checkout's `.turbo/cache`, keyed by input hash, so a restore is correct for the branch at hand.
export const resetScratchWorktree = async (cwd: string): Promise<void> => {
  const run = async (fn: () => Promise<unknown>): Promise<void> => {
    try {
      await fn()
    } catch {
      // Best-effort by contract; `assertPristineWorktree` is the real gate.
    }
  }

  if (await hasMergeInProgress(cwd)) {
    // Guarded: an unconditional `git merge --abort` exits 128 when there is no
    // merge to abort, and this runs on paths where there often is not.
    await run(() => {
      return $({ cwd, quiet: true })`git merge --abort`
    })
  }

  await run(() => {
    return $({ cwd, quiet: true })`git reset --hard`
  })

  // `reset --hard` leaves untracked files behind, which would fail the pristine
  // assertion on the next iteration. `-e` still applies under `-x`, and an unanchored pattern
  // keeps every workspace package's `node_modules`, not only the root one.
  await run(() => {
    return $({ cwd, quiet: true })`git clean -fdx -e node_modules`
  })
}

/**
 * Create the scratch worktree, hand it to `fn`, and always remove it.
 *
 * Anchored on the integration ref (`origin/dev`, or `origin/main` in the main git
 * flow) rather than on the first candidate branch: a branch deleted on origin
 * between the PR listing and the fetch would make the initial `add` fail, and a
 * preflight throw there would kill the run for every *other* branch too. The
 * anchor is verified by the caller immediately beforehand.
 *
 * A stale registration left by a hard kill (`fatal: … is a missing but already
 * registered worktree`) is recovered once via `git worktree prune`, because
 * otherwise the command would be broken on that machine every subsequent run.
 */
export const withScratchWorktree = async <T>(
  args: { cwd: string; anchor: string },
  fn: (worktree: ScratchWorktree) => Promise<T>,
): Promise<T> => {
  const { cwd, anchor } = args
  const worktreePath = await scratchWorktreePath(cwd)

  await removeDeadScratches(cwd, worktreePath)

  const add = async (): Promise<void> => {
    await $({ cwd, quiet: true })`git worktree add --detach ${worktreePath} ${anchor}`
  }

  try {
    await add()
  } catch (firstError) {
    try {
      await $({ cwd, quiet: true })`git worktree prune`
      await add()
    } catch {
      throw new OperationError(firstError, {
        operation: 'create the scratch worktree for the merge',
        remediation: `check the cause above and that ${path.dirname(worktreePath)} is writable, then retry`,
      })
    }
  }

  const worktree: ScratchWorktree = {
    path: worktreePath,
    remove: async (): Promise<void> => {
      try {
        await $({ cwd, quiet: true })`git worktree remove --force ${worktreePath}`
      } catch {
        // A leftover registration is recoverable (`prune`-and-retry on the next
        // run); throwing here would mask whatever the run was actually reporting.
      }
    },
  }

  try {
    return await fn(worktree)
  } finally {
    await worktree.remove()
  }
}
