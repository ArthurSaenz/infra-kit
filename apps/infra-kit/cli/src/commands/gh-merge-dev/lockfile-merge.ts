import fs from 'node:fs/promises'
import path from 'node:path'

import { readFileAtCommit, stageFile } from 'src/integrations/git'
import { completeLockfile } from 'src/integrations/pnpm'

import { failureText } from './failure-text'

export const LOCKFILE = 'pnpm-lock.yaml'

const CONFLICT_MARKER = /^(?:<{7}|={7}|>{7})(?:\s|$)/m

export type LockfileMergeResult = { ok: true } | { ok: false; reason: string }

/**
 * Rebuild a conflicted `pnpm-lock.yaml` deterministically: start from dev's valid lockfile at
 * `devSha`, let pnpm add whatever the merged manifests need on top of it, and stage the result.
 * Whatever the index or the working tree held for the lockfile before is discarded.
 *
 * Must run only after every other conflicted path — `package.json`s included — is resolved and
 * staged, because pnpm resolves against the manifests in the working tree.
 */
// Never run pnpm on the marked lockfile: pnpm 12 prints `WARN Ignoring broken lockfile` and
// re-resolves every dependency from scratch, silently upgrading every ranged pin (measured in the
// S0 spike, .omc/plans/merge-dev-skill.md §2.0). Read from the dev commit, not from index stage 3:
// once anything stages the lockfile, stage 3 is gone.
export const mergeLockfile = async (worktreePath: string, devSha: string): Promise<LockfileMergeResult> => {
  const lockfilePath = path.join(worktreePath, LOCKFILE)

  try {
    await fs.writeFile(lockfilePath, await readFileAtCommit(worktreePath, devSha, LOCKFILE))
  } catch (error) {
    return { ok: false, reason: `dev has no ${LOCKFILE} to start from: ${failureText(error)}` }
  }

  try {
    await completeLockfile(worktreePath)
  } catch (error) {
    return { ok: false, reason: `pnpm could not merge ${LOCKFILE}: ${failureText(error)}` }
  }

  if (CONFLICT_MARKER.test(await fs.readFile(lockfilePath, 'utf8'))) {
    return { ok: false, reason: `${LOCKFILE} still carries conflict markers after pnpm ran` }
  }

  await stageFile(worktreePath, LOCKFILE)

  return { ok: true }
}
