import process from 'node:process'
import { $ } from 'zx'

import { fetchOriginBranches, mergeTree } from 'src/integrations/git'
import type { MergeTreeResult } from 'src/integrations/git'
import { OperationError } from 'src/lib/errors/operation-error'

/**
 * Stand-in for the commit a `gh pr merge --squash` will create on `onto`: the merged tree with
 * `onto` as its only parent, so a later rehearsal sees the same merge base the real squash will.
 * The commit is never referenced, so `git gc` collects it.
 */
const squashCommit = async (tree: string, onto: string): Promise<string> => {
  const result = await $({ quiet: true })`git commit-tree ${tree} -p ${onto} -m ${'infra-kit deliver preflight'}`

  return result.stdout.trim()
}

const refuseOnConflict = (step: string, merge: MergeTreeResult): void => {
  if (merge.conflicts.length === 0) return

  throw new OperationError(undefined, {
    operation: `deliver: ${step} would conflict`,
    remediation: `resolve the conflicts in ${merge.conflicts.join(', ')}, push, then re-run`,
  })
}

interface DeliveryMergePlan {
  releaseBranch: string
  /** The release lands on `dev` and reaches `main` through the RC PR; otherwise it merges into `main`. */
  viaIntegration: boolean
  /** The repo has a `dev` that delivery syncs `main` back into — false in the `main` git flow. */
  syncsDev: boolean
  /** A prior run already squash-merged the release PR (and deleted the branch). */
  releaseMerged: boolean
  /** A prior run already merged the dev → main RC PR. Ignored unless `viaIntegration`. */
  rcMerged: boolean
}

/**
 * Rehearse every merge `release deliver` will make, against freshly fetched `origin` refs, and
 * refuse before the confirm prompt when any of them would conflict. Without it a conflict surfaced
 * mid-run — worst case in the main → dev sync, after the release had already merged into `main`.
 */
export const assertDeliveryMergesClean = async (plan: DeliveryMergePlan): Promise<void> => {
  const { releaseBranch, viaIntegration, syncsDev, releaseMerged, rcMerged } = plan
  const release = `origin/${releaseBranch}`
  const cwd = process.cwd()

  await fetchOriginBranches(cwd, ['main', ...(syncsDev ? ['dev'] : []), ...(releaseMerged ? [] : [releaseBranch])])

  if (!viaIntegration) {
    let main = 'origin/main'

    if (!releaseMerged) {
      const merge = await mergeTree(cwd, 'origin/main', release)

      refuseOnConflict(`merging ${releaseBranch} into main`, merge)
      main = await squashCommit(merge.tree, 'origin/main')
    }

    if (syncsDev) {
      refuseOnConflict('syncing main back into dev', await mergeTree(cwd, 'origin/dev', main))
    }

    return
  }

  let dev = 'origin/dev'

  if (!releaseMerged) {
    const merge = await mergeTree(cwd, 'origin/dev', release)

    refuseOnConflict(`merging ${releaseBranch} into dev`, merge)
    dev = await squashCommit(merge.tree, 'origin/dev')
  }

  // A clean dev → main squash also makes the main → dev sync clean (same base, and main's side
  // only adds dev's own changes), so the sync needs its own rehearsal only once the RC merged.
  if (rcMerged) {
    refuseOnConflict('syncing main back into dev', await mergeTree(cwd, dev, 'origin/main'))
  } else {
    refuseOnConflict('merging dev into main (RC PR)', await mergeTree(cwd, 'origin/main', dev))
  }
}
