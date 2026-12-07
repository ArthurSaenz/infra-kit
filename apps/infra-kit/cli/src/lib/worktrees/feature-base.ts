import { $ } from 'zx'

import { OperationError } from 'src/lib/errors/operation-error'
import { PRODUCTION_BRANCH, resolveGitFlow } from 'src/lib/git-flow'
import { formatBranchName, parseReleaseRef } from 'src/lib/release-id'

import { FEATURE_PREFIX } from './feature-branch'
import { fetchRemoteBranch } from './feature-branch-refs'

export const DEFAULT_FEATURE_BASE = 'dev'

/** Accepted as a base even when `origin/HEAD` records no default branch. */
const MAIN_BRANCH = 'main'

/** The branch `origin/HEAD` points at, or null when the clone records none. */
const readDefaultBranch = async (): Promise<string | null> => {
  const head = await $({ nothrow: true, quiet: true })`git symbolic-ref --quiet --short refs/remotes/origin/HEAD`
  const branch = head.exitCode === 0 ? head.stdout.trim().replace(/^origin\//, '') : ''

  return branch === '' ? null : branch
}

/** `git ls-remote --exit-code` exits 2 when the ref is missing; anything else non-zero is a failed probe. */
const LS_REMOTE_NO_MATCH = 2

/**
 * The base when none is passed: `main` in a repo with `"gitFlow": "main"`; otherwise `dev`, or the
 * repo's default branch in a repo without one (infra-kit itself has only `main`). Falls back to `dev`
 * when neither resolves, so the base check names it.
 *
 * @throws When origin cannot be asked (network, auth): cutting from the default branch then would be a
 *   silent guess in a repo that may well have `dev`.
 */
export const defaultFeatureBase = async (): Promise<string> => {
  // Config before the probe: a main-flow repo may still carry a stale `origin/dev`.
  if ((await resolveGitFlow()) === 'main') return PRODUCTION_BRANCH

  // A full ref: a bare `dev` pattern also matches any `*/dev` branch. ls-remote, not fetch, because
  // planNewFeatureBranch fetches whichever base this picks.
  const probe = await $({
    nothrow: true,
    quiet: true,
  })`git ls-remote --exit-code origin refs/heads/${DEFAULT_FEATURE_BASE}`

  if (probe.exitCode === 0) return DEFAULT_FEATURE_BASE

  if (probe.exitCode !== LS_REMOTE_NO_MATCH) {
    throw new OperationError(undefined, {
      operation: 'create feature branch',
      remediation: 'check the network and your access to origin, or pass --base explicitly',
      stderrExcerpt: probe.stderr.trim() || `could not ask origin whether ${DEFAULT_FEATURE_BASE} exists`,
    })
  }

  return (await readDefaultBranch()) ?? DEFAULT_FEATURE_BASE
}

/**
 * `dev`, `main` / the repo's default branch, or a release ref (`1.4.0`, `v1.4.0`, `release/v1.4.0`,
 * `release/<name>`), as a branch name. No base: {@link defaultFeatureBase}.
 *
 * @example
 * await resolveFeatureBase('1.4.0') // => 'release/v1.4.0'
 * await resolveFeatureBase('main') // => 'main'
 */
export const resolveFeatureBase = async (base: string | undefined): Promise<string> => {
  const trimmed = base?.trim()

  if (!trimmed) return defaultFeatureBase()

  if (trimmed === DEFAULT_FEATURE_BASE && (await resolveGitFlow()) === 'main') {
    throw new OperationError(undefined, {
      operation: 'create feature branch',
      remediation: `this repo sets "gitFlow": "main" in infra-kit.json, so features branch off main — drop --base or pass --base main`,
    })
  }

  if (trimmed === DEFAULT_FEATURE_BASE || trimmed === MAIN_BRANCH || trimmed === (await readDefaultBranch())) {
    return trimmed
  }

  return formatBranchName(parseReleaseRef(trimmed))
}

const assertValidBranchName = async (branch: string): Promise<void> => {
  const check = await $({ nothrow: true, quiet: true })`git check-ref-format --branch ${branch}`

  if (branch === FEATURE_PREFIX || check.exitCode !== 0) {
    throw new OperationError(undefined, {
      operation: 'create feature branch',
      remediation: 'pass a feature name made of letters, digits, `-`, `_`, `.` or `/`, e.g. --feature checkout-v2',
      stderrExcerpt: `"${branch}" is not a valid branch name`,
    })
  }
}

interface PlanNewFeatureBranchArgs {
  branch: string
  base: string
}

/**
 * Validate the branch name and fetch `origin/<base>`, so a new branch is only ever cut from a base
 * that exists. Runs BEFORE the confirm so the preview can name what the branch starts from.
 */
export const planNewFeatureBranch = async (args: PlanNewFeatureBranchArgs): Promise<void> => {
  const { branch, base } = args

  await assertValidBranchName(branch)

  if (!(await fetchRemoteBranch(base))) {
    throw new OperationError(undefined, {
      operation: 'create feature branch',
      remediation: `pass --base dev, --base main or an existing release branch (\`infra-kit release list\` lists them); a repo with neither dev nor a recorded default branch needs \`git remote set-head origin --auto\``,
      stderrExcerpt: `base branch origin/${base} not found`,
    })
  }
}
