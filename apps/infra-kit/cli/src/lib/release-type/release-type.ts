import { OperationError } from 'src/lib/errors/operation-error'
import { PRODUCTION_BRANCH } from 'src/lib/git-flow'
import type { GitFlow } from 'src/lib/git-flow'

export type ReleaseType = 'regular' | 'hotfix'

/**
 * The one home of the base↔type mapping, per git flow: `getBaseBranch` reads it forward,
 * `releaseTypeFromBase` reads it backward, so the two directions cannot drift apart. The `main`
 * flow has no hotfix: with every release based on `main`, a hotfix could not be told apart from a
 * regular release by the branch it merges into, and the base is what classifies a release PR.
 */
const BASE_BRANCH_BY_TYPE: Record<GitFlow, Partial<Record<ReleaseType, string>>> = {
  dev: { regular: 'dev', hotfix: PRODUCTION_BRANCH },
  main: { regular: PRODUCTION_BRANCH },
}

/**
 * The release types the flow supports, in picker order.
 *
 * @example
 * releaseTypesOf('main') // => ['regular']
 */
export const releaseTypesOf = (flow: GitFlow): ReleaseType[] => {
  return Object.keys(BASE_BRANCH_BY_TYPE[flow]) as ReleaseType[]
}

/**
 * Get the base branch for a release type: in the `dev` flow regular releases branch from/to dev and
 * hotfixes from/to main; in the `main` flow every release is regular and based on main.
 *
 * @throws When the flow has no such type — a hotfix in the `main` flow.
 */
export const getBaseBranch = (type: ReleaseType, flow: GitFlow): string => {
  const base = BASE_BRANCH_BY_TYPE[flow][type]

  if (base === undefined) {
    throw new OperationError(undefined, {
      operation: `use a ${type} release`,
      remediation: `this repo sets "gitFlow": "${flow}" in infra-kit.json, which has only ${releaseTypesOf(flow).join(' and ')} releases — create it as a regular release`,
    })
  }

  return base
}

/**
 * Classify a PR by the branch it will actually merge into — the fact, where the title is only a
 * label (`detectReleaseType`). `null` for a base outside the flow's release set: discovery is
 * base-constrained so it treats that as impossible, while a caller that fetched by head has no
 * such constraint and must refuse rather than guess.
 */
export const releaseTypeFromBase = (base: string, flow: GitFlow): ReleaseType | null => {
  const entry = Object.entries(BASE_BRANCH_BY_TYPE[flow]).find(([, branch]) => {
    return branch === base
  })

  return entry ? (entry[0] as ReleaseType) : null
}

/**
 * Detect release type from PR title.
 * PRs titled "Hotfix v..." are hotfix, everything else is regular.
 */
export const detectReleaseType = (title: string): ReleaseType => {
  return title.toLowerCase().startsWith('hotfix') ? 'hotfix' : 'regular'
}
