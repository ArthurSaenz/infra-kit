import { $ } from 'zx'

import { fetchOriginBranches, hasAncestorCommit, mergeTree, pushAtomic, revParseVerify } from 'src/integrations/git'
import { OperationError } from 'src/lib/errors/operation-error'

export type DevSyncOutcome = 'merged' | 'fast-forward' | 'up-to-date'

interface SyncMainIntoDevOptions {
  cwd: string
  /** `infra-kit release deliver --version <label> --yes` — appended to every remediation. */
  resumeCommand: string
}

interface RejectedPush {
  /** The `origin/dev` sha this attempt built on; a different sha after a re-fetch means a racing push won. */
  devSha: string
  sha: string
  stderr?: string
}

type AttemptResult = { outcome: DevSyncOutcome } | { outcome: 'rejected'; push: RejectedPush }

const OPERATION = 'sync main into dev'
const MERGE_MESSAGE = "Merge branch 'main' into dev"

const resolveOriginBranch = async (cwd: string, branch: string): Promise<string> => {
  const sha = await revParseVerify(cwd, `origin/${branch}`)

  if (sha === null) {
    throw new OperationError(undefined, {
      operation: `${OPERATION}: resolve origin/${branch}`,
      remediation: `check that origin has a '${branch}' branch`,
    })
  }

  return sha
}

const hasSigningConfig = async (cwd: string): Promise<boolean> => {
  // Unset exits 1 with empty stdout, which reads as "do not sign".
  const result = await $({ cwd, quiet: true, nothrow: true })`git config --type=bool --get commit.gpgSign`

  return result.stdout.trim() === 'true'
}

/** Build the `origin/dev` + `origin/main` merge commit in the object store; no checkout, no branch moves. */
const commitMerge = async (cwd: string, devSha: string, mainSha: string, resumeCommand: string): Promise<string> => {
  const merge = await mergeTree(cwd, devSha, mainSha)

  if (merge.conflicts.length > 0) {
    throw new OperationError(undefined, {
      operation: `${OPERATION}: merging origin/main into origin/dev would conflict`,
      remediation: `resolve the conflicts in ${merge.conflicts.join(', ')} on dev, push, then resume: ${resumeCommand}`,
    })
  }

  // `commit-tree` ignores `commit.gpgSign`, so a repo that requires signed commits needs the explicit flag.
  const sign = await hasSigningConfig(cwd)
  const signFlag = sign ? ['-S'] : []

  try {
    const result = await $({
      cwd,
      quiet: true,
    })`git commit-tree ${signFlag} ${merge.tree} -p ${devSha} -p ${mainSha} -m ${MERGE_MESSAGE}`

    return result.stdout.trim()
  } catch (error) {
    throw new OperationError(error, {
      operation: sign
        ? `${OPERATION}: sign the merge commit (commit.gpgSign is true)`
        : `${OPERATION}: write the merge commit`,
      remediation: sign
        ? `fix gpg signing ('git commit-tree' needs it), then resume: ${resumeCommand}`
        : `then resume: ${resumeCommand}`,
    })
  }
}

const attemptSync = async (cwd: string, resumeCommand: string): Promise<AttemptResult> => {
  await fetchOriginBranches(cwd, ['main', 'dev'])

  const devSha = await resolveOriginBranch(cwd, 'dev')
  const mainSha = await resolveOriginBranch(cwd, 'main')

  if (await hasAncestorCommit(cwd, mainSha, devSha)) return { outcome: 'up-to-date' }

  const fastForward = await hasAncestorCommit(cwd, devSha, mainSha)
  const sha = fastForward ? mainSha : await commitMerge(cwd, devSha, mainSha, resumeCommand)
  const push = await pushAtomic(cwd, [{ branch: 'dev', sha }])

  if (push.pushed) return { outcome: fastForward ? 'fast-forward' : 'merged' }

  return { outcome: 'rejected', push: { devSha, sha, stderr: push.stderr } }
}

const originDevMovedFrom = async (cwd: string, devSha: string): Promise<boolean> => {
  await fetchOriginBranches(cwd, ['dev'])

  return (await revParseVerify(cwd, 'origin/dev')) !== devSha
}

const pushRejected = (push: RejectedPush, remediation: string): OperationError => {
  return new OperationError(undefined, {
    operation: `${OPERATION}: push ${push.sha.slice(0, 8)} to origin/dev`,
    remediation,
    stderrExcerpt: push.stderr,
  })
}

/**
 * Merge `origin/main` into `origin/dev` on origin refs only. Local `main`/`dev`, HEAD and the
 * working tree are never read or moved, so a diverged local checkout cannot stop a delivery.
 *
 * The push is never forced. A rejection is retried once, and only when a re-fetch shows `origin/dev`
 * moved (a teammate's push won the race); an unmoved `origin/dev` means rights or protection, which a
 * retry cannot fix.
 */
export const syncMainIntoDev = async ({ cwd, resumeCommand }: SyncMainIntoDevOptions): Promise<DevSyncOutcome> => {
  const pushRightsRemediation = `check push rights and protection on dev ('gh api repos/{owner}/{repo}/branches/dev/protection'), then resume: ${resumeCommand}`

  const first = await attemptSync(cwd, resumeCommand)

  if (first.outcome !== 'rejected') return first.outcome
  if (!(await originDevMovedFrom(cwd, first.push.devSha))) throw pushRejected(first.push, pushRightsRemediation)

  const second = await attemptSync(cwd, resumeCommand)

  if (second.outcome !== 'rejected') return second.outcome

  const movedAgain = await originDevMovedFrom(cwd, second.push.devSha)

  throw pushRejected(
    second.push,
    movedAgain ? `origin/dev moved during the sync twice; resume: ${resumeCommand}` : pushRightsRemediation,
  )
}
