import { $ } from 'zx'

import type { PRStatus } from './pr-status'

/**
 * The dev → main PR that promotes a release, and the merges of a delivery.
 *
 * The calls take zx's global quiet flag instead of their own: a delivery hides their output after the
 * confirm (`withQuietShell`), and the same lookup before the confirm relays gh's errors.
 */

const RC_FIELDS = 'number,state,title,baseRefName,headRefName'

/**
 * The merged dev → main PR with exactly this title, or `null`. Matched by title, because a merged PR of an
 * older release must not pass for this one.
 */
export const findMergedRcPR = async (title: string): Promise<PRStatus | null> => {
  const result = await $`gh pr list --head dev --base main --state merged --json ${RC_FIELDS} --limit 20`

  const match = (JSON.parse(result.stdout) as PRStatus[]).find((pr) => {
    return pr.title === title
  })

  return match ?? null
}

/** The open dev → main PR, whatever its title: GitHub allows one open PR per head and base. */
export const findOpenRcPR = async (): Promise<PRStatus | null> => {
  const result = await $`gh pr list --head dev --base main --state open --json ${RC_FIELDS} --limit 5`

  return (JSON.parse(result.stdout) as PRStatus[])[0] ?? null
}

export const createRcPR = async (title: string): Promise<void> => {
  await $`gh pr create --base main --head dev --title ${title} --body ""`
}

export const retitlePR = async (number: number, title: string): Promise<void> => {
  await $`gh pr edit ${number} --title ${title}`
}

interface SquashMergeOptions {
  deleteBranch: boolean
}

/** Squash-merges past the branch protection, with the admin rights of the gh account. */
export const squashMergePR = async (number: number, { deleteBranch }: SquashMergeOptions): Promise<void> => {
  if (deleteBranch) await $`gh pr merge ${number} --squash --admin --delete-branch`
  else await $`gh pr merge ${number} --squash --admin`
}
